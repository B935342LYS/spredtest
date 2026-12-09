/**
 * score canvas pointer/click event를 edit interaction과 selection 흐름에 연결한다.
 */

import type {
  AppDom,
  AppState,
  ScoreHit,
  ScoreSelection,
} from "../app_types";
import { handleScoreClick } from "./edit_controller";
import { bindHoldRangeControls } from "./hold_range_interaction";
import { isGameModeLocked } from "../game/game_types";
import {
  syncLeftStatus,
  syncPastePreviewOverlay,
  syncRangeSelectionOverlay,
} from "../app_ui_sync";
import type { AppNotePreviewRuntime } from "../playback/app_note_preview";
import { hitTestScoreCell } from "../score_hit_test";
import { xToColumn } from "../../renderer/canvas_coordinate";
import type { ScoreTextEdit } from "../../core/score/score_text_edit";
import {
  composeDragRawTextForHit,
  composeSingleEditForHit,
  getSelectionForHit as getSelectionForStateHit,
} from "./edit_interaction";
import {
  addDragEditForHit,
  getScoreTextEditKey,
  shouldStartDragEdit,
  type DragEditState,
  type RepeatedClickCycleState,
} from "./edit_pointer";
import {
  copyRangeSelectionToClipboard,
  createDeleteEditsForRangeSelection,
  createPasteEditsFromClipboard,
  createScoreRangeSelection,
} from "./edit_range_selection";
import { createTouchEditGesture, reduceTouchEditGesture, type TouchGestureInput } from "./touch_edit_gesture";

const DRAG_START_DISTANCE_PX = 4;
const NOTE_ROW_HIT_SLOP_PX = 14;


/** pointer binding이 app 상태와 edit 적용 흐름에 접근하기 위한 session 입력. */
export type PointerBindingSession = {
  getState(): AppState;
  setState(nextState: AppState): void;
  render(): void;
  getNotePreviewRuntime(): AppNotePreviewRuntime;
  applyScoreTextEdits(edits: ScoreTextEdit[], options?: { label?: string; statusText?: string; uiAfter?: Pick<AppState, "rangeSelection" | "rangeClipboard" | "pastePreview"> }): void;
  beginScoreEditHistoryTransaction(label: string): void;
  endScoreEditHistoryTransaction(): void;
  cancelScoreEditHistoryTransaction(): void;
  beginTouchEditTransaction(): symbol | null;
  finishTouchEditTransaction(owner: symbol): void;
  rollbackTouchEditTransaction(owner: symbol): "restored" | "stale" | "failed";
  resetNotePreviewForCurrentDom(): void;
};

/** pointer binding이 edit panel 등 외부 입력 변경에 제공하는 control 객체. */
export type PointerBindingControl = {
  resetRepeatedClickCycle(): void;
  cancelTouchInteraction(): boolean;
};

/**
 * score canvas pointer/click/contextmenu event를 app edit 흐름에 연결한다.
 * - 인수 : dom : 앱에서 제어하는 DOM 요소
 * - 인수 : session : app 상태, renderer, note preview, edit 적용 callback 묶음
 * - 반환값 : 외부 입력 변경에서 사용할 pointer 상태 reset control
 */
