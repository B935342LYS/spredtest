/** 부호 전달의 기존 판정 보존과 새 공통 기록의 정규화·소유권 경계를 검사한다. */
import assert from "node:assert/strict";
import { canChangeGameSync } from "../src/app/game/game_types";
import type { GameModeState, GameJudgeTarget, GamePitchFrame } from "../src/app/game/game_types";
import { judgeGameScoringSample, normalizeGameTrackDifficulty } from "../src/app/game/game_judge";
import { createPracticeGraphInput } from "../src/app/game/graph/data/practice_graph_input";
import { createPracticeGraphRecorder } from "../src/app/game/graph/data/practice_graph_record";
import { getPracticeGraphRestsBetween, hasPracticeGraphRestBetween, isPracticeGraphSounding } from "../src/app/game/graph/data/practice_graph_timeline";
import { baselineFixtures, createBaselineFixture } from "./practice-graph-baseline/fixtures";
import type { PracticeGraphRecordChunk } from "../src/app/game/graph/practice_graph_record_types";

const modes: GameModeState["kind"][] = ["off", "ready", "preparing", "countdown", "playing", "paused", "finished", "error"];
for (const kind of modes) for (const busy of ["idle", "loading"]) for (const outputSyncError of [undefined, "failed"]) {
  assert.equal(canChangeGameSync({ gameMode: { kind }, busy: { kind: busy }, outputSyncError }),
    (kind === "off" || kind === "ready") && busy === "idle" && outputSyncError === undefined);
}

const target: GameJudgeTarget = { eventId: "a", trackId: "basic", startSeconds: 0, endSeconds: 100,
  targetMidi: 69, targetCentOffset: 0, attackRequired: false };
const frame: GamePitchFrame = { capturedAtMs: 0, frequencyHz: 440, rawFrequencyHz: 440, midi: 69,
  centOffset: 0, clarity: 1, rms: .1, isVoiced: true, rejectReason: null };
const difficulty = normalizeGameTrackDifficulty();
// 과거 절대 거리 산식과 비트 단위 number 결과를 대조한다. +600/-600은 모두 -600이다.
for (const mode of ["easy", "standard", "pro"] as const) {
  for (const delta of [-3600, -1800, -1200, -600.000001, -600, -599.999999, -200, -100, -60, -50, -30, -0, 0, 30, 50, 60, 100, 200, 599.999999, 600, 600.000001, 1200, 1800, 3600]) {
    const sample = judgeGameScoringSample({ ...frame, centOffset: delta }, [target], 1, difficulty, undefined, mode)!;
    const actualDelta = (69 * 100 + delta) - 69 * 100;
    const wrapped = Math.abs(actualDelta) % 1200;
    const legacy = Math.min(wrapped, 1200 - wrapped);
    assert.equal(sample.selectedErrorCent, legacy);
    assert.equal(Math.abs(sample.selectedSignedErrorCent), legacy);
    assert.ok(sample.selectedSignedErrorCent >= -600 && sample.selectedSignedErrorCent < 600);
    assert.equal(Object.is(sample.selectedSignedErrorCent, -0), false);
    if (legacy === 600) assert.equal(sample.selectedSignedErrorCent, -600);
    if (legacy > 0 && Math.abs(actualDelta) < 600) assert.equal(Math.sign(sample.selectedSignedErrorCent), Math.sign(actualDelta));
    const limits = mode === "pro" ? [30, 60, 100] : [50, 100, 200];
    assert.equal(sample.rawPitchLabel, legacy < limits[0] ? "Perfect" : legacy < limits[1] ? "Ok" : legacy < limits[2] ? "Bad" : "Miss");
  }
  // 양/음 동률은 후보의 기존 순서를 유지하며 음수 후보를 무조건 우선하지 않는다.
  const high = { ...target, eventId: "high", targetCentOffset: 50 };
  const low = { ...target, eventId: "low", targetCentOffset: -50 };
  assert.equal(judgeGameScoringSample(frame, [low, high], 1, difficulty, undefined, mode)!.targetEventId, "low");
  assert.equal(judgeGameScoringSample(frame, [high, low], 1, difficulty, undefined, mode)!.targetEventId, "high");
  assert.equal(judgeGameScoringSample(frame, [high, { ...low, targetCentOffset: -20 }], 1, difficulty, undefined, mode)!.targetEventId, "low");
}

