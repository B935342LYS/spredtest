/** Practice의 최종 점수 산식. 원점수 누적과 분리한다. */

import type { GameScoreSummary, PracticeJudgeMode } from "./game_types";

/** 첫 저장용 채점 기준: 모드 배율과 저장 전 Easy 타이밍·트랙 동률·조기 Attack 정합성 수정을 포함한다. */
export const PRACTICE_JUDGE_VERSION = 1;
export const MODE_MULTIPLIER: Readonly<Record<PracticeJudgeMode, number>> = {
  easy: .8,
  standard: 1,
  pro: 1.5,
};

/**
 * 보너스가 포함된 원점수에 마지막 한 번 배율과 반올림을 적용한다.
 * - 인수 : summary : 원점수 집계
 * - 인수 : mode : 연주 모드
 * - 반환값 : 정수 총점
 */
export function finalizePracticeScore(summary: GameScoreSummary, mode: PracticeJudgeMode): number {
  return Math.round(summary.score * MODE_MULTIPLIER[mode]);
}
