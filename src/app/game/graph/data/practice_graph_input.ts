/**
 * Practice 판정을 그래프 관측으로 변환한다. 기존 onset 소비·점수·요약 상태는 수정하지 않는다.
 */
import type { GameScoringSampleResult, PracticeJudgeMode } from "../../game_types";
import type {
  PracticeGraphInput, PracticeGraphObservation, PracticeGraphPitch,
  PracticeGraphTimeline, PracticeGraphTiming,
} from "../practice_graph_types";
import { getPracticeGraphRestsBetween, isPracticeGraphSounding } from "./practice_graph_timeline";

const PITCH_ACCURACY = { Perfect: 1, Ok: 2 / 3, Bad: 1 / 3, Miss: 0 } as const;
const TIMING_ACCURACY = { onTime: 1, early: 2 / 3, late: 2 / 3, bad: 1 / 3, miss: 0 } as const;

/**
 * 실제 쉼과 득점 자격을 먼저 확인하고 원래 음정 등급만 전달한다.
 * - 인수 : sounding : 원래 활성 NoteEvent 발음 여부
 * - 인수 : sample : 기존 판정 결과 또는 null
 * - 반환값 : 그래프 음정 상태. 유효 Miss는 정확도 0으로 유지
 */
function readPitch(sounding: boolean, sample: GameScoringSampleResult | null): PracticeGraphPitch {
  if (!sounding) return { kind: "rest" };
  if (sample === null) return { kind: "missing", reason: "invalidInput" };
  if (!sample.scoreEligible) return { kind: "missing", reason: "attackRequired" };
  return {
    kind: "valid", targetId: sample.targetEventId, trackId: sample.trackId,
    label: sample.rawPitchLabel, accuracy: PITCH_ACCURACY[sample.rawPitchLabel], errorCent: sample.selectedErrorCent,
  };
}

/**
 * 연습 한 번에 속하는 입력 변환기를 만든다.
 * - 인수 : timeline : 연습 범위와 실제 쉼 경계
 * - 인수 : mode : 연습 시작 당시 판정 모드
 * - 반환값 : 관측 변환기. 새 연습에는 새 인스턴스 사용
 */
export function createPracticeGraphInput(
  timeline: PracticeGraphTimeline, mode: PracticeJudgeMode,
): PracticeGraphInput {
  let previousMs: number | null = null;
  let sequence = 0;
  const seenTimingTargets = new Set<string>();

  /**
   * 실제 onset과 Trem 합성 onset을 대상 hit별로 한 번만 전달한다.
   * - 인수 : atMs : 이번 관측 시각
   * - 인수 : sounding : 원래 발음 구간 여부
   * - 인수 : sample : 기존 판정 결과
   * - 반환값 : 독립적인 타이밍 상태. 쉼 안의 인정 판정도 관측 시각에 배치
   */
  function readTiming(atMs: number, sounding: boolean, sample: GameScoringSampleResult | null): PracticeGraphTiming {
    if (mode === "easy") return { kind: "disabled" };
    if (sample === null || !sample.scoreEligible) {
      if (!sounding) return { kind: "rest" };
      return { kind: "missing", reason: sample === null ? "invalidInput" : "attackRequired" };
    }
    const absent: PracticeGraphTiming = sounding ? { kind: "noOnset" } : { kind: "rest" };
    if (sample.timingOnsetId === null || sample.timingJudgedEventId === null) return absent;
    // 트랙과 내부 hit ID를 함께 사용한다. 공통 합성 onset -1은 중복 제거 키가 아니다.
    const key = JSON.stringify([sample.trackId, sample.timingJudgedEventId]);
    if (seenTimingTargets.has(key)) return absent;
    const timingMs = atMs;
    if (timingMs < timeline.range.startMs || timingMs >= timeline.range.endMs) return absent;
    seenTimingTargets.add(key);
    const grade = sample.timing.kind === "none" ? "onTime" : sample.timing.kind;
    return {
      kind: "valid", atMs: timingMs, targetId: sample.timingJudgedEventId, trackId: sample.trackId,
      grade, accuracy: TIMING_ACCURACY[grade],
      source: sample.timingOnsetId === -1 ? "trem" : "onset", offsetMs: sample.timing.offsetMs,
      matchedOffsetMs: sample.matchedOffsetMs,
    };
  }

  /**
   * 수집 시도와 실제 이벤트 경계를 결합한다. 입력 시각은 재생 중 증가해야 한다.
   * - 인수 : scoreSeconds : Input Sync 적용 후 시각
   * - 인수 : sample : 원래 채점 결과 또는 입력 무효의 null
   * - 반환값 : 프레임 참조가 없는 관측. 중복·범위 밖은 null
   */
  function observe(scoreSeconds: number, sample: GameScoringSampleResult | null): PracticeGraphObservation | null {
    const atMs = scoreSeconds * 1000;
    if (!Number.isFinite(atMs)) throw new RangeError("Invalid practice observation time.");
    if (atMs < timeline.range.startMs || atMs >= timeline.range.endMs) return null;
    if (previousMs !== null && atMs < previousMs) throw new RangeError("Practice observations must be chronological.");
    if (atMs === previousMs) return null;
    const sounding = isPracticeGraphSounding(timeline, atMs);
    const observation: PracticeGraphObservation = {
      sequence: ++sequence,
      atMs,
      restsBefore: getPracticeGraphRestsBetween(timeline, previousMs ?? timeline.range.startMs, atMs),
      collectionGapBefore: previousMs !== null && atMs - previousMs > 300 + 1e-7,
      pitch: readPitch(sounding, sample),
      timing: readTiming(atMs, sounding, sample),
    };
    previousMs = atMs;
    return observation;
  }
  return { observe };
}
