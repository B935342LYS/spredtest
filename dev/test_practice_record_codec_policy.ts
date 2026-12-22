/** 신규 결과 검증·저장 복원·요약 순위·손상 보존 정책을 DB 없이 검사한다. */
import assert from "node:assert/strict";
import { buildPracticeResult, createPracticeStartConditions } from "../src/app/game/result/practice_result_builder";
import { createEmptyGameScoreSummary } from "../src/app/game/game_types";
import { createPracticeGraphDisplayCollector } from "./practice_graph_test_helpers";
import { createPracticeRecordCandidate, isPracticeResultRecordable, readPracticeRecordSummary, restorePracticeRecord } from "../src/app/game/records/practice_record_codec";
import { rankPracticeRecords, planPracticeRecordSave, collectPracticeRecordGroups, getPracticeRecordDeletionKeys, canCleanupPracticeRecord, getPracticeRecordRankValue, comparePracticeRecords } from "../src/app/game/records/practice_record_policy";
import type { PracticeCompletion, PracticeRecordCandidate, PracticeRecordRow, PracticeRecordSummary } from "../src/app/game/records/practice_record_types";

const start = createPracticeStartConditions({ title: "Song A", artist: "Artist A", mode: "standard",
  activeTrackIds: ["basic", "extra"], effectiveTrackDifficulty: { basic: 1, optional: 2, extra: 3 } });
const collector = createPracticeGraphDisplayCollector(0, 1000, true);
collector.addPoint({ series: "pitch", atMs: 0, rawAccuracy: 0, shortMean: null, breakBefore: false });
const graph = collector.finish();
const result = buildPracticeResult(start, { ...createEmptyGameScoreSummary(), missCount: 1, timingMissCount: 1 }, { kind: "data", data: graph });
const completion: PracticeCompletion = { run: { runId: "12345678-1234-4234-8234-123456789abc", conditions: start,
  startSeconds: 0, isRangePractice: false, chartDurationMs: 1000, chartNoteCount: 4 },
  completedAtMs: 123456789, reason: "targets-complete", eligibility: { kind: "eligible" }, result };
const hash = "a".repeat(64);
assert.ok(isPracticeResultRecordable(result), "all Miss with zero timing accuracy is valid");
const candidate = createPracticeRecordCandidate(completion, hash)!;
assert.ok(candidate);
assert.ok(!("sequence" in candidate.summary));
assert.ok(!("graph" in candidate.summary));
assert.ok(!("effectiveTrackDifficulty" in candidate.detail));
assert.ok(!("baseScore" in candidate.detail) && !("modeMultiplier" in candidate.summary));
assert.equal(candidate.summary.totalScore, 0);
assert.equal(candidate.summary.timingAccuracyPercent, 0);
assert.equal(candidate.detail.graph.kind, "data");
if (candidate.detail.graph.kind === "data") assert.equal(candidate.detail.graph.data.rows.atMs, graph.rows.atMs, "no buffer copies");

