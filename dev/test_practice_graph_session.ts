/** 실제 입력 변환부터 최종 DTO까지 재생 세션 경계 검사. */
import assert from "node:assert/strict";
import { createPracticeGraphSession } from "../src/app/game/graph/practice_graph_session";
import { isPracticeGraphData } from "../src/app/game/graph/data/practice_graph_data";
import type { GameScoringSampleResult } from "../src/app/game/game_types";
import type { PracticeGraphTimeline } from "../src/app/game/graph/practice_graph_types";

/** 판정 결과 fixture. - 인수 : at : 초. - 인수 : onset : 새 타이밍 여부. - 반환값 : 독립 결과. */
function sample(at: number, onset = true): GameScoringSampleResult {
  return { targetEventId: `note-${at}`, targetStartSeconds: at, trackId: "basic", scoreSeconds: at,
    targetMidi: 69, targetCentOffset: 0, selectedErrorCent: 0, selectedSignedErrorCent: 0, matchedOffsetMs: onset ? 0 : null, pitchAccuracy: 1, rawPitchLabel: "Perfect", label: "Perfect", status: "hit",
    scoreEligible: true, scoreBlockedReason: null, scoreContribution: 100,
    timing: { kind: "none", offsetMs: null }, timingOnsetId: onset ? at * 1000 : null, timingJudgedEventId: onset ? `note-${at}` : null };
}
const timeline: PracticeGraphTimeline = { range: { startMs: 0, endMs: 3000 }, sounding: [{ startMs: 0, endMs: 3000 }], rests: [] };

// 누락 횟수와 무관하게 실제 점만 보존하며 보간 범위는 만들지 않는다.
for (const count of [1, 2, 3, 4]) {
  const session = createPracticeGraphSession(timeline, "standard");
  const original = sample(0);
  const before = structuredClone(original);
  session.observe(0, original);
  for (let i = 1; i <= count; i += 1) session.observe(i / 10, null);
  session.observe((count + 1) / 10, sample((count + 1) / 10));
  const result = session.finish();
  assert.equal(isPracticeGraphData(result), true);
  assert.ok(result.rows.series.every(series => series === 0 || series === 1));
  assert.deepEqual(original, before);
}
for (const excluded of [true, false]) {
  const session = createPracticeGraphSession(timeline, "standard");
  session.observe(0, sample(0));
  if (excluded) session.observe(0.1, { ...sample(0.1), scoreEligible: false, scoreBlockedReason: "attackRequired" });
  session.observe(0.4, sample(0.4));
  const result = session.finish();
  assert.ok(result.rows.series.every(series => series === 0 || series === 1));
}

// 쉼의 인정 타이밍도 실제 관측 시각에 두며 표시에서 별도 공백을 만들지 않는다.
const restTimeline: PracticeGraphTimeline = { range: { startMs: 0, endMs: 3000 },
  sounding: [{ startMs: 0, endMs: 500 }, { startMs: 550, endMs: 3000 }], rests: [{ startMs: 500, endMs: 550 }] };
const reordered = createPracticeGraphSession(restTimeline, "standard");
reordered.observe(0.4, sample(0.4));
reordered.observe(0.51, { ...sample(0.51), targetStartSeconds: 0.55 });
reordered.observe(0.54, { ...sample(0.54), targetStartSeconds: 0.2 });
reordered.observe(0.6, sample(0.6));
const reorderedData = reordered.finish();
assert.equal(isPracticeGraphData(reorderedData), true);
const timingTimes = Array.from(reorderedData.rows.atMs).filter((_, i) => reorderedData.rows.series[i] === 1);
assert.deepEqual(timingTimes, [400, 510, 540, 600]);
assert.equal(reorderedData.rows.series.includes(16), false);

// 정상 noOnset은 타이밍 표본/미측정 구간을 만들지 않는다. Easy는 타이밍을 모두 숨긴다.
for (const mode of ["standard", "easy"] as const) {
  const session = createPracticeGraphSession(timeline, mode);
  for (let i = 0; i < 20; i += 1) session.observe(i / 10, sample(i / 10, false));
  const result = session.finish();
  assert.equal(isPracticeGraphData(result), true);
  assert.ok(result.rows.series.every((value) => value === 0));
}

// 정상 noOnset 뒤에 생긴 입력 무효는 앞의 정상 부재까지 미측정으로 확대하지 않는다.
const absentThenMissing = createPracticeGraphSession(timeline, "standard");
for (let i = 0; i <= 20; i += 1) absentThenMissing.observe(i / 10, i === 10 ? null : sample(i / 10, i === 0 || i === 20));
const absentData = absentThenMissing.finish();
const actualTiming = Array.from(absentData.rows.atMs).filter((_, i) => absentData.rows.series[i] === 1);
assert.deepEqual(actualTiming, [0, 2000]);

// 일시정지 동안 실제 경과시간은 전달하지 않는다. 동일 악보 시각 중복은 무시되며 새 세션에는 남지 않는다.
const paused = createPracticeGraphSession(timeline, "easy");
paused.observe(0, sample(0)); paused.observe(0.1, sample(0.1));
paused.observe(0.1, sample(0.1)); paused.observe(0.2, sample(0.2));
assert.equal(paused.finish().rows.atMs.length, 3);
const cancelled = createPracticeGraphSession(timeline, "standard");
cancelled.observe(0, sample(0)); cancelled.dispose();
assert.throws(() => cancelled.finish(), /closed/);
const restarted = createPracticeGraphSession(timeline, "standard");
restarted.observe(0, { ...sample(0), rawPitchLabel: "Miss", selectedErrorCent: 200, selectedSignedErrorCent: 200 });
const restartData = restarted.finish();
assert.equal(restartData.rows.value[0], 1379);

// 1시간 발음 구간에서도 노트 길이에 따른 정렬 대기는 발생하지 않는다.
const long = createPracticeGraphSession({ range: { startMs: 0, endMs: 3600000 }, sounding: [{ startMs: 0, endMs: 3600000 }], rests: [] }, "standard");
for (let i = 0; i < 36000; i += 1) {
  long.observe(i / 10, sample(i / 10));
}
const longData = long.finish();
assert.equal(isPracticeGraphData(longData), true);
assert.ok(longData.rows.atMs.length <= 1000);
assert.equal(long.getRecordStats().allocatedBytes, 0);
console.log("Practice graph session: 1h result and record release passed.");
