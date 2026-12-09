/** Hold 지정 상태와 작은 UI를 관리한다. 포인터 처리는 기존 binding에서 전달한다. */
import type { AppDom, AppState, ScoreHit } from "../app_types";
import type { PointerBindingSession } from "./edit_pointer_binding";
import { isGameModeLocked } from "../game/game_types";
import { planHoldRange } from "./edit_hold_range";
import { resolveAutoPitchInputs } from "../pitch_label";

/** 기존 UI 갱신과 pointer binding이 공유하는 일시적인 입력 제어기. */
export type HoldRangeControl = {
  active(): boolean;
  cancel(): void;
  pick(hit: ScoreHit | null, col: number | null): void;
  sync(state: AppState, playing?: boolean): void;
};

const controls = new WeakMap<AppDom, HoldRangeControl>();

/**
 * 기존 UI/재생 상태 갱신에서 Hold 잠금과 기준점 표시를 동기화한다.
 * - 인수 : dom : 앱 DOM
 * - 인수 : state : 현재 앱 상태
 * - 인수 : playing : 재생 UI가 전달한 재생 여부
 * - 반환값 : 없음
 */
export function syncHoldRangeControls(dom: AppDom, state: AppState, playing?: boolean): void {
  controls.get(dom)?.sync(state, playing);
}

/**
 * Long 카드 버튼과 시작 위치 표시를 기존 편집 세션에 연결한다.
 * - 인수 : dom : 앱 DOM
 * - 인수 : session : 기존 상태·일괄 편집 경계
 * - 반환값 : 포인터 binding이 사용할 Hold 제어기
 */