/** 요약 행을 만든다. - 인수 : sequence : 주키. - 인수 : fields : 시험 필드 교체. - 반환값 : unknown payload 행. */
function row(sequence: number, fields: Record<string, unknown> = {}): PracticeRecordRow {
  return { key: sequence, value: { ...candidate.summary, sequence, runId: `12345678-1234-4234-8234-${String(sequence).padStart(12, "0")}`, ...fields } };
}
/** 정상 요약으로 좁힌다. - 인수 : source : 원본 행. - 반환값 : 검증한 요약. */
function summary(source: PracticeRecordRow): PracticeRecordSummary {
  const read = readPracticeRecordSummary(source); assert.equal(read.kind, "valid");
  if (read.kind !== "valid") throw new Error("invalid fixture");
  return read.summary;
}
const storedSummary = summary(structuredClone(row(1)));
const storedDetail = structuredClone({ ...candidate.detail, sequence: 1 });
const restored = restorePracticeRecord(storedSummary, { key: 1, value: storedDetail });
assert.equal(restored.kind, "valid");
if (restored.kind !== "valid") throw new Error("restore failed");
assert.deepEqual(restored.result, result);
assert.ok(Object.isFrozen(restored.result));
assert.ok(Object.isFrozen(restored.result.pitchCounts));
assert.ok(Object.isFrozen(restored.result.activeTrackIds));
assert.ok(Object.isFrozen(restored.result.effectiveTrackDifficulty));
assert.ok(Object.isFrozen(restored.result.graph));
if (restored.result.graph.kind === "data" && storedDetail.graph.kind === "data") {
  assert.ok(Object.isFrozen(restored.result.graph.data));
  assert.ok(Object.isFrozen(restored.result.graph.data.rows));
  assert.equal(restored.result.graph.data.rows.atMs, storedDetail.graph.data.rows.atMs);
}
const historic = summary(row(1, { judgeVersion: 9, totalScore: 98765, fullCombo: true, pitchAccuracyPercent: 97.123456 }));
const historicResult = restorePracticeRecord(historic, { key: 1, value: storedDetail });
assert.equal(historicResult.kind, "valid", "past/future judge version with supported schema");
if (historicResult.kind === "valid") {
  assert.equal(historicResult.result.totalScore, 98765);
  assert.equal(historicResult.result.fullCombo, true, "do not recalculate from Miss counts");
  assert.equal(historicResult.result.pitchAccuracyPercent, 97.123456);
}

// 각 필수 요약값의 부재는 부분 구제가 아닌 요약 단위 손상이다.
for (const key of Object.keys({ ...candidate.summary, sequence: 1 })) {
  const value: Record<string, unknown> = { ...candidate.summary, sequence: 1 }; delete value[key];
  assert.equal(readPracticeRecordSummary({ key: 1, value }).kind, key === "recordSchemaVersion" ? "unsupported" : "corrupted", key);
}
for (const fields of [
  { chartHash: hash.toUpperCase() }, { chartHash: "bad" }, { runId: "not-a-uuid" }, { judgeVersion: 0 },
  { sequence: 2 }, { completedAtMs: NaN }, { completedAtMs: 0.5 }, { completedAtMs: 8.64e15 + 1 },
  { totalScore: -1 }, { totalScore: 0.1 }, { totalScore: Infinity }, { totalScore: Number.MAX_SAFE_INTEGER + 1 },
  { pitchAccuracyPercent: -1 }, { pitchAccuracyPercent: 101 }, { timingAccuracyPercent: NaN },
  { activeTrackIds: [] }, { activeTrackIds: ["basic", "basic"] }, { activeTrackIds: ["extra", "basic"] },
  { activeTrackIds: ["unknown"] }, { effectiveTrackDifficulty: { basic: 1, optional: 2 } },
  { effectiveTrackDifficulty: { basic: 1, optional: 2, extra: 0 } }, { mode: "unknown" },
  { chartNoteCount: -1 }, { chartDurationMs: 0 }, { title: "가".repeat(342) }, { artistTruncated: null },
  { fullCombo: 1 }, { bestCombo: -1 }, { mode: "easy", timingAccuracyPercent: 0 },
]) assert.equal(readPracticeRecordSummary(row(1, fields)).kind, "corrupted", JSON.stringify(fields));
for (const value of [null, [], {}, { recordSchemaVersion: "1" }, { recordSchemaVersion: 2 }]) {
  assert.equal(readPracticeRecordSummary({ key: 1, value }).kind, "unsupported");
}
assert.equal(readPracticeRecordSummary({ key: "wrong", value: row(1).value }).kind, "corrupted");
assert.equal(readPracticeRecordSummary(row(1, { completedAtMs: -8.64e15 })).kind, "valid");
assert.equal(readPracticeRecordSummary(row(1, { completedAtMs: 8.64e15 })).kind, "valid");

