/** 그래프 중심 평균·실수 검출·경계·장시간 메모리의 회귀 검사. */
import assert from "node:assert/strict";
import { createPracticeGraphAggregator } from "../src/app/game/graph/calculate/practice_graph_aggregate";
import type {
  PracticeGraphAveragePoint, PracticeGraphFeature, PracticeGraphSample, PracticeGraphSeries,
} from "../src/app/game/graph/practice_graph_aggregate_types";

/**
 * 시간·정확도·대상으로 유효 표본을 만든다.
 * - 인수 : sequence : 수집 식별자
 * - 인수 : atMs : 원곡 시각
 * - 인수 : accuracy : 정확도 0~1
 * - 인수 : targetKey : 트랙과 대상 음을 구분한 키
 * - 반환값 : 유효 표본
 */
function sample(sequence: number, atMs: number, accuracy = 1, targetKey = `note-${sequence}`): PracticeGraphSample {
  return { sequence, atMs, accuracy, targetKey };
}

/**
 * 작은 시험 입력을 실행하고 출력만 모은다. 제품 집계기에는 전체 출력 배열이 없다.
 * - 인수 : series : 검사할 선
 * - 인수 : samples : 시간순 표본
 * - 반환값 : 평균·특이점
 */
function collect(series: PracticeGraphSeries, samples: PracticeGraphSample[]) {
  const points: PracticeGraphAveragePoint[] = [];
  const features: PracticeGraphFeature[] = [];
  const aggregate = createPracticeGraphAggregator(series, {
    onPoint: (point) => points.push(point), onFeature: (feature) => features.push(feature),
  });
  for (const item of samples) aggregate.push(item);
  aggregate.finish();
  assert.equal(aggregate.getBufferedSampleCount(), 0);
  return { points, features };
}

/** 수치 비교. - 인수 : actual : 실제 값. - 인수 : expected : 기대값. - 반환값 : 없음. */
function close(actual: number | null, expected: number | null): void {
  if (expected === null) assert.equal(actual, null);
  else assert.ok(actual !== null && Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);
}

// 순환 버퍼와 별개로 전체 fixture를 직접 필터한 참조 계산과 대조한다.
for (const series of ["pitch", "timing"] as const) {
  let atMs = 0;
  const samples = Array.from({ length: 240 }, (_, index) => {
    atMs += [100, 130, 250, 110][index % 4];
    return sample(index, atMs, [1, 2 / 3, 1 / 3, 0][index % 4]);
  });
  const result = collect(series, samples);
  assert.equal(result.points.length, samples.length);
  for (let index = 0; index < samples.length; index += 1) {
    const center = samples[index];
    const short = samples.filter((value, position) =>
      Math.abs(value.atMs - center.atMs) <= (series === "pitch" ? 500 : 2000) &&
      (series === "pitch" || Math.abs(position - index) <= 2));
    const long = samples.filter((value, position) =>
      Math.abs(value.atMs - center.atMs) <= (series === "pitch" ? 2500 : 5000) &&
      (series === "pitch" || Math.abs(position - index) <= 7));
    const shortSum = short.reduce((sum, value) => sum + value.accuracy, 0);
    const longSum = long.reduce((sum, value) => sum + value.accuracy, 0);
    const point = result.points[index];
    assert.equal(point.shortCount, short.length);
    assert.equal(point.longCount, long.length);
    close(point.shortSum, shortSum);
    close(point.longSum, longSum);
    close(point.shortMean, short.length >= 3 ? shortSum / short.length : null);
    close(point.longMean, long.length >= (series === "pitch" ? 10 : 5) ? longSum / long.length : null);
  }
  // 특이점의 실패 수는 실제 범위에 들어 있는 원표본 수를 초과해서는 안 된다.
  for (const feature of result.features) {
    const sourceFailures = samples.filter((value) => value.atMs >= feature.startMs && value.atMs <= feature.endMs &&
      value.accuracy <= 1 / 3);
    assert.ok(feature.count <= sourceFailures.length);
    assert.ok(sourceFailures.some((value) => value.atMs === feature.atMs && value.accuracy === feature.minimum));
  }
}

// 1.1초 간격 단일 Miss: 하락 폭 22.2%p여도 순간 실수만 인정한다.
const singleTimingMiss = collect("timing", Array.from({ length: 21 }, (_, index) =>
  sample(index, index * 1100, index === 10 ? 0 : 1)));
const singlePoint = singleTimingMiss.points[10];
assert.equal(singlePoint.shortCount, 3);
assert.equal(singlePoint.longCount, 9);
close(singlePoint.longMean! - singlePoint.shortMean!, 2 / 9);
assert.equal(singleTimingMiss.features.filter((feature) => feature.kind === "drop").length, 0);
assert.deepEqual(singleTimingMiss.features.filter((feature) => feature.kind === "instant").map((feature) =>
  [feature.atMs, feature.count, feature.minimum]), [[11000, 1, 0]]);

