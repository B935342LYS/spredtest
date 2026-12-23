/**
 * 게임 모드 런타임 상태와 UI 표시용 집계 타입을 정의한다.
 */

import type { TrackId } from "../../core/score/types";

export const DEFAULT_GAME_SYNC_OFFSET_MS = 90;
export const MIN_GAME_SYNC_OFFSET_MS = -500;
export const MAX_GAME_SYNC_OFFSET_MS = 500;
export const GAME_SYNC_OFFSET_STEP_MS = 10;

/**
 * Sync 설정의 UI·진입·저장 경로에 같은 상태 조건을 적용한다.
 * - 인수 : state : Practice 상태와 작업/출력 오류 상태
 * - 반환값 : 설정 진입과 두 보정값 변경을 허용하는지 여부
 */
export function canChangeGameSync(state: {
  gameMode: { kind: GameModeState["kind"] };
  busy: { kind: string };
  outputSyncError?: unknown;
}): boolean {
  return state.busy.kind === "idle" && state.outputSyncError === undefined &&
    (state.gameMode.kind === "off" || state.gameMode.kind === "ready");
}

/**
 * 입력 Sync와 독립적인 화면 보정값을 1ms 단위의 -500~+500ms로 제한한다.
 * - 인수 : value : 화면 보정 ms 값
 * - 반환값 : 유효한 화면 보정값. 비정상 입력은 기본값 0ms
 */
export function normalizeGameDisplayOffsetMs(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(500, Math.max(-500, Math.round(value)));
}

/**
 * Sync 보정값을 허용 범위와 step에 맞춘다.
 * - 인수 : value : 사용자가 조정한 ms 값
 * - 반환값 : -500ms~+500ms 범위의 1ms 단위 값
 */
export function normalizeGameSyncOffsetMs(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_GAME_SYNC_OFFSET_MS;
  }

  // 버튼의 10ms 이동 폭과 저장 정밀도를 분리해 1ms 미세 조절값을 보존한다.
  const stepped = Math.round(value);

  return Math.min(Math.max(stepped, MIN_GAME_SYNC_OFFSET_MS), MAX_GAME_SYNC_OFFSET_MS);
}

/**
 * Sync ms 값을 사용자 표시 문자열로 만든다.
 * - 인수 : value : Sync ms 값
 * - 반환값 : +90 ms 형식의 문자열
 */
export function formatGameSyncOffsetMs(value: number): string {
  const normalized = normalizeGameSyncOffsetMs(value);
  const sign = normalized >= 0 ? "+" : "";

  return `${sign}${normalized} ms`;
}

/** 게임 모드 화면에 표시할 scoring sample 집계값. */
export type GameScoreSummary = {
  accuracyPercent: number;
  timingAccuracyPercent: number;
  perfectCount: number;
  okCount: number;
  badCount: number;
  missCount: number;
  timingOnTimeCount: number;
  timingEarlyCount: number;
  timingLateCount: number;
  timingBadCount: number;
  timingMissCount: number;
  glissBonusCount: number;
  vibBonusCount: number;
  tremBonusCount: number;
  effectBonusScore: number;
  currentCombo: number;
  bestCombo: number;
  score: number;
};

/** 마이크 입력에서 추정한 단일 pitch frame. */
export type GamePitchFrame = {
  capturedAtMs: number;
  rawFrequencyHz: number | null;
  frequencyHz: number | null;
  midi: number | null;
  centOffset: number | null;
  clarity: number;
  rms: number;
  isVoiced: boolean;
  rejectReason: "invalid frequency" | "unclear pitch" | "low clarity" | "low rms" | "out of range" | null;
};

/** 게임 모드에서 현재 score time과 비교할 note 판정 대상. */
export type GameJudgeTarget = {
  eventId: string;
  trackId: TrackId;
  startSeconds: number;
  endSeconds: number;
  targetMidi: number;
  targetCentOffset: number;
  attackRequired: boolean;
  tremRelaxed?: boolean;
  rapidRepeatTrem?: boolean;
};

/** timing 판정에 사용할 입력 시작 후보. */
export type GameTimingOnsetCandidate = {
  id: number;
  scoreSeconds: number;
  midi: number;
  centOffset: number;
};

/** scoring sample에 덧붙이는 timing 판정 결과. */
export type GameTimingJudgeResult =
  | { kind: "none"; offsetMs: null }
  | { kind: "early"; offsetMs: number }
  | { kind: "late"; offsetMs: number }
  | { kind: "bad"; direction: "early" | "late"; offsetMs: number }
  | { kind: "miss"; offsetMs: number };

/** 사용자가 선택하는 Practice 명중 파동 표시 방식. */
export type GameHitEffectMode = "glow" | "simple" | "off";

/** practice mode의 판정 엄격도. */
export type PracticeJudgeMode = "easy" | "standard" | "pro";

/** scoring interval 하나에서 생성된 판정 결과. */
export type GameScoringSampleResult = {
  targetEventId: string;
  // 선택 대상의 원래 시작 시각이다. 그래프 x좌표는 관측 시각을 사용한다.
  targetStartSeconds: number;
  trackId: TrackId;
  scoreSeconds: number;
  targetMidi: number;
  targetCentOffset: number;
  pitchAccuracy: number;
  // 타이밍 강등과 Trem Perfect 완화를 적용하기 전의 순수 음정 판정이다.
  selectedErrorCent: number;
  // 선택된 대상의 pitch-class 부호 오차. 반옥타브는 -600으로 통일한다.
  selectedSignedErrorCent: number;
  matchedOffsetMs: number | null;
  rawPitchLabel: "Perfect" | "Ok" | "Bad" | "Miss";
  label: "Perfect" | "Ok" | "Bad" | "Miss";
  status: "hit" | "miss";
  scoreEligible: boolean;
  scoreBlockedReason: "attackRequired" | null;
  scoreContribution: number;
  timing: GameTimingJudgeResult;
  timingOnsetId: number | null;
  timingJudgedEventId: string | null;
};

