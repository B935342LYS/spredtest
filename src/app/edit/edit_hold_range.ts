/** 일반 시작 음을 보존하고 지정 구간의 내용을 Hold로 덮어쓰는 편집 계산이다. */
import type { RuntimeDocument, TrackId } from "../../core/score/types";
import type { ScoreTextEdit } from "../../core/score/score_text_edit";
import { parseNoteCell } from "../../core/parse/parse_note_cell";
import { buildAutoDefaultText } from "../pitch_label";
import { composeDefaultNoteRawText, validateDefaultNoteEditInput, type DefaultNoteEditInput } from "./edit_default";
import { MAX_CELL_RAW_TEXT_LENGTH } from "../../core/score/score_limits";

/** 두 지정 열을 포함하는 Hold 입력 요청. 지정 순서는 좌우 어느 쪽이든 허용한다. */
export type HoldRangeRequest = {
  trackIds: readonly TrackId[];
  rowId: string;
  startCol: number;
  endCol: number;
  token: "-" | "~";
  pitch?: Pick<DefaultNoteEditInput, "absolutePitch" | "microPitch">;
};

/** 실패 시 어느 트랙에도 편집을 적용하지 않는다. */
export type HoldRangePlan =
  | { ok: true; edits: ScoreTextEdit[] }
  | { ok: false; reason: "range" | "pitch" | "length" };

/**
 * 구간 안의 편집만 계산하며 바깥 연장을 조회하거나 삭제하지 않는다.
 * - 인수 : document : 현재 악보와 셀 인덱스
 * - 인수 : request : 활성 트랙, 행, 양 끝 열과 연장 기호
 * - 반환값 : 일괄 적용할 편집 또는 실패 사유
 */
export function planHoldRange(document: RuntimeDocument, request: HoldRangeRequest): HoldRangePlan {
  const { rowId, token } = request;
  // 클릭 순서와 무관하게 왼쪽에 머리, 오른쪽으로 연장 기호를 배치한다.
  const startCol = Math.min(request.startCol, request.endCol);
  const endCol = Math.max(request.startCol, request.endCol);
  const row = document.indexes.rowById.get(rowId);
  const trackIds = [...new Set(request.trackIds)];
  if (row?.type !== "note" || trackIds.length === 0 ||
      !Number.isInteger(startCol) || !Number.isInteger(endCol) || startCol < 0 ||
      endCol <= startCol || endCol >= document.score.globalLines.columnCount ||
      (token !== "-" && token !== "~") || trackIds.some(id => !document.indexes.trackById.has(id))) {
    return { ok: false, reason: "range" };
  }
  const edits: ScoreTextEdit[] = [];
  const headInput: DefaultNoteEditInput = {
    mode: "custom", customText: "", autoText: "", hold: "", gliss: { kind: "", id: "a" }, tremDivision: "",
    absolutePitch: request.pitch?.absolutePitch ?? "", microPitch: request.pitch?.microPitch ?? "",
  };
  // Pitch 검증과 modifier 합성은 일반 입력과 공유한다. AUTO◇는 호출부에서 첫 행 기준으로 해석한다.
  if (validateDefaultNoteEditInput(headInput) !== null) return { ok: false, reason: "pitch" };
  // 연장 셀에도 같은 Pitch를 명시하여 구간 전체의 음정·cent 설정을 일치시킨다.
  const holdRawText = composeDefaultNoteRawText({ ...headInput, hold: token });
  // 활성 트랙 전체를 검증한 뒤에만 결과를 반환하여 부분 적용을 막는다.
  for (const trackId of trackIds) {
    const cells = document.indexes.cellMapByTrackId.get(trackId);
    for (let col = startCol; col <= endCol; col += 1) {
      const rawText = cells?.get(`${rowId}|${col}`)?.rawText ?? "";
      let next = holdRawText;
      // 왼쪽 머리만 판별한다. 나머지 셀은 구문 종류와 무관하게 연장 기호로 교체한다.
      if (col === startCol) {
        const parsed = parseNoteCell({ trackId, rowId, col, rawText });
        const simpleHead = parsed.kind === "note" && parsed.hold === null &&
          Object.values(parsed.modifiers).every(value => value === null);
        headInput.customText = simpleHead && parsed.kind === "note" ? parsed.displayText
          : buildAutoDefaultText({ ...headInput, absolutePitch: headInput.absolutePitch === "0" ? "" : headInput.absolutePitch }, row.midi);
        next = composeDefaultNoteRawText(headInput);
        if (next.length > MAX_CELL_RAW_TEXT_LENGTH) return { ok: false, reason: "length" };
      }
      if (next !== rawText) edits.push({ selection: { trackId, rowId, col, rowKind: "note" }, rawText: next });
    }
  }
  return { ok: true, edits };
}
