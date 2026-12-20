/** 개별 Trend 수집기 검사에서 현재 결과 메타데이터를 결합하는 fixture 도구. */
import { createPracticeGraphDisplayCollector as createCollector } from "../src/app/game/graph/calculate/practice_graph_display";
import type { PracticeGraphData, PracticeGraphTrendData } from "../src/app/game/graph/practice_graph_display_types";

/** Trend만 가진 시험 결과를 구성한다. - 인수 : trend : 수집기 출력. - 반환값 : 산점도가 빈 현재 포맷. */
export function completeTrendFixture(trend: PracticeGraphTrendData): PracticeGraphData {
  return { ...trend, graphFormatVersion: 4, judgeMode: trend.timingEnabled ? "standard" : "easy",
    displayEndMs: trend.rows.atMs.length ? Math.max(...trend.rows.atMs) : null,
    scatter: {
      pitch: { atMs: new Float64Array(), error: new Float64Array(), originalCount: 0, sampled: false },
      timing: { atMs: new Float64Array(), error: new Float64Array(), originalCount: 0, sampled: false },
    } };
}

/** 현재 포맷의 독립 fixture를 만든다. - 인수 : start/end : 원곡 범위. - 인수 : timing : 타이밍 활성. - 반환값 : 시험용 수집기. */
export function createPracticeGraphDisplayCollector(start: number, end: number, timing: boolean) {
  const collector = createCollector(start, end, timing);
  return { ...collector, finish: () => completeTrendFixture(collector.finish()) };
}

/** 기존 기준 파일과 비교할 때만 옛 행 구조를 복원한다. - 인수 : rows : 현재 행. - 반환값 : 기준선의 행 구조. */
export function baselineRows(rows: PracticeGraphTrendData["rows"]) {
  const n = rows.atMs.length;
  const pitch = new Uint16Array(n), timing = new Uint16Array(n);
  const pitchState = new Uint8Array(n).fill(8), timingState = new Uint8Array(n).fill(8);
  for (let i = 0; i < n; i++) {
    (rows.series[i] === 0 ? pitch : timing)[i] = rows.value[i];
    (rows.series[i] === 0 ? pitchState : timingState)[i] = 1;
  }
  return { startMs: rows.atMs.slice(), endMs: rows.atMs.slice(), atMs: rows.atMs, rowKind: new Uint8Array(n),
    pitch, pitchEnd: pitch.slice(), timing, timingEnd: timing.slice(), pitchState, timingState };
}
