/** 단일 전역 busy 준비 작업으로 음색·공유 lease·runtime 교체를 연결한다. */
import type { AudioSourceConfig, PlaybackTimbreId } from "../../audio/audio_types";
import { createSampleBank, prepareLayoutSampleSet, type SampleBank, type SampleLease } from "../../audio/sample_bank";
import { loadPlaybackTimbre, parsePlaybackTimbre, savePlaybackTimbre } from "../../infra/audio_preferences";
import type { AppDom, AppState } from "../app_types";
import { isGameModeLocked } from "../game/game_types";

/** runtime 후보 생성/교체와 상태 동기화는 앱의 기존 함수를 사용한다. */
export type TimbreSession = {
  getState(): AppState;
  setState(state: AppState): void;
  isPlaying(): boolean;
  replace(source: AudioSourceConfig): void;
  sync(): void;
};

/** 앱 세션의 음색 선택과 준비 소유권. */
export type TimbreControl = {
  getSource(): AudioSourceConfig;
  isReady(): boolean;
  keepBusy(state: AppState): AppState;
  refreshLayout(): void;
  restore(): Promise<void>;
  dispose(): void;
};

/** Tone UI와 공유 bank를 연결한다.
 * - 인수 : dom : 기존 파형 선택 DOM
 * - 인수 : session : 상태·runtime 교체 경계
 * - 인수 : bank : 앱 세션 공유 bank (개발 검사에서 주입 가능)
 * - 반환값 : 레이아웃 갱신과 종료에 사용할 control
 */
export function bindTimbreControls(dom: AppDom, session: TimbreSession, bank: SampleBank = createSampleBank()): TimbreControl {
  let selected: PlaybackTimbreId = "sine";
  let source: AudioSourceConfig = { kind: "oscillator", waveType: "sine" };
  let lease: SampleLease | null = null;
  let pitchKey = "";
  let task: AppState["busy"] | null = null;
  let generation = 0;
  let disposed = false;
  let cachedRows: AppState["document"]["score"]["layout"]["rowDefinitions"] | null = null;
  let cachedRequired: ReturnType<typeof prepareLayoutSampleSet> | null = null;
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "timbre-retry";
  retry.textContent = "Retry piano";
  retry.hidden = true;
  dom.waveSelect.closest("label")!.after(retry);

  /** 현재 레이아웃만 읽는다. 인수 없음. 반환값 : 준비 집합. */
  function required() {
    const rows = session.getState().document.score.layout.rowDefinitions;
    if (rows !== cachedRows || cachedRequired === null) { cachedRows = rows; cachedRequired = prepareLayoutSampleSet(rows); }
    return cachedRequired;
  }
  // 성공 여부와 별개로 레이아웃 변경만 기억해 오류 표시/다시 그리기가 자동 재시도가 되지 않게 한다.
  let observedPitchKey = required().pitchKey;

  /** 요청 음색은 지역 값으로 보관하고 성공한 후보만 확정한다.
   * - 인수 : id : 요청 음색
   * - 인수 : restoring : 저장된 선택의 최초 복원 여부
   * - 인수 : save : 성공 시 선호 저장 여부
   * - 반환값 : 오류를 상태 메시지로 반영한 완료 Promise
   */
  async function prepare(id: PlaybackTimbreId, restoring = false, save = true): Promise<void> {
    if (disposed || task !== null) return;
    const token = ++generation;
    const needed = required();
    let candidate: SampleLease | null = null;
    retry.hidden = true;
    task = { kind: "loadingSamples", message: id === "piano-vsco" ? "Preparing piano samples…" : "Applying tone…" };
    session.setState({ ...session.getState(), busy: task });
    session.sync();
    try {
      if (id === "piano-vsco") {
        candidate = await bank.prepare(needed.samples, progress => {
          if (disposed || generation !== token) return;
          task = { kind: "loadingSamples", message: `Piano samples ${progress.ready}/${progress.total} · ${(progress.downloadBytes / 1_000_000).toFixed(2)} MB` };
          session.setState({ ...session.getState(), busy: task });
          session.sync();
        });
      }
      if (disposed || token !== generation) return;
      if (needed.pitchKey !== required().pitchKey) throw new Error("Layout changed during sample preparation.");
      const next: AudioSourceConfig = candidate ? { kind: "sample", samples: needed.samples, lease: candidate }
        : { kind: "oscillator", waveType: id === "piano-vsco" ? "sine" : id };
      // 재생과 preview 후보를 함께 교체한 뒤에만 이전 lease를 해제한다.
      session.replace(next);
      const previous = lease;
      lease = candidate; candidate = null;
      source = next; selected = id; pitchKey = needed.pitchKey;
      previous?.release();
      dom.waveSelect.value = selected;
      const saved = !save || savePlaybackTimbre(selected);
      session.setState({ ...session.getState(), statusMessage: { level: saved ? "info" : "warning",
        text: saved ? `Tone: ${id === "piano-vsco" ? "Piano" : id}.` : "Tone applied; browser preference could not be saved." } });
    } catch (error) {
      if (disposed || token !== generation) return;
      dom.waveSelect.value = selected;
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      session.setState({ ...session.getState(), statusMessage: { level: "error", text:
        `${timedOut ? "Piano preparation timed out after 60 seconds." : `Tone preparation failed: ${error instanceof Error ? error.message : "Unknown error"}.`} ${restoring ? "Using sine for this session. " : ""}Retry or select another tone.` } });
      retry.hidden = false;
      retry.textContent = id === "piano-vsco" ? "Retry piano" : "Retry tone";
      retry.onclick = () => {
        if (session.getState().busy.kind === "idle" && !session.isPlaying() && !isGameModeLocked(session.getState().gameMode)) void prepare(id, false, save);
      };
    } finally {
      candidate?.release();
      if (!disposed && token === generation) {
        task = null;
        session.setState({ ...session.getState(), busy: { kind: "idle" } });
        session.sync();
      }
    }
  }

  /** 사용자가 선택한 음색을 검증한다. 인수 없음. 반환값 없음. */
  function change(): void {
    const state = session.getState();
    if (state.busy.kind !== "idle" || state.outputSyncError !== undefined || session.isPlaying() || isGameModeLocked(state.gameMode)) {
      dom.waveSelect.value = selected; return;
    }
    void prepare(parsePlaybackTimbre(dom.waveSelect.value));
  }
  dom.waveSelect.addEventListener("change", change);
  return {
    getSource: () => source,
    isReady: () => !disposed && task === null && (source.kind === "oscillator" || (pitchKey === required().pitchKey && bank.hasAll(required().samples))),
    keepBusy: state => task === null ? state : { ...state, busy: task },
    refreshLayout() {
      const key = required().pitchKey;
      if (key === observedPitchKey) return;
      observedPitchKey = key;
      if (selected === "piano-vsco" && task === null && pitchKey !== key) void prepare(selected, false, false);
    },
    async restore() { const saved = loadPlaybackTimbre(); if (saved !== "sine") await prepare(saved, true, false); },
    dispose() {
      disposed = true; generation++;
      dom.waveSelect.removeEventListener("change", change); retry.remove();
      lease?.release(); bank.dispose();
    },
  };
}