/** practice effect bonus 판정 결과. 실패 판정은 만들지 않고 성공 시에만 생성한다. */
export type GameEffectBonusResult = {
  kind: "gliss" | "vib" | "trem";
  targetId: string;
  trackId: TrackId;
  scoreSeconds: number;
  targetMidi: number;
  targetCentOffset: number;
  bonusContribution: number;
  displayText: "Gliss!" | "Vib!" | "Trem!";
};

/** score JSON에 저장하지 않는 게임 모드 세션 상태. */
export type GameModeState =
  | { kind: "off" }
  | { kind: "preparing"; message: string }
  | { kind: "countdown"; count: number; summary: GameScoreSummary; pitchFrame: GamePitchFrame | null }
  | { kind: "ready"; summary: GameScoreSummary; pitchFrame: GamePitchFrame | null }
  | { kind: "playing"; summary: GameScoreSummary; pitchFrame: GamePitchFrame | null }
  | { kind: "paused"; summary: GameScoreSummary; pitchFrame: GamePitchFrame | null }
  | { kind: "finished"; summary: GameScoreSummary; pitchFrame: GamePitchFrame | null }
  | { kind: "error"; message: string };

/** 새 게임 모드 세션에서 사용할 빈 점수 집계를 만든다. */
export function createEmptyGameScoreSummary(): GameScoreSummary {
  return {
    accuracyPercent: 0,
    timingAccuracyPercent: 0,
    perfectCount: 0,
    okCount: 0,
    badCount: 0,
    missCount: 0,
    timingOnTimeCount: 0,
    timingEarlyCount: 0,
    timingLateCount: 0,
    timingBadCount: 0,
    timingMissCount: 0,
    glissBonusCount: 0,
    vibBonusCount: 0,
    tremBonusCount: 0,
    effectBonusScore: 0,
    currentCombo: 0,
    bestCombo: 0,
    score: 0,
  };
}

/**
 * 판정된 scoring sample이 모두 combo를 이어 갔는지 확인한다.
 * - 인수 : summary : 최종 게임 점수 집계
 * - 반환값 : 판정된 sample이 1개 이상이고 best combo가 판정 sample 수와 같으면 true
 */
export function isFullComboSummary(summary: GameScoreSummary): boolean {
  const judgedSampleCount = summary.perfectCount +
    summary.okCount +
    summary.badCount +
    summary.missCount;

  return judgedSampleCount > 0 && summary.bestCombo === judgedSampleCount;
}

/**
 * 게임 모드 panel을 표시해야 하는지 확인한다.
 * - 인수 : state : 현재 게임 모드 상태
 * - 반환값 : off가 아니면 true
 */
export function isGameModeOpen(state: GameModeState): boolean {
  return state.kind !== "off";
}

/**
 * 일반 재생과 마이크 준비가 겹치지 않도록 신규 Practice 진입을 검사한다.
 * - 인수 : state : 모드·작업·출력 오류 상태
 * - 인수 : playbackBlocked : 실제 재생 또는 비동기 시작 대기 여부
 * - 반환값 : 신규 진입 허용 여부
 */
export function canEnterPracticeMode(
  state: { gameMode: { kind: GameModeState["kind"] }; busy: { kind: string }; outputSyncError?: unknown },
  playbackBlocked: boolean,
): boolean {
  return state.gameMode.kind === "off" && state.busy.kind === "idle" &&
    state.outputSyncError === undefined && !playbackBlocked;
}

/**
 * 게임 모드가 score 구조나 시간축 조작을 막아야 하는 상태인지 확인한다.
 * - 인수 : state : 현재 게임 모드 상태
 * - 반환값 : 세션이 준비/진행/정지/완료 상태이면 true
 */
export function isGameModeLocked(state: GameModeState): boolean {
  return state.kind === "preparing" ||
    state.kind === "countdown" ||
    state.kind === "ready" ||
    state.kind === "playing" ||
    state.kind === "paused" ||
    state.kind === "finished";
}

/**
 * 게임 모드가 active track 변경을 막아야 하는 상태인지 확인한다.
 * - 인수 : state : 현재 게임 모드 상태
 * - 반환값 : practice ready/off/error 외 상태이면 true
 */
export function isGameModeTrackChangeLocked(state: GameModeState): boolean {
  return state.kind === "preparing" ||
    state.kind === "countdown" ||
    state.kind === "playing" ||
    state.kind === "paused" ||
    state.kind === "finished";
}

/**
 * 게임 모드 상태에서 표시 가능한 점수 집계를 꺼낸다.
 * - 인수 : state : 현재 게임 모드 상태
 * - 반환값 : 점수 집계가 있는 상태이면 해당 집계, 아니면 빈 집계
 */
export function getGameScoreSummary(state: GameModeState): GameScoreSummary {
  if (
    state.kind === "ready" ||
    state.kind === "countdown" ||
    state.kind === "playing" ||
    state.kind === "paused" ||
    state.kind === "finished"
  ) {
    return state.summary;
  }

  return createEmptyGameScoreSummary();
}
