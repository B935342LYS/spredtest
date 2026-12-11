/** MIDI 숫자 계획을 새 ScoreFile 후보로 만든다. 준비/생성/검증만 담당하며 앱 적용과 승인 UI는 별도다. */
import type { ScoreFile, InstrumentData, LayoutData, RuntimeDocument, GlobalCell, GlobalKind, NoteRowDefinition } from "../../core/score/types";
import { TRACK_IDS, isTrackId, createDefaultMusicData, type TrackId } from "../../core/score/score_definition";
import { validateScoreFile } from "../../core/score/score_validate";
import { createRuntimeDocument } from "../../core/score/create_runtime_document";
import { buildParsedDocument } from "../../core/parse/build_parsed_document";
import type { ParsedScoreDocument } from "../../core/parse/types";
import { analyzeDocument } from "../../core/analyze/analyze_full";
import type { AnalysisResult, TimeFraction } from "../../core/analyze/types";
import { createTickTimeMapper } from "../../audio/tick_time_mapper";
import { getUtf8ByteLength, SCORE_JSON_WARNING_BYTES, SCORE_COLUMN_WARNING_THRESHOLD } from "../../core/score/score_limits";
import type { NormalizedMidi } from "./types";
import { quantizeMidi, type MidiQuantizationPlan, type MidiQuantizedPosition } from "./quantize";
import { compareMidiNumber } from "./timing";
import { createMidiCellSpans, measureMidiCellSpans, expandMidiCellSpans, midiPitchLabel, type MidiCellSpan } from "./score_cells";

/** 화면을 열 때 실제 적용 중인 악기/레이아웃만 복사한다. 슬롯/draft/셀/metadata는 포함하지 않는다. */
export type MidiLayoutSnapshot = { instData: InstrumentData; layout: LayoutData };
/** 입력 그룹과 목적지 트랙의 일대일 배정. */
export type MidiTrackAssignment = { trackId: TrackId; groupId: string };
/** 현재 레이아웃 유지 또는 전 음역 생성 선택. 다중 string은 명시 선택한다. */
export type MidiScoreOptions = {
  layout: { mode: "current"; snapshot: MidiLayoutSnapshot; stringId?: string } | { mode: "full" };
  assignments: readonly MidiTrackAssignment[];
  stepsPerBeat?: number;
  timestamp?: string;
};
/** 실제 note 행이 없는 음의 제외 요약. count는 hold 셀이 아닌 정규화 후 양수 음 구간 수다. */
export type MidiExcludedPitch = { groupId: string; pitch: number; count: number };
/** 셀을 펼치기 전 확인할 후보. 승인은 포함하지 않으며 설정 변경 시 새로 준비해야 한다. */
export type PreparedMidiScore = {
  skeleton: ScoreFile;
  plan: MidiQuantizationPlan;
  assignments: MidiTrackAssignment[];
  stringId: string;
  spansByTrack: Record<TrackId, MidiCellSpan[]>;
  excluded: MidiExcludedPitch[];
  noteCount: number;
  cellCount: number;
  jsonBytes: number;
  confirmations: { excludedPitches: boolean; duration: boolean; columns: boolean; bytes: boolean };
};
/** 기존 parser/analyzer 산출물을 후속 Worker/앱 적용 경계에서 재사용할 수 있는 후보. */
export type MidiScoreCandidate = {
  document: RuntimeDocument;
  parsed: ParsedScoreDocument;
  analysis: AnalysisResult;
  activeTrackIds: TrackId[];
  jsonBytes: number;
};
/** 준비/생성 실패는 부분 후보 없이 반환한다. */
export type MidiScoreResult<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } };

/**
 * 실제 적용 중인 layout/instData의 독립 snapshot을 만든다.
 * - 인수 : source : 현재 악보 또는 적용 레이아웃
 * - 반환값 : 셀/metadata와 분리된 복사본
 */
export function snapshotMidiLayout(source: MidiLayoutSnapshot): MidiLayoutSnapshot {
  return structuredClone({ instData: source.instData, layout: source.layout });
}

/**
 * 한 string·전역 4행·MIDI 128행의 전 음역 레이아웃을 만든다.
 * - 인수 : 없음
 * - 반환값 : gap 없는 고음→저음 레이아웃
 */