const pitchGrades = { Perfect: 1, Ok: 2, Bad: 3, Miss: 4 };
const timingGrades = { onTime: 1, early: 2, late: 3, bad: 4, miss: 5 };
for (const fixture of baselineFixtures()) {
  const conditions = { mode: fixture.mode, inputSyncMs: 0, displaySyncMs: 0 };
  const recorder = createPracticeGraphRecorder(fixture.timeline, conditions, 17);
  conditions.inputSyncMs = 200;
  const input = createPracticeGraphInput(fixture.timeline, fixture.mode);
  const expected: { observation: NonNullable<ReturnType<typeof input.observe>>; sample: typeof fixture.observations[number]["sample"] }[] = [];
  for (const item of fixture.observations) {
    const observation = input.observe(item.seconds, item.sample);
    assert.equal(recorder.observe(item.seconds, item.sample), observation !== null);
    if (observation) expected.push({ observation, sample: item.sample });
  }
  const stats = recorder.getStats();
  assert.equal(stats.usedBytes, expected.length * 37);
  assert.equal(stats.capacity, Math.ceil(expected.length / 17) * 17);
  assert.equal(stats.allocatedBytes, stats.capacity * 37);
  const view = recorder.seal();
  assert.equal(view.conditions.inputSyncMs, 0);
  assert.equal(view.length, expected.length);
  assert.equal(recorder.getStats().registeredTargets, 0);
  assert.throws(() => recorder.seal());
  assert.throws(() => recorder.observe(0, null));
  const ids = new Map<string, number>();
  const usedIds = new Set<number>();
  let index = 0, bytes = 0;
  view.forEachChunk(chunk => {
    for (const [key, column] of Object.entries(chunk)) if (key !== "length") bytes += (column as PracticeGraphRecordChunk["atMs"]).byteLength;
    for (let i = 0; i < chunk.length; i++) {
      const { observation: o, sample } = expected[index++];
      assert.equal(chunk.atMs[i], o.atMs);
      assert.equal(chunk.boundaryFlags[i], (o.restsBefore.length ? 1 : 0) | (isPracticeGraphSounding(fixture.timeline, o.atMs) ? 2 : 0) | (o.collectionGapBefore ? 4 : 0));
      const p = o.pitch, t = o.timing;
      assert.equal(chunk.pitchState[i], p.kind === "valid" ? 1 : p.kind === "rest" ? 2 : p.reason === "attackRequired" ? 3 : 0);
      assert.equal(chunk.timingState[i], t.kind === "valid" ? t.source === "trem" ? 2 : 1 : t.kind === "rest" ? 3 : t.kind === "noOnset" ? 5 : t.kind === "disabled" ? 6 : t.reason === "attackRequired" ? 4 : 0);
      assert.equal(chunk.pitchGrade[i], p.kind === "valid" ? pitchGrades[p.label] : 0);
      assert.equal(chunk.timingGrade[i], t.kind === "valid" ? timingGrades[t.grade] : 0);
      assert.equal(chunk.pitchErrorCent[i], p.kind === "valid" ? sample!.selectedSignedErrorCent : 0);
      assert.equal(chunk.timingErrorMs[i], t.kind === "valid" && t.source === "onset" ? t.matchedOffsetMs : 0);
      for (const [value, id] of [[p, chunk.pitchTargetId[i]], [t, chunk.timingTargetId[i]]] as const) {
        if (value.kind !== "valid") { assert.equal(id, 0); continue; }
        const key = JSON.stringify([value.trackId, value.targetId]);
        if (ids.has(key)) assert.equal(id, ids.get(key));
        else { assert.ok(id > 0 && !usedIds.has(id)); ids.set(key, id); usedIds.add(id); }
      }
    }
    // 마지막 청크의 여유 공간은 읽기 대상에서 제외하고 초기값인지 별도로 확인한다.
    for (let i = chunk.length; i < chunk.atMs.length; i++) assert.equal(chunk.atMs[i], 0);
  });
  assert.equal(index, expected.length);
  assert.equal(bytes, stats.allocatedBytes);
  recorder.dispose(); recorder.dispose();
  assert.equal(recorder.getStats().allocatedBytes, 0);
  assert.equal(recorder.getStats().registeredTargets, 0);
  assert.throws(() => view.forEachChunk(() => {}));
  assert.throws(() => recorder.seal());
}

// 쉼 존재 검사와 기존 배열 결과의 의미를 범위 경계 전후에서 대조한다.
const fixture = createBaselineFixture("ownership", 30, "standard");
const timeline = { ...fixture.timeline, rests: [{ startMs: 100, endMs: 200 }, { startMs: 201, endMs: 500 }] };
for (const from of [0, 100, 150, 200, 201, 499, 500]) for (const to of [0, 100, 150, 200, 201, 499, 500, 501]) {
  assert.equal(hasPracticeGraphRestBetween(timeline, from, to), getPracticeGraphRestsBetween(timeline, from, to).length > 0);
}
const record = createPracticeGraphRecorder(fixture.timeline, { mode: "standard", inputSyncMs: 0, displaySyncMs: 0 }, 2);
assert.throws(() => record.observe(NaN, null));
assert.equal(record.observe(-1, null), false);
assert.equal(record.observe(3, null), false);
const inputSample = structuredClone(fixture.observations[0].sample)!;
const saved = structuredClone(inputSample);
record.observe(1, inputSample);
assert.deepEqual(inputSample, saved);
inputSample.selectedSignedErrorCent = 99;
assert.equal(record.observe(1, null), false);
assert.throws(() => record.observe(.9, null));
record.observe(1.1, null); record.observe(1.2, null);
assert.equal(record.getStats().capacity, 4);
const view = record.seal();
view.forEachChunk(chunk => { if (chunk.atMs[0] === 1000) assert.equal(chunk.pitchErrorCent[0], saved.selectedSignedErrorCent); });
record.dispose();
const cancelled = createPracticeGraphRecorder(fixture.timeline, { mode: "easy", inputSyncMs: 0, displaySyncMs: 0 });
cancelled.observe(0, fixture.observations[0].sample); cancelled.dispose(); cancelled.dispose();
assert.throws(() => cancelled.seal());
assert.equal(cancelled.getStats().capacity, 0);
console.log("Practice graph record: signed boundaries, legacy input equivalence, 37-byte chunks, seal/dispose passed.");
