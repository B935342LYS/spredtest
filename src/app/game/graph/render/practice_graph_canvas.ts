/** Trend와 산점도의 공통 좌표 및 Canvas 그리기. 계산·입력 수집은 수행하지 않는다. */

import type { PracticeGraphData } from "../practice_graph_display_types";
import type { PracticeGraphTrend } from "../calculate/practice_graph_trend";

/** 선택된 화면. 산점도 계열을 혼합하지 않는다. */
export type PracticeGraphView = "trend" | "pitch" | "timing";

/** 기존 특이점의 화면 좌표에 필요한 값과 접근성 설명. */
export type PracticeGraphMarker = {
  atMs: number;

  startMs: number;

  endMs: number;

  value: number | null;

  series: "pitch" | "timing";

  kind: number;

  summary: boolean;

  label: string;
};

/** 상위 점수 목록에서 읽은 판정 색상. */
export type PracticeGraphColors = {
  text: string;

  ok: string;

  bad: string;

  miss: string;

  early: string;

  late: string;
};

export const GRAPH_HEIGHT = 260;
export const GRAPH_TOP = 24;
export const GRAPH_BOTTOM = 228;
export const GRAPH_LEFT = 44;
export const SCATTER_LIMIT = {
  pitch: 240,
  timing: 300,
} as const;
export const SERIES_COLOR = {
  pitch: "#059669",
  timing: "#9333ea",
} as const;

/**
 * 화면별 자동 확대 없이 공통 X축과 선형 Y축을 만든다.
 * - 인수 : width : CSS pixel 너비
 * - 인수 : lastMs : 압축 전 마지막 유효 상대 시각, 자료 없음은 -1
 * - 인수 : rangeDuration : 빈 자료의 전체 시간 범위
 * - 반환값 : 그리기/조회에 공유할 좌표 변환
 */
export function createPracticeGraphLayout(width: number, lastMs: number, rangeDuration: number) {
  const right = Math.max(GRAPH_LEFT + 1, width - GRAPH_LEFT);
  const duration = lastMs > 0 ? lastMs : rangeDuration;

  /**
   * 상대 시각을 CSS pixel로 바꾼다.
   * - 인수 : ms : 상대 시각.
   * - 반환값 : X좌표.
   */
  function x(ms: number): number {
    return lastMs === 0
      ? right
      : GRAPH_LEFT + Math.max(0, Math.min(1, ms / duration)) * (right - GRAPH_LEFT);
  }

  /**
   * 정수 Precision을 선형 변환한다.
   * - 인수 : value : 0~10000.
   * - 반환값 : Y좌표.
   */
  function trendY(value: number): number {
    return GRAPH_BOTTOM - value / 10000 * (GRAPH_BOTTOM - GRAPH_TOP);
  }

  /**
   * 부호 오차를 경계까지 선형 변환한다.
   * - 인수 : value : 오차.
   * - 인수 : limit : 고정 축 끝.
   * - 반환값 : Y좌표.
   */
  function scatterY(value: number, limit: number): number {
    return (GRAPH_TOP + GRAPH_BOTTOM) / 2 - Math.max(-limit, Math.min(limit, value)) / limit * (GRAPH_BOTTOM - GRAPH_TOP) / 2;
  }

  /**
   * 포인터 좌표를 상대 시각으로 바꾼다.
   * - 인수 : px : X좌표.
   * - 반환값 : 상대 ms.
   */
  function timeAt(px: number): number {
    return lastMs === 0
      ? 0
      : Math.max(0, Math.min(duration, (px - GRAPH_LEFT) / (right - GRAPH_LEFT) * duration));
  }

  /**
   * 특이점과 포커스 영역을 테두리 안에 배치한다.
   * - 인수 : ms : 상대 시각.
   * - 반환값 : X좌표.
   */
  function markerX(ms: number): number {
    return Math.max(GRAPH_LEFT + 9, Math.min(right - 9, x(ms)));
  }

  /**
   * 특이점을 실제 표시값 또는 테두리 내부 하단 띠에 배치한다.
   * - 인수 : marker : 특이점.
   * - 반환값 : Y좌표.
   */
  function markerY(marker: PracticeGraphMarker): number {
    return marker.value === null
      ? GRAPH_BOTTOM - (marker.series === "pitch" ? 21 : 9)
      : Math.max(GRAPH_TOP + 9, Math.min(GRAPH_BOTTOM - 9, trendY(marker.value)));
  }

  return {
    x,
    trendY,
    scatterY,
    timeAt,
    markerX,
    markerY,
    right,
    duration,
  };
}

/**
 * 현재 선택한 화면만 그린다. DPR 배율과 Canvas 해상도는 UI에서 설정한다.
 * - 인수 : ctx : 2D 문맥
 * - 인수 : width : CSS pixel 너비
 * - 인수 : graph : 확정 결과
 * - 인수 : trend : 미리 선정한 대표점
 * - 인수 : markers : 미리 준비한 특이점
 * - 인수 : view : 선택 화면
 * - 인수 : layout : 공통 좌표
 * - 인수 : colors : 상위 판정 색상
 * - 반환값 : 없음
 */
