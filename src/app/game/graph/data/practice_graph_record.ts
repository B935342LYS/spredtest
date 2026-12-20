/** 판정 결과를 공통 숫자 청크로 기록한다. 정상 완료 계산은 이 모듈에서 수행하지 않는다. */

import type { TrackId } from "../../../../core/score/types";
import type { GameScoringSampleResult } from "../../game_types";
import type { PracticeGraphTimeline } from "../practice_graph_types";
import type {
  PracticeGraphRecorder,
  PracticeGraphRecordChunk,
  PracticeGraphRecordConditions,
  PracticeGraphRecordView,
  PracticeGraphRecordStats,
} from "../practice_graph_record_types";
import { hasPracticeGraphRestBetween, isPracticeGraphSounding } from "./practice_graph_timeline";

export const PRACTICE_GRAPH_RECORD_BYTES = 37;
const DEFAULT_CHUNK_CAPACITY = 1024;
const PITCH_GRADE = {
  Perfect: 1,
  Ok: 2,
  Bad: 3,
  Miss: 4,
} as const;
const TIMING_GRADE = {
  none: 1,
  early: 2,
  late: 3,
  bad: 4,
  miss: 5,
} as const;

/** 대상 문자열을 관측마다 저장하지 않고 ID·타이밍 소비 여부만 공유한다. */
type TargetEntry = {
  id: number;
  timingSeen: boolean;
};

/**
 * 한 청크의 숫자 열을 할당한다. 실제 유효 길이는 수집기가 별도로 관리한다.
 * - 인수 : capacity : 슬롯 수
 * - 반환값 : 수정 가능한 내부 배열
 */
function createChunk(capacity: number) {
  return {
    atMs: new Float64Array(capacity),
    pitchErrorCent: new Float64Array(capacity),
    timingErrorMs: new Float64Array(capacity),
    pitchTargetId: new Uint32Array(capacity),
    timingTargetId: new Uint32Array(capacity),
    pitchState: new Uint8Array(capacity),
    timingState: new Uint8Array(capacity),
    pitchGrade: new Uint8Array(capacity),
    timingGrade: new Uint8Array(capacity),
    boundaryFlags: new Uint8Array(capacity),
  };
}

/**
 * 연습 한 번의 공통 기록 작성기를 만든다. 제품 연결은 종료 계산 도입 단계에서 수행한다.
 * - 인수 : sourceTimeline : 세션 동안 변경하지 않는 발음/쉼 타임라인
 * - 인수 : sourceConditions : 시작 당시 판정 모드와 두 보정값
 * - 인수 : chunkCapacity : 청크 내부 용량, 표본 상한이 아님
 * - 반환값 : observe/seal/dispose 권한을 가진 세션용 작성기
 */
