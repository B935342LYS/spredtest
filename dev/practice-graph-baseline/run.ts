/** 기존 결과를 고정하고 observe/finish/dispose 비용을 별도로 측정하는 단계 0 도구. */
import { baselineRows } from "../practice_graph_test_helpers";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { cpus, platform } from "node:os";
import { baselineFixtures } from "./fixtures";
import { createPracticeGraphSession } from "../../src/app/game/graph/practice_graph_session";
import { getPracticeGraphByteLength, isPracticeGraphData } from "../../src/app/game/graph/data/practice_graph_data";
import type { PracticeGraphData } from "../../src/app/game/graph/practice_graph_display_types";

/**
 * 음정 표시점을 원시 오차의 독립적인 중심 창 계산과 대조한다.
 * - 인수 : data : 최종 그래프
 * - 반환값 : 없음
 */
function checkCurvePitch(data: PracticeGraphData): void {
  const { atMs, error } = data.scatter.pitch;
  const pitchTimes = Array.from(data.rows.atMs).filter((_, index) => data.rows.series[index] === 0);
  if (!data.displayCompressed) assert.deepEqual(pitchTimes, Array.from(atMs));
  else {
    assert.equal(pitchTimes[0], atMs[0]);
    assert.equal(pitchTimes.at(-1), atMs.at(-1));
  }
  let left = 0, center = 0;
  for (let row = 0; row < data.rows.atMs.length; row++) {
    if (data.rows.series[row] !== 0) continue;
    const at = data.rows.atMs[row];
    while (center < atMs.length && atMs[center] < at) center++;
    assert.equal(atMs[center], at, "음정 대표점은 실제 관측 시각이어야 합니다.");
    while (left < atMs.length && atMs[left] < at - 500 - 1e-7) left++;
    let sum = 0, count = 0;
    for (let i = left; i < atMs.length && atMs[i] <= at + 500 + 1e-7; i++) {
      sum += 6400 / (6400 + error[i] * error[i]); count++;
    }
    const mean = count >= 3 ? sum / count : 6400 / (6400 + error[center] * error[center]);
    assert.equal(data.rows.value[row], Math.round(mean * 10000));
  }
}

/**
 * 이전 비선형 음정 행을 제외하고 타이밍 행의 전체 필드를 비교한다.
 * - 인수 : rows : 기준선 행 구조
 * - 반환값 : 타이밍 행만 남긴 구조
 */
function timingRows(rows: Record<string, number[]>): Record<string, number[]> {
  return Object.fromEntries(Object.entries(rows).map(([key, values]) =>
    [key, values.filter((_, index) => rows.timingState[index] === 1)]));
}

/** JSON 변환 시 TypedArray만 숫자 배열로 바꾼다. - 인수 : key : 필드명. - 인수 : value : 값. - 반환값 : JSON 값. */
function replacer(key: string, value: unknown): unknown {
  void key;
  return ArrayBuffer.isView(value) ? Array.from(value as unknown as ArrayLike<number>) : value;
}
/** 측정값 분포. - 인수 : values : ms 목록. - 반환값 : 중앙값·p95·최대. */
function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)] ?? 0, p95: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * .95) - 1)] ?? 0, max: sorted.at(-1) ?? 0 };
}
/**
 * 고정 결과 검증 또는 명시적 최초 캡처를 실행한다.
 * - 인수 : 없음 (CLI --capture 또는 --measure)
 * - 반환값 : 없음
 */
