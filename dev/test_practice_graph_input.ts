/** Practice 그래프 입력 계약과 기존 판정 경계의 회귀 검사. test:game에서 함께 실행한다. */
import assert from "node:assert/strict";
import type { AnalysisResult, NoteEvent } from "../src/core/analyze/types";
import type { TrackId } from "../src/core/score/types";
import type { TickTimeMapper } from "../src/audio/audio_types";
import { numberToTimeFraction, timeFractionToNumber } from "../src/audio/tick_time_mapper";
import {
  applyGameScoringSample, collectGameJudgeTargetsAtSeconds, judgeGameScoringSample,
  type GameTimingJudgeOptions,
} from "../src/app/game/game_judge";
import { createEmptyGameScoreSummary } from "../src/app/game/game_types";
import type { GamePitchFrame, PracticeJudgeMode } from "../src/app/game/game_types";
import { createPracticeGraphInput } from "../src/app/game/graph/data/practice_graph_input";
import {
  buildPracticeGraphTimeline, getPracticeGraphRestsBetween, isPracticeGraphSounding,
} from "../src/app/game/graph/data/practice_graph_timeline";

// 초 단위 fixture를 tick과 1:1 대응시켜 판정 경계 기대값을 직접 읽을 수 있게 한다.
const mapper: TickTimeMapper = {
  /** tick 값을 초로 읽는다. - 인수 : tick : fixture tick. - 반환값 : 초. */
  tickToSeconds: timeFractionToNumber,
  /** 초를 tick으로 만든다. - 인수 : seconds : 초. - 반환값 : fixture tick. */
  secondsToTick: numberToTimeFraction,
  /** fixture 길이. - 인수 : 없음. - 반환값 : 10초. */
  getDurationSeconds: () => 10,
};
const difficulty = { basic: 1, optional: 2, extra: 3 };

/**
 * 원래 발음 구간을 가진 최소 NoteEvent를 만든다.
 * - 인수 : id : 대상 식별자
 * - 인수 : start : 시작 초
 * - 인수 : end : 배타적 종료 초
 * - 인수 : trackId : 대상 트랙
 * - 반환값 : A4 note
 */
function note(id: string, start: number, end: number, trackId: TrackId = "basic"): NoteEvent {
  return {
    eventKind: "note", eventId: id, trackId,
    time: { startTick: numberToTimeFraction(start), endTick: numberToTimeFraction(end) },
    sourceCells: [{ rowId: "a4", col: 0 }], text: "", displayTextAnchors: [],
    display: { rowId: "a4", centOffset: 0 }, sound: { midi: 69, centOffset: 0 },
    effects: [], glissAnchors: [],
  };
}

/**
 * 트랙별 analyzer fixture를 만든다.
 * - 인수 : notes : 실제 note 목록
 * - 반환값 : graph 및 기존 judge 공용 입력
 */
function analysis(notes: NoteEvent[]): AnalysisResult {
  return {
    timingTimeline: [], dynamicsTimeline: [], analysisIssues: [],
    trackResults: (["basic", "optional", "extra"] as const).map((trackId) => ({
      trackId, events: notes.filter((event) => event.trackId === trackId),
    })),
  };
}

/**
 * 유효한 pitch 입력 fixture를 만든다.
 * - 인수 : centOffset : A4 기준 cents
 * - 반환값 : 기존 판정기가 받는 유효 frame
 */
function frame(centOffset = 0): GamePitchFrame {
  return {
    capturedAtMs: 0, rawFrequencyHz: 440, frequencyHz: 440, midi: 69, centOffset,
    clarity: 1, rms: 0.1, isVoiced: true, rejectReason: null,
  };
}

/**
 * 실제 onset과 이미 충족한 attack을 선택해 판정 옵션을 만든다.
 * - 인수 : onsetSeconds : onset 시각 또는 없음
 * - 인수 : satisfied : attack이 이미 확인된 대상
 * - 반환값 : 외부 판정 상태
 */
function timing(onsetSeconds: number | null, satisfied: string[] = []): GameTimingJudgeOptions {
  return {
    onsetCandidates: onsetSeconds === null ? [] : [{ id: 1, scoreSeconds: onsetSeconds, midi: 69, centOffset: 0 }],
    consumedOnsetIds: new Set(), judgedEventIds: new Set(), attackSatisfiedEventIds: new Set(satisfied),
  };
}

/**
 * fixture도 수동 sample 대신 제품 판정기를 거친다.
 * - 인수 : source : 원본 이벤트
 * - 인수 : at : 판정 시각 초
 * - 인수 : options : 실제 판정 옵션
 * - 인수 : cents : 음정 오차
 * - 인수 : mode : 판정 모드
 * - 반환값 : null이 아닌 실제 채점 sample
 */
function judge(source: AnalysisResult, at: number, options: GameTimingJudgeOptions, cents = 0,
  mode: PracticeJudgeMode = "standard") {
  const sample = judgeGameScoringSample(frame(cents),
    collectGameJudgeTargetsAtSeconds(source, ["basic", "optional"], mapper, at),
    at, difficulty, options, mode);
  assert.ok(sample);
  return sample;
}

