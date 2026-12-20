/** 연주 중 숫자만 기록하고 정상 완료에서 한 번 계산한다. */

import { createPracticeGraphRecorder } from "./data/practice_graph_record";
import { calculatePracticeGraph } from "./calculate/practice_graph_calculate";
import type { GameScoringSampleResult, PracticeJudgeMode } from "../game_types";
import type { PracticeGraphTimeline } from "./practice_graph_types";
import type { PracticeGraphDataV4 } from "./practice_graph_display_types";
import type { PracticeGraphRecordStats } from "./practice_graph_record_types";

/** 한 번의 연습에서만 사용하는 그래프 수집기. */
export type PracticeGraphSession = {
  /**
   * 관측을 기록한다.
   * - 인수 : seconds : 보정 시각.
   * - 인수 : sample : 판정/null.
   * - 반환값 : 없음.
   */

  observe(seconds: number, sample: GameScoringSampleResult | null): void;

  /**
   * 정상 완료를 확정한다.
   * - 인수 : 없음.
   * - 반환값 : 독립 버퍼의 포맷 4.
   */

  finish(): PracticeGraphDataV4;

  /**
   * 계산 없이 해제한다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */

  dispose(): void;

  /**
   * 기록 배열 사용량을 확인한다.
   * - 인수 : 없음.
   * - 반환값 : 수명·길이·용량.
   */

  getRecordStats(): PracticeGraphRecordStats;
};

/**
 * 시작 조건을 고정한 숫자 기록 세션을 만든다.
 * - 인수 : timeline : 발음 합집합과 연습 범위
 * - 인수 : mode : 시작 당시 판정 모드
 * - 인수 : inputSyncMs : 입력 보정값
 * - 인수 : displaySyncMs : 표시 보정값
 * - 반환값 : 정상 완료와 폐기를 분리한 세션
 */
export function createPracticeGraphSession(
  timeline: PracticeGraphTimeline,
  mode: PracticeJudgeMode,
  inputSyncMs = 0,
  displaySyncMs = 0,
): PracticeGraphSession {
  const recorder = createPracticeGraphRecorder(timeline, {
    mode,
    inputSyncMs,
    displaySyncMs,
  });
  let closed = false;

  /**
   * 기록만 추가한다.
   * - 인수 : seconds : 원곡 초.
   * - 인수 : sample : 판정.
   * - 반환값 : 없음.
   */
  function observe(seconds: number, sample: GameScoringSampleResult | null): void {
    if (!closed) {
      recorder.observe(seconds, sample);
    }
  }

  /**
   * 한 번 계산하고 원본을 해제한다.
   * - 인수 : 없음.
   * - 반환값 : 최종 결과.
   */
  function finish(): PracticeGraphDataV4 {
    if (closed) {
      throw new Error("Graph session is closed.");
    }

    closed = true;

    try {
      return calculatePracticeGraph(recorder.seal());
    }
    finally {
      recorder.dispose();
    }
  }

  /**
   * 결과 계산 없이 폐기한다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function dispose(): void {
    closed = true;
    recorder.dispose();
  }

  return {
    observe,
    finish,
    dispose,
    getRecordStats: recorder.getStats,
  };
}
