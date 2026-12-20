/** 실제 파싱/분석 후보의 Easy 타이밍과 트랙·후보 순서에 따른 판정 차이를 검사한다. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadRuntimeDocument } from "../src/core/score/create_runtime_document";
import { buildParsedDocument } from "../src/core/parse/build_parsed_document";
import { analyzeDocument } from "../src/core/analyze/analyze_full";
import type { ScoreFile, ScoreCell, TrackId } from "../src/core/score/types";
import { TRACK_IDS } from "../src/core/score/score_definition";
import { createTickTimeMapper } from "../src/audio/tick_time_mapper";
import {
  applyGameScoringSample,
  collectGameJudgeTargetsAtSeconds,
  judgeGameScoringSample,
  normalizeGameTrackDifficulty,
  type GameTimingJudgeOptions,
} from "../src/app/game/game_judge";
import { createEmptyGameScoreSummary, type GameJudgeTarget, type GamePitchFrame, type GameTimingJudgeResult } from "../src/app/game/game_types";
import { buildPracticeResult, createPracticeStartConditions } from "../src/app/game/result/practice_result_builder";
import { createPracticeGraphSession } from "../src/app/game/graph/practice_graph_session";

const template: ScoreFile = JSON.parse(readFileSync(new URL("./test_cases/minimal-valid-score.json", import.meta.url), "utf8"));
const difficulty = normalizeGameTrackDifficulty({ basic: 1, optional: 2, extra: 3 });
const frame: GamePitchFrame = {
  capturedAtMs: 1440,
  rawFrequencyHz: 369.99,
  frequencyHz: 369.99,
  midi: 66,
  centOffset: 0,
  clarity: 1,
  rms: 0.1,
  isVoiced: true,
  rejectReason: null,
};

/**
 * 원본 JSON을 복사하여 실제 parser와 analyzer를 통과시킨다.
 * - 인수 : cells : 트랙별 입력 셀
 * - 인수 : order : 원본 트랙 배열 순서
 * - 반환값 : 분석 결과와 시간 변환기
 */
function analyze(cells: Partial<Record<TrackId, ScoreCell[]>>, order: readonly TrackId[] = TRACK_IDS) {
  const score = structuredClone(template);
  score.globalLines = {
    columnCount: 20,
    cells: [
      { rowId: "global-bpm", col: 0, rawText: "120" },
      { rowId: "global-spb", col: 0, rawText: "4" },
      { rowId: "global-bpb", col: 0, rawText: "4" },
      { rowId: "global-dyn", col: 0, rawText: "80" },
    ],
  };
  score.tracks = order.map((trackId) => ({ trackId, trackName: trackId, cells: cells[trackId] ?? [] }));
  const loaded = loadRuntimeDocument(JSON.stringify(score));
  assert.ok(loaded.ok, JSON.stringify(loaded));
  const parsed = buildParsedDocument(loaded.document);
  const analysis = analyzeDocument({ ...loaded.document, parsed });
  return { analysis, mapper: createTickTimeMapper(analysis.timingTimeline) };
}

/**
 * 같은 후보 집합의 모든 순열을 만든다.
 * - 인수 : values : 후보 목록
 * - 반환값 : 모든 순열
 */
function permutations<T>(values: readonly T[]): T[][] {
  if (values.length === 0) {
    return [[]];
  }
  return values.flatMap((value, index) =>
    permutations(values.filter((_, i) => i !== index)).map((rest) => [value, ...rest])
  );
}

/**
 * 조기 Attack 검사용 소비 전 타이밍 상태를 만든다.
 * - 인수 : onsetSeconds : onset 시각, null이면 없음
 * - 반환값 : 빈 소비 집합을 가진 타이밍 입력
 */
function timingAt(onsetSeconds: number | null): GameTimingJudgeOptions {
  return {
    onsetCandidates: onsetSeconds === null ? [] : [{ id: 1, scoreSeconds: onsetSeconds, midi: 66, centOffset: 0 }],
    judgedEventIds: new Set(),
    consumedOnsetIds: new Set(),
    attackSatisfiedEventIds: new Set(),
  };
}

/**
 * 모든 순열에서 선택과 전체 판정 결과가 같은지 검사한다.
 * - 인수 : targets : 판정 후보
 * - 인수 : expectedId : 선택되어야 하는 event ID
 * - 인수 : timing : 타이밍 입력
 * - 인수 : seconds : 판정 시각
 * - 반환값 : 검증한 대표 판정 결과
 */
