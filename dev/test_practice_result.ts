/** 시작 스냅샷·최종 점수·그래프 소유권·오류 격리를 검사한다. */
import assert from "node:assert/strict";
import { createPracticeStartConditions, buildPracticeResult } from "../src/app/game/result/practice_result_builder";
import { createEmptyGameScoreSummary } from "../src/app/game/game_types";
import { finalizePracticeScore, PRACTICE_JUDGE_VERSION } from "../src/app/game/practice_score";
import { createPracticeGraphDisplayCollector } from "./practice_graph_test_helpers";
import type { TrackId } from "../src/core/score/types";

const tracks: TrackId[] = ["basic"];
const difficulty = { basic: 1, optional: 2, extra: 3 };
const source = { title: " Song A ", artist: " Artist A ", mode: "standard" as const,
  activeTrackIds: tracks, effectiveTrackDifficulty: difficulty };
const start = createPracticeStartConditions(source), again = createPracticeStartConditions(source);
assert.notStrictEqual(start, again);
assert.notStrictEqual(start.activeTrackIds, again.activeTrackIds);
source.title = "Song B"; tracks.push("extra"); difficulty.basic = 99;
assert.equal(start.title, " Song A "); assert.deepEqual(start.activeTrackIds, ["basic"]);
assert.equal(start.effectiveTrackDifficulty.basic, 1);

const summary = { ...createEmptyGameScoreSummary(), score: 100.4, effectBonusScore: 20.4,
  perfectCount: 2, bestCombo: 2, accuracyPercent: 98.1234, timingOnTimeCount: 1, timingAccuracyPercent: 100 };
const before = structuredClone(summary);
for (const [mode, score] of [["easy", 80], ["standard", 100], ["pro", 151]] as const) {
  assert.equal(finalizePracticeScore(summary, mode), score);
  const result = buildPracticeResult(createPracticeStartConditions({ ...start, mode }), summary, { kind: "missing" });
  assert.equal(result.totalScore, score); assert.equal(result.effectBonusScore, 20.4);
  assert.equal(result.pitchAccuracyPercent, 98.1234); assert.equal(result.fullCombo, true);
  assert.equal(result.timingAccuracyPercent, mode === "easy" ? null : 100);
  assert.equal(result.judgeVersion, PRACTICE_JUDGE_VERSION);
}
assert.deepEqual(summary, before);
const empty = createEmptyGameScoreSummary();
assert.equal(buildPracticeResult(start, empty, { kind: "missing" }).timingAccuracyPercent, null);
assert.equal(buildPracticeResult(start, { ...empty, timingMissCount: 1 }, { kind: "missing" }).timingAccuracyPercent, 0);
assert.equal(buildPracticeResult(start, empty, { kind: "missing" }).fullCombo, false);
// Trem 합성 OnTime은 산점도가 비어도 유효한 타이밍 집계다.
const collector = createPracticeGraphDisplayCollector(0, 1000, true);
collector.addPoint({ series: "pitch", atMs: 0, rawAccuracy: 0, shortMean: null, breakBefore: false });
const graph = collector.finish(), graphBefore = structuredClone(graph);
const result = buildPracticeResult(start, summary, { kind: "data", data: graph });
assert.equal(result.graph.kind, "data");
if (result.graph.kind === "data") assert.strictEqual(result.graph.data, graph);
assert.equal(result.title, "Song A"); assert.equal(result.artist, "Artist A");
// 저장 대기 중 소비자가 점수·집계·그래프 상태를 바꾸지 못한다. 복제 후에도 표시값은 같다.
assert.equal(Reflect.set(result, "totalScore", 999), false);
assert.equal(Reflect.set(result.pitchCounts, "perfect", 999), false);
assert.equal(Reflect.set(result.timingCounts, "onTime", 999), false);
assert.equal(Reflect.set(result.effectCounts, "gliss", 999), false);
assert.equal(Reflect.set(result.graph, "kind", "error"), false);
assert.equal(Reflect.set(result.activeTrackIds, "0", "extra"), false);
assert.equal(Reflect.set(result.effectiveTrackDifficulty, "basic", 999), false);
assert.deepEqual(structuredClone(result), result);
assert.equal(result.totalScore, 100);
summary.perfectCount = 0;
assert.equal(result.pitchCounts.perfect, 2);
assert.deepEqual(graph, graphBefore);
for (const data of [null, { ...graph, judgeMode: "pro" }, { ...graph, rows: { ...graph.rows, extra: null } }]) {
  const failed = buildPracticeResult(start, before, { kind: "data", data });
  assert.equal(failed.graph.kind, "error"); assert.equal(failed.totalScore, 100);
}
assert.equal(buildPracticeResult(start, before, { kind: "error" }).graph.kind, "error");
assert.equal(buildPracticeResult(createPracticeStartConditions({ ...start, title: " ", artist: "" }), before, { kind: "missing" }).title, "unknown");
console.log("Practice result: snapshots, 80/100/151 final scores, missing vs zero, graph ownership and error isolation passed.");