assert.deepEqual(restorePracticeRecord(storedSummary, null), { kind: "unavailable", reason: "missing" });
for (const version of [undefined, 2, "1"]) {
  assert.deepEqual(restorePracticeRecord(storedSummary, { key: 1, value: { ...storedDetail, recordSchemaVersion: version } }),
    { kind: "unavailable", reason: "unsupported" });
}
for (const fields of [{ sequence: 2 }, { pitchCounts: { perfect: 0, ok: 0, bad: 0, miss: 0 } },
  { pitchCounts: { ...result.pitchCounts, miss: -1 } }, { timingCounts: null }, { effectCounts: {} }, { effectBonusScore: -1 }]) {
  assert.deepEqual(restorePracticeRecord(storedSummary, { key: 1, value: { ...storedDetail, ...fields } }), { kind: "unavailable", reason: "invalid" });
  assert.equal(readPracticeRecordSummary(row(1)).kind, "valid", "detail errors do not damage summary");
}
assert.deepEqual(restorePracticeRecord(storedSummary, { key: 2, value: storedDetail }), { kind: "unavailable", reason: "invalid" });
assert.equal(restorePracticeRecord(summary(row(1, { bestCombo: 2 })), { key: 1, value: storedDetail }).kind, "unavailable");
assert.equal(restorePracticeRecord(summary(row(1, { timingAccuracyPercent: null })), { key: 1, value: storedDetail }).kind, "unavailable");
for (const badGraph of [undefined, { kind: "data", data: {} }, { kind: "data", data: { ...graph, judgeMode: "pro" } },
  { kind: "data", data: { ...graph, graphFormatVersion: 3 } }, { kind: "data", data: { ...graph, rows: { ...graph.rows, value: new Uint16Array(3) } } }]) {
  const value = restorePracticeRecord(storedSummary, { key: 1, value: { ...storedDetail, graph: badGraph } });
  assert.equal(value.kind, "valid");
  if (value.kind === "valid") assert.equal(value.result.graph.kind, "error");
  const saved = createPracticeRecordCandidate({ ...completion, result: { ...result, graph: badGraph } as typeof result }, hash);
  assert.equal(saved?.detail.graph.kind, "error", "do not save damaged arrays");
}
for (const kind of ["missing", "error"] as const) {
  const saved = createPracticeRecordCandidate({ ...completion, result: { ...result, graph: { kind } } }, hash)!;
  assert.equal(saved.detail.graph.kind, kind);
}
const emptyGraph = createPracticeGraphDisplayCollector(0, 1000, true).finish();
assert.equal(createPracticeRecordCandidate({ ...completion, result: { ...result, graph: { kind: "data", data: emptyGraph } } }, hash)?.detail.graph.kind, "data");
const easy = buildPracticeResult(createPracticeStartConditions({ ...start, mode: "easy" }),
  { ...createEmptyGameScoreSummary(), missCount: 1 }, { kind: "missing" });
assert.ok(isPracticeResultRecordable(easy));
assert.equal(isPracticeResultRecordable({ ...easy, timingCounts: { ...easy.timingCounts, onTime: 1 } }), false);
assert.equal(isPracticeResultRecordable({ ...result, pitchCounts: { perfect: 0, ok: 0, bad: 0, miss: 0 } }), false);
assert.equal(isPracticeResultRecordable({ ...result, timingCounts: { ...result.timingCounts, miss: 0 } }), false);
assert.equal(isPracticeResultRecordable({ ...result, bestCombo: 2 }), false);
assert.equal(createPracticeRecordCandidate(completion, "bad"), null);
assert.equal(createPracticeRecordCandidate({ ...completion, run: { ...completion.run, chartNoteCount: null } }, hash), null);
assert.equal(createPracticeRecordCandidate({ ...completion, eligibility: { kind: "excluded", reason: "mid-start" } }, hash), null);

const longLabels = { ...result, title: "가".repeat(341) + "😀", artist: "😀".repeat(257) };
const truncated = createPracticeRecordCandidate({ ...completion, result: longLabels }, hash)!;
assert.equal(truncated.summary.title, "가".repeat(341));
assert.equal(truncated.summary.artist, "😀".repeat(256));
assert.ok(truncated.summary.titleTruncated && truncated.summary.artistTruncated);
assert.equal(longLabels.artist.length, 514, "source unchanged");
assert.equal(createPracticeRecordCandidate({ ...completion, result: { ...result, title: "x".repeat(1024) } }, hash)?.summary.titleTruncated, false);

