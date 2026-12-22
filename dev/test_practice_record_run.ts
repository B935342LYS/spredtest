/** 실행 소유권과 정상 완료의 저장 자격을 검사한다. */
import assert from "node:assert/strict";
import { createPracticeRecordService } from "../src/app/game/records/practice_record_service";
import type { PracticeCompletion } from "../src/app/game/records/practice_record_types";
import { buildPracticeResult, createPracticeStartConditions } from "../src/app/game/result/practice_result_builder";
import { createEmptyGameScoreSummary } from "../src/app/game/game_types";

const conditions = createPracticeStartConditions({ title: "Run", artist: "Artist", mode: "easy",
  activeTrackIds: ["basic"], effectiveTrackDifficulty: { basic: 1, optional: 2, extra: 3 } });
const input = { conditions, startSeconds: 0, isRangePractice: false, chartDurationMs: 1000, chartNoteCount: 3 };
const result = buildPracticeResult(conditions, { ...createEmptyGameScoreSummary(), missCount: 1 }, { kind: "error" });
const completions: PracticeCompletion[] = [];
const service = createPracticeRecordService(completion => {
  completions.push(completion);
  assert.equal(service.completeRun(completion.run, completion.reason, 999, result), false, "reentrant completion");
});
const cancelled = service.prepareRun(input);
assert.equal(service.completeRun(cancelled, "targets-complete", 100, result), false, "not actually started");
assert.equal(service.confirmStart(cancelled, 0.5), false, "wrong origin");
service.discardRun();
assert.equal(service.confirmStart(cancelled, 0), false, "cancelled start");
const obsolete = service.prepareRun(input);
const run = service.prepareRun(input);
assert.notEqual(run.runId, obsolete.runId);
assert.match(run.runId, /^[0-9a-f-]{36}$/);
assert.ok(Object.isFrozen(run));
assert.equal(service.confirmStart(obsolete, 0), false, "superseded request");
assert.equal(service.confirmStart(run, 0), true);
assert.equal(service.confirmStart(run, 0), false, "start confirmed only once");
assert.equal(service.completeRun(run, "playback-end", 123, result), true);
assert.equal(service.completeRun(run, "targets-complete", 456, result), false);
assert.equal(completions.length, 1);
assert.equal(completions[0].completedAtMs, 123);
assert.equal(completions[0].result, result, "reuse result and graph references");
assert.deepEqual(completions[0].eligibility, { kind: "eligible" }, "all Miss, zero score, graph error remain eligible");
const stopped = service.prepareRun(input);
service.confirmStart(stopped, 0);
service.discardRun();
assert.equal(service.completeRun(stopped, "targets-complete", 789, result), false, "Stop or mode exit discards run");
assert.equal(completions.length, 1);
console.log("Practice record run ownership tests passed.");
