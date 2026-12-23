/**
 * 게임 모드 런타임 상태를 player 영역의 practice panel에 반영한다.
 */

import type {
  AppDom,
  AppState,
} from "../app_types";
import { finalizePracticeScore } from "./practice_score";
import { rmsToSensitivityPosition } from "./game_pitch_math";
import {
  type GamePitchFrame,
  canChangeGameSync,
  canEnterPracticeMode,
  formatGameSyncOffsetMs,
  getGameScoreSummary,
  isGameModeLocked,
  isGameModeOpen,
} from "./game_types";

/**
 * 게임 모드 상태를 사용자에게 표시할 짧은 status 문자열로 만든다.
 * - 인수 : state : 현재 앱 상태
 * - 반환값 : practice panel status 문자열
 */
function formatGameStatus(state: AppState): string {
  switch (state.gameMode.kind) {
    case "off":
      return "off";
    case "preparing":
      return "preparing";
    case "countdown":
      return String(state.gameMode.count);
    case "ready":
      return "ready";
    case "playing":
      return "playing";
    case "paused":
      return "paused";
    case "finished":
      return "finished";
    case "error":
      return "error";
  }
}

/**
 * 게임 모드 panel과 practice mode 버튼을 현재 AppState에 맞춘다.
 * - 인수 : dom : 앱에서 제어하는 DOM 요소
 * - 인수 : state : 현재 앱 상태
 * - 반환값 : 없음
 */
export function syncGameModeUi(dom: AppDom, state: AppState): void {
  const summary = getGameScoreSummary(state.gameMode);
  const modeButtons = [dom.gameEasyButton, dom.gameStandardButton, dom.gameProButton];
  const isModeChangeLocked = state.busy.kind !== "idle" ||
    (
      state.gameMode.kind !== "off" &&
      state.gameMode.kind !== "ready"
    );
  const statusText = state.gameMode.kind === "preparing"
    ? state.gameMode.message
    : state.gameMode.kind === "error"
      ? state.gameMode.message
      : formatGameStatus(state);

  dom.gamePanel.dataset.state = state.gameMode.kind;
  dom.gameSyncButton.disabled = !canChangeGameSync(state);
  dom.gamePanel.dataset.judgeMode = state.practiceJudgeMode;
  dom.gameStatus.textContent = statusText;
  dom.gameStatus.title = statusText;
  // 숫자 영역을 예약하고 긴 값만 축소하여 점수 갱신이 캡슐의 줄 수를 바꾸지 않게 한다.
  setGamePanelValue(dom.gameAccuracy, formatAccuracyPercent(summary.accuracyPercent));
  setGamePanelValue(dom.gameTimingAccuracy, formatAccuracyPercent(summary.timingAccuracyPercent));
  setGamePanelValue(dom.gamePerfectCount, String(summary.perfectCount), 4);
  setGamePanelValue(dom.gameOkCount, String(summary.okCount), 4);
  setGamePanelValue(dom.gameBadCount, String(summary.badCount), 4);
  setGamePanelValue(dom.gameMissCount, String(summary.missCount), 4);
  setGamePanelValue(dom.gameGlissBonusCount, String(summary.glissBonusCount), 4);
  setGamePanelValue(dom.gameVibBonusCount, String(summary.vibBonusCount), 4);
  setGamePanelValue(dom.gameTremBonusCount, String(summary.tremBonusCount), 4);
  setGamePanelValue(dom.gameCombo, String(summary.bestCombo));
  setGamePanelValue(dom.gameScore, String(finalizePracticeScore(summary, state.practiceJudgeMode)), 10);
  dom.gameHitEffectModeInput.value = String(["off", "simple", "glow"].indexOf(state.gameHitEffectMode));
  dom.gameSensitivityInput.value = String(rmsToSensitivityPosition(state.gameMinRms));
  dom.gameHitEffectModeInput.setAttribute("aria-valuetext", state.gameHitEffectMode);
  dom.practiceSyncValue.textContent = formatGameSyncOffsetMs(state.gameSyncOffsetMs);
  dom.practiceDisplayValue.textContent = `${state.gameDisplayOffsetMs >= 0 ? "+" : ""}${state.gameDisplayOffsetMs} ms`;
  for (const button of modeButtons) {
    const buttonMode = button.dataset.judgeMode;
    const isSelected = buttonMode === state.practiceJudgeMode;

    button.disabled = isModeChangeLocked;
    button.setAttribute("aria-pressed", String(isSelected));
    button.classList.toggle("on", isSelected);
    button.classList.toggle("off", !isSelected);
  }
  syncGameDiagnostics(dom, getVisiblePitchFrame(state));
  syncPracticeModeButton(dom, state);
  dom.practiceRecordsButton.disabled = state.busy.kind !== "idle" ||
    state.gameMode.kind === "preparing" || state.gameMode.kind === "countdown" || state.gameMode.kind === "playing";
}