const validRows = Array.from({ length: 10 }, (_, i) => row(i + 1, { totalScore: 100 - i, completedAtMs: 100 }));
const corrupt = row(20, { totalScore: NaN }), unsupported = row(21, { recordSchemaVersion: 2 });
const otherChart = row(22, { chartHash: "b".repeat(64), totalScore: 99999 });
const otherVersion = row(23, { judgeVersion: 2, totalScore: 99999 });
const mixedRows = [corrupt, unsupported, ...validRows.slice().reverse(), otherChart, otherVersion];
assert.deepEqual(rankPracticeRecords(mixedRows, hash, 1).map(value => value.sequence), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
/** 신규 후보의 순위 조건을 바꾼다. - 인수 : fields : 요약 교체값. - 반환값 : 시험 후보. */
function next(fields: Partial<PracticeRecordCandidate["summary"]>): PracticeRecordCandidate {
  return { ...candidate, summary: { ...candidate.summary, completedAtMs: 100, ...fields } };
}
assert.deepEqual(planPracticeRecordSave(next({ totalScore: 91 }), null, mixedRows, 100, 100), { kind: "insert", rank: 10, replaceSequence: 10 });
assert.deepEqual(planPracticeRecordSave(next({ totalScore: 90 }), null, mixedRows, 100, 100), { kind: "outside-top-ten" });
assert.deepEqual(planPracticeRecordSave(next({ totalScore: 91, completedAtMs: 99 }), null, mixedRows, 100, 100), { kind: "outside-top-ten" });
assert.deepEqual(planPracticeRecordSave(next({ totalScore: 101 }), null, mixedRows, 101, 100), { kind: "insert", rank: 1, replaceSequence: 10 });
const nineAndCorrupt = [...validRows.slice(0, 9), corrupt];
assert.deepEqual(planPracticeRecordSave(candidate, null, nineAndCorrupt, 10, 11), { kind: "insert", rank: 10, replaceSequence: null });
assert.deepEqual(planPracticeRecordSave(candidate, null, nineAndCorrupt, 10, 10), { kind: "capacity-reached" });
assert.deepEqual(planPracticeRecordSave(candidate, null, [otherVersion, otherChart], 2, 3), { kind: "insert", rank: 1, replaceSequence: null });
assert.deepEqual(planPracticeRecordSave(candidate, row(1), mixedRows, 100, 100), { kind: "already-saved", sequence: 1 });
assert.deepEqual(planPracticeRecordSave(candidate, corrupt, mixedRows, 100, 100), { kind: "cleanup-required" });
assert.deepEqual(planPracticeRecordSave(candidate, unsupported, mixedRows, 100, 100), { kind: "duplicate-unavailable" });
assert.throws(() => planPracticeRecordSave(candidate, null, [], 0, 0), /capacity/);
const ties = [row(1, { totalScore: 50, completedAtMs: 100, pitchAccuracyPercent: 100 }),
  row(2, { totalScore: 50, completedAtMs: 100, pitchAccuracyPercent: 0 }), row(3, { totalScore: 50, completedAtMs: 101 })];
assert.deepEqual(rankPracticeRecords(ties, hash, 1).map(value => value.sequence), [3, 2, 1]);
// 정확도 보정으로 역전되는 사례와 같은 기준의 실제 Top 10 교체를 확인한다.
const accuracyRows = [
  row(31, { totalScore: 100, pitchAccuracyPercent: 100, timingAccuracyPercent: 100 }),
  row(32, { totalScore: 104, pitchAccuracyPercent: 98, timingAccuracyPercent: 98 }),
  row(33, { totalScore: 105, pitchAccuracyPercent: 98, timingAccuracyPercent: 98 }),
];
assert.deepEqual(rankPracticeRecords(accuracyRows, hash, 1).map(value => value.sequence), [33, 31, 32]);
assert.equal(getPracticeRecordRankValue(summary(row(34, { mode: "easy", totalScore: 80, pitchAccuracyPercent: 100, timingAccuracyPercent: null }))), 80, "do not apply Easy multiplier twice");
assert.equal(getPracticeRecordRankValue(summary(row(35, { totalScore: 100, pitchAccuracyPercent: 98, timingAccuracyPercent: null }))), 98, "unmeasured timing is neutral");
assert.equal(getPracticeRecordRankValue(summary(row(36, { totalScore: 100, pitchAccuracyPercent: 100, timingAccuracyPercent: 0 }))), 0);
assert.equal(getPracticeRecordRankValue(summary(row(37, { totalScore: 100, pitchAccuracyPercent: 0, timingAccuracyPercent: 100 }))), 0);
assert.ok(comparePracticeRecords(summary(row(38, { totalScore: 200, pitchAccuracyPercent: 50, timingAccuracyPercent: 100 })),
  summary(row(39, { totalScore: 100, pitchAccuracyPercent: 100, timingAccuracyPercent: 100 }))) < 0, "Score breaks equal rank value");
const weighted = Array.from({ length: 10 }, (_, i) => row(i + 1, { totalScore: 100 + i, pitchAccuracyPercent: 100 - i * 5, timingAccuracyPercent: 100 }));
const weightedNext = next({ totalScore: 104, pitchAccuracyPercent: 98, timingAccuracyPercent: 98 });
assert.deepEqual(planPracticeRecordSave(weightedNext, null, weighted, 100, 100), { kind: "insert", rank: 2, replaceSequence: 10 });
const weightedDisplay = rankPracticeRecords([...weighted.slice(0, 9), { key: 11, value: { ...weightedNext.summary, sequence: 11 } }], hash, 1);
assert.equal(weightedDisplay[1].sequence, 11, "committed display agrees with planned rank");
const groups = collectPracticeRecordGroups([...mixedRows, row(24, { title: "Latest low score", totalScore: 1, completedAtMs: 999 })]);
assert.equal(groups.groups.length, 3);
assert.equal(groups.groups.find(group => group.judgeVersion === 1 && group.chartHash === hash)?.latest.title, "Latest low score");
assert.deepEqual(groups.corruptedKeys, [20]);
assert.equal(groups.unsupportedCount, 1);
assert.equal(collectPracticeRecordGroups([row(1, { title: "Older sequence" }), row(2, { title: "Newer sequence" })]).groups[0].latest.title,
  "Newer sequence", "representative title uses completion then sequence");
assert.deepEqual(collectPracticeRecordGroups([row(40, { chartHash: null }), row(41, { judgeVersion: null })]).corruptedKeys,
  [40, 41], "all-record scan finds rows that cannot enter byChart index");
assert.deepEqual(getPracticeRecordDeletionKeys(mixedRows, hash, 1), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
assert.ok(canCleanupPracticeRecord(corrupt));
assert.ok(canCleanupPracticeRecord(row(20, { title: null })), "changed but still corrupted is eligible");
assert.equal(canCleanupPracticeRecord(row(20)), false);
assert.equal(canCleanupPracticeRecord(unsupported), false);
assert.equal(canCleanupPracticeRecord(null), false);
const keyMismatch = { key: 30, value: row(31).value };
assert.deepEqual(collectPracticeRecordGroups([keyMismatch]).corruptedKeys, [30], "use actual primary key");
const unmodified = structuredClone({ mixedRows, candidate });
planPracticeRecordSave(candidate, null, mixedRows, 14, 100);
collectPracticeRecordGroups(mixedRows);
getPracticeRecordDeletionKeys(mixedRows, hash, 1);
assert.deepEqual({ mixedRows, candidate }, unmodified, "read and plan do not mutate inputs");
console.log("Practice records: codec roundtrip, three error units, UTF-8 limits, ranking, capacity, duplicate and deletion policies passed.");