export function bindScorePointerControls(
  dom: AppDom,
  session: PointerBindingSession,
): PointerBindingControl {
  const holdRange = bindHoldRangeControls(dom, session);
  let repeatedClickCycle: RepeatedClickCycleState | null = null;
  let dragEdit: DragEditState | null = null;
  let rangeDrag: {
    pointerId: number;
    anchorHit: ScoreHit;
  } | null = null;
  let suppressNextClick = false;
  let lastPreviewHitKey: string | null = null;
  let lastPointerColumn: number | null = null;
  let dragEditRafId: number | null = null;
  let isDragHistoryTransactionOpen = false;
  const pendingDragEdits = new Map<string, ScoreTextEdit>();
  let touchGesture = createTouchEditGesture();
  let touchOwner: symbol | null = null;
  let nativePointerId: number | null = null;

  const resetRepeatedClickCycle = (): void => {
    repeatedClickCycle = null;
  };

  const beginDragHistoryTransaction = (): void => {
    if (touchOwner !== null) return;
    if (isDragHistoryTransactionOpen) {
      return;
    }

    isDragHistoryTransactionOpen = true;
    session.beginScoreEditHistoryTransaction("Drag edit");
  };

  const endDragHistoryTransaction = (): void => {
    if (!isDragHistoryTransactionOpen) {
      return;
    }

    isDragHistoryTransactionOpen = false;
    session.endScoreEditHistoryTransaction();
  };

  const getSelectionForHit = (hit: ScoreHit): ScoreSelection => ({
    ...getSelectionForStateHit(session.getState(), hit),
  });

  const expandEditForActiveTracks = (edit: ScoreTextEdit): ScoreTextEdit[] => {
    if (edit.selection.rowKind !== "note") {
      return [edit];
    }

    return session.getState().activeTrackIds.map((trackId) => ({
      selection: {
        ...edit.selection,
        trackId,
      },
      rawText: edit.rawText,
    }));
  };

  const expandEditsForActiveTracks = (edits: ScoreTextEdit[]): ScoreTextEdit[] =>
    edits.flatMap(expandEditForActiveTracks);

  /**
   * requestAnimationFrame까지 모인 drag edit batch를 실제 score edit으로 적용한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  const flushPendingDragEdits = (): void => {
    if (dragEditRafId !== null) {
      cancelAnimationFrame(dragEditRafId);
      dragEditRafId = null;
    }

    if (pendingDragEdits.size === 0) {
      return;
    }

    const edits = Array.from(pendingDragEdits.values());

    pendingDragEdits.clear();
    session.applyScoreTextEdits(edits);
  };

  /**
   * drag edit을 frame 단위로 모아 과도한 rebuild/render 반복을 줄인다.
   * - 인수 : edits : 이번 pointermove에서 새로 생긴 edit 목록
   * - 반환값 : 없음
   */
  const queueDragEdits = (edits: ScoreTextEdit[]): void => {
    if (edits.length === 0) {
      return;
    }

    for (const edit of edits) {
      pendingDragEdits.set(getScoreTextEditKey(edit), edit);
    }

    if (dragEditRafId !== null) {
      return;
    }

    dragEditRafId = requestAnimationFrame(() => {
      dragEditRafId = null;
      flushPendingDragEdits();
    });
  };

  const getPointerEditHit = (event: MouseEvent): ScoreHit | null => {
    const state = session.getState();

    if (state.layout === null) {
      return null;
    }

    return hitTestScoreCell(event, dom.scoreStage, state.layout, {
      nearestNoteSlopPx: NOTE_ROW_HIT_SLOP_PX,
    });
  };

  const getPointerColumn = (event: MouseEvent, state = session.getState()): number | null => {
    if (state.layout === null) {
      return null;
    }

    const rect = dom.scoreStage.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const col = Math.floor(xToColumn(x, state.layout));

    if (x < 0 || x >= state.layout.scoreContentWidth || col < 0 || col >= state.layout.columnCount) {
      return null;
    }

    return col;
  };

  const clearPastePreview = (): void => {
    const state = session.getState();

    if (state.pastePreview.anchorCol === null) {
      return;
    }

    const nextState = {
      ...state,
      pastePreview: {
        anchorCol: null,
      },
    };

    session.setState(nextState);
    syncPastePreviewOverlay(dom, nextState);
  };

  const clearPasteState = (): void => {
    const state = session.getState();

    if (state.rangeClipboard === null && state.pastePreview.anchorCol === null) {
      return;
    }

    const nextState = {
      ...state,
      rangeClipboard: null,
      pastePreview: {
        anchorCol: null,
      },
    };

    session.setState(nextState);
    syncPastePreviewOverlay(dom, nextState);
  };

  const updatePastePreviewForPointer = (event: MouseEvent): void => {
    const state = session.getState();
    const col = getPointerColumn(event, state);

    lastPointerColumn = col;

    if (
      state.mode.kind !== "edit" ||
      state.busy.kind !== "idle" ||
      state.rangeClipboard === null
    ) {
      if (state.pastePreview.anchorCol !== null) {
        clearPastePreview();
      }
      return;
    }

    if (col === state.pastePreview.anchorCol) {
      return;
    }

    const nextState = {
      ...state,
      pastePreview: {
        anchorCol: col,
      },
    };

    session.setState(nextState);
    syncPastePreviewOverlay(dom, nextState);
  };

  const resetNotePreviewHit = (): void => {
    lastPreviewHitKey = null;
  };

  const playNotePreviewForHit = (hit: ScoreHit | null): void => {
    if (hit === null || hit.rowKind !== "note") {
      return;
    }

    const row = session.getState().document.indexes.rowById.get(hit.rowId);

    if (row?.type !== "note") {
      return;
    }

    const previewHitKey = hit.rowId;

    if (previewHitKey === lastPreviewHitKey) {
      return;
    }

    lastPreviewHitKey = previewHitKey;
    session.getNotePreviewRuntime().previewMidi(row.midi);
  };

  const setStatusMessage = (level: AppState["statusMessage"]["level"], text: string): void => {
    session.setState({
      ...session.getState(),
      statusMessage: {
        level,
        text,
      },
    });
    syncLeftStatus(dom, session.getState());
  };

  const updateRangeSelection = (anchorHit: ScoreHit, currentHit: ScoreHit): void => {
    const state = session.getState();

    if (state.layout === null) {
      return;
    }

    const rangeSelection = createScoreRangeSelection(
      state.layout,
      state.activeTrackIds,
      anchorHit,
      currentHit,
    );

    if (rangeSelection === null) {
      return;
    }

    const nextState: AppState = {
      ...state,
      rangeSelection,
      pastePreview: {
        anchorCol: null,
      },
      statusMessage: {
        level: "info",
        text: `Selected ${rangeSelection.rowIds.length} row(s), ${rangeSelection.endColExclusive - rangeSelection.startCol} col(s).`,
      },
    };

    session.setState(nextState);
    syncLeftStatus(dom, nextState);
    syncRangeSelectionOverlay(dom, nextState);
    syncPastePreviewOverlay(dom, nextState);
  };

  const deleteRangeSelection = (): void => {
    const state = session.getState();

    if (state.mode.kind !== "edit" || state.rangeSelection === null) {
      return;
    }

    const result = createDeleteEditsForRangeSelection(
      state.document.score,
      state.rangeSelection,
    );

    if (result.edits.length === 0) {
      const protectedText = result.protectedGlobalStartCellCount > 0
        ? ` Protected ${result.protectedGlobalStartCellCount} required start cell(s).`
        : "";

      setStatusMessage("warning", `No selected cells to delete.${protectedText}`);
      return;
    }

    session.applyScoreTextEdits(result.edits, {
      label: `Delete ${result.edits.length} cells`,
      uiAfter: { rangeSelection: null, rangeClipboard: null, pastePreview: { anchorCol: null } },
    });
  };

  const copyRangeSelection = (): void => {
    const state = session.getState();

    if (state.rangeSelection === null) {
      return;
    }

    const rangeClipboard = copyRangeSelectionToClipboard(
      state.document.score,
      state.rangeSelection,
    );
    const anchorCol = lastPointerColumn ?? state.rangeSelection.startCol;

    session.setState({
      ...state,
      rangeSelection: null,
      rangeClipboard,
      pastePreview: {
        anchorCol,
      },
      statusMessage: {
        level: "info",
        text: `Copied ${rangeClipboard.cells.length} cell(s). Move mouse and press Ctrl+V to paste.`,
      },
    });
    syncLeftStatus(dom, session.getState());
    syncRangeSelectionOverlay(dom, session.getState());
    syncPastePreviewOverlay(dom, session.getState());
  };

  const cutRangeSelection = (): void => {
    const state = session.getState();

    if (state.mode.kind !== "edit" || state.rangeSelection === null) {
      return;
    }

    const rangeClipboard = copyRangeSelectionToClipboard(
      state.document.score,
      state.rangeSelection,
    );
    const result = createDeleteEditsForRangeSelection(
      state.document.score,
      state.rangeSelection,
    );

    if (rangeClipboard.cells.length === 0 || result.edits.length === 0) {
      const protectedText = result.protectedGlobalStartCellCount > 0
        ? ` Protected ${result.protectedGlobalStartCellCount} required start cell(s).`
        : "";

      setStatusMessage("warning", `No selected cells to cut.${protectedText}`);
      return;
    }

    const anchorCol = lastPointerColumn ?? state.rangeSelection.startCol;

    session.applyScoreTextEdits(result.edits, {
      label: `Cut ${result.edits.length} cells`,
      uiAfter: { rangeSelection: null, rangeClipboard, pastePreview: { anchorCol } },
      statusText: `Cut ${rangeClipboard.cells.length} cell(s). Move mouse and press Ctrl+V to paste.`,
    });
  };

  const pasteRangeClipboard = (): void => {
    const state = session.getState();

    if (state.mode.kind !== "edit" || state.layout === null || state.rangeClipboard === null) {
      return;
    }

    const anchorCol = state.pastePreview.anchorCol ??
      state.rangeSelection?.startCol ??
      state.selection?.col ??
      null;

    if (anchorCol === null) {
      setStatusMessage("warning", "Paste needs a score column.");
      return;
    }

    const result = createPasteEditsFromClipboard(
      state.document.score,
      state.layout,
      state.rangeClipboard,
      anchorCol,
    );

    if (result.edits.length === 0) {
      setStatusMessage("warning", "Nothing to paste at this location.");
      return;
    }

    session.applyScoreTextEdits(result.edits, {
      label: `Paste ${result.edits.length} cells`,
      uiAfter: { rangeSelection: null, rangeClipboard: null, pastePreview: { anchorCol: null } },
    });
  };

  const applyLoopPickForHit = (state: AppState, hit: ScoreHit): boolean => {
    if (state.mode.kind !== "view" || state.loop.pickMode === null || !state.loop.enabled) {
      return false;
    }

    const pickedStartTick = state.loop.pickMode === "start"
      ? hit.col
      : state.loop.startTick;
    const pickedEndTick = state.loop.pickMode === "end"
      ? hit.col + 1
      : state.loop.endTick;
    const normalizedLoop = normalizeLoopRange(
      pickedStartTick,
      pickedEndTick,
      state.renderInput.columnCount,
    );

    session.setState({
      ...state,
      loop: {
        ...state.loop,
        ...normalizedLoop,
        pickMode: null,
      },
      statusMessage: {
        level: "info",
        text: `${state.gameMode.kind === "ready" ? "Range" : "Loop"} ${state.loop.pickMode} set: ${
          formatLoopRangeStatus(normalizedLoop, state.renderInput.columnCount)
        }`,
      },
    });
    syncLeftStatus(dom, session.getState());
    session.render();
    return true;
  };

  const applySinglePointerEdit = (
    hit: ScoreHit,
    options: {
      useClickCycle: boolean;
      forceDelete: boolean;
    },
  ): void => {
    const currentState = session.getState();

    if (
      currentState.rangeSelection !== null ||
      currentState.rangeClipboard !== null ||
      currentState.pastePreview.anchorCol !== null
    ) {
      session.setState({
        ...currentState,
        rangeSelection: null,
        rangeClipboard: null,
        pastePreview: {
          anchorCol: null,
        },
      });
      syncRangeSelectionOverlay(dom, session.getState());
      syncPastePreviewOverlay(dom, session.getState());
    }

    const result = composeSingleEditForHit(
      dom,
      session.getState(),
      hit,
      options,
      repeatedClickCycle,
    );

    repeatedClickCycle = result.repeatedClickCycle;

    if (result.kind === "blocked") {
      session.setState({
        ...session.getState(),
        statusMessage: {
          level: "warning",
          text: result.message,
        },
      });
      syncLeftStatus(dom, session.getState());
      return;
    }

    if (result.kind === "handled") {
      session.setState(result.state);
      syncLeftStatus(dom, session.getState());
      return;
    }

    session.applyScoreTextEdits(expandEditForActiveTracks(result.edit));
  };

  /**
   * 기존 도구의 단일 포인터 입력을 시작한다.
   * - 인수 : event : 소유권 판정을 마친 포인터
   * - 반환값 : 없음
   */
  const onPointerDown = (event: PointerEvent): void => {
    const state = session.getState();

    lastPointerColumn = getPointerColumn(event, state);

    if (
      state.busy.kind !== "idle" ||
      isGameModeLocked(state.gameMode) ||
      state.layout === null ||
      (event.button !== 0 && event.button !== 2)
    ) {
      return;
    }

    const hit = getPointerEditHit(event);

    if (state.mode.kind !== "edit") {
      return;
    }

    resetNotePreviewHit();

    event.preventDefault();
    // 기본 pointer 포커스 이동을 막았으므로 악보에 직접 옮겨 이전 입력 필드가 단축키를 가로막지 않게 한다.
    dom.scoreArea.focus({ preventScroll: true });
    suppressNextClick = true;

    if (event.pointerType !== "touch" && event.ctrlKey && event.button === 0) {
      if (hit !== null && (hit.rowKind === "note" || hit.rowKind === "global")) {
        rangeDrag = {
          pointerId: event.pointerId,
          anchorHit: hit,
        };
        updateRangeSelection(hit, hit);
        dom.scoreStage.setPointerCapture(event.pointerId);
        return;
      }

      setStatusMessage("warning", "Range selection needs a note or global cell.");
      return;
    }

    if (event.ctrlKey && event.button === 2) {
      setStatusMessage("warning", "Ctrl + right drag is not used for range selection.");
      return;
    }

    playNotePreviewForHit(hit);

    const button = event.button as 0 | 2;
    const dragRawText = hit === null
      ? null
      : composeDragRawTextForHit(dom, state, hit, button);
    const canStartFloatingDrag = button === 2 ||
      (
        state.mode.kind === "edit" &&
        (state.mode.tool.kind === "default" || state.mode.tool.kind === "pletExtend")
      );

    dragEdit = dragRawText?.kind === "apply" || (hit === null && canStartFloatingDrag)
      ? {
          pointerId: event.pointerId,
          button,
          startClientX: event.clientX,
          startClientY: event.clientY,
          startHit: hit,
          lockedRowKind: hit?.rowKind ?? null,
          lastHit: hit,
          canDrag: true,
          isDragging: false,
          edits: new Map(),
        }
      : null;

    if (dragRawText?.kind === "blocked") {
      // 드래그 입력을 지원하지 않는 도구는 pointerup에서 단일 클릭 처리만 수행한다.
      dragEdit = {
        pointerId: event.pointerId,
        button,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startHit: hit,
        lockedRowKind: hit?.rowKind ?? null,
        lastHit: hit,
        canDrag: false,
        isDragging: false,
        edits: new Map(),
      };
    }

    dom.scoreStage.setPointerCapture(event.pointerId);
  };

  /**
   * 소유 포인터의 이동을 기존 드래그 도구에 전달한다.
   * - 인수 : event : 편집할 이동 이벤트
   * - 반환값 : 없음
   */
  const onPointerMove = (event: PointerEvent): void => {
    if (rangeDrag !== null && rangeDrag.pointerId === event.pointerId) {
      const state = session.getState();

      if (
        state.busy.kind !== "idle" ||
        isGameModeLocked(state.gameMode) ||
        state.layout === null
      ) {
        return;
      }

      const hit = getPointerEditHit(event);

      if (hit !== null) {
        updateRangeSelection(rangeDrag.anchorHit, hit);
      }

      return;
    }

    if (dragEdit === null) {
      updatePastePreviewForPointer(event);
      return;
    }

    if (
      dragEdit.pointerId !== event.pointerId ||
      session.getState().busy.kind !== "idle" ||
      isGameModeLocked(session.getState().gameMode) ||
      session.getState().layout === null
    ) {
      return;
    }

    let startedDragThisMove = false;

    if (shouldStartDragEdit(dragEdit, event, DRAG_START_DISTANCE_PX)) {
      dragEdit.isDragging = true;
      startedDragThisMove = true;
      resetRepeatedClickCycle();
      beginDragHistoryTransaction();
      if (dragEdit.startHit !== null) {
        const startEdits = addDragEditForHit(dragEdit, dragEdit.startHit, {
          getSelectionForHit,
          composeDragRawTextForHit: (hit, button) =>
            composeDragRawTextForHit(dom, session.getState(), hit, button),
        });

      queueDragEdits(expandEditsForActiveTracks(startEdits));
      }
    }

    if (!dragEdit.isDragging) {
      return;
    }

    const hit = getPointerEditHit(event);

    if (hit === null) {
      return;
    }

    playNotePreviewForHit(hit);

    if (
      startedDragThisMove &&
      dragEdit.startHit !== null &&
      dragEdit.startHit.rowId === hit.rowId &&
      dragEdit.startHit.col === hit.col
    ) {
      return;
    }

    const edits = addDragEditForHit(dragEdit, hit, {
      getSelectionForHit,
      composeDragRawTextForHit: (targetHit, button) =>
        composeDragRawTextForHit(dom, session.getState(), targetHit, button),
    });

    queueDragEdits(expandEditsForActiveTracks(edits));
  };

  dom.scoreStage.addEventListener("pointerleave", () => {
    lastPointerColumn = null;
    clearPastePreview();
  });

  /**
   * 정상 종료한 단일 포인터의 탭 또는 드래그를 반영한다.
   * - 인수 : event : 종료 이벤트
   * - 반환값 : 없음
   */
  const onPointerUp = (event: PointerEvent): void => {
    if (rangeDrag !== null && rangeDrag.pointerId === event.pointerId) {
      rangeDrag = null;

      if (dom.scoreStage.hasPointerCapture(event.pointerId)) {
        dom.scoreStage.releasePointerCapture(event.pointerId);
      }

      return;
    }

    if (dragEdit === null || dragEdit.pointerId !== event.pointerId) {
      return;
    }

    const completedDrag = dragEdit;
    dragEdit = null;

    if (dom.scoreStage.hasPointerCapture(event.pointerId)) {
      dom.scoreStage.releasePointerCapture(event.pointerId);
    }

    if (completedDrag.isDragging) {
      flushPendingDragEdits();
      endDragHistoryTransaction();
      resetNotePreviewHit();
      return;
    }

    if (completedDrag.startHit === null) {
      resetNotePreviewHit();
      return;
    }

    applySinglePointerEdit(completedDrag.startHit, {
      useClickCycle: completedDrag.button === 0,
      forceDelete: completedDrag.button === 2,
    });
    resetNotePreviewHit();
  };

  /**
   * 마우스·펜의 기존 취소 확정 정책을 유지한다.
   * - 인수 : event : 종료된 비터치 포인터
   * - 반환값 : 없음
   */
  const onPointerCancel = (event: PointerEvent): void => {
    if (rangeDrag !== null && rangeDrag.pointerId === event.pointerId) {
      rangeDrag = null;
      return;
    }

    if (dragEdit === null || dragEdit.pointerId !== event.pointerId) {
      return;
    }

    dragEdit = null;
    flushPendingDragEdits();
    endDragHistoryTransaction();
    resetNotePreviewHit();
  };

  /**
   * 예약된 편집을 버린 뒤 현재 터치의 셀과 일시 UI를 복원한다.
   * - 인수 : 없음
   * - 반환값 : 복원 완료 또는 소유권 만료 여부. 실패 자료는 재시도를 위해 유지한다.
   */
  const rollbackTouch = (): boolean => {
    if (touchOwner === null) return true;
    if (dragEditRafId !== null) cancelAnimationFrame(dragEditRafId);
    dragEditRafId = null;
    pendingDragEdits.clear();
    dragEdit = null;
    rangeDrag = null;
    resetRepeatedClickCycle();
    resetNotePreviewHit();
    let result: "restored" | "stale" | "failed";
    try {
      session.resetNotePreviewForCurrentDom();
      result = session.rollbackTouchEditTransaction(touchOwner);
    } catch (error: unknown) {
      console.error("Touch cleanup failed", error);
      result = "failed";
    }
    if (result === "failed") {
      setStatusMessage("error", "Touch edit could not be restored. Editing and pan are blocked; retry after releasing all fingers.");
      return false;
    }
    touchOwner = null;
    return true;
  };

  /**
   * 다른 명령 전에 터치 편집을 취소하고 남은 접촉의 입력을 막는다.
   * - 인수 : 없음
   * - 반환값 : 외부 명령을 계속 실행해도 되는지
   */
  const cancelTouchInteraction = (): boolean => {
    if (touchGesture.phase === "idle" && touchOwner === null) return true;
    touchGesture = { ...touchGesture, phase: touchGesture.points.size > 0 ? "blocked" : "idle", center: null };
    suppressNextClick = true;
    return rollbackTouch();
  };

  /**
   * touch만 순수 판정기로 전달하고 기존 편집 handler와 스크롤을 선택한다.
   * - 인수 : event : 터치 포인터 이벤트
   * - 인수 : kind : 접촉 수명 종류
   * - 반환값 : 없음
   */
  const onTouch = (event: PointerEvent, kind: "down" | "move" | "up" | "cancel"): void => {
    const current = session.getState();
    if (kind === "down") {
      if (current.mode.kind !== "edit") {
        if (touchGesture.phase === "idle" && touchOwner === null) suppressNextClick = false;
        return;
      }
      if (current.busy.kind !== "idle" || isGameModeLocked(current.gameMode)) return;
      if (touchGesture.phase === "idle" && touchOwner !== null && !rollbackTouch()) return;
      // 입력 필드의 blur/change는 터치 소유를 시작하기 전에 확정한다.
      if (touchGesture.phase === "idle" && nativePointerId === null) dom.scoreArea.focus({ preventScroll: true });
      // 마우스·펜이 이미 소유한 입력은 터치가 인수하지 않는다.
      if (nativePointerId !== null && touchGesture.phase === "idle") touchGesture = { ...touchGesture, phase: "blocked" };
    } else if (!touchGesture.points.has(event.pointerId)) return;

    event.preventDefault();
    suppressNextClick = true;
    const input: TouchGestureInput = { kind, pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY };
    const result = reduceTouchEditGesture(touchGesture, input);
    touchGesture = result.state;
    if (kind === "down") dom.scoreStage.setPointerCapture(event.pointerId);
    if (result.action === "begin") {
      touchOwner = session.beginTouchEditTransaction();
      if (touchOwner === null) {
        touchGesture = { ...touchGesture, phase: "blocked" };
        return;
      }
      onPointerDown(event);
    } else if (result.action === "edit") {
      onPointerMove(event);
    } else if (result.action === "finish") {
      onPointerUp(event);
      if (touchOwner !== null) session.finishTouchEditTransaction(touchOwner);
      touchOwner = null;
    } else if (result.action === "rollback") {
      const success = rollbackTouch();
      touchGesture = reduceTouchEditGesture(touchGesture, { kind: "restored", success }).state;
    } else if (result.action === "pan") {
      dom.scoreArea.scrollLeft = Math.max(0, Math.min(dom.scoreArea.scrollWidth - dom.scoreArea.clientWidth, dom.scoreArea.scrollLeft + result.scrollX));
      dom.scoreArea.scrollTop = Math.max(0, Math.min(dom.scoreArea.scrollHeight - dom.scoreArea.clientHeight, dom.scoreArea.scrollTop + result.scrollY));
    }
    if ((kind === "up" || kind === "cancel") && dom.scoreStage.hasPointerCapture(event.pointerId)) dom.scoreStage.releasePointerCapture(event.pointerId);
  };

  dom.scoreStage.addEventListener("pointerdown", (event) => {
    // Hold 지정은 일반 드래그·우클릭 삭제를 시작하지 않고 후속 click도 소비한다.
    if (holdRange.active()) {
      suppressNextClick = true;
      event.preventDefault();
      if (event.button === 2) holdRange.cancel();
      else if (event.button === 0 && event.pointerType !== "touch") {
        holdRange.pick(getPointerEditHit(event), getPointerColumn(event));
      }
      return;
    }
    if (event.pointerType === "touch") { onTouch(event, "down"); return; }
    if (touchGesture.phase !== "idle" || touchOwner !== null || nativePointerId !== null) { suppressNextClick = true; event.preventDefault(); return; }
    const state = session.getState();
    if (state.mode.kind !== "edit") { suppressNextClick = false; return; }
    if (state.busy.kind !== "idle" || isGameModeLocked(state.gameMode) || (event.button !== 0 && event.button !== 2)) return;
    nativePointerId = event.pointerId;
    onPointerDown(event);
    if (!dom.scoreStage.hasPointerCapture(event.pointerId) && dragEdit === null && rangeDrag === null) nativePointerId = null;
  });
  dom.scoreStage.addEventListener("pointermove", (event) => {
    if (holdRange.active()) return;
    if (event.pointerType === "touch") { onTouch(event, "move"); return; }
    if (nativePointerId === event.pointerId || (nativePointerId === null && touchGesture.phase === "idle" && touchOwner === null)) onPointerMove(event);
  });
  dom.scoreStage.addEventListener("pointerup", (event) => {
    if (event.pointerType === "touch") { onTouch(event, "up"); return; }
    if (nativePointerId !== event.pointerId) return;
    nativePointerId = null;
    onPointerUp(event);
  });
  dom.scoreStage.addEventListener("pointercancel", (event) => {
    if (event.pointerType === "touch") { onTouch(event, "cancel"); return; }
    if (nativePointerId !== event.pointerId) return;
    nativePointerId = null;
    onPointerCancel(event);
  });
  dom.scoreStage.addEventListener("lostpointercapture", (event) => {
    // 정상 up에서 이미 제외한 pointerId는 중복 취소하지 않는다.
    if (touchGesture.points.has(event.pointerId)) onTouch(event, "cancel");
    else if (nativePointerId === event.pointerId) { nativePointerId = null; onPointerCancel(event); }
  });

  /**
   * blur/hidden 후 이전 포인터를 해제하여 뒤늦은 이벤트를 무시한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  const abandonTouch = (): void => {
    if (touchGesture.phase === "idle" && touchOwner === null) return;
    const pointerIds = [...touchGesture.points.keys()];
    cancelTouchInteraction();
    touchGesture = createTouchEditGesture();
    for (const pointerId of pointerIds) {
      if (dom.scoreStage.hasPointerCapture(pointerId)) dom.scoreStage.releasePointerCapture(pointerId);
    }
  };
  window.addEventListener("blur", abandonTouch);
  document.addEventListener("visibilitychange", () => { if (document.hidden) abandonTouch(); });

  /**
   * 패널·팝업·단축키가 현재 제스처와 같은 transaction에 섞이지 않게 선행 취소한다.
   * - 인수 : event : 악보 외부 조작 또는 키 명령
   * - 반환값 : 없음
   */
  const beforeExternalCommand = (event: Event): void => {
    if (event.type !== "keydown" && event.target instanceof Node && dom.scoreStage.contains(event.target)) return;
    if (!cancelTouchInteraction()) { event.preventDefault(); event.stopImmediatePropagation(); }
  };
  for (const name of ["pointerdown", "click", "input", "change", "keydown"]) {
    document.addEventListener(name, beforeExternalCommand, { capture: true });
  }

  dom.scoreStage.addEventListener("click", (event) => {
    const state = session.getState();

    // 터치의 탭은 pointerup에서 이미 처리했다. 호환 click은 다시 편집하지 않는다.
    const touchClick = (event as PointerEvent).pointerType === "touch" ||
      (event as MouseEvent & { sourceCapabilities?: { firesTouchEvents: boolean } }).sourceCapabilities?.firesTouchEvents;
    if ((touchClick && (state.mode.kind === "edit" || suppressNextClick)) || touchGesture.phase !== "idle" || touchOwner !== null) return;

    if (suppressNextClick) {
      suppressNextClick = false;
      return;
    }

    if (
      state.busy.kind !== "idle" ||
      (isGameModeLocked(state.gameMode) && !canPickLoopColumnWhileLocked(state)) ||
      state.layout === null
    ) {
      return;
    }

    const hit = hitTestScoreCell(event, dom.scoreStage, state.layout);

    if (hit === null) {
      session.setState({
        ...state,
        statusMessage: {
          level: "warning",
          text: "Score click is outside editable cells.",
        },
      });
      syncLeftStatus(dom, session.getState());
      return;
    }

    if (applyLoopPickForHit(state, hit)) {
      return;
    }

    if (state.mode.kind === "view") {
      // view mode click은 score mutation 없이 selection/status만 갱신한다.
      session.setState(handleScoreClick(state, hit));
      session.render();
      return;
    }

    if (state.rangeSelection !== null) {
      session.setState({
        ...state,
        rangeSelection: null,
        pastePreview: {
          anchorCol: null,
        },
      });
      syncRangeSelectionOverlay(dom, session.getState());
      syncPastePreviewOverlay(dom, session.getState());
    }

    applySinglePointerEdit(hit, {
      useClickCycle: true,
      forceDelete: false,
    });
  });

  dom.scoreStage.addEventListener("contextmenu", (event) => {
    const state = session.getState();

    if (state.mode.kind !== "edit" || isGameModeLocked(state.gameMode)) {
      return;
    }

    // edit mode의 score stage 우클릭은 브라우저 메뉴 대신 pointer 삭제 입력으로 해석한다.
    event.preventDefault();
  });

  document.addEventListener("keydown", (event) => {
    // 대화상자 버튼의 키 입력이 뒤쪽 악보의 선택·클립보드를 변경하지 않게 한다.
    if (event.defaultPrevented || document.querySelector("dialog[open]") !== null || isEditableKeyboardTarget(event.target)) {
      return;
    }

    const state = session.getState();

    if (event.key === "Escape" && holdRange.active()) {
      event.preventDefault();
      holdRange.cancel();
      return;
    }

    if (state.busy.kind !== "idle" || isGameModeLocked(state.gameMode)) {
      return;
    }

    if (event.key === "Delete" || event.key === "Backspace") {
      if (state.rangeSelection !== null && state.mode.kind === "edit") {
        event.preventDefault();
        deleteRangeSelection();
      }

      return;
    }

    if (event.key === "Escape") {
      if (state.rangeClipboard !== null || state.pastePreview.anchorCol !== null) {
        event.preventDefault();
        clearPasteState();
      }

      return;
    }

    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") {
      if (state.rangeSelection !== null) {
        event.preventDefault();
        copyRangeSelection();
      }

      return;
    }

    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "x") {
      if (state.rangeSelection !== null && state.mode.kind === "edit") {
        event.preventDefault();
        cutRangeSelection();
      }

      return;
    }

    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") {
      if (state.mode.kind === "edit" && state.rangeClipboard !== null) {
        event.preventDefault();
        pasteRangeClipboard();
      }
    }
  });

  return {
    resetRepeatedClickCycle,
    cancelTouchInteraction,
  };
}