export function paintPracticeGraph(
  ctx: CanvasRenderingContext2D,
  width: number,
  graph: PracticeGraphData,
  trend: PracticeGraphTrend,
  markers: readonly PracticeGraphMarker[],
  view: PracticeGraphView,
  layout: ReturnType<typeof createPracticeGraphLayout>,
  colors: PracticeGraphColors,
): void {
  const { x, trendY, scatterY, markerX, markerY, right } = layout;
  // 선택 화면마다 공통 사각 틀을 먼저 그린다. 좌표는 CSS pixel 기준이다.
  ctx.clearRect(0, 0, width, GRAPH_HEIGHT);
  ctx.strokeStyle = colors.text;
  ctx.globalAlpha = .25;
  ctx.lineWidth = 1;
  ctx.strokeRect(GRAPH_LEFT, GRAPH_TOP, right - GRAPH_LEFT, GRAPH_BOTTOM - GRAPH_TOP);
  ctx.globalAlpha = 1;

  if (view === "trend") {
    // 선 두께와 급격한 꺾임의 돌출부까지 테두리 내부로 제한한다.
    ctx.save();
    ctx.beginPath();
    ctx.rect(GRAPH_LEFT, GRAPH_TOP, right - GRAPH_LEFT, GRAPH_BOTTOM - GRAPH_TOP);
    ctx.clip();

    for (const series of graph.timingEnabled ? ["pitch", "timing"] as const : ["pitch"] as const) {
      const indices = trend[series];
      const rows = graph.rows;
      ctx.strokeStyle = ctx.fillStyle = SERIES_COLOR[series];
      ctx.lineWidth = series === "pitch" ? 2.5 : 1.5;
      ctx.lineCap = "round";
      ctx.beginPath();

      for (let j = 0;j < indices.length;j++) {
        const i = indices[j];

        if (j === 0) {
          ctx.moveTo(x(rows.atMs[i]), trendY(rows.value[i]));
        }
        else {
          ctx.lineTo(x(rows.atMs[i]), trendY(rows.value[i]));
        }
      }

      if (indices.length > 1) {
        ctx.stroke();
      }

      if (indices.length === 1) {
        ctx.beginPath();
        ctx.arc(x(rows.atMs[indices[0]]), trendY(rows.value[indices[0]]), 2, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 실제 값에 대응하는 특이점과 하단 대체 마커를 같은 clip 안에서 그린다.
    for (const marker of markers) {
      ctx.fillStyle = "#f59e0b";
      ctx.strokeStyle = "#b45309";
      ctx.lineWidth = 1;

      ctx.beginPath();
      ctx.arc(markerX(marker.atMs), markerY(marker), marker.summary ? 5 : 3.5, 0, Math.PI * 2);

      if (!marker.summary) {
        ctx.fill();
      }

      ctx.stroke();
    }

    ctx.restore();

    return;
  }

  if (view === "timing" && !graph.timingEnabled) {
    return;
  }

  const limit = SCATTER_LIMIT[view];
  const pro = graph.judgeMode === "pro";
  const boundaries = view === "pitch"
    ? (pro ? [30, 60, 100] : [50, 100, 200])
    : (pro ? [50, 100, 150] : [80, 150, 250]);
  ctx.font = "11px Arial, sans-serif";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";

  // 타이밍의 첫 경계는 양·음 방향 모두 Early의 파란색을 사용한다.
  for (const value of [0, ...boundaries.flatMap((boundary) => [-boundary, boundary])]) {
    const level = boundaries.indexOf(Math.abs(value));
    const color = value === 0
      ? colors.text
      : level === 2
        ? colors.miss
        : level === 1
          ? colors.bad
          : view === "pitch"
            ? colors.ok
            : colors.early;
    const y = scatterY(value, limit);
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.lineWidth = 1;
    ctx.globalAlpha = value === 0 ? .4 : .65;
    ctx.beginPath();
    ctx.moveTo(GRAPH_LEFT, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillText(value > 0 ? `+${value}` : String(value), GRAPH_LEFT - 6, y);
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(GRAPH_LEFT, GRAPH_TOP, right - GRAPH_LEFT, GRAPH_BOTTOM - GRAPH_TOP);
  ctx.clip();

  // 축 숫자는 바깥에 남기고 점의 반지름과 초과 표식만 사각 틀 안으로 제한한다.
  const points = graph.scatter[view];
  ctx.fillStyle = SERIES_COLOR[view];
  ctx.globalAlpha = .75;
  // 실측 전체를 그리되 초과값은 경계의 삼각형으로 표현한다. 점 조회용 자료는 만들지 않는다.
  ctx.beginPath();

  for (let i = 0;i < points.atMs.length;i++) {
    const px = x(points.atMs[i]);
    const error = points.error[i];
    const py = scatterY(error, limit);

    if (Math.abs(error) > limit) {
      const inner = error > 0 ? 5 : -5;
      ctx.moveTo(px, py);
      ctx.lineTo(px - 3, py + inner);
      ctx.lineTo(px + 3, py + inner);
      ctx.closePath();
    } else {
      ctx.moveTo(px + 1.7, py);
      ctx.arc(px, py, 1.7, 0, Math.PI * 2);
    }

    // 큰 단일 경로의 겹침 처리 비용을 제한한다. 표본은 생략하지 않고 같은 순서로 모두 그린다.
    if ((i + 1) % 256 === 0) {
      ctx.fill();
      ctx.beginPath();
    }
  }

  ctx.fill();
  ctx.restore();
}