/**
 * 신규 진입 잠금과 기존 종료 버튼을 구분하여 표시한다.
 * - 인수 : dom : 앱 DOM
 * - 인수 : state : 현재 앱 상태
 * - 인수 : playbackBlocked : 재생 UI가 전달하는 실제 재생/준비 상태. 생략 시 마지막 표시값 유지
 * - 반환값 : 없음
 */
export function syncPracticeModeButton(
  dom: AppDom, state: AppState,
  playbackBlocked = dom.practiceModeButton.dataset.playbackBlocked === "true",
): void {
  const isOpen = isGameModeOpen(state.gameMode);
  // 이 값은 UI 갱신용이다. 진입 이벤트는 controller 상태를 직접 재검사한다.
  dom.practiceModeButton.dataset.playbackBlocked = String(playbackBlocked);
  dom.practiceModeButton.dataset.entryLocked = String(!isOpen && playbackBlocked);
  dom.practiceModeButton.disabled = isOpen
    ? state.outputSyncError !== undefined || (state.busy.kind !== "idle" && !isGameModeLocked(state.gameMode))
    : !canEnterPracticeMode(state, playbackBlocked);
  dom.practiceModeButton.textContent = isOpen ? "exit practice" : "practice mode (beta)";
  dom.practiceModeButton.setAttribute("aria-pressed", String(isOpen));
  dom.practiceModeButton.classList.toggle("on", isOpen);
  dom.practiceModeButton.classList.toggle("off", !isOpen);
}

/**
 * 패널의 전체 숫자를 예약 폭 안에 표시하고 긴 값만 글자 크기를 줄인다.
 * - 인수 : element : 값을 표시할 strong 요소
 * - 인수 : text : 축약하지 않은 표시 문자열
 * - 인수 : reservedDigits : playback.css와 공유할 기본 표시 문자 수
 * - 반환값 : 없음
 */
function setGamePanelValue(element: HTMLElement, text: string, reservedDigits = 6): void {
  element.textContent = text;
  element.title = text;
  element.style.setProperty("--game-value-digits", String(reservedDigits));
  // 고정 폭·줄 높이는 유지하고 글자만 축소한다. 작은 값으로 돌아오면 원래 크기를 복구한다.
  element.style.setProperty("--game-value-scale", String(Math.min(1, reservedDigits / Math.max(1, text.length))));
}

/**
 * 현재 game mode 상태에서 표시 가능한 pitch frame을 꺼낸다.
 * - 인수 : state : 현재 앱 상태
 * - 반환값 : pitch frame을 가진 상태이면 해당 frame, 아니면 null
 */
function getVisiblePitchFrame(state: AppState): GamePitchFrame | null {
  if (
    state.gameMode.kind === "ready" ||
    state.gameMode.kind === "countdown" ||
    state.gameMode.kind === "playing" ||
    state.gameMode.kind === "paused" ||
    state.gameMode.kind === "finished"
  ) {
    return state.gameMode.pitchFrame;
  }

  return null;
}

/**
 * practice panel의 마이크 입력 진단 값을 최신 pitch frame에 맞춰 갱신한다.
 * - 인수 : dom : 앱에서 제어하는 DOM 요소
 * - 인수 : frame : 최신 pitch frame 또는 null
 * - 반환값 : 없음
 */
function syncGameDiagnostics(dom: AppDom, frame: GamePitchFrame | null): void {
  if (frame === null) {
    dom.gameMicState.textContent = "--";
    dom.gameMicState.title = "";
    dom.gameRawFrequency.textContent = "--.-";
    dom.gameClarity.textContent = "-.--";
    dom.gameRms.textContent = "-.---";
    return;
  }

  const micState = formatMicState(frame);

  dom.gameMicState.textContent = micState;
  dom.gameMicState.title = frame.rejectReason ?? micState;
  dom.gameRawFrequency.textContent = frame.rawFrequencyHz === null
    ? "--.-"
    : frame.rawFrequencyHz.toFixed(1);
  dom.gameClarity.textContent = frame.clarity.toFixed(2);
  dom.gameRms.textContent = frame.rms.toFixed(3);
}

/**
 * pitch frame의 입력 상태를 짧은 고정 폭 label로 만든다.
 * - 인수 : frame : 최신 pitch frame
 * - 반환값 : practice panel에 표시할 짧은 mic 상태 문자열
 */
function formatMicState(frame: GamePitchFrame): string {
  if (frame.isVoiced) {
    return "voice";
  }

  switch (frame.rejectReason) {
    case "low rms":
      return "quiet";
    case "low clarity":
    case "unclear pitch":
      return "unclear";
    case "out of range":
      return "range";
    case "invalid frequency":
      return "invalid";
    case null:
      return "reject";
  }
}

/**
 * accuracy percent를 소수점 이하 1자리 표시 문자열로 만든다.
 * - 인수 : value : 0 이상 100 기준 accuracy percent
 * - 반환값 : 소수점 1자리 percent 문자열
 */
function formatAccuracyPercent(value: number): string {
  if (!Number.isFinite(value)) {
    return "0.0%";
  }

  return `${value.toFixed(1)}%`;
}
