/** 실제 MIDI → ScoreFile → 기존 parser/analyzer 및 JSON 왕복을 검사한다. */
import assert from "node:assert/strict";
import { fixtureMidi } from "./midi-import-fixtures/source_fixture";
import { outputFixtures, type OutputFixture } from "./midi-import-fixtures/contract_cases";
import { prepareMidiScore, buildMidiScoreCandidate, createFullMidiLayout, snapshotMidiLayout, type MidiScoreOptions } from "../src/import/midi/scorefile";
import { createDefaultMusicData } from "../src/core/score/score_definition";
import { validateScoreFile } from "../src/core/score/score_validate";
import { createRuntimeDocument } from "../src/core/score/create_runtime_document";
import { buildParsedDocument } from "../src/core/parse/build_parsed_document";
import { analyzeDocument } from "../src/core/analyze/analyze_full";
import { getUtf8ByteLength } from "../src/core/score/score_limits";
import { decodeMidi } from "../src/import/midi/decode";
import { normalizeMidi } from "../src/import/midi/normalize";
import { smf, trackBytes } from "./midi-import-fixtures/decode_cases";

const timestamp = "2000-01-01T00:00:00.000Z";
for (const fixture of outputFixtures) {
  const midi = fixtureMidi(fixture);
  const input = structuredClone(midi);
  const prepared = prepareMidiScore(midi, { layout: { mode: "full" }, assignments: [{ trackId: "basic", groupId: midi.groups[0].id }], timestamp });
  assert(prepared.ok, `${fixture.id}: ${JSON.stringify(prepared)}`);
  assert.deepEqual(midi, input);
  assert.equal(prepared.value.skeleton.tracks[0].cells.length, 0);
  const before = structuredClone(prepared.value);
  const built = buildMidiScoreCandidate(prepared.value);
  assert(built.ok, `${fixture.id}: ${JSON.stringify(built)}`);
  assert.deepEqual(prepared.value, before);
  const score = built.value.document.score;
  const actualCells = score.tracks[0].cells.map((cell) => [Number(cell.rowId.split("-").at(-1)), cell.col, cell.rawText]);
  assert.deepEqual(actualCells, fixture.expected.cells, fixture.id);
  assert.equal(score.globalLines.columnCount, fixture.expected.columns, fixture.id);
  assert.equal(built.value.jsonBytes, prepared.value.jsonBytes);
  assert.equal(prepared.value.cellCount, score.globalLines.cells.length + score.tracks.reduce((sum, track) => sum + track.cells.length, 0));
  assert.deepEqual(score.musicData, createDefaultMusicData(timestamp));
  assert.deepEqual(score.tracks.map((track) => [track.trackId, track.trackName]), [["basic", "basic"], ["optional", "optional"], ["extra", "extra"]]);
  assert.deepEqual(built.value.activeTrackIds, ["basic"]);
  assert.equal(score.layout.rowDefinitions.length, 132);
  assert(score.layout.rowDefinitions.every((row) => row.height === 21));
  assert.equal(score.instData.presetId, undefined);
  const json = JSON.stringify(score);
  assert.equal(getUtf8ByteLength(json), prepared.value.jsonBytes);
  const roundtrip = JSON.parse(json);
  assert(validateScoreFile(roundtrip).ok);
  const document = createRuntimeDocument(roundtrip);
  const parsed = buildParsedDocument(document);
  assert.deepEqual(analyzeDocument({ ...document, parsed }), built.value.analysis, fixture.id);
  assert.deepEqual(structuredClone(built.value), built.value);
}

const chord: OutputFixture = { id: "layout-chord", purpose: "중간 누락/세 트랙", sourceEnd: [2, 1],
  sourceNotes: [[60, [0, 1], [1, 1]], [61, [0, 1], [1, 1]], [62, [0, 1], [1, 1]]],
  expected: { columns: 2, cells: [], notes: [], mode: "normal" } };
