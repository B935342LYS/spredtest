/** 구조 변경 전에 저장 셀의 삭제 수와 행별 안내를 계산한다. */
import type { RowId, ScoreCell, ScoreFile } from "../core/score/types";
import { formatPitchName } from "./pitch_label";

/** 저장 셀 기준 전체 삭제 수와 행별 삭제 수. */
export type CellDeletionSummary = {
  totalCount: number;
  countByRowId: Record<RowId, number>;
};

/**
 * 주어진 셀 묶음에서 삭제 조건에 맞는 셀을 행별로 집계한다.
 * - 인수 : groups : 전역 또는 트랙의 저장 셀 배열 목록
 * - 인수 : shouldDelete : 셀 삭제 여부를 판단하는 함수
 * - 반환값 : 전체 및 행별 삭제 수. 입력은 수정하지 않는다.
 */
export function calculateCellDeletionSummary(
  groups: readonly (readonly ScoreCell[])[],
  shouldDelete: (cell: ScoreCell) => boolean,
): CellDeletionSummary {
  const countByRowId: Record<RowId, number> = Object.create(null);
  let totalCount = 0;
  // 상속 속성과 겹치는 외부 rowId도 안전하게 집계한다.
  for (const cells of groups) {
    for (const cell of cells) {
      if (!shouldDelete(cell)) continue;
      countByRowId[cell.rowId] = (countByRowId[cell.rowId] ?? 0) + 1;
      totalCount += 1;
    }
  }
  return { totalCount, countByRowId };
}

/**
 * 삭제 수를 원본 행 정보와 함께 확인창용 문자열로 만든다.
 * - 인수 : score : 변경 전 악보
 * - 인수 : summary : 삭제 셀 집계
 * - 반환값 : 행 ID·현·음정 또는 전역 종류·개수 안내
 */
export function formatCellDeletionDetails(score: ScoreFile, summary: CellDeletionSummary): string {
  const rowsById = new Map(score.layout.rowDefinitions.map((row) => [row.rowId, row]));
  return Object.entries(summary.countByRowId).map(([rowId, count]) => {
    const row = rowsById.get(rowId);
    const description = row?.type === "note"
      ? ` (${row.stringId}, ${formatPitchName(row.midi, "sharp")}, MIDI ${row.midi})`
      : row?.type === "global" ? ` (global, ${row.kind})` : "";
    return `${rowId}${description}: ${count} cell(s)`;
  }).join("\n");
}

/**
 * Trim의 기존 확인 문구에 실제 삭제 대상이 있을 때만 상세 안내를 붙인다.
 * - 인수 : score : 변경 전 악보
 * - 인수 : trimColumns : 검증을 마친 제거 열 수
 * - 반환값 : 기존 확인창에 표시할 문구
 */
export function createTrimConfirmationMessage(score: ScoreFile, trimColumns: number): string {
  const nextColumnCount = score.globalLines.columnCount - trimColumns;
  const summary = calculateCellDeletionSummary(
    [score.globalLines.cells, ...score.tracks.map((track) => track.cells)],
    (cell) => cell.col >= nextColumnCount,
  );
  const question = `Trim ${trimColumns} column(s) from the right?`;
  return summary.totalCount === 0 ? question
    : `${question}\nThis will delete ${summary.totalCount} cell(s) across all tracks and global rows.\n${formatCellDeletionDetails(score, summary)}\nContinue?`;
}
