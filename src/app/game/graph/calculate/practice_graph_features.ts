/** 확정 평균과 원표본으로 실수 후보를 판별하고 같은 구간의 같은 유형만 병합한다. */
import { PracticeGraphBuffer } from "./practice_graph_buffer";
import type {
  PracticeGraphAveragePoint, PracticeGraphFeature, PracticeGraphIndexedSample,
  PracticeGraphSeries,
} from "../practice_graph_aggregate_types";

const EPSILON = 1e-7;

/** 한 후보의 실제 실패 요약. 긴 지속 실패에서도 원표본 목록은 보관하지 않는다. */
type Candidate = {
  firstEvaluationMs: number;
  evaluationCount: number;
  qualified: boolean;
  startMs: number;
  endMs: number;
  atMs: number;
  minimum: number;
  rawError?: number | null;
  errorSource?: "measured" | "trem";
  count: number;
  lastOrdinal: number;
  overlapWithPending: number;
};

/** 한 선·한 유형의 연속 조건과 300ms 병합 대기를 관리한다. */
class FeatureTracker {
  private candidate: Candidate | null = null;
  private pending: Candidate | null = null;

  /**
   * 유형별 최소 지속 시간과 평가 위치 수를 설정한다.
   * - 인수 : kind : 특이점 유형
   * - 인수 : minDurationMs : 조건이 유지되어야 하는 시간
   * - 인수 : minPositions : 연속 평가 위치 수
   * - 인수 : emit : 최종 실패 요약 수신 함수
   * - 반환값 : 새 추적기
   */
  constructor(
    private readonly kind: PracticeGraphFeature["kind"],
    private readonly minDurationMs: number,
    private readonly minPositions: number,
    private readonly emit: (kind: PracticeGraphFeature["kind"], candidate: Candidate) => void,
  ) {}

  /**
   * 현재 위치의 조건과 그 단기 창에 실제 포함된 실패를 받는다.
   * - 인수 : atMs : 평균 평가 위치
   * - 인수 : active : 현재 위치의 모든 조건 충족 여부
   * - 인수 : failures : 원래 순서의 실패 표본
   * - 반환값 : 없음
   */
  update(atMs: number, active: boolean, failures: readonly PracticeGraphIndexedSample[]): void {
    if (!active) {
      this.closeCandidate();
    } else {
      if (this.candidate === null) {
        this.candidate = {
          firstEvaluationMs: atMs, evaluationCount: 0, qualified: false,
          startMs: Infinity, endMs: -Infinity, atMs: 0, minimum: Infinity,
          count: 0, lastOrdinal: -1, overlapWithPending: 0,
        };
      }
      const candidate = this.candidate;
      candidate.evaluationCount += 1;
      // 중심 창이 겹쳐도 각 원표본은 한 번만 센다. 창의 오른쪽 끝은 시간순으로만 전진한다.
      for (const sample of failures) {
        if (sample.ordinal <= candidate.lastOrdinal) continue;
        candidate.startMs = Math.min(candidate.startMs, sample.atMs);
        candidate.endMs = Math.max(candidate.endMs, sample.atMs);
        if (sample.accuracy < candidate.minimum) {
          candidate.minimum = sample.accuracy;
          candidate.atMs = sample.atMs;
          candidate.rawError = sample.rawError;
          candidate.errorSource = sample.errorSource;
        }
        candidate.count += 1;
        if (this.pending && sample.ordinal <= this.pending.lastOrdinal) candidate.overlapWithPending += 1;
        candidate.lastOrdinal = sample.ordinal;
      }
      candidate.qualified ||= candidate.evaluationCount >= this.minPositions &&
        atMs - candidate.firstEvaluationMs + EPSILON >= this.minDurationMs;
    }
    // 다음 단기 창은 최대 2초 과거를 참조한다. 아직 시작 전인 후보와 병합될 여지를 남긴다.
    if (this.pending && this.candidate === null && atMs > this.pending.endMs + 2300 + EPSILON) {
      this.emitPending();
    }
  }

  /** 구간 끝에서 후보와 병합 대기를 확정한다. - 인수 : 없음. - 반환값 : 없음. */
  finish(): void {
    this.closeCandidate();
    this.emitPending();
  }

  /** 단발 후보를 끝내고 300ms 병합 대기만 유지한다. - 인수 : 없음. - 반환값 : 없음. */
  endRun(): void { this.closeCandidate(); }

  /** 종료된 연속 조건을 검증하고 실제 실패 범위끼리 병합한다. - 인수 : 없음. - 반환값 : 없음. */
  private closeCandidate(): void {
    const candidate = this.candidate;
    this.candidate = null;
    if (!candidate?.qualified || candidate.count === 0) return;
    const pending = this.pending;
    if (pending && candidate.startMs - pending.endMs <= 300 + EPSILON) {
      pending.startMs = Math.min(pending.startMs, candidate.startMs);
      pending.endMs = Math.max(pending.endMs, candidate.endMs);
      if (candidate.minimum < pending.minimum) {
        pending.minimum = candidate.minimum;
        pending.atMs = candidate.atMs;
        pending.rawError = candidate.rawError;
        pending.errorSource = candidate.errorSource;
      }
      pending.count += candidate.count - candidate.overlapWithPending;
      pending.lastOrdinal = Math.max(pending.lastOrdinal, candidate.lastOrdinal);
    } else {
      this.emitPending();
      this.pending = candidate;
    }
  }

  /** 확정 요약만 외부로 전달하고 내부 참조를 해제한다. - 인수 : 없음. - 반환값 : 없음. */
  private emitPending(): void {
    if (this.pending) this.emit(this.kind, this.pending);
    this.pending = null;
  }
}

