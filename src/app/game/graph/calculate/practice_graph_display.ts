/** 채점 후 표시 데이터를 제한된 개수로 압축하여 최초 표시와 재열람에 공유한다. */
import type { PracticeGraphAveragePoint, PracticeGraphFeature, PracticeGraphSeries } from "../practice_graph_aggregate_types";
import type { PracticeGraphTrendData, PracticeGraphDisplayPoint } from "../practice_graph_display_types";
import { PRACTICE_GRAPH_SERIES as SERIES } from "../practice_graph_display_types";

/** 확정된 실제 표시점. */
type Point = PracticeGraphDisplayPoint;
/** 특이점의 확정 요약. */
type Feature = PracticeGraphFeature & { summarized: boolean };
/** 한 시간대에서 보관하는 각 선의 대표값. */
type Bucket = {
  first?: Point; last?: Point; minimum?: Point; maximum?: Point;
};

/** 표시·특이점 개수 한도. 시간 창의 평균 계산 수치와 독립적이다. */
export const PRACTICE_GRAPH_LIMITS = { rows: 1000, features: 256, timeBuckets: 100, featureBuckets: 32 } as const;

/** 최종 데이터를 만드는 종료 계산 소유 표시 수집기. */
export type PracticeGraphDisplayCollector = {
  /** 확정 평균을 표시점으로 전달한다. - 인수 : point : 평균 출력. - 반환값 : 없음. */
  addPoint(point: Pick<PracticeGraphAveragePoint, "series" | "atMs" | "shortMean" | "rawAccuracy" | "breakBefore">): void;
  /** 확정 특이점을 전달한다. - 인수 : feature : 중복 없는 후보. - 반환값 : 없음. */
  addFeature(feature: PracticeGraphFeature): void;
  /** 데이터를 확정하고 내부 참조를 해제한다. - 인수 : 없음. - 반환값 : 독립 버퍼의 최종 데이터. */
  finish(): PracticeGraphTrendData;
  /** 중단 시 모든 참조를 해제한다. - 인수 : 없음. - 반환값 : 없음. */
  dispose(): void;
  /** 내부 대표 항목 수를 확인한다. - 인수 : 없음. - 반환값 : 행/특이점 수. */
  getRetainedCounts(): { rows: number; features: number };
};

const FEATURE_KIND = { instant: 0, drop: 1, sustained: 2, repeated: 3 } as const;

/**
 * 실제 시각을 일정 개수의 시간대에 대응시킨다.
 * - 인수 : atMs : 원곡 시각
 * - 인수 : start : 연습 시작
 * - 인수 : end : 연습 끝
 * - 인수 : count : 시간대 개수
 * - 반환값 : 0부터 count-1까지 인덱스
 */
function bucketIndex(atMs: number, start: number, end: number, count: number): number {
  return Math.max(0, Math.min(count - 1, Math.floor((atMs - start) / (end - start) * count)));
}

/**
 * 0~1 표시값을 0~10,000 정수로 변환한다. 점수 계산에는 사용하지 않는다.
 * - 인수 : value : 유효 정확도
 * - 반환값 : 0~10,000
 */
function encodeValue(value: number): number { return Math.round(value * 10000); }

/**
 * 1,000행 초과 시 각 시간대·선의 첫/끝/최소/최대만 남긴다.
 * - 인수 : rangeStartMs : 연습 시작 원곡 시각
 * - 인수 : rangeEndMs : 연습 끝 원곡 시각
 * - 인수 : timingEnabled : Easy가 아닌지 여부
 * - 반환값 : 메모리가 원표본 수에 비례해 증가하지 않는 수집기
 */