// 같은 두 실패가 여러 중심 창에 나타나도 실패 수는 늘어나지 않는다.
for (const interval of [100, 130]) {
  const result = collect("pitch", Array.from({ length: 70 }, (_, index) =>
    sample(index, index * interval, index === 30 || index === 31 ? 0 : 1)));
  assert.equal(result.features.filter((feature) => feature.kind === "drop").length, 0);
  assert.deepEqual(result.features.filter((feature) => feature.kind === "instant").map((feature) => feature.count), [2]);
}
const pitchDrop = collect("pitch", Array.from({ length: 80 }, (_, index) =>
  sample(index, index * 100, index >= 30 && index <= 32 ? 0 : 1)));
const pitchDrops = pitchDrop.features.filter((feature) => feature.kind === "drop");
assert.equal(pitchDrops.length, 1);
assert.deepEqual([pitchDrops[0].startMs, pitchDrops[0].endMs, pitchDrops[0].atMs, pitchDrops[0].count], [3000, 3200, 3000, 3]);
const timingDrop = collect("timing", Array.from({ length: 51 }, (_, index) =>
  sample(index, index * 300, index === 25 || index === 26 ? 0 : 1)));
assert.deepEqual(timingDrop.features.filter((feature) => feature.kind === "drop").map((feature) => feature.count), [2]);

// 원표본이 부족한 구간 양 끝에 가짜 관측을 채우지 않는다.
const two = collect("pitch", [sample(0, 0), sample(1, 100, 0)]);
assert.ok(two.points.every((point) => point.shortMean === null && point.longMean === null));
assert.ok(two.points[1].rawAccuracy === 0);
const minimum = collect("timing", [sample(0, 0), sample(1, 100), sample(2, 200, 0)]);
assert.ok(minimum.points.every((point) => point.shortCount === 3 && point.longMean === null));
close(minimum.points[0].shortMean, 2 / 3);

// 긴 한 음의 실패와 여러 대상 음의 반복 실패를 구분한다.
const sameTarget = collect("pitch", Array.from({ length: 31 }, (_, index) => sample(index, index * 100, 0, "held")));
assert.equal(sameTarget.features.filter((feature) => feature.kind === "repeated").length, 0);
assert.equal(sameTarget.features.find((feature) => feature.kind === "sustained")?.count, 31);
assert.deepEqual(collect("pitch", Array.from({ length: 10 }, (_, index) => sample(index, index * 100, 0, "held")))
  .features.filter((feature) => feature.kind === "sustained"), [], "Less than one second must not qualify.");
const recentFailure = collect("pitch", Array.from({ length: 101 }, (_, index) =>
  sample(index, index * 100, index >= 95 ? 0 : 1, "held")));
assert.equal(recentFailure.features.find((feature) => feature.kind === "sustained")?.count, 6,
  "Old successes must not dilute the most recent second.");
// 정확히 50%와 표본 5개 경계를 확인한다. 첫 표본은 최근 1초 창 밖이다.
const halfFailed = [sample(0, 0), sample(1, 200, 0), sample(2, 400, 0), sample(3, 600, 0),
  sample(4, 800), sample(5, 1000), sample(6, 1100)];
assert.equal(collect("pitch", halfFailed).features.find((feature) => feature.kind === "sustained")?.count, 3);
assert.equal(collect("pitch", halfFailed.map((value, index) => index === 1 ? { ...value, accuracy: 1 } : value))
  .features.filter((feature) => feature.kind === "sustained").length, 0);
assert.equal(collect("pitch", [sample(0, 0, 0), sample(1, 300, 0), sample(2, 600, 0), sample(3, 1000, 0)])
  .features.filter((feature) => feature.kind === "sustained").length, 0);
const repeated = collect("pitch", Array.from({ length: 31 }, (_, index) =>
  sample(index, index * 100, [5, 10, 15].includes(index) ? 0 : 1)));
assert.equal(repeated.features.filter((feature) => feature.kind === "repeated").length, 1);
assert.equal(repeated.features.find((feature) => feature.kind === "repeated")?.count, 3);
const timingBad = collect("timing", [sample(0, 0, 1 / 3), sample(1, 2000, 1 / 3), sample(2, 4000, 1 / 3)]);
assert.equal(timingBad.features.filter((feature) => feature.kind === "instant").length, 0);
assert.equal(timingBad.features.find((feature) => feature.kind === "sustained")?.count, 3);
assert.equal(collect("timing", [sample(0, 0, 1 / 3), sample(1, 100, 1 / 3)]).features.length, 0);
assert.deepEqual(collect("timing", [sample(0, 0, 0), sample(1, 1100, 0)]).features
  .filter((feature) => feature.kind === "instant").map((feature) => feature.count), [1, 1]);