const midi = fixtureMidi(chord);
const layout = createFullMidiLayout();
layout.instData.instName = '한글 "악기" 🎵';
layout.layout.baseColumnWidthPx = 37;
layout.layout.rowDefinitions = layout.layout.rowDefinitions.filter((row) => row.type !== "note" || row.midi !== 61);
const snapshot = snapshotMidiLayout(layout);
layout.instData.instName = "changed after opening";
const options: MidiScoreOptions = { layout: { mode: "current", snapshot }, assignments: [{ trackId: "extra", groupId: midi.groups[0].id }], timestamp };
const prepared = prepareMidiScore(midi, options);
assert(prepared.ok);
assert.deepEqual(prepared.value.excluded, [{ groupId: midi.groups[0].id, pitch: 61, count: 1 }]);
assert.equal(prepared.value.confirmations.excludedPitches, true);
assert.equal(prepared.value.noteCount, 2);
const built = buildMidiScoreCandidate(prepared.value);
assert(built.ok, JSON.stringify(built));
assert.deepEqual(built.value.activeTrackIds, ["extra"]);
assert.deepEqual(built.value.document.score.layout, snapshot.layout);
assert.deepEqual(built.value.document.score.instData, snapshot.instData);
assert.equal(built.value.document.score.globalLines.columnCount, 2);
assert.notEqual(built.value.document.score.layout, snapshot.layout);
assert.equal(built.value.document.score.instData.instName, '한글 "악기" 🎵');

const multi = snapshotMidiLayout(snapshot);
multi.instData.strings.push({ stringId: "s2", stringName: "second", minMidi: 0, maxMidi: 127 });
multi.layout.rowDefinitions.push({ type: "note", rowId: "s2-note-60", stringId: "s2", midi: 60, height: 33, displayLabel: "도" });
const multiOptions: MidiScoreOptions = { ...options, layout: { mode: "current", snapshot: multi } };
const noString = prepareMidiScore(midi, multiOptions);
assert(!noString.ok && noString.error.code === "string-required");
const second = prepareMidiScore(midi, { ...options, layout: { mode: "current", snapshot: multi, stringId: "s2" } });
assert(second.ok);
const secondBuilt = buildMidiScoreCandidate(second.value);
assert(secondBuilt.ok);
assert.deepEqual(secondBuilt.value.document.score.tracks[2].cells, [{ rowId: "s2-note-60", col: 0, rawText: "C4" }]);
assert.deepEqual(secondBuilt.value.document.score.layout, multi.layout);

// 잘못된 구조는 음정 제외로 우회하지 않고, 전체 제외/빈 배정도 차단한다.
const duplicate = snapshotMidiLayout(snapshot);
duplicate.layout.rowDefinitions.push(structuredClone(duplicate.layout.rowDefinitions.find((row) => row.type === "note")!));
const invalid = prepareMidiScore(midi, { ...options, layout: { mode: "current", snapshot: duplicate } });
assert(!invalid.ok && invalid.error.code === "invalid-layout");
const missingGlobal = snapshotMidiLayout(snapshot);
missingGlobal.layout.rowDefinitions = missingGlobal.layout.rowDefinitions.filter((row) => row.type !== "global" || row.kind !== "bpm");
assert.equal(prepareMidiScore(midi, { ...options, layout: { mode: "current", snapshot: missingGlobal } }).ok, false);
const empty = snapshotMidiLayout(snapshot);
empty.layout.rowDefinitions = empty.layout.rowDefinitions.filter((row) => row.type !== "note" || row.midi > 100);
const excludedAll = prepareMidiScore(midi, { ...options, layout: { mode: "current", snapshot: empty } });
assert(!excludedAll.ok && excludedAll.error.code === "empty-result");
assert.equal(prepareMidiScore(midi, { ...options, assignments: [] }).ok, false);
assert.equal(prepareMidiScore(midi, { ...options, assignments: [options.assignments[0], options.assignments[0]] }).ok, false);

// 같은 후보의 검증 산출물은 공유하지만 외부 snapshot/준비 골격과는 독립이다.
const tampered = structuredClone(prepared.value);
tampered.spansByTrack.extra[0].rawText = "/2(broken";
assert.equal(buildMidiScoreCandidate(tampered).ok, false);
const wrongDuration = structuredClone(prepared.value);
wrongDuration.plan.durationSeconds += 1;
assert.equal(buildMidiScoreCandidate(wrongDuration).ok, false);
const wrongRow = structuredClone(second.value);
wrongRow.spansByTrack.extra[0].rowId = "s1-note-60";
assert.equal(buildMidiScoreCandidate(wrongRow).ok, false);

// 10,000열/20분/8MiB는 경고 요약이며 준비/생성의 하드 제한이 아니다.
const longFixture: OutputFixture = { id: "long-score", purpose: "사전 크기", sourceEnd: [20000, 1], sourceNotes: [[60, [0, 1], [20000, 1]]],
  expected: { columns: 20000, cells: [], notes: [], mode: "normal" } };
