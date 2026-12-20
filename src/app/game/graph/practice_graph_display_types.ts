/** 표시 압축과 저장/재열람에서 공유하는 최종 그래프 계약. 좌표는 원곡 기준 ms다. */

import type { PracticeJudgeMode } from "../game_types";
import type { PracticeGraphSeries } from "./practice_graph_aggregate_types";

/** 확정 평균 또는 최소 표본 미달 시 원표본을 표시할 점. */
export type PracticeGraphDisplayPoint = Readonly<{
  series: PracticeGraphSeries;

  atMs: number;

  value: number;
}>;

/** Trend와 특이점에 사용하는 계열 숫자 코드. */
export const PRACTICE_GRAPH_SERIES = {
  pitch: 0,
  timing: 1,
} as const;

/** 한 행은 한 계열의 실제 점이다. 시각은 rangeStartMs 기준 상대 ms다. */
export type PracticeGraphRows = {
  atMs: Float64Array;

  value: Uint16Array;

  series: Uint8Array;
};

/** 종료 계산에서 확정된 Trend와 특이점. */
export type PracticeGraphTrendData = {
  rangeStartMs: number;

  rangeEndMs: number;

  timingEnabled: boolean;

  displayCompressed: boolean;

  featuresCompressed: boolean;

  rows: PracticeGraphRows;

  features: {
    startMs: Float64Array;

    endMs: Float64Array;

    atMs: Float64Array;

    minimum: Uint16Array;

    count: Uint32Array;
    // 하위 값 0~3은 instant/drop/sustained/repeated, bit 4는 여러 후보의 요약이다.

    kind: Uint8Array;

    series: Uint8Array;

    rawError: Float32Array;
    // 0은 실측 없음, 1은 실측, 2는 Trem 합성 인정이다.

    errorSource: Uint8Array;
  };
};

/** 실측만 보관하는 독립 버퍼. 시각은 rangeStartMs 기준 상대 ms다. */
export type PracticeGraphScatter = {
  atMs: Float64Array;

  error: Float64Array;

  originalCount: number;

  sampled: false;
};

/** 종료 계산 결과. 전체 관측 청크·보정값·등록 자료는 포함하지 않는다. */
export type PracticeGraphDataV4 = PracticeGraphTrendData & {
  graphFormatVersion: 4;

  judgeMode: PracticeJudgeMode;

  displayEndMs: number | null;

  scatter: {
    pitch: PracticeGraphScatter;
    timing: PracticeGraphScatter;
  };
};

/** 현재 지원하는 최종 그래프는 포맷 4 하나다. */
export type PracticeGraphData = PracticeGraphDataV4;