// 원래 note 종료 후 grace 후보가 있어도 실제 쉼은 사라지지 않는다.
const separated = analysis([note("first", 0, 1), note("second", 1.05, 3)]);
const timeline = buildPracticeGraphTimeline(separated, ["basic"], mapper, { startMs: 0, endMs: 4000 });
assert.deepEqual(timeline.rests, [{ startMs: 1000, endMs: 1050 }, { startMs: 3000, endMs: 4000 }]);
assert.ok(collectGameJudgeTargetsAtSeconds(separated, ["basic"], mapper, 1.025).length > 0);
assert.equal(isPracticeGraphSounding(timeline, 1000), false);
assert.equal(isPracticeGraphSounding(timeline, 1050), true);
assert.equal(isPracticeGraphSounding(timeline, 3000), false);
assert.deepEqual(getPracticeGraphRestsBetween(timeline, 950, 1100), [{ startMs: 1000, endMs: 1050 }]);
const crossing = createPracticeGraphInput(timeline, "standard");
crossing.observe(0.95, judge(separated, 0.95, timing(null, ["first"])));
const afterRest = crossing.observe(1.1, judge(separated, 1.1, timing(1.05)));
assert.deepEqual(afterRest?.restsBefore, [{ startMs: 1000, endMs: 1050 }]);
assert.equal(afterRest?.collectionGapBefore, false);

// 동시 발음·비활성 트랙·인접 경계·연습 범위 잘라내기를 확인한다.
const covered = analysis([...separated.trackResults[0].events as NoteEvent[], note("cover", 0.9, 1.2, "optional")]);
const coveredTimeline = buildPracticeGraphTimeline(covered, ["basic", "optional"], mapper, { startMs: 0, endMs: 3000 });
assert.deepEqual(coveredTimeline.sounding, [{ startMs: 0, endMs: 3000 }]);
assert.deepEqual(buildPracticeGraphTimeline(covered, ["basic"], mapper, { startMs: 0, endMs: 3000 }).rests,
  [{ startMs: 1000, endMs: 1050 }]);
assert.deepEqual(buildPracticeGraphTimeline(analysis([note("a", 0, 1), note("b", 1, 2)]), ["basic"], mapper,
  { startMs: 500, endMs: 1500 }).sounding, [{ startMs: 500, endMs: 1500 }]);
assert.deepEqual(buildPracticeGraphTimeline(separated, [], mapper, { startMs: 0, endMs: 1000 }).rests,
  [{ startMs: 0, endMs: 1000 }]);
assert.deepEqual(buildPracticeGraphTimeline(separated, ["basic"], mapper, { startMs: 500, endMs: 500 }).rests, []);
assert.throws(() => buildPracticeGraphTimeline(separated, ["basic"], mapper, { startMs: 1000, endMs: 0 }), RangeError);

const sustained = analysis([note("held", 1, 5)]);
const heldTimeline = buildPracticeGraphTimeline(sustained, ["basic"], mapper, { startMs: 0, endMs: 6000 });
const input = createPracticeGraphInput(heldTimeline, "standard");
const downgraded = judge(sustained, 1.3, timing(1.3));
assert.equal(downgraded.label, "Miss");
assert.equal(downgraded.pitchAccuracy, 0);
assert.equal(downgraded.rawPitchLabel, "Perfect");
assert.equal(downgraded.scoreContribution, 0);
assert.equal(downgraded.targetStartSeconds, 1);
const before = structuredClone(downgraded);
const summary = applyGameScoringSample(createEmptyGameScoreSummary(), downgraded);
const observed = input.observe(1.3, downgraded);
assert.equal(observed?.pitch.kind, "valid");
assert.equal(observed?.pitch.kind === "valid" && observed.pitch.accuracy, 1);
assert.equal(observed?.timing.kind === "valid" && observed.timing.accuracy, 0);
assert.deepEqual(downgraded, before, "Graph input must not mutate scoring samples.");
assert.deepEqual(applyGameScoringSample(createEmptyGameScoreSummary(), downgraded), summary);
assert.equal(summary.missCount, 1);
assert.equal(summary.score, 0);

// 실제 유효 Miss 0%, 공격 조건 제외, 입력 무효, 정상 onset 부재를 분리한다.
const pitchMiss = input.observe(1.4, judge(sustained, 1.4, timing(null, ["held"]), 300));
assert.equal(pitchMiss?.pitch.kind === "valid" && pitchMiss.pitch.accuracy, 0);
assert.deepEqual(pitchMiss?.timing, { kind: "noOnset" });
const blocked = input.observe(1.5, judge(sustained, 1.5, timing(null)));
assert.deepEqual(blocked?.pitch, { kind: "missing", reason: "attackRequired" });
assert.deepEqual(blocked?.timing, { kind: "missing", reason: "attackRequired" });
const invalid = input.observe(1.6, null);
assert.deepEqual(invalid?.pitch, { kind: "missing", reason: "invalidInput" });
assert.deepEqual(invalid?.timing, { kind: "missing", reason: "invalidInput" });
assert.equal(invalid?.collectionGapBefore, false);
assert.equal(input.observe(1.9, null)?.collectionGapBefore, false);
assert.equal(input.observe(2.20001, null)?.collectionGapBefore, true);
assert.equal(input.observe(2.20001, null), null, "Duplicate timestamps must not add a sample.");
assert.throws(() => input.observe(2.1, null), RangeError);
assert.throws(() => input.observe(Number.NaN, null), RangeError);
assert.equal(input.observe(6, null), null);

