/**
 * practice mode 버튼과 게임 모드 skeleton 상태를 연결한다.
 */

import type {
  AppDom,
  AppState,
} from "../app_types";
import { syncLeftStatus, syncUiControls } from "../app_ui_sync";
import type { AppPlaybackRuntime } from "../playback/app_playback";
import { fitScoreHeight } from "../app_view_binding";
import { saveGameHitEffectModeToLocalStorage, saveGameSyncOffsetMsToLocalStorage } from "../../infra/game_preferences";
import { createGameSyncPreview, type GameSyncPreview } from "./game_sync_preview";
import type { GameHitEffectController } from "./game_hit_effect";
import type { PracticeRecordService } from "./records/practice_record_service";
import { syncGameModeUi } from "./game_ui";
import { saveGameMinRmsToLocalStorage } from "../../infra/game_preferences";
import { DEFAULT_GAME_MIN_RMS, sensitivityPositionToRms } from "./game_pitch_math";
import { syncGamePitchOverlay } from "./game_pitch_overlay";
import { createGamePitchInputRuntime, type GamePitchInputRuntime } from "./game_pitch_input";
import {
  DEFAULT_GAME_SYNC_OFFSET_MS,
  canChangeGameSync,
  canEnterPracticeMode,
  GAME_SYNC_OFFSET_STEP_MS,
  createEmptyGameScoreSummary,
  type PracticeJudgeMode,
  type GamePitchFrame,
} from "./game_types";

/** 게임 모드 binding이 app 상태를 읽고 갱신하기 위한 session 입력. */
export type GameBindingSession = {
  practiceRecords: PracticeRecordService;
  getState(): AppState;
  setState(nextState: AppState): void;
  render(): void;
  getPlaybackRuntime(): AppPlaybackRuntime;
  preparePracticeEntry(): void;
  gameHitEffect: GameHitEffectController;
};

/**
 * 현재 브라우저에서 마이크 권한 요청 API를 사용할 수 있는지 확인한다.
 * - 인수 : 없음
 * - 반환값 : getUserMedia 사용 가능 여부
 */
function canRequestMicrophone(): boolean {
  return navigator.mediaDevices !== undefined &&
    typeof navigator.mediaDevices.getUserMedia === "function";
}

/**
 * 마이크 stream의 모든 track을 중지한다.
 * - 인수 : stream : 중지할 MediaStream 또는 null
 * - 반환값 : 없음
 */
function stopMicrophoneStream(stream: MediaStream | null): void {
  if (stream === null) {
    return;
  }

  for (const track of stream.getTracks()) {
    track.stop();
  }
}

/**
 * practice judge mode를 사용자 표시용 이름으로 바꾼다.
 * - 인수 : mode : practice 판정 모드
 * - 반환값 : status 문구에 사용할 mode 이름
 */
function formatPracticeJudgeModeName(mode: PracticeJudgeMode): string {
  switch (mode) {
    case "easy":
      return "Easy";
    case "standard":
      return "Standard";
    case "pro":
      return "Pro";
  }
}

/**
 * 음악 pitch detection에 맞춘 마이크 입력 제약을 만든다.
 * - 인수 : 없음
 * - 반환값 : getUserMedia에 전달할 audio constraint
 */
function createMusicInputAudioConstraints(): MediaTrackConstraints {
  return {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: { ideal: 1 },
  };
}

/**
 * 게임 모드 DOM event를 app 상태에 연결한다.
 * - 인수 : dom : 앱에서 제어하는 DOM 요소
 * - 인수 : session : app 상태와 render callback 묶음
 * - 반환값 : 없음
 */
