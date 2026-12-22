/** 실제 JSON 검증/parser 산출물로 식별 규칙과 전체/부분 편집 일치를 검사한다. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadRuntimeDocument } from "../src/core/score/create_runtime_document";
import { buildParsedDocument } from "../src/core/parse/build_parsed_document";
import { analyzeDocument } from "../src/core/analyze/analyze_full";
import type { ScoreFile } from "../src/core/score/types";
import { serializePracticeChart, hashPracticeChart } from "../src/app/game/records/practice_record_identity";
import { countPracticeChartNotes } from "../src/app/game/records/practice_record_policy";
import { createInitialState, applyRawTextBatchEditToState } from "../src/app/app_runtime";

const template = JSON.parse(readFileSync(new URL("./test_cases/minimal-valid-score.json", import.meta.url), "utf8")) as ScoreFile;
template.musicData.scoreDifficulty = { basic: 1, optional: 2, extra: 3 };
template.globalLines = { columnCount: 32, cells: [
  { rowId: "global-bpm", col: 0, rawText: "120" },
  { rowId: "global-spb", col: 0, rawText: "4" },
  { rowId: "global-bpb", col: 0, rawText: "4" },
  { rowId: "global-dyn", col: 0, rawText: "100" },
] };
for (const track of template.tracks) track.cells = [];
template.tracks.find(track => track.trackId === "basic")!.cells = [{ rowId: "s1-note-60", col: 0, rawText: "도" }];

/** 파일 검증과 parser를 통과한다. - 인수 : score : 시험 악보. - 반환값 : 같은 상태의 문서/parsed. */
function parse(score: ScoreFile) {
  const loaded = loadRuntimeDocument(JSON.stringify(score));
  assert.ok(loaded.ok, JSON.stringify(loaded));
  return { document: loaded.document, parsed: buildParsedDocument(loaded.document) };
}
/** 작성 구조를 고정한다. - 인수 : score : 시험 악보. - 반환값 : 정규화 문자열. */
function serialize(score: ScoreFile): string {
  const { document, parsed } = parse(score);
  return serializePracticeChart(document, parsed);
}
/** 첫 셀 문법을 바꾼다. - 인수 : text : 문자열 또는 삭제(null). - 반환값 : 독립 악보. */
function note(text: string | null): ScoreFile {
  const score = structuredClone(template);
  score.tracks.find(track => track.trackId === "basic")!.cells = text === null ? [] : [{ rowId: "s1-note-60", col: 0, rawText: text }];
  return score;
}
/** 문자열과 실제 식별값의 동등성을 함께 검사한다. - 인수 : a/b : 입력 악보. - 인수 : equal : 기대. - 반환값 : 완료 Promise. */
async function compare(a: ScoreFile, b: ScoreFile, equal: boolean): Promise<void> {
  const left = serialize(a), right = serialize(b);
  assert.equal(left === right, equal, `serialization: ${JSON.stringify(a.tracks)} / ${JSON.stringify(b.tracks)}`);
  assert.equal(await hashPracticeChart(left) === await hashPracticeChart(right), equal);
}

