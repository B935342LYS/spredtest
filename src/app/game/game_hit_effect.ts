/** 판정색 빛을 갱신하고 성공 판정의 불티를 개별 수명으로 겹쳐 표시한다. */
import type { AppDom, AppState } from "../app_types";
import type { AnalysisResult } from "../../core/analyze/types";
import type { GameHitEffectMode, GameScoringSampleResult } from "./game_types";

const BEAM_HOLD_MS = 60;
const BEAM_FADE_MS = 160;
const BEAM_WIDTH_PX = 40;
const BEAM_HEIGHT_PX = 21;
const MAX_PARTICLES = 48;
const PARTICLE_DRAG = 1;

/** 위치를 다시 계산할 때 사용할 대상 음정과 해당 명중의 표시 노드. */
type HitVisual = {
  node: HTMLElement;
  midi: number;
  cent: number;
  bornAt: number;
};

/** Bad/Miss의 띠는 glow 선택 중에도 성공 명중점 없이 그라데이션만 표시한다. */
type HitBeam = HitVisual & { successful: boolean };

/** 불티는 발생 당시 음정·색상·속도를 유지하며 새 명중과 독립적으로 만료한다. */
type HitParticle = HitVisual & {
  lifetimeMs: number;
  startX: number;
  startY: number;
  velocityX: number;
  velocityY: number;
};

/** DOM 쓰기 전에 한 번 읽어 모든 입자가 공유하는 화면 범위. */
type HitViewport = { left: number; top: number; bottom: number; visible: boolean };

/** 앱 세션 하나가 소유하는 명중 이펙트 표시 제어기. */
export type GameHitEffectController = {
  handleSample(sample: GameScoringSampleResult): void;
  updateLayout(): void;
  setMode(mode: GameHitEffectMode): void;
  clear(preserveHistory?: boolean): void;
  dispose(): void;
};

/**
 * 전용 overlay와 앱 상태를 연결한다. RAF는 표시만 갱신하며 성공 판정을 생성하지 않는다.
 * - 인수 : dom : overlay와 악보 viewport
 * - 인수 : getState : 현재 layout·분석·Practice 설정 조회
 * - 반환값 : 앱 세션 수명 동안 공유할 명중 이펙트 제어기
 */
