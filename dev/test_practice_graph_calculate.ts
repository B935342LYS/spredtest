/** 종료 계산·결과 소유권·포맷 4 검증·대표점 캐시 회귀 검사. */
import assert from "node:assert/strict";
import { baselineFixtures } from "./practice-graph-baseline/fixtures";
import { createPracticeGraphRecorder } from "../src/app/game/graph/data/practice_graph_record";
import { calculatePracticeGraph } from "../src/app/game/graph/calculate/practice_graph_calculate";
import { createPracticeGraphSession } from "../src/app/game/graph/practice_graph_session";
import { createPracticeGraphInput } from "../src/app/game/graph/data/practice_graph_input";
import { isPracticeGraphData, getPracticeGraphByteLength } from "../src/app/game/graph/data/practice_graph_data";
import { preparePracticeGraphTrend } from "../src/app/game/graph/calculate/practice_graph_trend";
import { createPracticeGraphDisplayCollector } from "./practice_graph_test_helpers";
import type { PracticeGraphDataV4 } from "../src/app/game/graph/practice_graph_display_types";

let measured: PracticeGraphDataV4 | undefined;
for (const fixture of baselineFixtures()) {
  const recorder = createPracticeGraphRecorder(fixture.timeline, { mode: fixture.mode, inputSyncMs: 90, displaySyncMs: -10 }, 17);
  const input = createPracticeGraphInput(fixture.timeline, fixture.mode);
  const expected = { pitch: { atMs: [] as number[], error: [] as number[] }, timing: { atMs: [] as number[], error: [] as number[] } };
  let last: number | null = null;
  for (const item of fixture.observations) {
    recorder.observe(item.seconds, item.sample);
    const observation = input.observe(item.seconds, item.sample);
    if (!observation) continue;
    const at = observation.atMs - fixture.timeline.range.startMs;
    if (observation.pitch.kind === "valid") {
      expected.pitch.atMs.push(at); expected.pitch.error.push(item.sample!.selectedSignedErrorCent); last = at;
    }
    if (observation.timing.kind === "valid") {
      last = at;
      if (observation.timing.source === "onset") {
        expected.timing.atMs.push(at); expected.timing.error.push(observation.timing.matchedOffsetMs!);
      }
    }
  }
  const view = recorder.seal();
  const original: number[][] = [];
  view.forEachChunk(chunk => {
    for (const column of Object.values(chunk)) if (typeof column !== "number") original.push(Array.from(column));
  });
  const result = calculatePracticeGraph(view);
  let columnIndex = 0;
  view.forEachChunk(chunk => {
    for (const column of Object.values(chunk)) if (typeof column !== "number") assert.deepEqual(Array.from(column), original[columnIndex++]);
  });
  recorder.dispose();
  assert.equal(result.displayEndMs, last);
  assert.ok(isPracticeGraphData(result));
  const cloned = structuredClone(result);
  assert.deepEqual(cloned, result);
  assert.ok(isPracticeGraphData(cloned));
  for (const series of ["pitch", "timing"] as const) {
    assert.deepEqual(Array.from(result.scatter[series].atMs), expected[series].atMs);
    assert.deepEqual(Array.from(result.scatter[series].error), expected[series].error);
    assert.equal(result.scatter[series].originalCount, expected[series].atMs.length);
    assert.equal(result.scatter[series].sampled, false);
  }
  assert.equal(getPracticeGraphByteLength(result), 11 * result.rows.atMs.length + 37 * result.features.atMs.length +
    16 * (expected.pitch.atMs.length + expected.timing.atMs.length));
  assert.strictEqual(preparePracticeGraphTrend(result), preparePracticeGraphTrend(result));
  assert.deepEqual(preparePracticeGraphTrend(result), preparePracticeGraphTrend(cloned));
  if (fixture.mode === "standard" && result.scatter.timing.atMs.length > 2) measured = result;
}
assert.ok(measured);
// 외부 자료의 단위·길이·상태·버퍼 소유권 위반은 거부한다.
for (const mutate of [
  (d: PracticeGraphDataV4) => { d.scatter.pitch.error[0] = 600; },
  (d: PracticeGraphDataV4) => { d.scatter.pitch.error[0] = -600.01; },
  (d: PracticeGraphDataV4) => { d.scatter.timing.error[0] = 501; },
  (d: PracticeGraphDataV4) => { d.scatter.pitch.atMs[0] = NaN; },
  (d: PracticeGraphDataV4) => { d.scatter.timing.atMs[1] = d.scatter.timing.atMs[0]; },
  (d: PracticeGraphDataV4) => { d.scatter.pitch.atMs[0] = -1; },
  (d: PracticeGraphDataV4) => { d.scatter.pitch.originalCount++; },
  (d: PracticeGraphDataV4) => { d.scatter.pitch.error = new Float64Array(0); },
  (d: PracticeGraphDataV4) => { d.scatter.pitch.error = new Float64Array(d.scatter.pitch.error.length + 1).subarray(1); },
  (d: PracticeGraphDataV4) => { d.judgeMode = "easy"; },
  (d: PracticeGraphDataV4) => { d.displayEndMs = null; },
  (d: PracticeGraphDataV4) => { d.displayEndMs = d.rangeEndMs - d.rangeStartMs; },
  (d: PracticeGraphDataV4) => { d.rows.series[0] = 2; },
  (d: PracticeGraphDataV4) => { d.rows.series = new Uint8Array(d.rows.value.buffer); },
]) {
  const invalid: PracticeGraphDataV4 = structuredClone(measured); mutate(invalid); assert.equal(isPracticeGraphData(invalid), false);
}
assert.equal(isPracticeGraphData({ ...measured, judgeMode: "unknown" }), false);
assert.equal(isPracticeGraphData({ ...measured, scatter: { ...measured.scatter, pitch: { ...measured.scatter.pitch, sampled: true } } }), false);