const fixed = '[[["bpm",0,120,"none"],["stepsPerBeat",0,4,null]],[["basic",1,[[0,"s1",60,"note",null,null,null,null,60,0]]],["optional",2,[]],["extra",3,[]]]]';
assert.equal(serialize(template), fixed);
// 고정 fixture의 digest는 독립 도구로 확인하여 아래 리터럴로 유지한다.
assert.equal(await hashPracticeChart(fixed), "8a5abeb240640fae2d3ebb846e20412cf925ba232397d9cf1c9aafa50a70ca7e");
await compare(note("도"), note("C4"), true);
await compare(note("도@t(3)"), note("C4@t(3)"), true);
await compare(note(null), note("//메모"), true);
await compare(note("//메모"), note("//수정@t(2)"), true);
await compare(note("도"), note("//도"), false);
await compare(note("도"), note(null), false);
await compare(note("도"), note("C@p(60)@m(0)"), true);
for (const [left, right] of [["C@t(3)", "C@t(4)"], ["-", "~"], ["C@g(a,S)", "C@g(b,S)"],
  ["C@g(a,S)", "C@g(a,E)"], ["C", "C@p(61)"], ["C", "C@m(0.1)"]]) {
  await compare(note(left), note(right), false);
}
await compare(note("/3(도@n(60)||레@n(62))"), note("/3(C@n(60)||D@n(62))"), true);
await compare(note("/3(C@n(60)||D@n(62))"), note("/3(C@n(60)|D@n(62)|)"), false);
await compare(note("/3(C@n(60)||D@n(62))"), note("/3(C@n(60)||D@n(64))"), false);
const tuplet = note("/3(C@n(60)||D@n(62))"), extended = structuredClone(tuplet);
extended.tracks[0].cells.push({ rowId: "s1-note-60", col: 1, rawText: "/&" });
await compare(tuplet, extended, false);
const unmapped = structuredClone(tuplet);
unmapped.layout.rowDefinitions = unmapped.layout.rowDefinitions.filter(row => row.rowId !== "s1-note-62");
await compare(tuplet, unmapped, false);
const hold = note("C"), held = structuredClone(hold);
held.tracks[0].cells.push({ rowId: "s1-note-60", col: 1, rawText: "-" });
await compare(hold, held, false);
const heldParsed = parse(held);
assert.equal(countPracticeChartNotes(analyzeDocument({ ...heldParsed.document, parsed: heldParsed.parsed })), 1, "hold counts as one note");
const mapped = parse(tuplet);
assert.equal(countPracticeChartNotes(analyzeDocument({ ...mapped.document, parsed: mapped.parsed })), 2, "slot rests add no notes");
const invalidMapping = parse(unmapped);
assert.equal(countPracticeChartNotes(analyzeDocument({ ...invalidMapping.document, parsed: invalidMapping.parsed })), 1, "unmapped slot stays silent");
await compare(note("/3(C@n(60)||)"), note("/3(C@n(60)|C@n(60)|)"), false);

const cosmetic = structuredClone(template);
cosmetic.musicData.musicTitle = "Other title";
cosmetic.musicData.musicArtist = "Other artist";
cosmetic.musicData.comment = "Ignored";
cosmetic.musicData.youtube.offsetMs = 1234;
cosmetic.globalLines.columnCount += 20;
cosmetic.globalLines.cells[2].rawText = "3";
cosmetic.globalLines.cells[3].rawText = "50<";
cosmetic.layout.rowDefinitions.reverse();
cosmetic.layout.baseColumnWidthPx += 3;
for (const row of cosmetic.layout.rowDefinitions) { row.height += 1; if (row.type === "note") row.displayLabel = "ignored"; }
cosmetic.tracks.reverse();
for (const track of cosmetic.tracks) { track.trackName = "ignored"; track.cells.reverse(); }
cosmetic.globalLines.cells.reverse();
await compare(template, cosmetic, true);
const defaultDifficulty = structuredClone(template);
delete defaultDifficulty.musicData.scoreDifficulty;
await compare(template, defaultDifficulty, true);
for (const change of [
  (score: ScoreFile) => { score.tracks.find(track => track.trackId === "extra")!.cells.push({ rowId: "s1-note-60", col: 0, rawText: "C" }); },
  (score: ScoreFile) => { score.musicData.scoreDifficulty!.extra = 4; },
  (score: ScoreFile) => { score.globalLines.cells[0].rawText = "121"; },
  (score: ScoreFile) => { score.globalLines.cells[0].rawText = "120<"; },
  (score: ScoreFile) => { score.globalLines.cells[1].rawText = "3"; },
  (score: ScoreFile) => { score.tracks[0].cells[0].col = 1; },
]) {
  const changed = structuredClone(template); change(changed); await compare(template, changed, false);
}

