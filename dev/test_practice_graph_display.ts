/** 현재 포맷의 표시 압축·검증·장시간 용량 검사. */
import assert from "node:assert/strict";
import { createPracticeGraphDisplayCollector } from "./practice_graph_test_helpers";
import { getPracticeGraphByteLength, isPracticeGraphData } from "../src/app/game/graph/data/practice_graph_data";
import type { PracticeGraphAveragePoint, PracticeGraphFeature, PracticeGraphSeries } from "../src/app/game/graph/practice_graph_aggregate_types";
import { PRACTICE_GRAPH_SERIES as SERIES } from "../src/app/game/graph/practice_graph_display_types";

/** 평균 출력 fixture. - 인수 : atMs : 시각. - 인수 : value : 정확도. - 인수 : series : 선. - 반환값 : 확정 평균. */
function point(atMs: number, value = 1, series: PracticeGraphSeries = "pitch"): PracticeGraphAveragePoint {
  return { series, atMs, rawAccuracy: value, shortMean: value, longMean: value, shortSum: value * 3,
    longSum: value * 10, shortCount: 3, longCount: 10, shortFailureCount: 0, sequence: atMs, segmentId: 0, breakBefore: false };
}

/** 특이점 fixture. - 인수 : atMs : 시각. - 인수 : minimum : 저점. - 반환값 : 실제 실패 범위. */
function feature(atMs: number, minimum = 0.3): PracticeGraphFeature {
  return { series: "pitch", kind: "instant", segmentId: 0, startMs: atMs, endMs: atMs + 50, atMs, minimum, count: 2 };
}

// 실측 0과 자료 부재를 구별하고 현재 결과를 독립 버퍼로 만든다.
const exact = createPracticeGraphDisplayCollector(100, 1100, true);
exact.addPoint(point(100, 0));
exact.addPoint({ ...point(600), breakBefore: true });
exact.addFeature(feature(700));
const saved = exact.finish();
assert.equal(isPracticeGraphData(saved), true);
assert.deepEqual(structuredClone(saved), saved);
assert.equal(saved.rows.value[0], 0);
assert.equal(saved.rows.series[0], SERIES.pitch);
assert.equal(saved.rows.series.includes(SERIES.timing), false);
assert.equal(getPracticeGraphByteLength(saved), 11 * 2 + 37);
assert.deepEqual(exact.getRetainedCounts(), { rows: 0, features: 0 });
assert.throws(() => exact.finish());

// 검증기는 잘못된 버전·상태·시간·길이·큰 버퍼 공유를 거부한다.
for (const mutate of [
  (data: typeof saved) => { data.rows.atMs[0] = NaN; },
  (data: typeof saved) => { data.rows.value[0] = 10001; },
  (data: typeof saved) => { data.rows.series[0] = 17; },
  (data: typeof saved) => { data.rows.value = new Uint16Array(4); },
  (data: typeof saved) => { data.rows.value = new Uint16Array(4).subarray(0, 3); },
  (data: typeof saved) => { data.features.count[0] = 0; },
  (data: typeof saved) => { data.features.kind[0] = 4; },
  (data: typeof saved) => { data.features.kind[0] = 16; },
]) {
  const invalid = structuredClone(saved); mutate(invalid); assert.equal(isPracticeGraphData(invalid), false);
}
assert.equal(isPracticeGraphData(null), false);
for (const graphFormatVersion of [1, 2, 3, 5]) assert.equal(isPracticeGraphData({ ...saved, graphFormatVersion }), false);

// 평균 미확정도 실제 점이며 Easy에서는 타이밍을 보관하지 않는다.
const isolated = createPracticeGraphDisplayCollector(0, 1000, false);
isolated.addPoint(point(100));
isolated.addPoint({ ...point(200, 0), shortMean: null });
isolated.addPoint(point(300));
isolated.addPoint(point(400));
isolated.addPoint(point(500, 0, "timing"));
const isolatedData = isolated.finish();
assert.equal(isPracticeGraphData(isolatedData), true);
assert.equal(isolatedData.rows.atMs.length, 4);

// 정확히 1,000행은 무손실, 그 다음 행부터 제한된 대표값으로 전환한다.
const threshold = createPracticeGraphDisplayCollector(0, 2000, true);
for (let i = 0; i < 1000; i += 1) threshold.addPoint(point(i));
assert.equal(threshold.getRetainedCounts().rows, 1000);
threshold.addPoint(point(1000));
const thresholdData = threshold.finish();
assert.equal(thresholdData.displayCompressed, true);
assert.ok(thresholdData.rows.atMs.length <= 1000);

// 1시간/양쪽 선의 72,000점. 저장 후보가 전체 입력량에 비례하지 않는다.
const long = createPracticeGraphDisplayCollector(0, 3600000, true);
const lowAt = 1234500;
for (let i = 0; i < 36000; i += 1) {
  const atMs = i * 100;
  for (const series of ["pitch", "timing"] as const) long.addPoint(point(atMs, atMs === lowAt ? 0.05 : 0.8 + (i % 7) / 100, series));
  if (i % 500 === 0) assert.ok(long.getRetainedCounts().rows <= 1000);
}
for (let i = 0; i < 300; i += 1) long.addFeature(feature(i * 10000, i === 123 ? 0.01 : 0.3));
const longData = long.finish();
assert.equal(isPracticeGraphData(longData), true);
assert.ok(longData.rows.atMs.length <= 1000);
assert.ok(longData.features.atMs.length <= 256);
assert.equal(longData.featuresCompressed, true);
assert.equal(longData.features.count.reduce((sum, count) => sum + count, 0), 600);
assert.ok(longData.features.kind.some((kind) => (kind & 16) !== 0));
const minimumIndex = longData.features.minimum.indexOf(100);
assert.equal(longData.features.atMs[minimumIndex], 1230000);
for (const series of ["pitch", "timing"] as const) {
  const indices = Array.from(longData.rows.atMs.keys()).filter((i) => longData.rows.series[i] === SERIES[series]);
  assert.ok(indices.some((i) => longData.rows.atMs[i] === lowAt && longData.rows.value[i] === 500));
  for (const i of indices) assert.ok([500, 8000, 8100, 8200, 8300, 8400, 8500, 8600].includes(longData.rows.value[i]));
}
assert.ok(getPracticeGraphByteLength(longData) <= 43192);
assert.deepEqual(structuredClone(longData), longData);
assert.deepEqual(long.getRetainedCounts(), { rows: 0, features: 0 });

// Uint32 합계 초과는 래핑하거나 부분 결과를 저장하지 않는다.
const overflow = createPracticeGraphDisplayCollector(0, 10000, true);
overflow.addFeature({ ...feature(0), count: 0xffffffff });
for (let i = 1; i < 256; i += 1) overflow.addFeature(feature(i));
assert.throws(() => overflow.addFeature(feature(256)), /Uint32/);
assert.throws(() => overflow.finish(), /closed/);
console.log(`Practice graph display: passed; 1h rows=${longData.rows.atMs.length}, features=${longData.features.atMs.length}, arrays=${getPracticeGraphByteLength(longData)} bytes`);
