/** 양자화된 구간을 rawText 구간으로 직렬화한다. 긴 hold는 후보 확정 전까지 셀 배열로 펼치지 않는다. */
import type { ScoreCell } from "../../core/score/types";
import { getUtf8ByteLength, MAX_CELL_RAW_TEXT_LENGTH } from "../../core/score/score_limits";
import type { MidiQuantizedPosition, MidiQuantizedRow } from "./quantize";

/** 같은 rawText를 각 열에 저장할 반열린 구간. 각 열은 독립 셀이다. */
export type MidiCellSpan = { rowId: string; startColumn: number; endColumn: number; rawText: string };

/**
 * MIDI 음정의 canonical sharp/옥타브 이름을 만든다.
 * - 인수 : pitch : MIDI 0~127
 * - 반환값 : 표시 라벨(음수 옥타브 escape 전)
 */
export function midiPitchLabel(pitch: number): string {
  return `${["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"][pitch % 12]}${Math.floor(pitch / 12) - 1}`;
}

/**
 * 슬롯 위치를 420분할 정수로 바꿔 음 시작/끝과 정확히 비교한다.
 * - 인수 : position : 정수 열과 슬롯
 * - 반환값 : 공통 분모 420의 분자
 */
function positionUnits(position: MidiQuantizedPosition): bigint {
  return BigInt(position.column) * 420n + BigInt(position.slot) * 420n / BigInt(position.division);
}

/**
 * 한 음정 행을 일반 머리·hold 구간·잇단음 셀로 직렬화한다.
 * - 인수 : row : 검증된 숫자 계획
 * - 인수 : rowId : 선택 string의 실제 note 행 ID
 * - 반환값 : 중복 열 없이 정렬한 rawText 구간
 */
export function createMidiCellSpans(row: MidiQuantizedRow, rowId: string): MidiCellSpan[] {
  const spans: MidiCellSpan[] = [];
  const head = midiPitchLabel(row.pitch).replaceAll("-", "\\-");
  const notes = row.notes.map((note) => ({ note, start: positionUnits(note.start), end: positionUnits(note.end) }));
  // 완전히 채워진 칸만 일반 셀로 남긴다. 양끝의 부분 칸은 아래 잇단음 경로가 담당한다.
  for (const { note } of notes) {
    let start = note.start.column + (note.start.slot ? 1 : 0);
    const end = note.end.column;
    if (start >= end) continue;
    if (!note.start.slot) {
      spans.push({ rowId, startColumn: start, endColumn: start + 1, rawText: head });
      start++;
    }
    if (start < end) spans.push({ rowId, startColumn: start, endColumn: end, rawText: "-" });
  }
  let noteIndex = 0;
  for (const cell of row.divisions) {
    const slots: string[] = [];
    for (let slot = 0; slot < cell.division; slot++) {
      const position = BigInt(cell.column) * 420n + BigInt(slot) * 420n / BigInt(cell.division);
      while (noteIndex < notes.length && notes[noteIndex].end <= position) noteIndex++;
      const note = notes[noteIndex];
      slots.push(note && note.start <= position ? `${note.start === position ? head : "-"}@n(${row.pitch})` : "");
    }
    const rawText = `/${cell.division}(${slots.join("|")})`;
    if (rawText.length > MAX_CELL_RAW_TEXT_LENGTH) throw new Error("MIDI generated rawText exceeds storage limit");
    spans.push({ rowId, startColumn: cell.column, endColumn: cell.column + 1, rawText });
  }
  spans.sort((a, b) => a.startColumn - b.startColumn);
  for (let index = 1; index < spans.length; index++) {
    if (spans[index].startColumn < spans[index - 1].endColumn) throw new Error("MIDI generated overlapping cells");
  }
  return spans;
}

/**
 * 열 번호의 총 자릿수를 자릿수 경계에서만 계산한다.
 * - 인수 : start : 시작 열
 * - 인수 : end : 배타적 끝 열
 * - 반환값 : 십진 열 번호의 총 글자 수
 */
function columnDigits(start: number, end: number): number {
  let total = 0;
  for (let digits = 1, limit = 10; start < end; digits++, limit *= 10) {
    if (start >= limit) continue;
    const next = Math.min(end, limit);
    total += (next - start) * digits;
    start = next;
  }
  return total;
}

/**
 * 셀을 펼치지 않고 JSON 배열 본문의 정확한 UTF-8 크기를 계산한다.
 * - 인수 : spans : 한 트랙의 rawText 구간
 * - 반환값 : 셀 수와 대괄호를 제외한 JSON 본문 byte 수
 */
export function measureMidiCellSpans(spans: readonly MidiCellSpan[]): { cellCount: number; bytes: number } {
  let cellCount = 0, bytes = 0;
  for (const span of spans) {
    const count = span.endColumn - span.startColumn;
    const base = getUtf8ByteLength(JSON.stringify({ rowId: span.rowId, col: 0, rawText: span.rawText })) - 1;
    cellCount += count;
    bytes += base * count + columnDigits(span.startColumn, span.endColumn);
  }
  return { cellCount, bytes: bytes + Math.max(0, cellCount - 1) };
}

/**
 * 준비된 rawText를 다시 만들지 않고 실제 셀 배열로 펼친다.
 * - 인수 : spans : 한 트랙의 준비된 구간
 * - 반환값 : 별도 소유의 저장 셀 배열
 */
export function expandMidiCellSpans(spans: readonly MidiCellSpan[]): ScoreCell[] {
  const cells: ScoreCell[] = [];
  for (const span of spans) for (let col = span.startColumn; col < span.endColumn; col++) cells.push({ rowId: span.rowId, col, rawText: span.rawText });
  return cells;
}
