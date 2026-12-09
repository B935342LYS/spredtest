/** Hold 덮어쓰기의 범위 보존·원자성·기존 이력 복원을 검사한다. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { ScoreFile } from "../src/core/score/types";
import { loadRuntimeDocument } from "../src/core/score/create_runtime_document";
import { buildScoreIndexes } from "../src/core/score/build_score_indexes";
import { planHoldRange } from "../src/app/edit/edit_hold_range";
import { applyScoreCellRawTextBatch } from "../src/app/edit/edit_apply";
import { buildCellHistoryPatches, createScoreTextEditsFromHistoryPatches } from "../src/app/edit/edit_history";

const rowId = "s1-note-60";
/**
 * 필요한 셀만 가진 fixture를 검증된 runtime document로 만든다.
 * - 인수 : middle : 덮어쓸 중앙 셀의 원문
 * - 반환값 : 독립된 테스트 악보
 */
function fixture(middle = "D4") {
  const score: ScoreFile = JSON.parse(readFileSync(new URL("./test_cases/minimal-valid-score.json", import.meta.url), "utf8"));
  for (const track of score.tracks) track.cells = [
    { rowId, col: 0, rawText: "outside" }, { rowId, col: 1, rawText: "lyric" },
    { rowId, col: 2, rawText: middle }, { rowId, col: 4, rawText: "~" },
    { rowId, col: 5, rawText: "-" },
  ];
  const loaded = loadRuntimeDocument(JSON.stringify(score));
  assert(loaded.ok);
  return loaded.document;
}

const original = fixture();
const request = { trackIds: ["basic", "optional"] as const, rowId, startCol: 1, endCol: 3, token: "-" as const };
const before = JSON.stringify(original.score);
const plan = planHoldRange(original, request);
assert(plan.ok);
assert.deepEqual(planHoldRange(original, { ...request, startCol: 3, endCol: 1 }), plan,
  "reversed points must preserve the left head and overwrite the same interval");
assert.equal(plan.edits.length, 4);
assert(plan.edits.every(edit => edit.selection.col >= 2 && edit.selection.col <= 3));
assert.equal(JSON.stringify(original.score), before, "planner must not mutate the document");
const applied = applyScoreCellRawTextBatch(original.score, plan.edits);
assert(applied.ok);
const indexes = buildScoreIndexes(applied.score);
for (const track of request.trackIds) {
  const cells = indexes.cellMapByTrackId.get(track)!;
  assert.equal(cells.get(`${rowId}|1`)?.rawText, "lyric");
  assert.equal(cells.get(`${rowId}|2`)?.rawText, "-");
  assert.equal(cells.get(`${rowId}|3`)?.rawText, "-");
  assert.equal(cells.get(`${rowId}|4`)?.rawText, "~", "outside tail must survive");
  assert.equal(cells.get(`${rowId}|5`)?.rawText, "-");
  assert.equal(cells.get(`${rowId}|0`)?.rawText, "outside");
}
assert.deepEqual(applied.score.tracks.find(t => t.trackId === "extra"), original.score.tracks.find(t => t.trackId === "extra"));
const patches = buildCellHistoryPatches(original.indexes, indexes, plan.edits);
const undone = applyScoreCellRawTextBatch(applied.score, createScoreTextEditsFromHistoryPatches(patches, "before"));
assert(undone.ok);
assert.deepEqual(buildScoreIndexes(undone.score).cellMapByTrackId, original.indexes.cellMapByTrackId);
const redone = applyScoreCellRawTextBatch(undone.score, createScoreTextEditsFromHistoryPatches(patches, "after"));
assert(redone.ok);
assert.deepEqual(buildScoreIndexes(redone.score).cellMapByTrackId, indexes.cellMapByTrackId);
const again = planHoldRange({ ...original, score: applied.score, indexes }, request);
assert(again.ok && again.edits.length === 0);
const vibrato = planHoldRange(fixture(), { ...request, token: "~", endCol: 4 });
assert(vibrato.ok && vibrato.edits.every(edit => edit.rawText === "~"));
const emptyHead = planHoldRange(fixture(), { ...request, startCol: 6, endCol: 8 });
assert(emptyHead.ok && emptyHead.edits.some(edit => edit.selection.col === 6 && edit.rawText === "C4"));
assert.deepEqual(planHoldRange(fixture(), { ...request, startCol: 8, endCol: 6 }), emptyHead,
  "reversed empty range must create a left head followed by holds");