// 100점 이하 전부 선택, 초과 시 동률은 먼저 나온 실제 점을 선택한다.
for (const count of [0, 1, 100, 101, 1000]) {
  const collector = createPracticeGraphDisplayCollector(0, 100000, false);
  for (let i = 0; i < count; i++) collector.addPoint({ series: "pitch", atMs: i, rawAccuracy: .5, shortMean: null, breakBefore: false });
  const data = collector.finish(), selected = preparePracticeGraphTrend(data);
  assert.equal(selected.timing.length, 0);
  assert.ok(selected.pitch.length <= 100);
  if (count <= 100) assert.deepEqual(Array.from(selected.pitch), Array.from({ length: count }, (_, i) => i));
  if (count > 100) { assert.equal(selected.pitch[0], 0); assert.equal(selected.pitch.at(-1), count - 1); }
  if (count === 101) { assert.ok(selected.pitch.includes(50)); assert.ok(!selected.pitch.includes(51)); }
  assert.strictEqual(selected, preparePracticeGraphTrend(data));
}

// 구간 시작을 빼서 보관하며 완료/폐기 후 원본이 해제된다. 두 번째 완료는 재계산하지 않는다.
const timeline = { range: { startMs: 1000, endMs: 2000 }, sounding: [{ startMs: 1000, endMs: 2000 }], rests: [] };
const fixtureSample = baselineFixtures().flatMap(f => f.observations).find(o => o.sample?.scoreEligible)!.sample!;
const session = createPracticeGraphSession(timeline, "standard", 90, -10);
session.observe(1, fixtureSample);
assert.equal(session.getRecordStats().length, 1);
const data = session.finish();
assert.equal(data.scatter.pitch.atMs[0], 0);
assert.equal(session.getRecordStats().allocatedBytes, 0);
assert.throws(() => session.finish(), /closed/);
session.dispose(); session.dispose();
assert.ok(isPracticeGraphData(data));
const cancelled = createPracticeGraphSession(timeline, "standard");
cancelled.observe(1, fixtureSample); cancelled.dispose();
assert.equal(cancelled.getRecordStats().allocatedBytes, 0);
assert.throws(() => cancelled.finish(), /closed/);
console.log("Practice graph calculation: scatter equivalence, independent buffers, format 4, representative cache, lifecycle passed.");

// 추가 속성은 null/숫자여도 예외 없이 거부하고 용량 집계는 정의한 배열만 사용한다.
for (const group of ["rows", "features", "pitch", "timing"] as const) for (const extra of [null, 5, new Uint8Array(1)]) {
  const changed: PracticeGraphDataV4 = structuredClone(measured);
  const target = group === "rows" || group === "features" ? changed[group] : changed.scatter[group];
  Object.assign(target, { extra });
  assert.equal(isPracticeGraphData(changed), false);
  assert.equal(getPracticeGraphByteLength(changed), getPracticeGraphByteLength(measured));
}
assert.equal(isPracticeGraphData(new Proxy({}, { get() { throw new Error("broken"); } })), false);
// 저장 DTO 바깥에 배열·런타임 참조가 붙으면 논리 용량과 실제 복제 대상이 달라지므로 거부한다.
for (const extra of [null, new Uint8Array(1024), { pending: true }]) {
  assert.equal(isPracticeGraphData({ ...measured, extra }), false);
  assert.equal(isPracticeGraphData({ ...measured, scatter: { ...measured.scatter, extra } }), false);
}
const hiddenField = structuredClone(measured);
Object.defineProperty(hiddenField, "hidden", { value: 1 });
assert.equal(isPracticeGraphData(hiddenField), false);
const symbolField = { ...measured, [Symbol("runtime")]: true };
assert.equal(isPracticeGraphData(symbolField), false);
const missingField = { ...measured };
Reflect.deleteProperty(missingField, "displayCompressed");
assert.equal(isPracticeGraphData(missingField), false);
const pair = createPracticeGraphDisplayCollector(0, 100, true);
pair.addPoint({ series: "timing", atMs: 0, rawAccuracy: 0, shortMean: null, breakBefore: false });
pair.addPoint({ series: "pitch", atMs: 0, rawAccuracy: 0, shortMean: null, breakBefore: false });
const sameTime = pair.finish();
assert.deepEqual(Array.from(sameTime.rows.series), [0, 1]);
assert.deepEqual(Array.from(sameTime.rows.value), [0, 0]);
assert.equal(sameTime.displayEndMs, 0);
assert.ok(isPracticeGraphData(sameTime));
const reversed = structuredClone(sameTime); reversed.rows.series.reverse();
assert.equal(isPracticeGraphData(reversed), false);