export function createGameHitEffectController(
  dom: AppDom,
  getState: () => AppState,
): GameHitEffectController {
  let mode = getState().gameHitEffectMode;
  let beam: HitBeam | null = null;
  let particles: HitParticle[] = [];
  let rafId: number | null = null;
  let analysis: AnalysisResult | null = null;
  let cachedLayout: AppState["layout"] = null;
  const pitchYCache = new Map<string, number | null>();
  const lastSampleSeconds = new Map<string, number>();
  let disposed = false;

  /**
   * 불티만 제거하여 simple 전환 시 그라데이션의 밝기를 유지한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  const clearParticles = (): void => {
    for (const particle of particles) particle.node.remove();
    particles = [];
  };

  /**
   * 표시 노드·RAF를 제거하고 필요하면 중복 판별 이력도 초기화한다.
   * - 인수 : preserveHistory : pause·숨김에서는 이미 소비한 sample 기록을 보존
   * - 반환값 : 없음
   */
  const clear = (preserveHistory = false): void => {
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
    beam?.node.remove();
    beam = null;
    clearParticles();
    if (!preserveHistory) lastSampleSeconds.clear();
  };

  /**
   * note 행에 대응하는 음정의 중심을 조회하며 layout 변경 때 캐시를 비운다.
   * - 인수 : state : 현재 layout을 가진 상태
   * - 인수 : midi : 대상 MIDI 음정
   * - 인수 : cent : 대상 미세 음정
   * - 반환값 : stage CSS y 좌표. 없는 행·gap은 null
   */
  const resolvePitchY = (state: AppState, midi: number, cent: number): number | null => {
    if (cachedLayout !== state.layout) {
      cachedLayout = state.layout;
      pitchYCache.clear();
    }
    const key = `${midi}:${cent}`;
    if (pitchYCache.has(key)) return pitchYCache.get(key) ?? null;
    const rows = state.layout?.rows ?? [];
    const rowIndex = rows.findIndex((row) => row.kind === "note" && row.midi === midi);
    const row = rows[rowIndex];
    let y: number | null = row === undefined ? null : row.y + row.height / 2;
    if (y !== null && cent !== 0) {
      const neighborIndex = rows.findIndex((row) => row.kind === "note" && row.midi === midi + Math.sign(cent));
      const neighbor = rows[neighborIndex];
      y = neighbor === undefined || Math.abs(neighborIndex - rowIndex) !== 1
        ? null : y + (neighbor.y + neighbor.height / 2 - y) * Math.abs(cent) / 100;
    }
    pitchYCache.set(key, y);
    return y;
  };

  /**
   * DOM 위치·크기를 모아서 읽는다. 입자별 style 쓰기 사이에 레이아웃을 강제하지 않는다.
   * - 인수 : 없음
   * - 반환값 : 현재 스크롤 위치와 보이는 세로 범위
   */
  const readViewport = (): HitViewport => {
    const left = dom.scoreArea.scrollLeft;
    const top = dom.scoreArea.scrollTop;
    const width = dom.scoreArea.clientWidth;
    const height = dom.scoreArea.clientHeight;
    return { left, top, bottom: top + height, visible: width > 0 && height > 0 };
  };

  /**
   * 명중 지점이 미리 읽은 viewport 안에 있는지 확인한다.
   * - 인수 : y : stage y 좌표
   * - 인수 : viewport : 이번 갱신에서 공유하는 화면 범위
   * - 반환값 : 명중 효과를 표시할 수 있는지 여부
   */
  const isVisibleY = (y: number | null, viewport: HitViewport): y is number => y !== null &&
    viewport.visible && y >= viewport.top && y < viewport.bottom;

  /**
   * 절대 경과 시간으로 밝기·위치를 계산한다. 프레임 누락은 입자 수명이나 이동을 늦추지 않는다.
   * - 인수 : now : performance 시계의 현재 ms
   * - 인수 : preparedViewport : 명중 처리에서 DOM 추가 전에 읽은 화면 범위. 없으면 여기서 조회
   * - 반환값 : 없음
   */
  const draw = (now: number, preparedViewport?: HitViewport): void => {
    const state = getState();
    if (disposed || mode === "off" || document.hidden || state.gameMode.kind !== "playing" ||
      state.layout === null || (analysis !== null && analysis !== state.analysis)) {
      clear(true);
      return;
    }
    // 이후의 만료 노드 제거와 style 갱신 중에는 레이아웃 값을 다시 읽지 않는다.
    const viewport = preparedViewport ?? readViewport();
    if (beam !== null) {
      const y = resolvePitchY(state, beam.midi, beam.cent);
      const fade = Math.max(0, (now - beam.bornAt - BEAM_HOLD_MS) / BEAM_FADE_MS);
      if (!isVisibleY(y, viewport) || fade >= 1) {
        beam.node.remove();
        beam = null;
      } else {
        // smoothstep 곡선으로 감쇠해 판정 사이의 급격한 점멸을 줄인다.
        beam.node.style.opacity = String(1 - fade * fade * (3 - 2 * fade));
        beam.node.style.left = `${viewport.left}px`;
        beam.node.style.top = `${y}px`;
      }
    }
    particles = particles.filter((particle) => {
      const age = Math.max(0, now - particle.bornAt);
      const y = resolvePitchY(state, particle.midi, particle.cent);
      if (age >= particle.lifetimeMs || !isVisibleY(y, viewport)) {
        particle.node.remove();
        return false;
      }
      // 중력 없이 방사 방향을 유지한다. 시간에 따라 감속한 이동 거리를 직접 계산한다.
      const seconds = age / 1000;
      const travelTime = (1 - Math.exp(-PARTICLE_DRAG * seconds)) / PARTICLE_DRAG;
      const x = particle.startX + particle.velocityX * travelTime;
      const dy = particle.startY + particle.velocityY * travelTime;
      particle.node.style.left = `${viewport.left}px`;
      particle.node.style.top = `${y}px`;
      particle.node.style.transform = `translate(${x}px, ${dy}px)`;
      // 앞부분은 선명하게 유지하고 수명 후반 45%에서만 부드럽게 사라진다.
      const fade = Math.max(0, (age / particle.lifetimeMs - 0.55) / 0.45);
      particle.node.style.opacity = String(1 - fade * fade * (3 - 2 * fade));
      return true;
    });
    if (beam === null && particles.length === 0 && rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  /**
   * 남은 효과가 있을 때만 다음 표시 프레임을 예약한다. 불티 생성은 handleSample만 수행한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  const requestFrame = (): void => {
    if (disposed || rafId !== null || (beam === null && particles.length === 0)) return;
    rafId = requestAnimationFrame((now) => {
      rafId = null;
      draw(now);
      requestFrame();
    });
  };

  /**
   * 스크롤·zoom 변경 시 남은 효과를 현재 좌표로 갱신한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  const updateLayout = (): void => {
    if (beam === null && particles.length === 0) {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = null;
      return;
    }
    draw(performance.now());
    requestFrame();
  };

  /**
   * 성공 명중마다 크기·속도·수명이 다른 불티를 소량 추가한다.
   * - 인수 : sample : 확정된 성공 판정
   * - 인수 : now : 발생 시각
   * - 반환값 : 없음
   */
  const emitParticles = (sample: GameScoringSampleResult, now: number): void => {
    const count = 4 + Math.floor(Math.random() * 3);
    // 상한 초과 때 오래된 입자부터 회수하며 새 성공 sample은 버리지 않는다.
    while (particles.length + count > MAX_PARTICLES) particles.shift()?.node.remove();
    for (let index = 0; index < count; index += 1) {
      const node = document.createElement("span");
      const size = 1.5 + Math.random() * 2;
      // 원주를 나눈 구간마다 방향을 조금씩 달리해 적은 입자도 위아래·좌우로 고르게 퍼진다.
      const angle = (index + Math.random()) / count * Math.PI * 2;
      const speed = 24 + Math.random() * 36;
      node.className = `game-hit-spark game-judge-text-${sample.label.toLowerCase()}`;
      node.style.width = node.style.height = `${size}px`;
      dom.gameHitOverlay.append(node);
      particles.push({
        node, midi: sample.targetMidi, cent: sample.targetCentOffset, bornAt: now,
        lifetimeMs: 800 + Math.random() * 400,
        startX: 3 + Math.random() * 12,
        startY: -4 + Math.random() * 8,
        velocityX: Math.cos(angle) * speed,
        velocityY: Math.sin(angle) * speed,
      });
    }
  };

  /**
   * 최종 sample은 판정색 빛을 갱신하며 Perfect/Ok에만 glow의 불티를 추가한다.
   * - 인수 : sample : 타이밍 강등까지 적용된 scoring sample
   * - 반환값 : 없음
   */
  const handleSample = (sample: GameScoringSampleResult): void => {
    if (disposed) return;
    const state = getState();
    if (analysis !== state.analysis) {
      clear();
      analysis = state.analysis;
    }
    const key = JSON.stringify([sample.trackId, sample.targetEventId]);
    if (sample.scoreSeconds <= (lastSampleSeconds.get(key) ?? -Infinity)) return;
    lastSampleSeconds.set(key, sample.scoreSeconds);
    if (!sample.scoreEligible ||
      mode === "off" || document.hidden || state.gameMode.kind !== "playing") return;
    const successful = sample.label === "Perfect" || sample.label === "Ok";
    const now = performance.now();
    const viewport = readViewport();
    if (!isVisibleY(resolvePitchY(state, sample.targetMidi, sample.targetCentOffset), viewport)) return;
    // 같은 DOM 띠의 밝기를 되살리며 이전 불티의 위치·색상·수명은 유지한다.
    const node = beam?.node ?? document.createElement("div");
    node.className = `game-hit-beam game-judge-text-${sample.label.toLowerCase()}`;
    node.dataset.mode = successful ? mode : "simple";
    node.style.width = `${BEAM_WIDTH_PX}px`;
    node.style.height = `${BEAM_HEIGHT_PX}px`;
    if (beam === null) dom.gameHitOverlay.append(node);
    beam = { node, midi: sample.targetMidi, cent: sample.targetCentOffset, bornAt: now, successful };
    if (mode === "glow" && successful) emitParticles(sample, now);
    draw(now, viewport);
    requestFrame();
  };

  /**
   * 표시 모드만 바꾼다. simple은 불티를 지우고 glow 전환만으로 과거 명중을 재생하지 않는다.
   * - 인수 : nextMode : glow/simple/off 선택
   * - 반환값 : 없음
   */
  const setMode = (nextMode: GameHitEffectMode): void => {
    mode = nextMode;
    if (mode === "off") { clear(true); return; }
    if (mode === "simple") clearParticles();
    if (beam !== null) beam.node.dataset.mode = beam.successful ? mode : "simple";
    updateLayout();
  };

  /**
   * 숨김 탭에서는 잔여 효과를 버리고 뒤늦게 재생하지 않는다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  const onVisibilityChange = (): void => { if (document.hidden) clear(true); };
  // scroll/resize는 진행 중 RAF에 합쳐 같은 프레임의 전체 입자 재계산을 중복하지 않는다.
  dom.scoreArea.addEventListener("scroll", requestFrame, { passive: true });
  window.addEventListener("resize", requestFrame);
  document.addEventListener("visibilitychange", onVisibilityChange);

  /**
   * 앱 종료 시 RAF·노드·리스너·캐시를 모두 해제한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  const dispose = (): void => {
    disposed = true;
    clear();
    analysis = null;
    cachedLayout = null;
    pitchYCache.clear();
    dom.scoreArea.removeEventListener("scroll", requestFrame);
    window.removeEventListener("resize", requestFrame);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
  return { handleSample, updateLayout, setMode, clear, dispose };
}