for (const change of [{ startCol: 3, endCol: -1 }, { startCol: 999999, endCol: 1 }, { startCol: 2.5, endCol: 1 }]) {
  assert.equal(planHoldRange(fixture(), { ...request, ...change }).ok, false);
}
for (const middle of ["//comment", "C4@p(60)", "C4@g(a,S)", "C4@t(2)", "/&", "/3(C4@n(60)||)", "-label", "@bad"]) {
  const document = fixture(middle);
  const replacement = planHoldRange(document, request);
  assert(replacement.ok, middle);
  const changed = applyScoreCellRawTextBatch(document.score, replacement.edits);
  assert(changed.ok);
  const changedIndexes = buildScoreIndexes(changed.score);
  assert.equal(changedIndexes.cellMapByTrackId.get("basic")!.get(`${rowId}|2`)!.rawText, "-");
  const history = buildCellHistoryPatches(document.indexes, changedIndexes, replacement.edits);
  const restored = applyScoreCellRawTextBatch(changed.score, createScoreTextEditsFromHistoryPatches(history, "before"));
  assert(restored.ok);
  assert.deepEqual(buildScoreIndexes(restored.score).cellMapByTrackId, document.indexes.cellMapByTrackId);
  // 같은 셀을 왼쪽 머리로 지정하면 특수 구문을 행 음높이의 새 음으로 교체한다.
  const head = planHoldRange(document, { ...request, startCol: 2, endCol: 3 });
  assert(head.ok && head.edits.some(edit => edit.selection.col === 2 && edit.rawText === "C4"));
}
for (const change of [{ endCol: 1 }, { startCol: -1 }, { endCol: 999999 }, { endCol: 2.5 }, { trackIds: [] }, { rowId: "missing" }]) {
  assert.equal(planHoldRange(fixture(), { ...request, ...change }).ok, false);
}
const mixed = fixture();
mixed.indexes.cellMapByTrackId.get("optional")!.get(`${rowId}|2`)!.rawText = "//protected";
assert.equal(planHoldRange(mixed, request).ok, true, "all active tracks allow overwriting special cells");
console.log("Hold range: overwrite, boundaries, tokens, validation, no-op, undo/redo passed.");

const pitched = planHoldRange(fixture(), { ...request, pitch: { absolutePitch: "72", microPitch: "12.5" } });
assert(pitched.ok);
assert.equal(pitched.edits.find(edit => edit.selection.col === 1)?.rawText, "lyric@p(72)@m(12.5)");
assert(pitched.edits.filter(edit => edit.selection.col > 1).every(edit => edit.rawText === "-@p(72)@m(12.5)"));
const pitchedVibrato = planHoldRange(fixture(), { ...request, token: "~", pitch: { absolutePitch: "72", microPitch: "-10" } });
assert(pitchedVibrato.ok && pitchedVibrato.edits.filter(edit => edit.selection.col > 1).every(edit => edit.rawText === "~@p(72)@m(-10)"));
const newPitched = planHoldRange(fixture(), { ...request, startCol: 8, endCol: 6, pitch: { absolutePitch: "72", microPitch: "-10" } });
assert(newPitched.ok && newPitched.edits.some(edit => edit.rawText === "C5\\-@p(72)@m(-10)"));
for (const pitch of [{ absolutePitch: "128", microPitch: "" }, { absolutePitch: "", microPitch: "101" }]) {
  assert.equal(planHoldRange(fixture(), { ...request, pitch }).ok, false);
}
