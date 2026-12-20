/** 결과당 한 번만 선의 대표점을 선택한다. 조회용 rows는 그대로 보존한다. */

import type { PracticeGraphData } from "../practice_graph_display_types";
import type { PracticeGraphSeries } from "../practice_graph_aggregate_types";
import { PRACTICE_GRAPH_SERIES as SERIES } from "../practice_graph_display_types";

/** 저장 DTO와 독립인 화면용 행 인덱스. 소비자는 수정하지 않는다. */
export type PracticeGraphTrend = Readonly<{
  pitch: Uint32Array;
  timing: Uint32Array;
}>;
const prepared = new WeakMap<PracticeGraphData, PracticeGraphTrend>();

/**
 * 생성 결과 또는 검증된 재열람 결과의 대표점 인덱스를 준비한다.
 * - 인수 : data : 변경하지 않는 검증된 결과
 * - 반환값 : 결과 수명과 함께 해제되는 캐시
 */
export function preparePracticeGraphTrend(data: PracticeGraphData): PracticeGraphTrend {
  let trend = prepared.get(data);

  if (!trend) {
    trend = {
      pitch: Uint32Array.from(selectTrendPoints(data, "pitch")),
      timing: Uint32Array.from(selectTrendPoints(data, "timing")),
    };
    prepared.set(data, trend);
  }

  return trend;
}

/**
 * 화면용 대표점을 최대 100개 선택한다. 저장된 값·시각은 변경하지 않는다.
 * - 인수 : data : 검증된 그래프
 * - 인수 : series : 계열
 * - 반환값 : 시각순 실제 행 번호
 */
function selectTrendPoints(data: PracticeGraphData, series: PracticeGraphSeries): number[] {
  const rows = data.rows;
  const indices = Array.from(rows.atMs.keys()).filter((i) => rows.series[i] === SERIES[series]);

  if (indices.length <= 100) {
    return indices;
  }

  const first = indices[0];
  const last = indices[indices.length - 1];
  const start = rows.atMs[first];
  const duration = rows.atMs[last] - start;
  const buckets = new Map<number, number[]>();

  // 첫점·끝점 외의 관측을 98개 시간 구간으로 나눈다. 긴 공백에 새 점은 만들지 않는다.
  for (const i of indices.slice(1, -1)) {
    const bucket = duration > 0 ? Math.min(97, Math.floor((rows.atMs[i] - start) / duration * 98)) : 0;
    const entries = buckets.get(bucket) ?? [];
    entries.push(i);
    buckets.set(bucket, entries);
  }

  const selected = [first];

  for (const entries of buckets.values()) {
    const mean = entries.reduce((sum, i) => sum + rows.value[i], 0) / entries.length;
    let representative = entries[0];

    for (const i of entries) {
      if (Math.abs(rows.value[i] - mean) < Math.abs(rows.value[representative] - mean)) {
        representative = i;
      }
    }

    selected.push(representative);
  }

  selected.push(last);

  return selected;
}

