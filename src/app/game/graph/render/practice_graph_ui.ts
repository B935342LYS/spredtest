/** 결과창의 공통 Canvas·선택 화면·Trend 조회·수명을 관리한다. */

import type { PracticeGraphData } from "../practice_graph_display_types";
import type { PracticeGraphSeries } from "../practice_graph_aggregate_types";
import { preparePracticeGraphTrend } from "../calculate/practice_graph_trend";
import { PRACTICE_GRAPH_SERIES as SERIES } from "../practice_graph_display_types";
import {
  createPracticeGraphLayout,
  paintPracticeGraph,
  GRAPH_HEIGHT,
  GRAPH_TOP,
  GRAPH_BOTTOM,
  GRAPH_LEFT,
  SERIES_COLOR,
  type PracticeGraphView,
  type PracticeGraphMarker,
  type PracticeGraphColors,
} from "./practice_graph_canvas";

const active = new WeakMap<HTMLDialogElement, () => void>();

/**
 * 원곡 시각을 분:초로 표시한다.
 * - 인수 : ms : 시각.
 * - 반환값 : 표시 문자열.
 */
function time(ms: number): string {
  return `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(2).padStart(5, "0")}`;
}

/**
 * 특이점의 표시값과 설명을 결과당 준비한다. 원래 대표 시각을 변경하지 않는다.
 * - 인수 : graph : 검증된 결과
 * - 반환값 : Canvas와 접근성 버튼이 공유할 마커
 */
function prepareMarkers(graph: PracticeGraphData): PracticeGraphMarker[] {
  const rows = graph.rows;
  const f = graph.features;

  return Array.from(f.atMs, (atMs, i) => {
    const series = f.series[i] === SERIES.pitch ? "pitch" : "timing";
    const kind = f.kind[i] & 3;
    const summary = (f.kind[i] & 16) !== 0;
    const match = rows.atMs.findIndex((at, index) => at === atMs && rows.series[index] === SERIES[series]);
    const value = match < 0 ? null : rows.value[match];
    // 원시 오차가 없는 관측/합성 관측은 숫자 0으로 표시하지 않는다.
    const error = graph.features.errorSource[i] === 1
      ? `${Math.abs(graph.features.rawError[i]).toFixed(1)} ${series === "pitch" ? "cent" : "ms"}`
      : "—";
    // 지속·반복 실패 구간은 배경 대신 대표점 조회에서 설명한다.
    const interval = !summary && kind >= 2
      ? ` · ${kind === 2 ? "Sustained errors" : "Repeated errors"} (${time(f.startMs[i] + graph.rangeStartMs)}–${time(f.endMs[i] + graph.rangeStartMs)})`
      : "";
    const label = `${time(atMs + graph.rangeStartMs)} · ${series} error : ${error}${interval}`;

    return {
      atMs,
      startMs: f.startMs[i],
      endMs: f.endMs[i],
      value,
      series,
      kind,
      summary,
      label,
    };
  });
}

/**
 * 그래프를 교체하며 이전 리스너·observer·예약 프레임·Canvas 버퍼를 해제한다.
 * - 인수 : dialog : 결과 대화상자
 * - 인수 : data : 검증된 최종 데이터 또는 없음
 * - 인수 : failed : 수집 오류 여부
 * - 반환값 : 없음
 */
