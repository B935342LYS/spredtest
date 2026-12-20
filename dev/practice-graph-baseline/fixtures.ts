/** 단계 0 기준선용 결정적 합성 입력. 마이크·대상 탐색 비용과 그래프 비용을 분리한다. */
import { judgeGameScoringSample, applyGameScoringSample, normalizeGameTrackDifficulty } from "../../src/app/game/game_judge";
import { createEmptyGameScoreSummary } from "../../src/app/game/game_types";
import type { GameScoringSampleResult, PracticeJudgeMode, GameJudgeTarget } from "../../src/app/game/game_types";
import type { PracticeGraphTimeline } from "../../src/app/game/graph/practice_graph_types";

/** 같은 입력을 Node/브라우저와 후속 구현에 전달하는 fixture. */
export type GraphBaselineFixture = {
  name: string;
  mode: PracticeJudgeMode;
  timeline: PracticeGraphTimeline;
  observations: { seconds: number; sample: GameScoringSampleResult | null }[];
  summary: ReturnType<typeof createEmptyGameScoreSummary>;
};

/**
 * 실제 판정기를 통과하는 경계·장시간 입력을 만든다.
 * - 인수 : name : 사례 이름
 * - 인수 : count : 100ms 관측 수
 * - 인수 : mode : 판정 모드
 * - 반환값 : 점수 요약과 그래프 입력
 */
export function createBaselineFixture(name: string, count: number, mode: PracticeJudgeMode): GraphBaselineFixture {
  const durationMs = Math.max(100, count * 100);
  const hasRest = count > 30;
  const timeline: PracticeGraphTimeline = {
    range: { startMs: 0, endMs: durationMs },
    sounding: hasRest ? [{ startMs: 0, endMs: 1000 }, { startMs: 1500, endMs: durationMs }] : [{ startMs: 0, endMs: durationMs }],
    rests: hasRest ? [{ startMs: 1000, endMs: 1500 }] : [],
  };
  const observations: GraphBaselineFixture["observations"] = [];
  let summary = createEmptyGameScoreSummary();
  const judgedEventIds = new Set<string>(), consumedOnsetIds = new Set<number>(), attackSatisfiedEventIds = new Set<string>();
  const errors = [0, 29.999999, 30, 49.999999, 50, 60, 99.999999, 100, 199.999999, 200, 600, -25, -90, 1200];
  const offsets = [0, -49, 50, -79, 80, -100, 149, -150, 249, -250, 400];
  const difficulty = normalizeGameTrackDifficulty();
  // 판정 결과를 미리 생성하여 측정 중 fixture 생성·대상 탐색 비용을 섞지 않는다.
  for (let i = 0; i < count; i++) {
    // 연속 누락과 수집 지연을 구분하여 긴 공백 뒤 평균 경계를 비교한다.
    if (i >= 100 && i < 180) continue;
    const seconds = i / 10, block = i % 80;
    const error = errors[i % errors.length];
    const onset = i % 5 === 0;
    const trem = block >= 30 && block < 40;
    const target: GameJudgeTarget = {
      eventId: `target-${Math.floor(i / 3)}`, trackId: i % 2 ? "basic" : "optional",
      startSeconds: seconds - 0.02, endSeconds: seconds + 0.3,
      targetMidi: 69, targetCentOffset: 0, attackRequired: block >= 20 && block < 25,
      tremRelaxed: trem,
    };
    const frame = block === 5 || block === 6 || (block >= 50 && block < 60) ? null : {
      capturedAtMs: i * 100, rawFrequencyHz: 440, frequencyHz: 440, midi: 69,
      centOffset: error, clarity: 1, rms: 0.1, isVoiced: true, rejectReason: null,
    };
    const sample = judgeGameScoringSample(frame, [target], seconds, difficulty, {
      onsetCandidates: onset ? [{ id: i, scoreSeconds: target.startSeconds + offsets[i % offsets.length] / 1000, midi: 69, centOffset: error }] : [],
      judgedEventIds, consumedOnsetIds, attackSatisfiedEventIds,
    }, mode);
    observations.push({ seconds, sample });
    // 같은 시각의 그래프 중복 호출은 점수에 중복 적용하지 않는다.
    if (i === 2) observations.push({ seconds, sample });
    if (sample?.timingOnsetId !== null && sample?.timingOnsetId !== undefined) consumedOnsetIds.add(sample.timingOnsetId);
    if (sample?.timingJudgedEventId) { judgedEventIds.add(sample.timingJudgedEventId); attackSatisfiedEventIds.add(sample.timingJudgedEventId); }
    if (sample?.scoreEligible) summary = applyGameScoringSample(summary, sample, mode);
  }
  return { name, mode, timeline, observations, summary };
}

/** 표준 사례를 만든다. - 인수 : 없음. - 반환값 : 모든 모드·빈/단일/압축/장시간 입력. */
export function baselineFixtures(): GraphBaselineFixture[] {
  return [createBaselineFixture("empty", 0, "standard"), createBaselineFixture("single", 1, "standard"),
    ...(["easy", "standard", "pro"] as const).map(mode => createBaselineFixture(`mixed-${mode}`, 240, mode)),
    createBaselineFixture("three-minutes", 1800, "standard"), createBaselineFixture("one-hour", 36000, "standard"),
    createBaselineFixture("two-hours", 72000, "standard")];
}
