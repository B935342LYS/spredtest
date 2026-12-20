/** 원표본의 유한 시간 창에서 중심 이동평균을 확정하고 특이점 판별기로 전달한다. */
import { PracticeGraphBuffer } from "./practice_graph_buffer";
import { PracticeGraphFeatureDetector } from "./practice_graph_features";
import type {
  PracticeGraphAggregator, PracticeGraphAggregateSink, PracticeGraphAveragePoint,
  PracticeGraphIndexedSample, PracticeGraphSample, PracticeGraphSeries,
} from "../practice_graph_aggregate_types";

const EPSILON = 1e-7;

/** 평균은 합계·개수로 유지하며 단기 실패 목록은 현재 창에서만 사용한다. */
type WindowStats = { sum: number; count: number; failures: PracticeGraphIndexedSample[] };

/**
 * 한 선의 집계기를 만든다. timing 표본의 귀속 시각 정렬과 중복 제거는 상위 입력 경계의 책임이다.
 * - 인수 : series : 음정 또는 타이밍
 * - 인수 : sink : 확정 평균·특이점 수신 함수
 * - 반환값 : 전체 연주 원표본을 보관하지 않는 스트리밍 집계기
 */
export function createPracticeGraphAggregator(
  series: PracticeGraphSeries, sink: PracticeGraphAggregateSink,
): PracticeGraphAggregator {
  const buffer = new PracticeGraphBuffer<PracticeGraphIndexedSample>();
  const longRadius = series === "pitch" ? 2500 : 5000;
  let nextOrdinal = 0;
  let ordinal = 0;
  let segmentId = 0;
  let previousPointMs: number | null = null;
  let lastInputMs = -Infinity;
  let watermark = -Infinity;
  let closed = false;
  let detector = new PracticeGraphFeatureDetector(series, segmentId, sink.onFeature);

  /**
   * 중심 위치의 시간·판정 개수 제한을 동시에 적용한다.
   * - 인수 : centerIndex : 버퍼 내 중심 위치
   * - 인수 : radiusMs : 앞뒤 시간 상한
   * - 인수 : sideCount : 방향별 최대 판정 수
   * - 반환값 : 합계·개수·중복 없는 실제 실패
   */
  function stats(centerIndex: number, radiusMs: number, sideCount: number): WindowStats {
    const center = buffer.at(centerIndex)!;
    const result: WindowStats = { sum: 0, count: 0, failures: [] };
    const start = Math.max(0, centerIndex - sideCount);
    const end = Math.min(buffer.length - 1, centerIndex + sideCount);
    for (let index = start; index <= end; index += 1) {
      const sample = buffer.at(index)!;
      if (Math.abs(sample.atMs - center.atMs) > radiusMs + EPSILON) continue;
      result.sum += sample.accuracy;
      result.count += 1;
      if (sample.accuracy <= 1 / 3 + EPSILON) result.failures.push(sample);
    }
    return result;
  }

  /**
   * 미래 창이 확정된 중심 위치들을 순서대로 내보낸다.
   * - 인수 : throughMs : 더 이상 과거 표본이 오지 않는 시각
   * - 인수 : inclusive : 같은 시각의 추가 표본도 끝났는지 여부
   * - 인수 : flush : 구간 끝이면 실제 관측 범위로 모두 확정
   * - 반환값 : 없음
   */
  function drain(throughMs: number, inclusive: boolean, flush = false): void {
    while (buffer.length > 0) {
      const centerIndex = nextOrdinal - buffer.at(0)!.ordinal;
      const sample = buffer.at(centerIndex);
      if (!sample) break;
      const horizon = sample.atMs + longRadius;
      if (!flush && (inclusive ? horizon > throughMs + EPSILON : horizon >= throughMs - EPSILON)) break;
      const short = stats(centerIndex, series === "pitch" ? 500 : 2000, series === "pitch" ? Infinity : 2);
      const long = stats(centerIndex, longRadius, series === "pitch" ? Infinity : 7);
      const point: PracticeGraphAveragePoint = {
        series, segmentId, sequence: sample.sequence, atMs: sample.atMs, rawAccuracy: sample.accuracy,
        shortSum: short.sum, longSum: long.sum, shortCount: short.count, longCount: long.count,
        shortMean: short.count >= 3 ? short.sum / short.count : null,
        longMean: long.count >= (series === "pitch" ? 10 : 5) ? long.sum / long.count : null,
        shortFailureCount: short.failures.length,
        breakBefore: previousPointMs === null || (series === "timing" && sample.atMs - previousPointMs > 2000 + EPSILON),
      };
      detector.accept(sample, point, short.failures);
      sink.onPoint(point);
      previousPointMs = sample.atMs;
      nextOrdinal += 1;
    }
    // 다음 미확정 중심의 왼쪽 창만 남기며 전체 입력·출력 배열은 만들지 않는다.
    const next = buffer.at(nextOrdinal - (buffer.at(0)?.ordinal ?? nextOrdinal));
    const keepFromMs = (next?.atMs ?? throughMs) - longRadius;
    while (buffer.at(0) && buffer.at(0)!.ordinal < nextOrdinal && buffer.at(0)!.atMs < keepFromMs - EPSILON) buffer.shift();
  }

  /**
   * 유효한 원표본을 추가한다.
   * - 인수 : sample : 귀속 시각 순서의 실제 표본
   * - 반환값 : 없음
   */
  function push(sample: PracticeGraphSample): void {
    if (closed) throw new Error("Practice graph aggregation has finished.");
    if (!Number.isFinite(sample.atMs) || sample.atMs < 0 || !Number.isFinite(sample.accuracy) ||
        sample.accuracy < 0 || sample.accuracy > 1 || !Number.isSafeInteger(sample.sequence) || sample.sequence < 0) {
      throw new RangeError("Invalid practice graph sample.");
    }
    if (sample.atMs < lastInputMs || sample.atMs <= watermark) throw new RangeError("Graph sample is older than the committed time.");
    buffer.push({ ...sample, ordinal: ordinal++ });
    lastInputMs = sample.atMs;
    drain(sample.atMs, false);
  }

  /**
   * 새 판정이 없는 정상 구간에서도 미래 창이 확정된 평균을 전달한다.
   * - 인수 : throughMs : 더 이상 표본이 추가되지 않는 시각
   * - 반환값 : 없음
   */
  function advance(throughMs: number): void {
    if (closed) throw new Error("Practice graph aggregation has finished.");
    if (!Number.isFinite(throughMs) || throughMs < Math.max(lastInputMs, watermark)) throw new RangeError("Invalid graph watermark.");
    watermark = throughMs;
    drain(throughMs, true);
  }

  /** 명시적 경계에서 창과 판별 상태를 분리한다. - 인수 : 없음. - 반환값 : 없음. */
  function endSegment(): void {
    if (closed) return;
    drain(lastInputMs, true, true);
    detector.finish();
    buffer.clear();
    segmentId += 1;
    nextOrdinal = ordinal;
    previousPointMs = null;
    detector = new PracticeGraphFeatureDetector(series, segmentId, sink.onFeature);
  }

  /** 연주 종료 시 잔여 결과를 확정한다. - 인수 : 없음. - 반환값 : 없음. */
  function finish(): void {
    if (closed) return;
    endSegment();
    closed = true;
  }

  /** 보관 표본 참조 수를 확인한다. - 인수 : 없음. - 반환값 : 두 버퍼의 합계. */
  function getBufferedSampleCount(): number { return buffer.length + detector.getBufferedSampleCount(); }

  return { push, advance, endSegment, finish, getBufferedSampleCount };
}