export function renderPracticeGraph(
  dialog: HTMLDialogElement,
  data: PracticeGraphData | null,
  failed = false,
): void {
  active.get(dialog)?.();
  // 제목/선택 행과 고정 높이 그래프/조회 영역을 구성한다.
  const host = document.createElement("section");
  host.className = "practice-graph";
  host.setAttribute("aria-label", "Graph");
  const heading = document.createElement("h3");
  heading.textContent = "Graph";
  const select = document.createElement("select");
  select.className = "practice-graph-select";
  select.setAttribute("aria-label", "Graph type");

  for (const [value, label] of [["trend", "Trend"], ["pitch", "Pitch Deviation"], ["timing", "Timing Deviation"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    select.append(option);
  }

  const legend = document.createElement("p");
  legend.className = "practice-graph-legend";
  const plot = document.createElement("div");
  plot.className = "practice-graph-plot";
  const chart = document.createElement("canvas");
  chart.className = "practice-graph-chart";
  chart.setAttribute("role", "img");
  const markerHost = document.createElement("div");
  markerHost.className = "practice-graph-markers";
  const message = document.createElement("p");
  message.className = "practice-graph-message";
  const tooltip = document.createElement("div");
  tooltip.className = "practice-graph-tooltip";
  tooltip.hidden = true;

  // 조회 강조는 별도 DOM으로 두어 포인터 이동 시 전체 Canvas를 다시 그리지 않는다.
  const cursor = document.createElement("div");
  cursor.className = "practice-graph-cursor";
  cursor.hidden = true;
  cursor.setAttribute("aria-hidden", "true");
  const cursorLine = document.createElement("span");
  cursorLine.className = "practice-graph-cursor-line";
  const dots = {
    pitch: document.createElement("span"),
    timing: document.createElement("span"),
  };

  for (const series of ["pitch", "timing"] as const) {
    dots[series].className = "practice-graph-cursor-dot";
    dots[series].dataset.series = series;
    dots[series].style.borderColor = SERIES_COLOR[series];
  }

  cursor.append(cursorLine, dots.pitch, dots.timing);
  plot.append(chart, cursor, markerHost, message, tooltip);
  const output = document.createElement("output");
  output.className = "practice-graph-readout";
  output.setAttribute("aria-live", "polite");
  const stamp = document.createElement("span");
  stamp.className = "practice-graph-stamp";
  const pitchReading = document.createElement("span");
  const timingReading = document.createElement("span");
  output.append(stamp, pitchReading, timingReading);
  const toolbar = document.createElement("div");
  toolbar.className = "practice-graph-toolbar";
  toolbar.append(legend, select);
  host.append(heading, toolbar, plot, output);
  (dialog.querySelector(".practice-result-graph-slot") ?? dialog.querySelector("form") ?? dialog).append(host);

  // 결과창을 교체하거나 닫을 때 이번 화면의 리스너와 관찰자를 함께 해제한다.
  const abort = new AbortController();
  const graph = data;
  let frame = 0;
  let disposed = false;
  let observer: ResizeObserver | undefined;
  let dprQuery: MediaQueryList | undefined;

  /**
   * 화면 참조와 예약된 그리기를 해제한다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function dispose(): void {
    if (disposed) {
      return;
    }

    // 중복 close에도 해제는 한 번만 수행한다. 결과의 숫자 배열은 수정하지 않는다.
    disposed = true;
    abort.abort();
    observer?.disconnect();
    dprQuery?.removeEventListener("change", changedDpr);
    cancelAnimationFrame(frame);
    chart.width = chart.height = 0;
    host.remove();
    active.delete(dialog);
  }

  active.set(dialog, dispose);
  dialog.addEventListener("close", dispose, { signal: abort.signal });

  if (!graph) {
    message.textContent = failed ? "Graph collection failed. Scores are available." : "No measurements";
    chart.setAttribute("aria-label", message.textContent);
    chart.hidden = true;

    return;
  }

  const rows = graph.rows;
  const trend = preparePracticeGraphTrend(graph);
  const markers = prepareMarkers(graph);
  const lastPointMs = graph.displayEndMs ?? -1;
  let layout = createPracticeGraphLayout(300, lastPointMs, graph.rangeEndMs - graph.rangeStartMs);
  let view: PracticeGraphView = "trend";
  let selectedMs = 0;
  let cursorMs = 0;
  let lastWidth = -1;
  let lastDpr = -1;
  let lastView = "";

  // 특이점의 Canvas 마커에 포커스/호버용 투명 버튼을 대응시킨다.
  const markerButtons = markers.map((marker) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "practice-graph-marker";
    button.setAttribute("aria-label", marker.label);
    button.dataset.summary = String(marker.summary);

    /**
     * 특이점 설명을 고정 영역 안에 표시한다.
     * - 인수 : 없음.
     * - 반환값 : 없음.
     */
    function show(): void {
      tooltip.textContent = marker.label;
      tooltip.hidden = false;
    }

    /**
     * 설명을 숨긴다.
     * - 인수 : 없음.
     * - 반환값 : 없음.
     */
    function hide(): void {
      tooltip.hidden = true;
    }

    button.addEventListener("focus", show, { signal: abort.signal });
    button.addEventListener("blur", hide, { signal: abort.signal });
    button.addEventListener("pointerenter", show, { signal: abort.signal });
    button.addEventListener("pointerleave", hide, { signal: abort.signal });
    button.addEventListener("click", show, { signal: abort.signal });
    markerHost.append(button);

    return button;
  });
  heading.title = [
    "Lines show up to 100 representative points per series. Readouts and markers use stored observations.",
    graph.displayCompressed ? "Intermediate line positions are not measurements." : "",
    graph.featuresCompressed
      ? "Summary markers group errors, not continuous failure ranges."
      : "",
  ].filter(Boolean).join(" ");

  /**
   * 상위 판정 목록의 실제 색을 읽는다.
   * - 인수 : name : 판정.
   * - 인수 : fallback : 기본색.
   * - 반환값 : CSS 색.
   */
  function judgeColor(name: string, fallback: string): string {
    const element = dialog.querySelector(`.result-judge-${name}`);

    return element ? getComputedStyle(element).color : fallback;
  }

  /**
   * 선택 화면을 필요한 경우에만 새 크기로 그린다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function draw(): void {
    frame = 0;

    if (disposed || !graph) {
      return;
    }

    const width = chart.getBoundingClientRect().width;
    const dpr = window.devicePixelRatio || 1;

    if (width <= 0 || (width === lastWidth && dpr === lastDpr && view === lastView)) {
      return;
    }

    // 크기/DPR/선택 화면이 달라졌을 때만 backing store와 좌표를 갱신한다.
    lastWidth = width;
    lastDpr = dpr;
    lastView = view;
    chart.width = Math.round(width * dpr);
    chart.height = Math.round(GRAPH_HEIGHT * dpr);
    layout = createPracticeGraphLayout(width, lastPointMs, graph.rangeEndMs - graph.rangeStartMs);
    const ctx = chart.getContext("2d");

    if (!ctx) {
      message.textContent = "Graph unavailable.";
      message.hidden = false;

      return;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const colors: PracticeGraphColors = {
      text: getComputedStyle(host).color,
      ok: judgeColor("ok", "#1479b8"),
      bad: judgeColor("bad", "#b46913"),
      miss: judgeColor("miss", "#c83333"),
      early: judgeColor("early", "#1479b8"),
      late: judgeColor("late", "#c83333"),
    };
    paintPracticeGraph(ctx, width, graph, trend, markers, view, layout, colors);

    for (let i = 0;i < markers.length;i++) {
      markerButtons[i].style.left = `${layout.markerX(markers[i].atMs)}px`;
      markerButtons[i].style.top = `${layout.markerY(markers[i])}px`;
    }

    if (view === "trend" && !cursor.hidden) {
      update(selectedMs, cursorMs);
    }
  }

  /**
   * 같은 프레임의 그리기 요청을 합친다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function schedule(): void {
    if (!disposed && !frame) {
      frame = requestAnimationFrame(draw);
    }
  }

  /**
   * DPR 변경 후 새 해상도 조건으로 감시를 갱신한다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function changedDpr(): void {
    dprQuery?.removeEventListener("change", changedDpr);
    dprQuery = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    dprQuery.addEventListener("change", changedDpr);
    schedule();
  }

  /**
   * 가장 가까운 보관된 실제 값을 읽는다.
   * - 인수 : series : 계열.
   * - 인수 : atMs : 시각.
   * - 반환값 : 값/시각.
   */
  function read(series: PracticeGraphSeries, atMs: number): string {
    let nearest = -1;
    let distance = Infinity;

    for (let i = 0;i < rows.atMs.length;i++) {
      if (rows.series[i] !== SERIES[series]) {
        continue;
      }

      const delta = Math.abs(rows.atMs[i] - atMs);

      if (delta < distance) {
        distance = delta;
        nearest = i;
      }
    }

    // 기존 조회 순회에서 찾은 같은 관측점을 강조하여 추가 배열 탐색을 피한다.
    const dot = dots[series];
    dot.hidden = nearest < 0;

    if (nearest < 0) {
      return "—";
    }

    dot.style.left = `${layout.x(rows.atMs[nearest])}px`;
    dot.style.top = `${layout.trendY(rows.value[nearest])}px`;
    const value = `${(rows.value[nearest] / 100).toFixed(1)}`;

    return distance < .001
      ? value
      : `${value} (${time(rows.atMs[nearest] + graph!.rangeStartMs)})`;
  }

  /**
   * 조회 텍스트와 강조만 갱신한다.
   * - 인수 : atMs : 조회 시각.
   * - 인수 : guideMs : 세로선 시각.
   * - 인수 : reveal : 강조 표시 여부.
   * - 반환값 : 없음.
   */
  function update(atMs: number, guideMs = atMs, reveal = true): void {
    cursorMs = guideMs;
    cursor.hidden = !reveal || trend.pitch.length + trend.timing.length === 0;
    cursorLine.style.left = `${layout.x(guideMs)}px`;
    dots.timing.hidden = !graph!.timingEnabled;
    selectedMs = atMs;
    chart.dataset.selectedMs = String(atMs);
    stamp.textContent = `${time(atMs + graph!.rangeStartMs)} · ${(atMs / layout.duration * 100).toFixed(1)}%`;
    pitchReading.textContent = `Pitch ${read("pitch", atMs)}`;
    timingReading.textContent = graph!.timingEnabled ? `Timing ${read("timing", atMs)}` : "";
    pitchReading.title = pitchReading.textContent;
    timingReading.title = timingReading.textContent;
    chart.setAttribute("aria-label", `${output.textContent}. Use arrow keys to inspect recorded points`);
  }

  /**
   * 가까운 실제 점에 맞춘다.
   * - 인수 : value : 상대 시각.
   * - 반환값 : 선택 시각.
   */
  function snap(value: number): number {
    let nearest = 0;
    let distance = Infinity;

    for (let i = 0;i < rows.atMs.length;i++) {
      if (Math.abs(rows.atMs[i] - value) < distance) {
        nearest = rows.atMs[i];
        distance = Math.abs(nearest - value);
      }
    }

    return nearest;
  }

  /**
   * Trend의 인접 실제 점으로 이동한다.
   * - 인수 : event : 키 입력.
   * - 반환값 : 없음.
   */
  function keyboard(event: KeyboardEvent): void {
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      update(snap(event.key === "Home" ? 0 : layout.duration));

      return;
    }

    const direction = ["ArrowRight", "ArrowUp"].includes(event.key)
      ? 1
      : ["ArrowLeft", "ArrowDown"].includes(event.key)
        ? -1
        : 0;

    if (!direction) {
      return;
    }

    event.preventDefault();
    let next = selectedMs;

    for (let i = 0;i < rows.atMs.length;i++) {
      const at = rows.atMs[i];

      if (
        (direction > 0
          ? at > selectedMs + .001 && (next === selectedMs || at < next)
          : at < selectedMs - .001 && (next === selectedMs || at > next))
      ) {
        next = at;
      }
    }

    update(next);
  }

  /**
   * 포인터를 공통 시간축의 실제 점으로 맞춘다.
   * - 인수 : event : 포인터.
   * - 반환값 : 없음.
   */
  function pointer(event: PointerEvent): void {
    const bounds = chart.getBoundingClientRect();
    const px = event.clientX - bounds.left;
    const py = event.clientY - bounds.top;

    if (px < GRAPH_LEFT || px > layout.right || py < GRAPH_TOP || py > GRAPH_BOTTOM) {
      hideCursor();

      return;
    }

    const at = layout.timeAt(px);
    update(snap(at), at);
  }

  /**
   * 그래프 밖으로 나가거나 포커스를 잃으면 강조만 숨긴다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function hideCursor(): void {
    cursor.hidden = true;
  }

  plot.addEventListener("pointerleave", hideCursor, { signal: abort.signal });

  /**
   * 선택 화면의 정보와 조회 이벤트를 교체한다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function changeView(): void {
    // 이전 화면의 조회 이벤트와 강조를 해제한 뒤 선택한 화면만 활성화한다.
    view = select.value as PracticeGraphView;
    host.dataset.view = view;
    chart.removeEventListener("keydown", keyboard);
    plot.removeEventListener("pointermove", pointer);
    plot.removeEventListener("pointerdown", pointer);
    cursor.hidden = true;
    chart.removeEventListener("blur", hideCursor);
    tooltip.hidden = true;
    markerHost.hidden = view !== "trend";
    chart.removeAttribute("data-selected-ms");
    chart.tabIndex = view === "trend" ? 0 : -1;
    legend.replaceChildren();
    output.removeAttribute("title");
    output.style.visibility = view === "trend" ? "visible" : "hidden";
    output.setAttribute("aria-hidden", String(view !== "trend"));

    if (view === "trend") {
      for (const series of graph!.timingEnabled ? ["pitch", "timing"] as const : ["pitch"] as const) {
        const key = document.createElement("span");
        key.style.color = SERIES_COLOR[series];
        key.textContent = series === "pitch" ? "━ Pitch" : "  ─ Timing";
        legend.append(key);
      }

      if (!graph!.timingEnabled) {
        legend.append(" · Easy");
      }

      message.textContent = trend.pitch.length + trend.timing.length === 0 ? "No measurements" : "";
      chart.addEventListener("keydown", keyboard, { signal: abort.signal });
      plot.addEventListener("pointermove", pointer, { signal: abort.signal });
      plot.addEventListener("pointerdown", pointer, { signal: abort.signal });
      chart.addEventListener("blur", hideCursor, { signal: abort.signal });
      update(selectedMs, selectedMs, false);
    } else {
      const direction = view === "pitch" ? "High + / Low − (cent)" : "Late + / Early − (ms)";
      legend.textContent = direction;
      message.textContent = view === "timing" && !graph!.timingEnabled
        ? "Timing is not evaluated in Easy mode."
        : graph!.scatter[view].atMs.length === 0
          ? "No measurements"
          : "";
      stamp.textContent = pitchReading.textContent = timingReading.textContent = "";
      pitchReading.removeAttribute("title");
      timingReading.removeAttribute("title");
      chart.setAttribute(
        "aria-label",
        `${select.selectedOptions[0].textContent}. ${direction}. ${message.textContent}`,
      );
    }

    message.hidden = !message.textContent;
    schedule();
  }

  select.addEventListener("change", changeView, { signal: abort.signal });
  observer = new ResizeObserver(schedule);
  observer.observe(chart);
  window.addEventListener("resize", schedule, { signal: abort.signal });
  changedDpr();
  selectedMs = snap(0);
  changeView();
  cancelAnimationFrame(frame);
  draw();
}