function checkPermutations(
  targets: readonly GameJudgeTarget[],
  expectedId: string,
  timing = timingAt(1.44),
  seconds = 1.44,
) {
  const before = structuredClone(targets);
  const expected = judgeGameScoringSample(frame, targets, seconds, difficulty, timing);
  assert.ok(expected);
  assert.equal(expected.targetEventId, expectedId);
  for (const ordered of permutations(targets)) {
    assert.deepEqual(judgeGameScoringSample(frame, ordered, seconds, difficulty, timing), expected);
  }
  assert.deepEqual(targets, before);
  return expected;
}

const glissCells: ScoreCell[] = [
  { rowId: "s1-note-60", col: 7, rawText: "C@g(a,S)" },
  { rowId: "s1-note-66", col: 8, rawText: "F#@g(a,E)" },
  ...[9, 10, 11].map((col) => ({ rowId: "s1-note-66", col, rawText: "-" })),
];
const nextCells: ScoreCell[] = [{ rowId: "s1-note-66", col: 12, rawText: "F#" }];
const thirdCells: ScoreCell[] = [
  { rowId: "s1-note-66", col: 8, rawText: "F#" },
  ...[9, 10, 11].map((col) => ({ rowId: "s1-note-66", col, rawText: "-" })),
];

// 동일 트랙과 Basic/Optional 역할 교환을 원본 트랙 배열의 6개 순열에서 검사한다.
for (const [glissTrack, nextTrack] of [["basic", "basic"], ["basic", "optional"], ["optional", "basic"]] as const) {
  for (const order of permutations(TRACK_IDS)) {
    const cells: Partial<Record<TrackId, ScoreCell[]>> = {
      [glissTrack]: [...glissCells],
      extra: thirdCells,
    };
    cells[nextTrack] = [...(cells[nextTrack] ?? []), ...nextCells];
    const { analysis, mapper } = analyze(cells, order);
    const before = structuredClone(analysis);
    const targets = collectGameJudgeTargetsAtSeconds(analysis, [...TRACK_IDS].reverse(), mapper, 1.44);
    assert.deepEqual(analysis, before);
    assert.equal(targets.length, 3);
    const legato = targets.find((target) => !target.attackRequired)!;
    const next = targets.find((target) => target.startSeconds === 1.5)!;
    assert.ok(legato && next);
    const sample = checkPermutations(targets, next.eventId);
    assert.equal(sample.scoreEligible, true);
    assert.equal(sample.label, "Perfect");
    assert.equal(sample.scoreContribution, difficulty[nextTrack]);
    assert.equal(sample.timingOnsetId, 1);
    assert.equal(sample.timingJudgedEventId, next.eventId);

    // onset 없음/소비됨/모드의 Miss 경계에서는 기존 실제 발음 후보를 유지한다.
    checkPermutations(targets, legato.eventId, timingAt(null));
    checkPermutations(targets, legato.eventId, { ...timingAt(1.44), consumedOnsetIds: new Set([1]) });
    checkPermutations(targets, legato.eventId, timingAt(1.25));
    checkPermutations(targets, next.eventId, timingAt(1.250001));

    // 다음 음의 오차가 더 크면 조기 Attack이 있어도 최소 음정 오차를 앞설 수 없다.
    checkPermutations(targets.map((target) => target === next ? { ...target, targetCentOffset: 10 } : target), legato.eventId);
    checkPermutations(targets.map((target) => target === next ? target : { ...target, targetCentOffset: 10 }), next.eventId);
    checkPermutations([legato, next], next.eventId, timingAt(1.51), 1.52);
  }
}

// 실제 발음 중 Attack 후보가 기준이면 다른 legato를 이용해 조기 예외를 우회하지 않는다.
const activeAttack: GameJudgeTarget = { eventId: "active", trackId: "basic", startSeconds: 1, endSeconds: 1.5,
  targetMidi: 66, targetCentOffset: 0, attackRequired: true };
const legato: GameJudgeTarget = { ...activeAttack, eventId: "legato", trackId: "optional", attackRequired: false };
const future: GameJudgeTarget = { ...activeAttack, eventId: "future", trackId: "extra", startSeconds: 1.5, endSeconds: 2 };
checkPermutations([legato, future, activeAttack], activeAttack.eventId);
const future2 = { ...future, eventId: "future-basic", trackId: "basic" as const };
checkPermutations([legato, future, future2], future2.eventId);
for (const mode of ["standard", "pro"] as const) {
  const missBoundary = mode === "pro" ? 0.15 : 0.25;
  for (const delta of [0, 0.000001]) {
    const timing = timingAt(delta);
    const boundaryLegato = { ...legato, startSeconds: 0, endSeconds: missBoundary };
    const boundaryFuture = { ...future, startSeconds: missBoundary, endSeconds: 1 };
    for (const targets of permutations([boundaryLegato, boundaryFuture])) {
      assert.equal(judgeGameScoringSample(frame, targets, missBoundary - 0.06, difficulty, timing, mode)?.targetEventId,
        delta === 0 ? legato.eventId : future.eventId);
    }
  }
}