function main(): void {
  const capture = process.argv.includes("--capture"), measure = capture || process.argv.includes("--measure");
  const path = fileURLToPath(new URL("./expected.json", import.meta.url));
  if (capture && existsSync(path)) throw new Error("기준선은 이미 존재합니다. 자동 덮어쓰기를 허용하지 않습니다.");
  const results: Record<string, unknown> = {}, metrics: unknown[] = [];
  for (const fixture of baselineFixtures()) {
    const session = createPracticeGraphSession(fixture.timeline, fixture.mode);
    let peakRecordBytes = 0, peakRecordCapacity = 0;
    for (const item of fixture.observations) {
      session.observe(item.seconds, item.sample);
      peakRecordBytes = Math.max(peakRecordBytes, session.getRecordStats().usedBytes);
      peakRecordCapacity = Math.max(peakRecordCapacity, session.getRecordStats().allocatedBytes);
    }
    const data = session.finish();
    assert.ok(isPracticeGraphData(data), fixture.name);
    assert.deepEqual(structuredClone(data), data);
    checkCurvePitch(data);
    // 포맷 4의 새 필드는 별도 계산 검사에서 검증한다. 이전 필드는 승인된 차이를 구분해 포맷 3과 대조한다.
    const { scatter, judgeMode, displayEndMs, ...legacy } = data;
    results[fixture.name] = { summary: fixture.summary, data: { ...legacy, rows: baselineRows(data.rows), graphFormatVersion: 3 } };
    if (measure) {
      const observeTotals: number[] = [], calls: number[] = [], finishes: number[] = [], disposals: number[] = [];
      // 한 번 예열하고 5회 측정한다. 생성·검증·JSON 변환은 측정 구간 밖이다.
      for (let repeat = -1; repeat < 5; repeat++) {
        const run = createPracticeGraphSession(fixture.timeline, fixture.mode);
        let total = 0;
        for (const item of fixture.observations) {
          const start = performance.now(); run.observe(item.seconds, item.sample); const elapsed = performance.now() - start;
          total += elapsed;
          if (repeat >= 0) calls.push(elapsed);
        }
        const start = performance.now(); run.finish(); const elapsed = performance.now() - start;
        const cancelled = createPracticeGraphSession(fixture.timeline, fixture.mode);
        for (const item of fixture.observations) cancelled.observe(item.seconds, item.sample);
        const disposeStart = performance.now(); cancelled.dispose(); const disposeMs = performance.now() - disposeStart;
        if (repeat >= 0) { observeTotals.push(total); finishes.push(elapsed); disposals.push(disposeMs); }
      }
      metrics.push({ name: fixture.name, attempts: fixture.observations.length, rows: data.rows.atMs.length,
        features: data.features.atMs.length, dtoBytes: getPracticeGraphByteLength(data),
        peakRecordUsedBytes: peakRecordBytes, peakRecordAllocatedBytes: peakRecordCapacity,
        observeTotalMs: distribution(observeTotals), observeCallMs: distribution(calls), finishMs: distribution(finishes), disposeMs: distribution(disposals) });
    }
  }
  const normalized = JSON.parse(JSON.stringify(results, replacer));
  if (capture) writeFileSync(path, JSON.stringify(normalized) + "\n");
  else {
    const expected = JSON.parse(readFileSync(path, "utf8"));
    // 최초 파일은 보존하고 3.19.a에서 승인한 Easy 합성 타이밍 제거 두 필드만 별도 검사한다.
    assert.equal(expected["mixed-easy"].summary.timingOnTimeCount, 16);
    assert.equal(expected["mixed-easy"].summary.timingAccuracyPercent, 100);
    assert.equal(normalized["mixed-easy"].summary.timingOnTimeCount, 0);
    assert.equal(normalized["mixed-easy"].summary.timingAccuracyPercent, 0);
    expected["mixed-easy"].summary.timingOnTimeCount = 0;
    expected["mixed-easy"].summary.timingAccuracyPercent = 0;
    // 음정 값·압축 대표 시각은 위의 독립 계산으로 확인하고 나머지는 원본 기준선을 유지한다.
    for (const name of Object.keys(normalized)) {
      normalized[name].data.rows = timingRows(normalized[name].data.rows);
      expected[name].data.rows = timingRows(expected[name].data.rows);
    }
    assert.deepEqual(normalized, expected, "고정 기준선의 채점·타이밍·특이점 결과가 달라졌습니다.");
  }
  if (measure) {
    const report = { node: process.version, platform: platform(), cpu: cpus()[0]?.model,
      sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      recordedAt: new Date().toISOString(), repeats: 5, warmups: 1,
      scope: "Node synthetic prebuilt judge results; excludes microphone, target search, rendering, realtime frame/GC profiling. Timers add overhead. Current dispose releases records without calculation; legacy baseline includes flush.", metrics };
    const output = capture ? "node-baseline.json" : "node-latest.json";
    writeFileSync(fileURLToPath(new URL(`./${output}`, import.meta.url)), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report, null, 2));
  }
  console.log(`Practice graph baseline: ${Object.keys(results).length} fixtures ${capture ? "captured" : "matched (curve pitch independently checked)"}.`);
}
main();