export function createPracticeGraphDisplayCollector(
  rangeStartMs: number, rangeEndMs: number, timingEnabled: boolean,
): PracticeGraphDisplayCollector {
  if (!Number.isFinite(rangeStartMs) || !Number.isFinite(rangeEndMs) || rangeStartMs < 0 || rangeEndMs <= rangeStartMs) {
    throw new RangeError("Invalid graph display range.");
  }
  let rows: Point[] = [];
  let features: Feature[] = [];
  const buckets = new Map<number, Bucket>();
  const featureBuckets = new Map<number, Feature>();
  let displayCompressed = false;
  let featuresCompressed = false;
  let closed = false;
  const previousMs = { pitch: -Infinity, timing: -Infinity };

  /** 유효 범위와 사용 상태를 검사한다. - 인수 : start : 시작. - 인수 : end : 끝. - 반환값 : 없음. */
  function checkRange(start: number, end = start): void {
    if (closed) throw new Error("Graph display collector is closed.");
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < rangeStartMs || end > rangeEndMs || end < start) {
      throw new RangeError("Graph item is outside the practice range.");
    }
  }

  /** 정확도를 검사한다. - 인수 : value : 정확도. - 반환값 : 없음. */
  function checkValue(value: number): void {
    if (!Number.isFinite(value) || value < 0 || value > 1) throw new RangeError("Invalid graph accuracy.");
  }

  /**
   * 시간대·선에 해당하는 버킷을 얻는다.
   * - 인수 : index : 시간대 번호
   * - 인수 : series : 선 종류
   * - 반환값 : 대표값 저장소
   */
  function getBucket(index: number, series: PracticeGraphSeries): Bucket {
    const key = index * 2 + (series === "timing" ? 1 : 0);
    let bucket = buckets.get(key);
    if (!bucket) { bucket = {}; buckets.set(key, bucket); }
    return bucket;
  }

  /** 실제 표시점을 시간대의 첫/끝/최소/최대로 요약한다. - 인수 : value : 표시점. - 반환값 : 없음. */
  function compressRow(value: Point): void {
    const bucket = getBucket(bucketIndex(value.atMs, rangeStartMs, rangeEndMs, 100), value.series);
    if (!bucket.first || value.atMs < bucket.first.atMs) bucket.first = value;
    if (!bucket.last || value.atMs >= bucket.last.atMs) bucket.last = value;
    if (!bucket.minimum || value.value < bucket.minimum.value) bucket.minimum = value;
    if (!bucket.maximum || value.value > bucket.maximum.value) bucket.maximum = value;
  }

  /**
   * 최대 개수 안에서는 정확한 항목을 보존하고 초과한 순간 요약으로 전환한다.
   * - 인수 : row : 표시 항목
   * - 반환값 : 없음
   */
  function addRow(row: Point): void {
    if (displayCompressed) { compressRow(row); return; }
    rows.push(row);
    if (rows.length > PRACTICE_GRAPH_LIMITS.rows) {
      displayCompressed = true;
      for (const existing of rows) compressRow(existing);
      rows = [];
    }
  }

  /** 확정 평균을 대표점 후보로 추가한다. - 인수 : point : 집계 출력. - 반환값 : 없음. */
  function addPoint(point: Pick<PracticeGraphAveragePoint, "series" | "atMs" | "shortMean" | "rawAccuracy" | "breakBefore">): void {
    checkRange(point.atMs);
    if (point.series === "timing" && !timingEnabled) return;
    if (point.atMs < previousMs[point.series]) throw new RangeError("Display points must be chronological per series.");
    const value = point.shortMean ?? point.rawAccuracy;
    checkValue(value);
    const display: Point = { series: point.series, atMs: point.atMs, value };
    previousMs[point.series] = point.atMs;
    addRow(display);
  }

  /**
   * 32시간대 × 2개 선 × 4종류의 최대 256개로 특이점을 요약한다.
   * - 인수 : feature : 원래 확정 후보
   * - 반환값 : 없음
   */
  function compressFeature(feature: Feature): void {
    const key = bucketIndex(feature.atMs, rangeStartMs, rangeEndMs, 32) * 8 +
      (feature.series === "timing" ? 4 : 0) + FEATURE_KIND[feature.kind];
    const old = featureBuckets.get(key);
    if (!old) { featureBuckets.set(key, { ...feature }); return; }
    const count = old.count + feature.count;
    if (count > 0xffffffff) throw new RangeError("Graph failure count exceeds Uint32 capacity.");
    featureBuckets.set(key, { ...old, startMs: Math.min(old.startMs, feature.startMs),
      endMs: Math.max(old.endMs, feature.endMs), count, summarized: true,
      atMs: feature.minimum < old.minimum ? feature.atMs : old.atMs,
      minimum: Math.min(old.minimum, feature.minimum),
      rawError: feature.minimum < old.minimum ? feature.rawError : old.rawError,
      errorSource: feature.minimum < old.minimum ? feature.errorSource : old.errorSource,
    });
  }

  /** 확정 특이점을 추가한다. - 인수 : feature : 압축 전 후보. - 반환값 : 없음. */
  function addFeature(feature: PracticeGraphFeature): void {
    checkRange(feature.startMs, feature.endMs);
    checkValue(feature.minimum);
    if (feature.atMs < feature.startMs || feature.atMs > feature.endMs || !Number.isFinite(feature.atMs) ||
        !Number.isSafeInteger(feature.count) || feature.count < 1 || feature.count > 0xffffffff) throw new RangeError("Invalid graph feature.");
    if (feature.series === "timing" && !timingEnabled) return;
    const value = { ...feature, summarized: false };
    if (featuresCompressed) { compressFeature(value); return; }
    features.push(value);
    if (features.length > PRACTICE_GRAPH_LIMITS.features) {
      featuresCompressed = true;
      try {
        for (const existing of features) compressFeature(existing);
      } catch (error) {
        // 일부만 반영된 요약을 반환하지 않도록 용량 초과 시 해제한다.
        dispose();
        throw error;
      }
      features = [];
    }
  }

  /** 시간대별 대표값을 중복 없이 꺼낸다. - 인수 : 없음. - 반환값 : 최대 1,000행. */
  function collectRows(): Point[] {
    if (!displayCompressed) return rows.slice();
    const result: Point[] = [];
    for (const bucket of buckets.values()) {
      const points = new Set([bucket.first, bucket.last, bucket.minimum, bucket.maximum]);
      for (const point of points) if (point) result.push(point);
    }
    return result;
  }

  /** 모든 내부 참조를 해제한다. - 인수 : 없음. - 반환값 : 없음. */
  function dispose(): void {
    rows = []; features = []; buckets.clear(); featureBuckets.clear(); closed = true;
  }

  /** 최종 DTO를 독립된 실제 길이 배열로 반환한다. - 인수 : 없음. - 반환값 : 최종 그래프. */
  function finish(): PracticeGraphTrendData {
    checkRange(rangeStartMs);
    const selected = collectRows();
    selected.sort((a, b) => a.atMs - b.atMs || a.series.localeCompare(b.series));
    const data: PracticeGraphTrendData = {
      rangeStartMs, rangeEndMs, timingEnabled, displayCompressed, featuresCompressed,
      rows: { atMs: new Float64Array(selected.length), value: new Uint16Array(selected.length), series: new Uint8Array(selected.length) },
      features: { startMs: new Float64Array(0), endMs: new Float64Array(0), atMs: new Float64Array(0),
        minimum: new Uint16Array(0), count: new Uint32Array(0), kind: new Uint8Array(0), series: new Uint8Array(0), rawError: new Float32Array(0), errorSource: new Uint8Array(0) },
    };
    // 포맷 분기 없이 실제 표시점만 같은 배열 계약으로 기록한다.
    for (let index = 0; index < selected.length; index += 1) {
      const point = selected[index], series = point.series;
      data.rows.atMs[index] = point.atMs - rangeStartMs;
      data.rows.value[index] = encodeValue(point.value);
      data.rows.series[index] = SERIES[series];
    }
    const selectedFeatures = featuresCompressed ? [...featureBuckets.values()] : features.slice();
    selectedFeatures.sort((a, b) => a.atMs - b.atMs || a.series.localeCompare(b.series) || FEATURE_KIND[a.kind] - FEATURE_KIND[b.kind]);
    const count = selectedFeatures.length;
    data.features = { startMs: new Float64Array(count), endMs: new Float64Array(count), atMs: new Float64Array(count),
      minimum: new Uint16Array(count), count: new Uint32Array(count), kind: new Uint8Array(count), series: new Uint8Array(count),
      rawError: new Float32Array(count), errorSource: new Uint8Array(count) };
    for (let index = 0; index < count; index += 1) {
      const feature = selectedFeatures[index];
      data.features.startMs[index] = feature.startMs - rangeStartMs;
      data.features.endMs[index] = feature.endMs - rangeStartMs;
      data.features.atMs[index] = feature.atMs - rangeStartMs;
      data.features.minimum[index] = encodeValue(feature.minimum);
      data.features.rawError[index] = feature.rawError ?? 0;
      data.features.errorSource[index] = feature.errorSource === "measured" ? 1 : feature.errorSource === "trem" ? 2 : 0;
      data.features.count[index] = feature.count;
      data.features.kind[index] = FEATURE_KIND[feature.kind] | (feature.summarized ? 16 : 0);
      data.features.series[index] = SERIES[feature.series];
    }
    dispose();
    return data;
  }

  /** 검사용 대표 항목 수를 반환한다. - 인수 : 없음. - 반환값 : 최대 1,000행/256개. */
  function getRetainedCounts(): { rows: number; features: number } {
    return { rows: displayCompressed ? collectRows().length : rows.length,
      features: featuresCompressed ? featureBuckets.size : features.length };
  }
  return { addPoint, addFeature, finish, dispose, getRetainedCounts };
}