export function createFullMidiLayout(): MidiLayoutSnapshot {
  return {
    instData: { family: "custom", instName: "MIDI", supportsOpen: false, strings: [{ stringId: "s1", stringName: "MIDI", minMidi: 0, maxMidi: 127 }] },
    layout: { baseColumnWidthPx: 21, rowDefinitions: [
      { type: "global", rowId: "global-bpm", kind: "bpm", height: 21 },
      { type: "global", rowId: "global-bpb", kind: "beatsPerBar", height: 21 },
      { type: "global", rowId: "global-spb", kind: "stepsPerBeat", height: 21 },
      { type: "global", rowId: "global-dyn", kind: "dynamics", height: 21 },
      ...Array.from({ length: 128 }, (_, index) => ({ type: "note" as const, rowId: `s1-note-${127 - index}`, stringId: "s1", midi: 127 - index, height: 21, displayLabel: midiPitchLabel(127 - index) })),
    ] },
  };
}

/**
 * 일대일 배정과 layout을 검사하고 제외 내역·정확한 생성 크기를 계산한다.
 * - 인수 : midi : 전체 원본 정규화 결과
 * - 인수 : options : snapshot/배정/SPB/생성 시각
 * - 반환값 : 승인 UI에 전달할 준비 후보 또는 실패
 */
export function prepareMidiScore(midi: NormalizedMidi, options: MidiScoreOptions): MidiScoreResult<PreparedMidiScore> {
  const assignments = options.assignments.map((assignment) => ({ ...assignment }));
  if (!assignments.length || assignments.length > TRACK_IDS.length
    || new Set(assignments.map((a) => a.trackId)).size !== assignments.length
    || new Set(assignments.map((a) => a.groupId)).size !== assignments.length
    || assignments.some((a) => !isTrackId(a.trackId) || !midi.groups.some((g) => g.id === a.groupId && g.assignable))) {
    return failure("invalid-assignment", "선율 입력 그룹을 최대 세 트랙에 중복 없이 배정해 주세요.");
  }
  const layout = options.layout.mode === "full" ? createFullMidiLayout() : snapshotMidiLayout(options.layout.snapshot);
  const initial: Record<GlobalKind, string> = { bpm: "120", beatsPerBar: "4", stepsPerBeat: "4", dynamics: "100" };
  const skeleton: ScoreFile = { format: { formatName: "spred-sheet", version: "0.0.1" },
    musicData: createDefaultMusicData(options.timestamp ?? new Date().toISOString()), ...layout,
    globalLines: { columnCount: 1, cells: layout.layout.rowDefinitions.filter((row) => row.type === "global")
      .map((row) => ({ rowId: row.rowId, col: 0, rawText: initial[row.kind] })) },
    tracks: TRACK_IDS.map((trackId) => ({ trackId, trackName: trackId, cells: [] })) };
  // 악보의 구조 검증을 재사용한다. 잘못된 행을 음정 제외로 우회하지 않는다.
  const checked = validateScoreFile(skeleton);
  if (!checked.ok) return failure("invalid-layout", checked.error.message);
  const stringId = options.layout.mode === "current" && options.layout.stringId !== undefined ? options.layout.stringId
    : layout.instData.strings.length === 1 ? layout.instData.strings[0].stringId : undefined;
  if (!stringId || !layout.instData.strings.some((string) => string.stringId === stringId)) {
    return failure("string-required", "가져올 음을 배치할 string 하나를 선택해 주세요.");
  }
  const rowByPitch = new Map(layout.layout.rowDefinitions.filter((row): row is NoteRowDefinition => row.type === "note" && row.stringId === stringId)
    .map((row) => [row.midi, row.rowId]));
  const selected = new Set(assignments.map((a) => a.groupId));
  const excluded: MidiExcludedPitch[] = [];
  let noteCount = 0;
  // 없는 음은 양자화 전에 제외한다. 전체 원본 timing/EOT는 바꾸지 않는다.
  const groups = midi.groups.map((group) => {
    if (!selected.has(group.id)) return group;
    const counts = new Map<number, number>();
    const notes = group.notes.filter((note) => {
      if (rowByPitch.has(note.pitch)) { noteCount++; return true; }
      counts.set(note.pitch, (counts.get(note.pitch) ?? 0) + 1);
      return false;
    });
    for (const [pitch, count] of counts) excluded.push({ groupId: group.id, pitch, count });
    return { ...group, notes };
  });
  if (!noteCount) return failure("empty-result", "가져올 음이 없습니다. 배정 또는 레이아웃/string을 변경해 주세요.");
  const quantized = quantizeMidi({ ...midi, groups }, assignments.map((a) => a.groupId), options.stepsPerBeat ?? 4);
  if (!quantized.ok) return quantized;
  const plan = quantized.plan;
  skeleton.globalLines = { columnCount: plan.columnCount, cells: createGlobalCells(skeleton, plan) };
  const spansByTrack: Record<TrackId, MidiCellSpan[]> = { basic: [], optional: [], extra: [] };
  for (const assignment of assignments) {
    const group = plan.groups.find((g) => g.groupId === assignment.groupId)!;
    for (const row of group.rows) for (const span of createMidiCellSpans(row, rowByPitch.get(row.pitch)!)) spansByTrack[assignment.trackId].push(span);
  }
  let cellCount = skeleton.globalLines.cells.length;
  let jsonBytes = getUtf8ByteLength(JSON.stringify(skeleton));
  for (const spans of Object.values(spansByTrack)) {
    const size = measureMidiCellSpans(spans);
    cellCount += size.cellCount;
    jsonBytes += size.bytes;
  }
  if (!Number.isSafeInteger(cellCount) || !Number.isSafeInteger(jsonBytes)) return failure("unrepresentable-size", "생성 크기를 정확한 정수로 표현할 수 없습니다.");
  return { ok: true, value: { skeleton, plan, assignments, stringId, spansByTrack, excluded, noteCount, cellCount, jsonBytes,
    confirmations: { excludedPitches: excluded.length > 0, duration: midi.durationSeconds > 1200,
      columns: plan.columnCount > SCORE_COLUMN_WARNING_THRESHOLD, bytes: jsonBytes > SCORE_JSON_WARNING_BYTES } } };
}