// 무효 셀은 현행 analyzer에서도 음을 만들지 않는다.
const invalid = note("C@t(9)"), empty = note(null);
await compare(invalid, empty, true);
const invalidParsed = parse(invalid), emptyParsed = parse(empty);
assert.equal(countPracticeChartNotes(analyzeDocument({ score: invalidParsed.document.score, indexes: invalidParsed.document.indexes, parsed: invalidParsed.parsed })), 0);
assert.equal(countPracticeChartNotes(analyzeDocument({ score: emptyParsed.document.score, indexes: emptyParsed.document.indexes, parsed: emptyParsed.parsed })), 0);
const ordered = structuredClone(template);
ordered.tracks[0].cells.push({ rowId: "s1-note-62", col: 10, rawText: "D" }, { rowId: "s1-note-64", col: 2, rawText: "E" });
const orderedJson = JSON.parse(serialize(ordered));
assert.deepEqual(orderedJson[1][0][2].map((cell: unknown[]) => cell[0]), [0, 2, 10], "numeric ordering");
const repeated = structuredClone(ordered); repeated.tracks[0].cells.reverse();
await compare(ordered, repeated, true);

const parsed = parse(template), snapshot = serializePracticeChart(parsed.document, parsed.parsed);
assert.equal(snapshot, serialize(template), "reload");
parsed.document.score.tracks[0].cells[0].rawText = "D@p(62)";
assert.throws(() => serializePracticeChart(parsed.document, parsed.parsed), /do not match/);
assert.equal(snapshot, fixed, "captured input does not retain score");
const missing = parse(template); missing.document.indexes.rowById.delete("s1-note-60");
assert.throws(() => serializePracticeChart(missing.document, missing.parsed), /do not match/);
const nonfinite = parse(template), entry = nonfinite.parsed.globalCellsByKindAndCol.get("bpm")!.get(0)!;
if (entry.parsedCell.kind === "linearGlobalValue") entry.parsedCell.value = NaN;
assert.throws(() => serializePracticeChart(nonfinite.document, nonfinite.parsed), /non-finite/);

const initial = createInitialState(parse(template).document);
const selection = { rowId: "s1-note-60", col: 0, trackId: "basic" as const, rowKind: "note" as const };
const editResult = applyRawTextBatchEditToState(initial, [{ selection, rawText: "C@t(3)" }]);
assert.ok("state" in editResult);
const edited = editResult.state;
assert.equal(serializePracticeChart(edited.document, edited.parsed), serialize(edited.document.score), "partial vs full rebuild");
const undoResult = applyRawTextBatchEditToState(edited, [{ selection, rawText: "도" }]);
assert.ok("state" in undoResult);
const undo = undoResult.state;
assert.equal(serializePracticeChart(undo.document, undo.parsed), fixed, "restored edit");
assert.equal(serializePracticeChart(initial.document, initial.parsed), fixed, "source state not mutated");
const runtimeOnly = { ...initial, activeTrackIds: ["extra"] as const, practiceJudgeMode: "pro" as const };
assert.equal(serializePracticeChart(runtimeOnly.document, runtimeOnly.parsed), fixed, "mode and active tracks excluded");
for (const ramp of ["120>", "120><"]) {
  const changed = structuredClone(template); changed.globalLines.cells.push({ rowId: "global-bpm", col: 4, rawText: ramp });
  await compare(template, changed, false);
  const moved = structuredClone(changed); moved.globalLines.cells.at(-1)!.col = 5;
  await compare(changed, moved, false);
}
const invalidGlobal = structuredClone(template);
invalidGlobal.globalLines.cells.push({ rowId: "global-bpm", col: 4, rawText: "not-bpm" });
await compare(template, invalidGlobal, true);
const beforeGlobals = parse(template), afterGlobals = parse(invalidGlobal);
assert.deepEqual(analyzeDocument({ ...beforeGlobals.document, parsed: beforeGlobals.parsed }).timingTimeline,
  analyzeDocument({ ...afterGlobals.document, parsed: afterGlobals.parsed }).timingTimeline, "invalid BPM ignored by analyzer");
console.log("Practice chart identity: fixed serialization/digest, parser equivalence, semantic changes, partial rebuild and mismatch checks passed.");