// Easy는 attack 제외가 없고, 그래프 타이밍도 항상 비활성이다.
const easy = createPracticeGraphInput(heldTimeline, "easy");
const easySample = judge(sustained, 1.5, timing(null), 0, "easy");
assert.equal(easySample.scoreEligible, true);
assert.equal(easy.observe(1.5, easySample)?.pitch.kind, "valid");
assert.deepEqual(easy.observe(1.6, null)?.timing, { kind: "disabled" });

// 쉼에서 인정한 이른/늦은 onset도 판정 관측 시각에 배치한다.
for (const [at, end, expectedGrade] of [[0.9, 2, "early"], [1.1, 1.05, "late"]] as const) {
  const source = analysis([note("edge", 1, end)]);
  const edgeTimeline = buildPracticeGraphTimeline(source, ["basic"], mapper, { startMs: 0, endMs: 3000 });
  const edgeInput = createPracticeGraphInput(edgeTimeline, "standard");
  const edgeSample = judge(source, at, timing(at));
  const observation = edgeInput.observe(at, edgeSample);
  assert.deepEqual(observation?.pitch, { kind: "rest" });
  assert.ok(observation?.timing.kind === "valid");
  assert.equal(observation.timing.atMs, at * 1000);
  assert.equal(observation.timing.grade, expectedGrade);
  assert.equal(observation.timing.offsetMs, edgeSample.timing.offsetMs);
}

// 반복 전달된 실제 onset은 한 번만 집계하고 새 세션에는 다시 집계한다.
const onceInput = createPracticeGraphInput(heldTimeline, "standard");
assert.equal(onceInput.observe(1.3, downgraded)?.timing.kind, "valid");
assert.deepEqual(onceInput.observe(1.4, { ...downgraded, scoreSeconds: 1.4 })?.timing, { kind: "noOnset" });
assert.equal(createPracticeGraphInput(heldTimeline, "standard").observe(1.3, downgraded)?.timing.kind, "valid");

// 명시적 Trem은 서로 다른 hit를 세되 같은 hit의 반복 합성 onset은 제거한다.
const trem = note("trem", 1, 5);
trem.effects = [{ time: trem.time, vib: false, trem: { division: 4 } }];
const tremSource = analysis([trem]);
const tremTimeline = buildPracticeGraphTimeline(tremSource, ["basic"], mapper, { startMs: 0, endMs: 6000 });
const tremInput = createPracticeGraphInput(tremTimeline, "standard");
const tremSample = judge(tremSource, 1.1, timing(null), 75);
assert.equal(tremSample.rawPitchLabel, "Ok");
assert.equal(tremSample.label, "Perfect");
assert.equal(tremSample.timingOnsetId, -1);
const tremFirst = tremInput.observe(1.1, tremSample);
assert.equal(tremFirst?.pitch.kind === "valid" && tremFirst.pitch.accuracy, 2 / 3);
assert.equal(tremFirst?.timing.kind === "valid" && tremFirst.timing.accuracy, 1);
assert.equal(tremFirst?.timing.kind === "valid" && tremFirst.timing.source, "trem");
assert.deepEqual(tremInput.observe(1.2, judge(tremSource, 1.2, timing(null)))?.timing, { kind: "noOnset" });
const nextHit = tremInput.observe(2.1, judge(tremSource, 2.1, timing(null)));
assert.equal(nextHit?.timing.kind, "valid");
assert.ok(nextHit?.timing.kind === "valid" && tremFirst?.timing.kind === "valid");
assert.notEqual(nextHit.timing.targetId, tremFirst.timing.targetId);
assert.deepEqual(createPracticeGraphInput(tremTimeline, "easy").observe(1.1, tremSample)?.timing, { kind: "disabled" });

// 실제 판정기의 정시 오차도 보존되며 기존 표시용 offsetMs는 정시에서 null을 유지한다.
for (const mode of ["standard", "pro"] as const) {
  for (const offset of [0, -5, 5, 49, 50, 75, 80]) {
    const result = judge(sustained, 1 + Math.max(0, offset) / 1000, timing(1 + offset / 1000), 25, mode);
    assert.ok(Math.abs(result.matchedOffsetMs! - offset) < 1e-7);
    assert.equal(result.selectedErrorCent, 25);
    if (Math.abs(offset) < (mode === "pro" ? 50 : 80)) {
      assert.equal(result.timing.kind, "none");
      assert.equal(result.timing.offsetMs, null);
    }
  }
}
assert.equal(tremSample.matchedOffsetMs, null);

console.log("Practice graph input boundary tests passed.");