const longMidi = fixtureMidi(longFixture);
const longPrepared = prepareMidiScore(longMidi, { layout: { mode: "full" }, assignments: [{ trackId: "basic", groupId: longMidi.groups[0].id }], timestamp });
assert(longPrepared.ok);
assert.equal(longPrepared.value.spansByTrack.basic.length, 2);
assert.equal(longPrepared.value.cellCount, 20004);
assert.equal(longPrepared.value.confirmations.duration, true);
assert.equal(longPrepared.value.confirmations.columns, true);
assert.equal(longPrepared.value.confirmations.bytes, false);
const longBuilt = buildMidiScoreCandidate(longPrepared.value);
assert(longBuilt.ok, JSON.stringify(longBuilt));
assert.equal(longBuilt.value.jsonBytes, longPrepared.value.jsonBytes);
const threeDecoded = decodeMidi(smf([60, 61, 62].map((pitch) => trackBytes([[0, [0x90, pitch, 100]], [120, [0x80, pitch, 0]], [240, [0xff, 0x2f, 0]]]))));
assert(threeDecoded.ok);
const three = normalizeMidi(threeDecoded.midi);
const threePrepared = prepareMidiScore(three, { layout: { mode: "full" }, timestamp, assignments: [
  { trackId: "extra", groupId: three.groups[0].id }, { trackId: "basic", groupId: three.groups[1].id }, { trackId: "optional", groupId: three.groups[2].id },
] });
assert(threePrepared.ok);
const threeBuilt = buildMidiScoreCandidate(threePrepared.value);
assert(threeBuilt.ok);
assert.deepEqual(threeBuilt.value.activeTrackIds, ["basic", "optional", "extra"]);
assert.deepEqual(threeBuilt.value.document.score.tracks.map((track) => track.cells[0].rawText), ["C#4", "D4", "C4"]);

const allPitchFixture: OutputFixture = { id: "all-pitch-seven", purpose: "생성 문자열 상한", sourceEnd: [1, 1],
  sourceMidiTiming: { ppq: 3360, endTick: 840, tempo: [], durationSeconds: 0.125 },
  sourceNotes: Array.from({ length: 128 }, (_, pitch) => Array.from({ length: 7 }, (_, slot) => [pitch, [slot, 7], [slot + 1, 7]] as const)).flat(),
  expected: { columns: 1, cells: [], notes: [], mode: "normal" } };
const allPitchMidi = fixtureMidi(allPitchFixture);
const allPitchPrepared = prepareMidiScore(allPitchMidi, { layout: { mode: "full" }, timestamp, assignments: [{ trackId: "basic", groupId: allPitchMidi.groups[0].id }] });
assert(allPitchPrepared.ok);
const allPitchBuilt = buildMidiScoreCandidate(allPitchPrepared.value);
assert(allPitchBuilt.ok, JSON.stringify(allPitchBuilt));
assert.equal(allPitchPrepared.value.noteCount, 896);
assert.equal(Math.max(...allPitchBuilt.value.document.score.tracks[0].cells.map((cell) => cell.rawText.length)), 87);

const bigFixture: OutputFixture = { ...longFixture, id: "over-8MiB-preflight", sourceEnd: [200000, 1], sourceNotes: [[60, [0, 1], [200000, 1]]],
  sourceMidiTiming: { ppq: 120, endTick: 6000000, tempo: [], durationSeconds: 25000 } };
const bigMidi = fixtureMidi(bigFixture);
const bigPrepared = prepareMidiScore(bigMidi, { layout: { mode: "full" }, timestamp, assignments: [{ trackId: "basic", groupId: bigMidi.groups[0].id }] });
assert(bigPrepared.ok);
assert.equal(bigPrepared.value.spansByTrack.basic.length, 2);
assert.equal(bigPrepared.value.confirmations.bytes, true);
assert.equal(bigPrepared.value.skeleton.tracks[0].cells.length, 0);
console.log(`MIDI ScoreFile: 28 exact rawText fixtures + JSON roundtrip, layout/string/exclusion guards, semantic failure and 20,000-column preflight passed (${process.version}). Approval/session/UI remain separate.`);
console.log("MIDI ScoreFile: three-track mapping, 896 attacks across 128 pitches, 87-character bound and >8MiB sparse preflight passed.");