export function createPracticeGraphRecorder(
  sourceTimeline: PracticeGraphTimeline,
  sourceConditions: PracticeGraphRecordConditions,
  chunkCapacity = DEFAULT_CHUNK_CAPACITY,
): PracticeGraphRecorder {
  if (
    !Number.isSafeInteger(chunkCapacity) ||
    chunkCapacity <= 0 ||
    chunkCapacity > 0xffffffff
  ) {
    throw new RangeError("Invalid chunk capacity.");
  }

  const range = Object.freeze({
    startMs: sourceTimeline.range.startMs,
    endMs: sourceTimeline.range.endMs,
  });

  if (
    !Number.isFinite(range.startMs) ||
    !Number.isFinite(range.endMs) ||
    range.startMs < 0 ||
    range.endMs <= range.startMs
  ) {
    throw new RangeError("Invalid graph range.");
  }

  if (
    !["easy", "standard", "pro"].includes(sourceConditions.mode) ||
    [sourceConditions.inputSyncMs, sourceConditions.displaySyncMs].some(
      (value) => !Number.isInteger(value) || Math.abs(value) > 500
    )
  ) {
    throw new RangeError("Invalid graph conditions.");
  }

  const conditions = Object.freeze({
    mode: sourceConditions.mode,
    inputSyncMs: sourceConditions.inputSyncMs,
    displaySyncMs: sourceConditions.displaySyncMs,
  });
  let timeline: PracticeGraphTimeline | null = sourceTimeline;
  let chunks: ReturnType<typeof createChunk>[] = [];
  const targets = new Map<TrackId, Map<string, TargetEntry>>();
  let targetCount = 0;
  let length = 0;
  let pitchCount = 0;
  let timingCount = 0;
  let previousMs: number | null = null;
  let state: PracticeGraphRecordStats["state"] = "collecting";

  /**
   * 대상 ID를 한 번만 발급한다.
   * - 인수 : track : 트랙.
   * - 인수 : event : 대상 ID.
   * - 반환값 : ID/중복 상태.
   */
  function target(track: TrackId, event: string): TargetEntry {
    let trackTargets = targets.get(track);

    if (!trackTargets) {
      trackTargets = new Map();
      targets.set(track, trackTargets);
    }

    let entry = trackTargets.get(event);

    if (!entry) {
      if (targetCount >= 0xffffffff) {
        throw new RangeError("Graph target ID overflow.");
      }

      entry = {
        id: ++targetCount,
        timingSeen: false,
      };
      trackTargets.set(event, entry);
    }

    return entry;
  }

  /**
   * 관측을 한 번 정리하여 숫자만 기록한다. 기존 input의 상태 우선순위를 유지한다.
   * - 인수 : seconds : Input Sync 적용 후 원곡 초
   * - 인수 : sample : 판정 또는 입력 무효
   * - 반환값 : 범위/중복 검사 후 실제로 추가했는지 여부
   */
  function observe(seconds: number, sample: GameScoringSampleResult | null): boolean {
    if (state !== "collecting" || timeline === null) {
      throw new Error("Graph record is not collecting.");
    }

    const atMs = seconds * 1000;

    if (!Number.isFinite(atMs)) {
      throw new RangeError("Invalid practice observation time.");
    }

    if (atMs < range.startMs || atMs >= range.endMs) {
      return false;
    }

    if (previousMs !== null && atMs < previousMs) {
      throw new RangeError("Practice observations must be chronological.");
    }

    if (atMs === previousMs) {
      return false;
    }

    const sounding = isPracticeGraphSounding(timeline, atMs);
    const pitchState = !sounding
      ? 2
      : sample === null
        ? 0
        : !sample.scoreEligible
          ? 3
          : 1;
    let timingState = conditions.mode === "easy"
      ? 6
      : !sounding
        ? 3
        : sample === null
          ? 0
          : !sample.scoreEligible
            ? 4
            : 5;
    let pitchGrade = 0;
    let timingGrade = 0;
    let pitchError = 0;
    let timingError = 0;
    let pitchTarget = 0;
    let timingTarget = 0;
    let timingEntry: TargetEntry | undefined;

    // 유효 음정만 대상과 오차를 보관한다. 원래 등급은 타이밍 강등 전 값이다.
    if (pitchState === 1 && sample !== null) {
      pitchError = sample.selectedSignedErrorCent;

      if (
        !Number.isFinite(pitchError) ||
        pitchError < -600 ||
        pitchError >= 600 ||
        Math.abs(pitchError) !== sample.selectedErrorCent
      ) {
        throw new RangeError("Invalid signed pitch error.");
      }

      pitchGrade = PITCH_GRADE[sample.rawPitchLabel];
      pitchTarget = target(sample.trackId, sample.targetEventId).id;
    }

    // 쉼 안의 인정 타이밍도 보존하며, Trem -1 대신 트랙/대상별 상태로 중복 제거한다.
    if (
      conditions.mode !== "easy" &&
      sample?.scoreEligible &&
      sample.timingOnsetId !== null &&
      sample.timingJudgedEventId !== null
    ) {
      const entry = target(sample.trackId, sample.timingJudgedEventId);

      if (!entry.timingSeen) {
        timingState = sample.timingOnsetId === -1 ? 2 : 1;
        timingGrade = TIMING_GRADE[sample.timing.kind];

        if (timingState === 1) {
          if (
            sample.matchedOffsetMs === null ||
            !Number.isFinite(sample.matchedOffsetMs) ||
            Math.abs(sample.matchedOffsetMs) > 500
          ) {
            throw new RangeError("Invalid measured timing error.");
          }

          timingError = sample.matchedOffsetMs;
        }

        timingTarget = entry.id;
        timingEntry = entry;
      }
    }

    // 전체 기록 복사 없이 마지막 청크에 추가한다. 할당 실패 전에는 length/중복 소비를 확정하지 않는다.
    const index = length % chunkCapacity;

    if (index === 0) {
      chunks.push(createChunk(chunkCapacity));
    }

    const chunk = chunks[chunks.length - 1];
    chunk.atMs[index] = atMs;
    chunk.pitchErrorCent[index] = pitchError;
    chunk.timingErrorMs[index] = timingError;
    chunk.pitchTargetId[index] = pitchTarget;
    chunk.timingTargetId[index] = timingTarget;
    chunk.pitchState[index] = pitchState;
    chunk.timingState[index] = timingState;
    chunk.pitchGrade[index] = pitchGrade;
    chunk.timingGrade[index] = timingGrade;
    chunk.boundaryFlags[index] = (hasPracticeGraphRestBetween(timeline, previousMs ?? range.startMs, atMs) ? 1 : 0) |
      (sounding ? 2 : 0) | (previousMs !== null && atMs - previousMs > 300 + 1e-7 ? 4 : 0);

    if (timingEntry) {
      timingEntry.timingSeen = true;
    }

    if (pitchState === 1) {
      pitchCount++;
    }

    if (timingState === 1) {
      timingCount++;
    }

    previousMs = atMs;
    length++;

    return true;
  }

  /**
   * 입력 전용 참조를 해제한다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function releaseInput(): void {
    timeline = null;
    targets.clear();
    targetCount = 0;
    previousMs = null;
  }

  /**
   * 쓰기를 봉인하고 읽기 뷰를 대여한다.
   * - 인수 : 없음.
   * - 반환값 : 원본 복사 없는 읽기 계약.
   */
  function seal(): PracticeGraphRecordView {
    if (state !== "collecting") {
      throw new Error("Graph record cannot be sealed again.");
    }

    state = "sealed";
    releaseInput();

    return Object.freeze({
      length,
      pitchCount,
      timingCount,
      range,
      conditions,
      /**
       * 청크를 순차 대여한다.
       * - 인수 : visit : 소비자.
       * - 반환값 : 없음.
       */

      forEachChunk(visit: (chunk: PracticeGraphRecordChunk) => void): void {
        if (state !== "sealed") {
          throw new Error("Graph record view has been disposed.");
        }

        for (let i = 0;i < chunks.length;i++) {
          visit(Object.freeze({
            ...chunks[i],
            length: Math.min(chunkCapacity, length - i * chunkCapacity),
          }));

          if (state !== "sealed") {
            throw new Error("Graph record disposed during reading.");
          }
        }
      },
    });
  }

  /**
   * 계산 없이 청크·입력 참조를 해제한다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function dispose(): void {
    state = "disposed";
    chunks = [];
    length = 0;
    pitchCount = 0;
    timingCount = 0;
    releaseInput();
  }

  /**
   * 논리 배열 사용량을 반환한다.
   * - 인수 : 없음.
   * - 반환값 : 수명·용량 통계.
   */
  function getStats(): PracticeGraphRecordStats {
    const capacity = chunks.length * chunkCapacity;

    return {
      state,
      length,
      capacity,
      usedBytes: length * PRACTICE_GRAPH_RECORD_BYTES,
      allocatedBytes: capacity * PRACTICE_GRAPH_RECORD_BYTES,
      registeredTargets: targetCount,
    };
  }

  return {
    observe,
    seal,
    dispose,
    getStats,
  };
}