/** 한 연속 유효 구간의 특이점 판별기. 평균 확정 순서로 호출한다. */
export class PracticeGraphFeatureDetector {
  private readonly recent = new PracticeGraphBuffer<PracticeGraphIndexedSample>();
  private firstMs: number | null = null;
  private readonly instant: FeatureTracker;
  private readonly drop: FeatureTracker;
  private readonly sustained: FeatureTracker;
  private readonly repeated: FeatureTracker;

  /**
   * 한 선·한 구간의 판별기를 만든다.
   * - 인수 : series : 음정 또는 타이밍
   * - 인수 : segmentId : 명시적 단절로 구분한 구간
   * - 인수 : onFeature : 확정 특이점 수신 함수
   * - 반환값 : 새 판별기
   */
  constructor(
    private readonly series: PracticeGraphSeries,
    segmentId: number,
    onFeature: (feature: PracticeGraphFeature) => void,
  ) {
    /**
     * 내부 후보의 검출용 필드를 제외하고 최종 요약만 복사한다.
     * - 인수 : kind : 특이점 유형
     * - 인수 : value : 후보 요약
     * - 반환값 : 없음
     */
    const emit = (kind: PracticeGraphFeature["kind"], value: Candidate): void => {
      onFeature({ series, segmentId, kind, startMs: value.startMs, endMs: value.endMs,
        atMs: value.atMs, minimum: value.minimum, count: value.count, rawError: value.rawError, errorSource: value.errorSource });
    };
    this.instant = new FeatureTracker("instant", series === "pitch" ? 100 : 0, series === "pitch" ? 2 : 1, emit);
    this.drop = new FeatureTracker("drop", series === "pitch" ? 300 : 0, series === "pitch" ? 1 : 2, emit);
    this.sustained = new FeatureTracker("sustained", 0, 1, emit);
    this.repeated = new FeatureTracker("repeated", 0, 1, emit);
  }

  /**
   * 확정 중심 평균과 실제 실패 목록을 이용해 순간 실수·급락·반복 실패를 판별한다.
   * - 인수 : sample : 이번 평가 위치의 실제 표본
   * - 인수 : point : 확정 평균과 표본 수
   * - 인수 : shortFailures : 단기 창의 서로 다른 실제 실패
   * - 반환값 : 없음
   */
  accept(sample: PracticeGraphIndexedSample, point: PracticeGraphAveragePoint,
    shortFailures: readonly PracticeGraphIndexedSample[]): void {
    this.firstMs ??= sample.atMs;
    this.recent.push(sample);
    while (this.recent.at(0) && sample.atMs - this.recent.at(0)!.atMs > 4000 + EPSILON) this.recent.shift();
    const failed = sample.accuracy <= 1 / 3 + EPSILON;
    this.instant.update(sample.atMs, this.series === "pitch" ? failed : sample.accuracy === 0, failed ? [sample] : []);
    // 타이밍 Miss는 각각 단발 후보다. 연속 Miss라도 300ms보다 멀면 한 순간 실수로 합치지 않는다.
    if (this.series === "timing") this.instant.endRun();
    const falling = point.shortMean !== null && point.longMean !== null &&
      point.longMean - point.shortMean + EPSILON >= 0.2 && shortFailures.length >= (this.series === "pitch" ? 3 : 2);
    this.drop.update(sample.atMs, falling, shortFailures);

    if (this.series === "pitch") {
      const failures = this.window(sample.atMs, 2000).filter((value) => value.accuracy <= 1 / 3 + EPSILON);
      const targets = new Set(failures.map((value) => value.targetKey));
      this.repeated.update(sample.atMs, targets.size >= 3, failures);
      // 최근 1초의 실제 표본만 평가한다. 구간 시작에서 1초가 쌓이기 전에는 단정하지 않는다.
      const recentSecond = this.window(sample.atMs, 1000);
      const recentFailures = recentSecond.filter((value) => value.accuracy <= 1 / 3 + EPSILON);
      const sustained = sample.atMs - this.firstMs + EPSILON >= 1000 && recentSecond.length >= 5 &&
        recentFailures.length * 2 >= recentSecond.length;
      this.sustained.update(sample.atMs, sustained, recentFailures);
    } else {
      const lastThree = this.window(sample.atMs, 4000).slice(-3);
      const failedThree = lastThree.filter((value) => value.accuracy <= 1 / 3 + EPSILON);
      this.sustained.update(sample.atMs, lastThree.length === 3 && failedThree.length === 3, failedThree);
    }
  }

  /** 모든 후보를 마무리하고 원표본 참조를 해제한다. - 인수 : 없음. - 반환값 : 없음. */
  finish(): void {
    this.instant.finish();
    this.drop.finish();
    this.sustained.finish();
    this.repeated.finish();
    this.recent.clear();
  }

  /** 진단용 보관 수를 반환한다. - 인수 : 없음. - 반환값 : 최근 원표본 수. */
  getBufferedSampleCount(): number { return this.recent.length; }

  /**
   * 최근 유효 표본 중 시간 범위에 포함된 것만 조회한다.
   * - 인수 : atMs : 현재 위치
   * - 인수 : widthMs : 뒤로 조회할 폭
   * - 반환값 : 시간순 원표본 참조의 임시 배열
   */
  private window(atMs: number, widthMs: number): PracticeGraphIndexedSample[] {
    const result: PracticeGraphIndexedSample[] = [];
    for (let index = 0; index < this.recent.length; index += 1) {
      const sample = this.recent.at(index)!;
      if (sample.atMs + widthMs + EPSILON >= atMs) result.push(sample);
    }
    return result;
  }
}