/**
 * practice lock 중에도 Loop/Range Practice column pick만 예외적으로 허용할지 확인한다.
 * - 인수 : state : 현재 앱 상태
 * - 반환값 : practice ready의 view mode column pick이면 true
 */
function canPickLoopColumnWhileLocked(state: AppState): boolean {
  return state.gameMode.kind === "ready" &&
    state.mode.kind === "view" &&
    state.loop.enabled &&
    state.loop.pickMode !== null;
}

/**
 * keyboard shortcut이 텍스트 입력 DOM을 가로채면 안 되는지 확인한다.
 * - 인수 : target : keyboard event target
 * - 반환값 : 텍스트 편집 대상 여부
 */
function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  return target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable;
}

/**
 * 선택된 loop start/end tick을 score column 범위 안에서 start <= end가 되도록 정규화한다.
 * - 인수 : startTick : 선택된 시작 tick 또는 기본값
 * - 인수 : endTick : 선택된 끝 tick 또는 기본값
 * - 인수 : columnCount : 현재 score column 수
 * - 반환값 : 정규화된 loop start/end tick
 */
function normalizeLoopRange(
  startTick: number | null,
  endTick: number | null,
  columnCount: number,
): { startTick: number | null; endTick: number | null } {
  const boundedStart = Math.max(0, Math.min(columnCount, startTick ?? 0));
  const boundedEnd = Math.max(0, Math.min(columnCount, endTick ?? columnCount));
  const normalizedStart = Math.min(boundedStart, boundedEnd);
  const normalizedEnd = Math.max(boundedStart, boundedEnd);

  return {
    startTick: normalizedStart === 0 ? null : normalizedStart,
    endTick: normalizedEnd === columnCount ? null : normalizedEnd,
  };
}

/**
 * loop range 상태 메시지용 표시 문자열을 만든다.
 * - 인수 : loop : 정규화된 loop start/end tick
 * - 인수 : columnCount : 현재 score column 수
 * - 반환값 : 사용자에게 표시할 loop range 문자열
 */
function formatLoopRangeStatus(
  loop: { startTick: number | null; endTick: number | null },
  columnCount: number,
): string {
  const startLabel = loop.startTick === null ? "First" : `Col ${loop.startTick}`;
  const endLabel = loop.endTick === null ? "Last" : `Col ${Math.max(0, loop.endTick - 1)}`;

  return columnCount <= 0 ? "empty score" : `${startLabel} ~ ${endLabel}`;
}