/**
 * 결합 전역 상태에서 필요한 변화 셀만 만든다.
 * - 인수 : score : 검증된 레이아웃을 가진 골격
 * - 인수 : plan : 출력 전역 시간축
 * - 반환값 : 네 종류의 필수 초기값과 실제 변화 셀
 */
function createGlobalCells(score: ScoreFile, plan: MidiQuantizationPlan): GlobalCell[] {
  const cells: GlobalCell[] = [];
  for (const row of score.layout.rowDefinitions) {
    if (row.type !== "global") continue;
    if (row.kind === "stepsPerBeat" || row.kind === "dynamics") {
      cells.push({ rowId: row.rowId, col: 0, rawText: row.kind === "stepsPerBeat" ? String(plan.stepsPerBeat) : "100" });
      continue;
    }
    let previous: number | undefined;
    for (const point of plan.globals) {
      const value = row.kind === "bpm" ? point.bpm : point.beatsPerBar;
      if (value !== previous) cells.push({ rowId: row.rowId, col: point.column, rawText: String(value) });
      previous = value;
    }
  }
  return cells;
}

/**
 * 준비 후보를 펼치고 구조·구문·의미 및 원래 숫자 계획과의 일치를 검증한다.
 * - 인수 : prepared : 같은 설정으로 준비한 후보(승인 처리는 후속 세션 책임)
 * - 반환값 : 재사용 가능한 document/parsed/analysis 또는 실패
 */