export function bindGameModeControls(
  dom: AppDom,
  session: GameBindingSession,
): void {
  let microphoneStream: MediaStream | null = null;
  let pitchInputRuntime: GamePitchInputRuntime | null = null;
  let syncPreview: GameSyncPreview | null = null;
  let syncFlashTimeoutId: number | null = null;
  let lastSyncBeatAtMs: number | null = null;
  let requestId = 0;

  /**
   * practice panel이 열린 뒤 score가 현재 화면 높이에 들어오도록 맞춘다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  const fitPracticeScoreHeight = (): void => {
    requestAnimationFrame(() => {
      fitScoreHeight(dom, session, { silent: true });
      syncLeftStatus(dom, session.getState());
      syncUiControls(dom, session.getState());
    });
  };

  const updatePitchFrame = (frame: GamePitchFrame): void => {
    const state = session.getState();

    if (
      state.gameMode.kind !== "ready" &&
      state.gameMode.kind !== "countdown" &&
      state.gameMode.kind !== "playing" &&
      state.gameMode.kind !== "paused" &&
      state.gameMode.kind !== "finished"
    ) {
      return;
    }

    session.setState({
      ...state,
      gameMode: {
        ...state.gameMode,
        pitchFrame: frame,
      },
    });
    syncGameModeUi(dom, session.getState());
    updateSyncMarker(frame);
    syncGamePitchOverlay(dom, session.getState());
  };

  const exitPracticeMode = (): void => {
    const state = session.getState();

    session.practiceRecords.leavePractice();
    requestId += 1;
    pitchInputRuntime?.dispose();
    pitchInputRuntime = null;
    stopMicrophoneStream(microphoneStream);
    microphoneStream = null;
    session.setState({
      ...state,
      gameMode: { kind: "off" },
      statusMessage: {
        level: "info",
        text: "Practice mode exited.",
      },
    });
    syncLeftStatus(dom, session.getState());
    syncUiControls(dom, session.getState());
  };

  /**
   * Sync 값을 갱신하고 practice UI에 반영한다.
   * - 인수 : nextOffsetMs : 다음 Sync ms 값
   * - 반환값 : 없음
   */
  const setSyncOffset = (nextOffsetMs: number): void => {
    const state = session.getState();
    // 설정창 밖에서 전달된 요청도 저장 전에 현재 상태로 차단한다.
    if (!canChangeGameSync(state)) return;

    session.setState({
      ...state,
      gameSyncOffsetMs: saveGameSyncOffsetMsToLocalStorage(nextOffsetMs),
    });
    syncGameModeUi(dom, session.getState());
  };

  /**
   * practice judge mode를 ready/off 상태에서만 변경한다.
   * - 인수 : nextMode : 선택할 practice 판정 모드
   * - 반환값 : 없음
   */
  const setPracticeJudgeMode = (nextMode: PracticeJudgeMode): void => {
    const state = session.getState();

    if (
      state.busy.kind !== "idle" || state.outputSyncError !== undefined ||
      (
        state.gameMode.kind !== "off" &&
        state.gameMode.kind !== "ready"
      )
    ) {
      syncGameModeUi(dom, state);
      return;
    }

    const nextState = {
      ...state,
      practiceJudgeMode: nextMode,
      statusMessage: {
        level: "info" as const,
        text: `Practice ${formatPracticeJudgeModeName(nextMode)} Mode enabled.`,
      },
    };

    session.setState(nextState);
    syncGameModeUi(dom, nextState);
    syncLeftStatus(dom, nextState);
  };

  /**
   * 테스트 노트와 beep를 함께 중지한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  const stopSyncBeepLoop = (): void => {
    syncPreview?.dispose();
    syncPreview = null;
    if (syncFlashTimeoutId !== null) window.clearTimeout(syncFlashTimeoutId);
    syncFlashTimeoutId = null;
    lastSyncBeatAtMs = null;
    dom.practiceSyncMarker.classList.remove("visible");
    dom.practiceSyncBeat.classList.remove("flash");
    dom.practiceSyncStartButton.textContent = "Start";
  };

  /**
   * 공통 Start/Stop으로 노트 미리보기와 Input Sync용 beep를 제어한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  const toggleSyncBeepLoop = (): void => {
    if (syncPreview !== null) {
      stopSyncBeepLoop();
      return;
    }
    try {
      syncPreview = createGameSyncPreview(
        dom.practiceDisplayPreview,
        () => session.getState().gameDisplayOffsetMs,
        (atMs) => {
          lastSyncBeatAtMs = atMs;
          if (syncFlashTimeoutId !== null) window.clearTimeout(syncFlashTimeoutId);
          dom.practiceSyncBeat.classList.add("flash");
          syncFlashTimeoutId = window.setTimeout(() => {
            dom.practiceSyncBeat.classList.remove("flash");
            syncFlashTimeoutId = null;
          }, 120);
        },
        () => {
          stopSyncBeepLoop();
          dom.practiceSyncStartButton.textContent = "Retry audio";
        },
      );
      dom.practiceSyncStartButton.textContent = "Stop";
    } catch {
      stopSyncBeepLoop();
      dom.practiceSyncStartButton.textContent = "Retry audio";
    }
  };

  /**
   * 최신 pitch frame을 Sync calibration meter에 표시한다.
   * - 인수 : frame : 최신 pitch frame
   * - 반환값 : 없음
   */
  const updateSyncMarker = (frame: GamePitchFrame): void => {
    if (!dom.practiceSyncDialog.open || lastSyncBeatAtMs === null || !frame.isVoiced) {
      return;
    }

    const adjustedDeltaMs = frame.capturedAtMs - lastSyncBeatAtMs - session.getState().gameSyncOffsetMs;
    const clampedDeltaMs = Math.min(Math.max(adjustedDeltaMs, -400), 400);
    const leftPercent = 50 + (clampedDeltaMs / 400) * 45;

    dom.practiceSyncMarker.style.left = `${leftPercent}%`;
    dom.practiceSyncMarker.classList.add("visible");
  };

  dom.gameRulesButton.addEventListener("click", () => {
    dom.practiceRulesDialog.showModal();
  });

  dom.gameSyncButton.addEventListener("click", () => {
    if (!canChangeGameSync(session.getState())) return;
    syncGameModeUi(dom, session.getState());
    dom.practiceSyncDialog.showModal();
  });

  dom.gameEasyButton.addEventListener("click", () => setPracticeJudgeMode("easy"));
  dom.gameStandardButton.addEventListener("click", () => setPracticeJudgeMode("standard"));
  dom.gameProButton.addEventListener("click", () => setPracticeJudgeMode("pro"));

  dom.practiceSyncCloseButton.addEventListener("click", () => {
    stopSyncBeepLoop();
    dom.practiceSyncDialog.close();
  });

  dom.practiceSyncDialog.addEventListener("close", () => {
    stopSyncBeepLoop();
  });

  dom.practiceSyncStartButton.addEventListener("click", toggleSyncBeepLoop);

  dom.practiceSyncMinusButton.addEventListener("click", () => {
    setSyncOffset(session.getState().gameSyncOffsetMs - GAME_SYNC_OFFSET_STEP_MS);
  });

  dom.practiceSyncPlusButton.addEventListener("click", () => {
    setSyncOffset(session.getState().gameSyncOffsetMs + GAME_SYNC_OFFSET_STEP_MS);
  });

  // 미세 조절도 같은 저장·UI 갱신 경로를 사용한다.
  dom.practiceSyncFineMinusButton.addEventListener("click", () => setSyncOffset(session.getState().gameSyncOffsetMs - 1));
  dom.practiceSyncFinePlusButton.addEventListener("click", () => setSyncOffset(session.getState().gameSyncOffsetMs + 1));

  dom.practiceSyncResetButton.addEventListener("click", () => {
    if (!canChangeGameSync(session.getState())) return;
    setSyncOffset(DEFAULT_GAME_SYNC_OFFSET_MS);
    dom.practiceSyncMarker.classList.remove("visible");
  });

  dom.gameHitEffectModeInput.addEventListener("input", () => {
    const mode = (["off", "simple", "glow"] as const)[Number(dom.gameHitEffectModeInput.value)] ?? "glow";
    session.setState({ ...session.getState(), gameHitEffectMode: saveGameHitEffectModeToLocalStorage(mode) });
    session.gameHitEffect.setMode(mode);
    syncGameModeUi(dom, session.getState());
  });

  /** 감도를 즉시 적용·저장한다. - 인수 : rms : 최소 RMS. - 반환값 : 없음. */
  const setMinRms = (rms: number): void => {
    session.setState({ ...session.getState(), gameMinRms: saveGameMinRmsToLocalStorage(rms) });
    syncGameModeUi(dom, session.getState());
  };
  dom.gameSensitivityInput.addEventListener("input", () => setMinRms(sensitivityPositionToRms(Number(dom.gameSensitivityInput.value))));
  dom.gameSensitivityResetButton.addEventListener("click", () => setMinRms(DEFAULT_GAME_MIN_RMS));

  dom.practiceModeButton.addEventListener("click", () => {
    const state = session.getState();

    if (state.gameMode.kind !== "off") {
      exitPracticeMode();
      return;
    }

    const currentRequestId = requestId + 1;
    const entryRuntime = session.getPlaybackRuntime();

    if (!canEnterPracticeMode(state, entryRuntime.controller.isPlaying() || entryRuntime.controller.isStarting())) {
      return;
    }

    if (!canRequestMicrophone()) {
      session.setState({
        ...state,
        gameMode: {
          kind: "error",
          message: "Microphone input is not available in this browser.",
        },
        statusMessage: {
          level: "error",
          text: "Microphone input is not available in this browser.",
        },
      });
      session.render();
      return;
    }

    const wasEditMode = state.mode.kind === "edit";

    // 일반 paused의 resume 위치를 새 Practice에 넘기지 않는다.
    session.preparePracticeEntry();
    requestId = currentRequestId;
    session.setState({
      ...state,
      mode: { kind: "view" },
      loop: {
        ...state.loop,
        enabled: false,
        pickMode: null,
      },
      rangeSelection: null,
      pastePreview: {
        anchorCol: null,
      },
      gameMode: {
        kind: "preparing",
        message: "Requesting microphone...",
      },
      statusMessage: {
        level: "info",
        text: wasEditMode
          ? "Edit mode locked for practice. Requesting microphone permission..."
          : "Requesting microphone permission...",
      },
    });
    session.render();
    fitPracticeScoreHeight();

    navigator.mediaDevices.getUserMedia({
      audio: createMusicInputAudioConstraints(),
    })
      .then((stream) => {
        if (requestId !== currentRequestId || session.getState().gameMode.kind !== "preparing") {
          stopMicrophoneStream(stream);
          return;
        }
        // 권한 응답 전에 악보/runtime이 교체되거나 재생이 시작된 요청은 폐기한다.
        if (session.getPlaybackRuntime() !== entryRuntime || entryRuntime.controller.isPlaying() ||
            entryRuntime.controller.isStarting() || session.getState().outputSyncError !== undefined) {
          stopMicrophoneStream(stream);
          exitPracticeMode();
          return;
        }

        microphoneStream = stream;
        pitchInputRuntime?.dispose();
        pitchInputRuntime = createGamePitchInputRuntime(
          stream,
          () => session.getState().layout,
          updatePitchFrame,
          () => session.getState().gameMinRms,
        );
        const currentState = session.getState();

        session.setState({
          ...currentState,
          gameMode: {
            kind: "ready",
            summary: createEmptyGameScoreSummary(),
            pitchFrame: null,
          },
          statusMessage: {
            level: "info",
            text: "Practice mode is ready.",
          },
        });
        session.render();
        fitPracticeScoreHeight();
      })
      .catch((error: unknown) => {
        if (requestId !== currentRequestId || session.getState().gameMode.kind !== "preparing") {
          return;
        }
        if (session.getPlaybackRuntime() !== entryRuntime) {
          exitPracticeMode();
          return;
        }

        const currentState = session.getState();
        const message = error instanceof Error
          ? error.message
          : "Microphone permission was not granted.";

        stopMicrophoneStream(microphoneStream);
        pitchInputRuntime?.dispose();
        pitchInputRuntime = null;
        microphoneStream = null;
        session.setState({
          ...currentState,
          gameMode: {
            kind: "error",
            message,
          },
          statusMessage: {
            level: "error",
            text: message,
          },
        });
        session.render();
      });
  });
}