// 완전 동률은 Basic을 선택하되 같은 트랙 내부 순서는 변경하지 않는다.
for (const order of permutations(TRACK_IDS)) {
  const cells = Object.fromEntries(TRACK_IDS.map((trackId) => [trackId, [{ rowId: "s1-note-66", col: 0, rawText: "F#" }]]));
  const { analysis, mapper } = analyze(cells, order);
  const targets = collectGameJudgeTargetsAtSeconds(analysis, order, mapper, 0.03);
  assert.deepEqual(targets.map((target) => target.trackId), TRACK_IDS);
  for (const ordered of permutations(targets)) {
    const sample = judgeGameScoringSample(frame, ordered, 0.03, difficulty, undefined, "easy");
    assert.equal(sample?.trackId, "basic");
    assert.equal(sample?.scoreContribution, 1);
  }
}
const sameTrack = [{ ...activeAttack, eventId: "first" }, { ...activeAttack, eventId: "second" }];
assert.equal(judgeGameScoringSample(frame, sameTrack, 1.44, difficulty)?.targetEventId, "first");
assert.equal(judgeGameScoringSample(frame, [...sameTrack].reverse(), 1.44, difficulty)?.targetEventId, "second");

// 일반음·명시적 Trem 2/3/4분할·3연타의 실제 생산 경로를 결과/그래프까지 통과시킨다.
for (const kind of ["plain", "trem2", "trem3", "trem4", "rapid"] as const) {
  const cells: ScoreCell[] = kind === "rapid"
    ? [0, 1, 2].map((col) => ({ rowId: "s1-note-66", col, rawText: "F#" }))
    : [{ rowId: "s1-note-66", col: 0, rawText: kind === "plain" ? "F#" : `F#@t(${kind.slice(-1)})` }];
  const { analysis, mapper } = analyze({ basic: cells });
  for (const mode of ["easy", "standard", "pro"] as const) {
    const graph = createPracticeGraphSession({ range: { startMs: 0, endMs: 500 }, sounding: [{ startMs: 0, endMs: 500 }], rests: [] }, mode);
    const timing = timingAt(null);
    const consumed = timing.consumedOnsetIds as Set<number>;
    const judged = timing.judgedEventIds as Set<string>;
    const attacks = timing.attackSatisfiedEventIds as Set<string>;
    let summary = { ...createEmptyGameScoreSummary(), effectBonusScore: 7, glissBonusCount: 1, score: 7 };
    const secondsList = kind === "rapid" ? [0.03, 0.155, 0.28] : [0.01, 0.04, 0.07, 0.1];
    for (const seconds of secondsList) {
      const targets = collectGameJudgeTargetsAtSeconds(analysis, ["basic"], mapper, seconds);
      const sample = judgeGameScoringSample(frame, targets, seconds, difficulty, timing, mode);
      assert.ok(sample);
      if (sample.timingOnsetId !== null) {
        consumed.add(sample.timingOnsetId);
      }
      if (sample.timingJudgedEventId !== null) {
        judged.add(sample.timingJudgedEventId);
        attacks.add(sample.timingJudgedEventId);
      }
      summary = applyGameScoringSample(summary, sample, mode);
      graph.observe(seconds, sample);
    }
    const data = graph.finish();
    const result = buildPracticeResult(createPracticeStartConditions({ title: kind, artist: "test", mode,
      activeTrackIds: ["basic"], effectiveTrackDifficulty: difficulty }), summary, { kind: "data", data });
    assert.equal(result.graph.kind, "data");
    assert.equal(result.effectBonusScore, 7);
    assert.equal(result.effectCounts.gliss, 1);
    assert.equal(data.scatter.timing.atMs.length, 0);
    if (mode === "easy") {
      assert.deepEqual([consumed.size, judged.size, attacks.size], [0, 0, 0]);
      assert.deepEqual(result.timingCounts, { onTime: 0, early: 0, late: 0, bad: 0, miss: 0 });
      assert.equal(summary.timingAccuracyPercent, 0);
      assert.equal(result.timingAccuracyPercent, null);
      assert.equal(summary.score, 7 + secondsList.length);
      assert.equal(summary.bestCombo, secondsList.length);
    } else if (kind !== "plain") {
      assert.equal(result.timingCounts.onTime, secondsList.length);
      assert.equal(result.timingAccuracyPercent, 100);
      assert.equal(summary.score, 7 + secondsList.length);
      // 누적 함수에 타 모드의 합성 표본이 들어와도 Easy 타이밍은 증가하지 않는다.
      const synthetic = judgeGameScoringSample(frame,
        collectGameJudgeTargetsAtSeconds(analysis, ["basic"], mapper, 0.03), 0.03, difficulty, timingAt(null), mode)!;
      const easy = applyGameScoringSample(createEmptyGameScoreSummary(), synthetic, "easy");
      assert.equal(easy.timingOnTimeCount, 0);
      assert.equal(easy.timingAccuracyPercent, 0);
    }
  }
}
// 생산 경로 검사와 분리하여 다른 모드의 타이밍 표본이 들어온 누적 경계도 확인한다.
const validSample = judgeGameScoringSample(frame, [activeAttack], 1.44, difficulty, timingAt(1))!;
const foreignTimings: GameTimingJudgeResult[] = [
  { kind: "none", offsetMs: null },
  { kind: "early", offsetMs: -100 },
  { kind: "late", offsetMs: 100 },
  { kind: "bad", direction: "late", offsetMs: 200 },
  { kind: "miss", offsetMs: 300 },
];
for (const timing of foreignTimings) {
  const summary = applyGameScoringSample(createEmptyGameScoreSummary(), { ...validSample, timing }, "easy");
  assert.deepEqual([summary.timingOnTimeCount, summary.timingEarlyCount, summary.timingLateCount,
    summary.timingBadCount, summary.timingMissCount, summary.timingAccuracyPercent], [0, 0, 0, 0, 0, 0]);
  assert.equal(summary.score, validSample.scoreContribution);
}
// Gliss 중간 도착 뒤 sustain은 실제 앞 연결이 있을 때만 새 Attack 없이 집계한다.
for (const kind of ["connected", "outgoing", "isolated", "wrong-id", "other-track", "internal"] as const) {
  const connected = kind === "connected" || kind === "outgoing";
  const cells: ScoreCell[] = [
    { rowId: "s1-note-66", col: 4, rawText: kind === "internal" ? "-@g(a,M)" : "F#@g(a,M)" },
    ...[5, 6, 7].map((col) => ({ rowId: "s1-note-66", col,
      rawText: kind === "outgoing" && col === 7 ? "-@g(b,S)" : "-" })),
    { rowId: "s1-note-66", col: 8, rawText: "F#" },
  ];
  const start: ScoreCell = { rowId: "s1-note-66", col: 0,
    rawText: kind === "wrong-id" ? "F#@g(x,S)@m(25)" : "F#@g(a,S)@m(25)" };
  if (kind !== "isolated" && kind !== "other-track") cells.unshift(start);
  if (kind === "internal") cells.unshift({ rowId: "s1-note-66", col: 3, rawText: "F#" });
  if (kind === "outgoing") cells.push({ rowId: "s1-note-66", col: 12, rawText: "F#@g(b,E)" });
  const { analysis, mapper } = analyze({ basic: cells, optional: kind === "other-track" ? [start] : [] });
  for (const mode of ["easy", "standard", "pro"] as const) {
    let summary = createEmptyGameScoreSummary();
    for (const seconds of [0.65, 0.8, 0.95]) {
      const targets = collectGameJudgeTargetsAtSeconds(analysis, ["basic"], mapper, seconds);
      assert.equal(targets[0].attackRequired, !connected, kind);
      const sample = judgeGameScoringSample(frame, targets, seconds, difficulty, timingAt(null), mode)!;
      assert.equal(sample.label, "Perfect", kind);
      assert.equal(sample.scoreEligible, connected || mode === "easy", kind);
      assert.equal(sample.timingOnsetId, null);
      summary = applyGameScoringSample(summary, sample, mode);
    }
    assert.equal(summary.perfectCount, connected || mode === "easy" ? 3 : 0, kind);
    assert.equal(summary.bestCombo, connected || mode === "easy" ? 3 : 0, kind);
    assert.equal(summary.timingOnTimeCount, 0);
    // 도착음 다음의 별도 일반음까지 면제가 전파되지는 않는다.
    const next = judgeGameScoringSample(frame,
      collectGameJudgeTargetsAtSeconds(analysis, ["basic"], mapper, 1.05),
      1.05, difficulty, timingAt(null), mode)!;
    assert.equal(next.targetStartSeconds, 1);
    assert.equal(next.scoreEligible, mode === "easy");
  }
}
console.log("Practice judge consistency: track/candidate permutations, early Attack, connected mid and Easy timing passed.");