assert.deepEqual(collect("timing", [sample(0, 0, 0), sample(1, 300, 0)]).features
  .filter((feature) => feature.kind === "instant").map((feature) => feature.count), [2]);
assert.deepEqual(collect("timing", [sample(0, 0, 0), sample(1, 300.01, 0)]).features
  .filter((feature) => feature.kind === "instant").map((feature) => feature.count), [1, 1]);

// 명시적 경계는 짧아도 평균·특이점 병합을 끊는다.
const splitPoints: PracticeGraphAveragePoint[] = [];
const splitFeatures: PracticeGraphFeature[] = [];
const split = createPracticeGraphAggregator("pitch", {
  onPoint: (point) => splitPoints.push(point), onFeature: (feature) => splitFeatures.push(feature),
});
split.push(sample(0, 0, 0)); split.push(sample(1, 100, 0));
split.endSegment();
split.push(sample(2, 150, 0)); split.push(sample(3, 250, 0));
split.finish();
assert.deepEqual(splitPoints.map((point) => point.shortCount), [2, 2, 2, 2]);
assert.deepEqual(splitPoints.map((point) => point.segmentId), [0, 0, 1, 1]);
assert.deepEqual(splitFeatures.filter((feature) => feature.kind === "instant").map((feature) => feature.count), [2, 2]);
const merged = collect("pitch", [sample(0, 0, 0), sample(1, 100, 0), sample(2, 200), sample(3, 300, 0), sample(4, 400, 0)]);
assert.equal(merged.features.find((feature) => feature.kind === "instant")?.count, 4);

// 정상 타이밍 부재는 advance만 호출한다. 2초 연결 경계는 평균 경계가 아니다.
const idlePoints: PracticeGraphAveragePoint[] = [];
const idle = createPracticeGraphAggregator("timing", { onPoint: (point) => idlePoints.push(point), onFeature: () => {} });
idle.push(sample(0, 0));
idle.advance(1000);
idle.push(sample(1, 1500));
idle.advance(3000);
idle.push(sample(2, 3500));
idle.push(sample(3, 5500.01));
idle.finish();
assert.deepEqual(idlePoints.map((point) => point.breakBefore), [true, false, false, true]);
assert.ok(idlePoints.every((point) => point.segmentId === 0));
assert.equal(idlePoints.length, 4, "noOnset must not synthesize timing samples.");

// 종료와 확정 시각의 계약을 확인한다.
const waitingPoints: PracticeGraphAveragePoint[] = [];
const waiting = createPracticeGraphAggregator("pitch", { onPoint: (point) => waitingPoints.push(point), onFeature: () => {} });
waiting.push(sample(0, 0));
waiting.advance(2499);
assert.equal(waitingPoints.length, 0);
waiting.advance(2500);
assert.equal(waitingPoints.length, 1);
assert.throws(() => waiting.push(sample(1, 2500)), RangeError);
assert.throws(() => waiting.advance(2400), RangeError);
waiting.finish(); waiting.finish();
assert.equal(waiting.getBufferedSampleCount(), 0);
assert.throws(() => waiting.push(sample(2, 3000)));

// 1시간 연주에서도 입력 이력은 시간 창만큼만 남는다. 출력 배열을 보관하지 않고 검사한다.
for (const series of ["pitch", "timing"] as const) {
  let count = 0;
  let maximum = 0;
  const longRun = createPracticeGraphAggregator(series, { onPoint: () => { count += 1; }, onFeature: () => {} });
  for (let index = 0; index < 36000; index += 1) {
    longRun.push(sample(index, index * 100, 1, "held"));
    maximum = Math.max(maximum, longRun.getBufferedSampleCount());
  }
  longRun.finish();
  assert.equal(count, 36000);
  assert.ok(maximum < 160, `${series}: ${maximum} buffered samples`);
  assert.equal(longRun.getBufferedSampleCount(), 0);
  console.log(`Practice graph ${series}: 36000 samples, peak ${maximum} buffered references.`);
}

// 긴 실패 구간도 후보를 요약하며 겹치는 창 때문에 실패 수를 늘리지 않는다.
const failureFeatures: PracticeGraphFeature[] = [];
const failureRun = createPracticeGraphAggregator("pitch", { onPoint: () => {}, onFeature: (value) => failureFeatures.push(value) });
for (let index = 0; index < 36000; index += 1) failureRun.push(sample(index, index * 100, 0, "held"));
assert.ok(failureRun.getBufferedSampleCount() < 160);
failureRun.finish();
assert.equal(failureFeatures.find((value) => value.kind === "instant")?.count, 36000);
assert.equal(failureFeatures.find((value) => value.kind === "sustained")?.count, 36000);
assert.equal(failureFeatures.filter((value) => value.kind === "repeated" || value.kind === "drop").length, 0);

console.log("Practice graph aggregate tests passed.");
