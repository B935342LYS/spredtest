/** 출처가 고정된 외부 MIDI를 제품 변환기로 검사하고 실사용 표본 통계를 남긴다. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { decodeMidi } from "../src/import/midi/decode";
import { normalizeMidi } from "../src/import/midi/normalize";
import { prepareMidiScore, buildMidiScoreCandidate } from "../src/import/midi/scorefile";
import { TRACK_IDS } from "../src/core/score/score_definition";
import { validateScoreFile } from "../src/core/score/score_validate";
import { createRuntimeDocument } from "../src/core/score/create_runtime_document";
import { buildParsedDocument } from "../src/core/parse/build_parsed_document";
import { analyzeDocument } from "../src/core/analyze/analyze_full";

const root = new URL("./midi-samples/", import.meta.url);
const samples: { file: string; sha256: string; bytes: number }[] = JSON.parse(readFileSync(new URL("manifest.json", root), "utf8"));
const results = [];
for (const sample of samples) {
  const bytes = readFileSync(new URL(sample.file, root));
  assert.equal(bytes.length, sample.bytes);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), sample.sha256);
  const decoded = decodeMidi(bytes);
  assert(decoded.ok, `${sample.file}: ${JSON.stringify(decoded)}`);
  const source = normalizeMidi(decoded.midi);
  const groups = source.groups.filter(g => g.assignable).slice(0, 3);
  const prepared = prepareMidiScore(source, { layout: { mode: "full" }, stepsPerBeat: 4,
    assignments: groups.map((group, i) => ({ groupId: group.id, trackId: TRACK_IDS[i] })), timestamp: "2026-12-11T00:00:00.000Z" });
  assert(prepared.ok, `${sample.file}: ${JSON.stringify(prepared)}`);
  const built = buildMidiScoreCandidate(prepared.value);
  assert(built.ok, `${sample.file}: ${JSON.stringify(built)}`);
  const score = built.value.document.score;
  const roundtrip = JSON.parse(JSON.stringify(score));
  assert(validateScoreFile(roundtrip).ok);
  const document = createRuntimeDocument(roundtrip);
  const parsed = buildParsedDocument(document);
  const analysis = analyzeDocument({ score: document.score, indexes: document.indexes, parsed });
  assert.deepEqual(analysis, built.value.analysis);
  const row = { file: sample.file, format: decoded.midi.format, ppq: source.ticksPerBeat,
    sourceTracks: decoded.midi.tracks.length, durationSeconds: source.durationSeconds,
    groups: source.groups.map(g => ({ id: g.id, name: g.trackName, channel: g.channel, program: g.program, notes: g.notes.length })),
    assignedGroups: groups.map(g => g.id), notes: prepared.value.noteCount, columns: prepared.value.plan.columnCount,
    cells: prepared.value.cellCount, jsonBytes: prepared.value.jsonBytes,
    tupletCells: score.tracks.flatMap(t => t.cells).filter(c => c.rawText.startsWith("/")).length,
    mode: prepared.value.plan.mode, approximateBoundaries: prepared.value.plan.approximateBoundaryCount,
    maxMillisecondsError: prepared.value.plan.maxMillisecondsError };
  results.push(row);
  console.log(JSON.stringify(row));
}
writeFileSync(new URL("../midi-import-evaluation/results-stage7-samples.json", root), JSON.stringify({ node: process.version, results }, null, 2) + "\n");