export function bindHoldRangeControls(dom: AppDom, session: PointerBindingSession): HoldRangeControl {
  const start = document.querySelector<HTMLButtonElement>("#hold-range-start")!;
  const marker = document.createElement("div");
  marker.className = "hold-range-anchor";
  marker.hidden = true;
  dom.scoreStage.append(marker);
  let phase: "idle" | "start" | "end" = "idle";
  let anchor: ScoreHit | null = null;
  let snapshot: AppState | null = null;
  let toolKey = "";
  let playing = false;

  /**
   * Hold 종류만 제외한 도구 상태를 비교하여 구간 지정 취소 여부를 판단한다.
   * - 인수 : state : 현재 앱 상태
   * - 반환값 : 비교할 도구 설정 문자열
   */
  function getToolKey(state: AppState): string {
    if (state.mode.kind !== "edit" || state.mode.tool.kind !== "default") return JSON.stringify(state.mode);
    // Hold와 Pitch는 확정 시 읽는다. autoText는 선택 행에서 재계산되는 파생값이다.
    return JSON.stringify({ ...state.mode, tool: { ...state.mode.tool, input: { ...state.mode.tool.input,
      hold: "", autoText: "", absolutePitch: "", microPitch: "" } } });
  }

  /**
   * 입력 안내·오류를 기존 상태줄로 보내 카드 높이를 고정한다.
   * - 인수 : text : 표시할 안내
   * - 반환값 : 없음
   */
  function announce(text: string): void {
    session.setState({ ...session.getState(), statusMessage: { level: "info", text } });
    session.render();
  }

  /**
   * 기존 편집 제한과 Hold가 지원하는 도구인지 확인한다.
   * - 인수 : state : 현재 앱 상태
   * - 반환값 : 구간 지정을 허용하면 true
   */
  function allowed(state: AppState): boolean {
    return !playing && state.busy.kind === "idle" && state.outputSyncError === undefined &&
      !isGameModeLocked(state.gameMode) && state.layout !== null && state.activeTrackIds.length > 0 &&
      state.mode.kind === "edit" && state.mode.tool.kind === "default" &&
      state.mode.tool.input.mode !== "comment" && state.mode.tool.input.mode !== "eraser" &&
      state.pastePreview.anchorCol === null;
  }

  /**
   * 대기 상태만 초기화한다. 악보·이력은 변경하지 않는다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  function cancel(): void {
    phase = "idle"; anchor = null; snapshot = null;
    sync(session.getState());
  }

  /**
   * 문맥 변경을 감지하고 버튼·기준점 표시를 갱신한다.
   * - 인수 : state : 현재 앱 상태
   * - 인수 : nextPlaying : 재생 여부 갱신값
   * - 반환값 : 없음
   */
  function sync(state: AppState, nextPlaying?: boolean): void {
    if (nextPlaying !== undefined) playing = nextPlaying;
    const can = allowed(state);
    if (phase !== "idle" && (!can || snapshot?.document !== state.document ||
        snapshot.activeTrackIds.join("|") !== state.activeTrackIds.join("|") || toolKey !== getToolKey(state))) {
      phase = "idle"; anchor = null; snapshot = null;
    }
    start.disabled = !can;
    start.setAttribute("aria-pressed", String(phase !== "idle"));
    start.dataset.phase = phase;
    start.title = phase === "idle"
      ? "Click two points to add Hold (either direction). The first point sets the row. Click again or press Esc to cancel."
      : phase === "start" ? "1/2: Select the first point. Click again or press Esc to cancel."
        : "2/2: Select another column. The row stays fixed. Click again or press Esc to cancel.";
    const anchorRowId = anchor?.rowId;
    const row = anchorRowId && state.layout?.rows.find(item => item.rowId === anchorRowId);
    marker.hidden = !row;
    if (row && anchor && state.layout) {
      marker.style.left = `${anchor.col * state.layout.columnWidth}px`;
      marker.style.top = `${row.y}px`;
      marker.style.width = `${state.layout.columnWidth}px`;
      marker.style.height = `${row.height}px`;
    }
    dom.scoreStage.classList.toggle("hold-range-picking", phase !== "idle");
  }

  /**
   * 일반 셀 편집을 대신하여 기준점을 선택하거나 완성된 구간을 적용한다.
   * - 인수 : hit : 클릭한 악보 셀, 영역 밖이면 null
   * - 인수 : col : y좌표와 독립적으로 계산한 열, 열 범위 밖이면 null
   * - 반환값 : 없음
   */
  function pick(hit: ScoreHit | null, col: number | null): void {
    const state = session.getState();
    sync(state);
    if (phase === "idle") return;
    if (phase === "start") {
      if (!hit || hit.rowKind !== "note") { announce("Select a note row."); return; }
      anchor = hit; phase = "end";
      announce("2/2: Select another column, in either direction. The row stays fixed. Esc to cancel.");
      sync(state); return;
    }
    // 두 번째 점은 열만 사용하고 첫 점의 note 행을 유지한다.
    if (!anchor || col === null || col === anchor.col) {
      announce("Select a different column within the score."); return;
    }
    const token = state.mode.kind === "edit" && state.mode.tool.kind === "default" && state.mode.tool.input.hold === "~" ? "~" : "-";
    const pitch = state.mode.kind === "edit" && state.mode.tool.kind === "default"
      ? resolveAutoPitchInputs(state, state.mode.tool.input, anchor.rowId) : undefined;
    const result = planHoldRange(state.document, { trackIds: state.activeTrackIds, rowId: anchor.rowId,
      startCol: anchor.col, endCol: col, token, pitch });
    if (!result.ok) {
      announce(result.reason === "pitch" ? "Check the Pitch settings for this row."
        : result.reason === "length" ? "The note text with Pitch exceeds the cell length limit." : "Check the selected range.");
      return;
    }
    // batch의 busy/document 변경 동안은 기준점을 비우고 완료된 문서로 다음 구간을 준비한다.
    cancel();
    if (result.edits.length) session.applyScoreTextEdits(result.edits, { label: "Hold range", statusText: "Hold range filled." });
    else announce("No cells to change.");
    const nextState = session.getState();
    if (allowed(nextState) && nextState.statusMessage.level !== "error") {
      snapshot = nextState; toolKey = getToolKey(nextState);
      anchor = null; phase = "start";
      announce(result.edits.length ? "Hold range filled. 1/2: Select the next first point. Esc to cancel."
        : "No cells to change. 1/2: Select the next first point. Esc to cancel.");
    }
  }

  start.addEventListener("click", () => {
    const state = session.getState();
    if (!allowed(state)) return;
    if (phase !== "idle") { cancel(); announce("Hold selection canceled."); return; }
    if (state.mode.kind !== "edit" || state.mode.tool.kind !== "default") return;
    // 구간 입력에서 사용하지 않는 Gliss/Trem은 DOM 선택과 실제 도구 상태를 함께 해제한다.
    for (const button of [...dom.glissKindButtons, ...dom.tremDivisionButtons]) button.setAttribute("aria-pressed", "false");
    session.setState({ ...state, rangeSelection: null, pastePreview: { anchorCol: null },
      mode: { kind: "edit", tool: { kind: "default", input: { ...state.mode.tool.input,
        gliss: { ...state.mode.tool.input.gliss, kind: "" }, tremDivision: "" } } } });
    snapshot = session.getState(); toolKey = getToolKey(snapshot);
    anchor = null; phase = "start";
    announce("1/2: Select the first point. Esc to cancel.");
  });
  /** 현재 문맥에서도 입력 대기가 유효한지 확인한다. 인수 없음. 반환값: 대기 여부. */
  function active(): boolean { sync(session.getState()); return phase !== "idle"; }
  const control = { active, cancel, pick, sync };
  controls.set(dom, control);
  sync(session.getState());
  return control;
}