export function buildMidiScoreCandidate(prepared: PreparedMidiScore): MidiScoreResult<MidiScoreCandidate> {
  const score = structuredClone(prepared.skeleton);
  for (const track of score.tracks) track.cells = expandMidiCellSpans(prepared.spansByTrack[track.trackId]);
  const checked = validateScoreFile(score);
  if (!checked.ok) return failure("invalid-candidate", checked.error.message);
  const document = createRuntimeDocument(score);
  const parsed = buildParsedDocument(document);
  for (const columns of parsed.noteCellsByTrackAndCol.values()) for (const entries of columns.values()) {
    if (entries.some((entry) => entry.parsedCell.kind === "invalid")) return failure("invalid-candidate", "생성한 음표 문자열을 해석할 수 없습니다.");
  }
  for (const entries of parsed.globalCellsByKindAndCol.values()) for (const entry of entries.values()) {
    if (entry.parsedCell.kind === "invalid") return failure("invalid-candidate", "생성한 전역값을 해석할 수 없습니다.");
  }
  const analysis = analyzeDocument({ ...document, parsed });
  if (analysis.analysisIssues.length || !matchesPlan(prepared, analysis)) return failure("invalid-candidate", "생성한 악보의 음 구간이 변환 계획과 일치하지 않습니다.");
  const duration = createTickTimeMapper(analysis.timingTimeline).getDurationSeconds();
  if (compareMidiNumber(duration, prepared.plan.durationSeconds) !== 0) return failure("invalid-candidate", "생성한 악보의 재생 시간이 변환 계획과 일치하지 않습니다.");
  // JSON 왕복은 하지 않는다. 일회 직렬화한 실제 UTF-8 크기로 사전 산술을 검증한다.
  const jsonBytes = getUtf8ByteLength(JSON.stringify(score));
  if (jsonBytes !== prepared.jsonBytes) return failure("invalid-candidate", "생성 크기가 사전 계산과 일치하지 않습니다.");
  return { ok: true, value: { document, parsed, analysis, jsonBytes, activeTrackIds: score.tracks.filter((track) => track.cells.length > 0).map((track) => track.trackId) } };
}

/**
 * 발음 수·음정·행·시각을 숫자 계획과 교차 곱으로 비교한다.
 * - 인수 : prepared : 배정과 음 구간 계획
 * - 인수 : analysis : 생성한 악보의 실제 분석
 * - 반환값 : 모든 음과 양자화 구간이 일치하는지
 */
function matchesPlan(prepared: PreparedMidiScore, analysis: AnalysisResult): boolean {
  const rowByPitch = new Map(prepared.skeleton.layout.rowDefinitions.filter((row): row is NoteRowDefinition => row.type === "note" && row.stringId === prepared.stringId).map((row) => [row.midi, row.rowId]));
  for (const track of analysis.trackResults) {
    if (track.events.some((event) => !["note", "rest", "tupletGroup"].includes(event.eventKind))) return false;
    const assignment = prepared.assignments.find((a) => a.trackId === track.trackId);
    const group = prepared.plan.groups.find((g) => g.groupId === assignment?.groupId);
    const expected = group?.rows.flatMap((row) => row.notes) ?? [];
    const actual = track.events.filter((event) => event.eventKind === "note");
    expected.sort((a, b) => a.pitch - b.pitch || a.startTick - b.startTick);
    actual.sort((a, b) => a.sound.midi - b.sound.midi || a.time.startTick.numerator / a.time.startTick.denominator - b.time.startTick.numerator / b.time.startTick.denominator);
    if (actual.length !== expected.length) return false;
    for (let index = 0; index < actual.length; index++) {
      if (actual[index].sound.midi !== expected[index].pitch || actual[index].display.rowId !== rowByPitch.get(expected[index].pitch)
        || !samePosition(actual[index].time.startTick, expected[index].start)
        || !samePosition(actual[index].time.endTick, expected[index].end)) return false;
    }
  }
  return true;
}

/**
 * analyzer의 분수 시각과 계획 위치가 정확히 같은지 비교한다.
 * - 인수 : actual : analyzer 시간
 * - 인수 : expected : 숫자 계획 위치
 * - 반환값 : 정확한 일치 여부
 */
function samePosition(actual: TimeFraction, expected: MidiQuantizedPosition): boolean {
  return BigInt(actual.numerator) * BigInt(expected.division) ===
    (BigInt(expected.column) * BigInt(expected.division) + BigInt(expected.slot)) * BigInt(actual.denominator);
}

/**
 * 부분 후보를 포함하지 않는 공통 실패 결과를 만든다.
 * - 인수 : code : 실패 분류
 * - 인수 : message : 사용자 안내
 * - 반환값 : 실패 결과
 */
function failure(code: string, message: string): { ok: false; error: { code: string; message: string } } {
  return { ok: false, error: { code, message } };
}
