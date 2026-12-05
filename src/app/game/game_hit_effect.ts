/** 좁은 고정 Canvas에 판정색 빛과 독립 수명의 불티를 표시한다. */
import type { AppDom, AppState } from "../app_types";
import type { AnalysisResult } from "../../core/analyze/types";
import type { GameHitEffectMode, GameScoringSampleResult } from "./game_types";

const BEAM_HOLD_MS = 60;
const BEAM_FADE_MS = 160;
const BEAM_WIDTH_PX = 40;
const BEAM_HEIGHT_PX = 21;
const MAX_PARTICLES = 48;
const PARTICLE_DRAG = 1;
const SPRITE_PAD = 8;
const MAX_PARTICLE_SPEED = 60;
const MAX_PARTICLE_LIFETIME_MS = 1200;
// 최대 초기 X 15 + 수명 내 최대 이동 + 크기/번짐 + 추가 여유. 약 73px.
const EFFECT_WIDTH_PX = Math.ceil(Math.max(BEAM_WIDTH_PX,
  15 + MAX_PARTICLE_SPEED * (1 - Math.exp(-PARTICLE_DRAG * MAX_PARTICLE_LIFETIME_MS / 1000)) / PARTICLE_DRAG
  + 3.5 + SPRITE_PAD) + 4);

/** 위치 계산에 사용할 대상 음정·판정색·생성 시각. */
type HitVisual = {
  color: string;
  midi: number;
  cent: number;
  bornAt: number;
};

/** Bad/Miss의 띠는 glow 선택 중에도 성공 명중점 없이 그라데이션만 표시한다. */
type HitBeam = HitVisual & { successful: boolean };

/** 불티는 발생 당시 음정·색상·속도를 유지하며 새 명중과 독립적으로 만료한다. */
type HitParticle = HitVisual & {
  size: number;
  lifetimeMs: number;
  startX: number;
  startY: number;
  velocityX: number;
  velocityY: number;
};

/** DOM 쓰기 전에 한 번 읽어 모든 입자가 공유하는 화면 범위. */
type HitViewport = { top: number; bottom: number; visible: boolean };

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
  const originalParent = dom.gameHitOverlay.parentElement!;
  // 스크롤되는 stage에서 분리하되 fullscreen의 score-viewer 안에는 유지한다.
  dom.scoreArea.parentElement!.append(dom.gameHitOverlay);
  const canvas = document.createElement("canvas");
  canvas.className = "game-hit-canvas";
  dom.gameHitOverlay.append(canvas);
  const context = canvas.getContext("2d");
  let pixelRatio = 0;
  let viewportDirty = true;
  let viewport: HitViewport = { top: 0, bottom: 0, visible: false };
  const sprites = new Map<string, HTMLCanvasElement>();
  const colors = {} as Record<GameScoringSampleResult["label"], string>;
  // 기존 판정 문자 CSS의 색상을 한 번 읽어 이펙트와 일치시킨다.
  const probe = document.createElement("span");
  dom.gameHitOverlay.append(probe);
  for (const label of ["Perfect", "Ok", "Bad", "Miss"] as const) {
    probe.className = `game-judge-text-${label.toLowerCase()}`;
    colors[label] = getComputedStyle(probe).color;
  }
  probe.remove();

  /**
   * 색상·모양별 이미지를 캐시해 프레임 중 blur/gradient 생성을 피한다.
   * - 인수 : color : 판정색
   * - 인수 : kind : 띠·명중점·불티 종류
   * - 인수 : size : 불티 지름
   * - 반환값 : 현재 DPR로 렌더링한 작은 Canvas
   */
  const getSprite = (color: string, kind: "beam" | "core" | "spark", size = 0): HTMLCanvasElement => {
    const key = `${color}:${kind}:${size}`;
    const cached = sprites.get(key);
    if (cached) return cached;
    const width = kind === "beam" ? BEAM_WIDTH_PX : kind === "core" ? 14 : size + SPRITE_PAD * 2;
    const height = kind === "beam" ? BEAM_HEIGHT_PX : width;
    const sprite = document.createElement("canvas");
    sprite.width = Math.ceil(width * pixelRatio);
    sprite.height = Math.ceil(height * pixelRatio);
    const ctx = sprite.getContext("2d")!;
    ctx.scale(sprite.width / width, sprite.height / height);
    if (kind === "beam") {
      const gradient = ctx.createLinearGradient(0, 0, width, 0);
      gradient.addColorStop(0, "transparent");
      gradient.addColorStop(0.12, color);
      gradient.addColorStop(0.24, color);
      gradient.addColorStop(1, "transparent");
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, width, height);
      ctx.globalCompositeOperation = "destination-in";
      const mask = ctx.createLinearGradient(0, 0, 0, height);
      mask.addColorStop(0, "transparent");
      mask.addColorStop(0.35, "black");
      mask.addColorStop(0.65, "black");
      mask.addColorStop(1, "transparent");
      ctx.fillStyle = mask;
      ctx.fillRect(0, 0, width, height);
    } else if (kind === "core") {
      const glow = ctx.createRadialGradient(2.1, 7, 0, 2.1, 7, 10);
      glow.addColorStop(0, "white");
      glow.addColorStop(0.3, color);
      glow.addColorStop(1, "transparent");
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, width, height);
    } else {
      ctx.fillStyle = color;
      ctx.shadowColor = color;
      ctx.shadowBlur = 4 * pixelRatio;
      ctx.beginPath();
      ctx.arc(SPRITE_PAD + size / 2, SPRITE_PAD + size / 2, size / 2, 0, Math.PI * 2);
      ctx.fill();
    }
    sprites.set(key, sprite);
    return sprite;
  };

  /**
   * 불티만 제거하여 simple 전환 시 그라데이션의 밝기를 유지한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  const clearParticles = (): void => {
    particles = [];
  };

  /**
   * Canvas 픽셀·RAF를 정리하고 필요하면 중복 판별 이력도 초기화한다.
   * - 인수 : preserveHistory : pause·숨김에서는 이미 소비한 sample 기록을 보존
   * - 반환값 : 없음
   */
  const clear = (preserveHistory = false): void => {
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
    context?.clearRect(0, 0, canvas.width, canvas.height);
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
   * 화면 변경 시 DOM 위치·크기를 읽고 Canvas 크기를 맞춘다. 평소에는 캐시를 반환한다.
   * - 인수 : 없음
   * - 반환값 : 현재 스크롤 위치와 보이는 세로 범위
   */
  const readViewport = (): HitViewport => {
    if (!viewportDirty && pixelRatio === window.devicePixelRatio) return viewport;
    viewportDirty = false;
    const top = dom.scoreArea.scrollTop;
    const width = Math.min(EFFECT_WIDTH_PX, dom.scoreArea.clientWidth);
    const height = dom.scoreArea.clientHeight;
    const ratio = window.devicePixelRatio || 1;
    const changed = canvas.width !== Math.ceil(width * ratio) || canvas.height !== Math.ceil(height * ratio);
    if (pixelRatio !== ratio) sprites.clear();
    pixelRatio = ratio;
    if (changed) {
      canvas.width = Math.ceil(width * ratio);
      canvas.height = Math.ceil(height * ratio);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      context?.setTransform(ratio, 0, 0, ratio, 0, 0);
    }
    dom.gameHitOverlay.style.left = `${dom.scoreArea.offsetLeft}px`;
    dom.gameHitOverlay.style.top = `${dom.scoreArea.offsetTop}px`;
    viewport = { top, bottom: top + height, visible: width > 0 && height > 0 };
    return viewport;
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
    // 입자별 DOM 읽기/쓰기 없이 Canvas 하나에 캐시된 이미지를 그린다.
    const viewport = preparedViewport ?? readViewport();
    if (context === null) { clear(true); return; }
    context.clearRect(0, 0, canvas.width, canvas.height);
    if (beam !== null) {
      const y = resolvePitchY(state, beam.midi, beam.cent);
      const fade = Math.max(0, (now - beam.bornAt - BEAM_HOLD_MS) / BEAM_FADE_MS);
      if (!isVisibleY(y, viewport) || fade >= 1) {
        beam = null;
      } else {
        // smoothstep 곡선으로 감쇠해 판정 사이의 급격한 점멸을 줄인다.
        context.globalAlpha = 1 - fade * fade * (3 - 2 * fade);
        context.drawImage(getSprite(beam.color, "beam"), 0, y - viewport.top - BEAM_HEIGHT_PX / 2, BEAM_WIDTH_PX, BEAM_HEIGHT_PX);
        if (mode === "glow" && beam.successful) context.drawImage(getSprite(beam.color, "core"), 0, y - viewport.top - 7, 14, 14);
      }
    }
    particles = particles.filter((particle) => {
      const age = Math.max(0, now - particle.bornAt);
      const y = resolvePitchY(state, particle.midi, particle.cent);
      if (age >= particle.lifetimeMs || !isVisibleY(y, viewport)) {
        return false;
      }
      // 중력 없이 방사 방향을 유지한다. 시간에 따라 감속한 이동 거리를 직접 계산한다.
      const seconds = age / 1000;
      const travelTime = (1 - Math.exp(-PARTICLE_DRAG * seconds)) / PARTICLE_DRAG;
      const x = particle.startX + particle.velocityX * travelTime;
      const dy = particle.startY + particle.velocityY * travelTime;
      // 앞부분은 선명하게 유지하고 수명 후반 45%에서만 부드럽게 사라진다.
      const fade = Math.max(0, (age / particle.lifetimeMs - 0.55) / 0.45);
      context.globalAlpha = 1 - fade * fade * (3 - 2 * fade);
      context.drawImage(getSprite(particle.color, "spark", particle.size), x - SPRITE_PAD, y - viewport.top + dy - SPRITE_PAD, particle.size + SPRITE_PAD * 2, particle.size + SPRITE_PAD * 2);
      return true;
    });
    context.globalAlpha = 1;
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
    viewportDirty = true;
    if (beam === null && particles.length === 0) {
      context?.clearRect(0, 0, canvas.width, canvas.height);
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
    while (particles.length + count > MAX_PARTICLES) particles.shift();
    for (let index = 0; index < count; index += 1) {
      const size = Math.round((1.5 + Math.random() * 2) * 2) / 2;
      // 원주를 나눈 구간마다 방향을 조금씩 달리해 적은 입자도 위아래·좌우로 고르게 퍼진다.
      const angle = (index + Math.random()) / count * Math.PI * 2;
      const speed = 24 + Math.random() * (MAX_PARTICLE_SPEED - 24);
      particles.push({
        color: colors[sample.label], size, midi: sample.targetMidi, cent: sample.targetCentOffset, bornAt: now,
        lifetimeMs: 800 + Math.random() * (MAX_PARTICLE_LIFETIME_MS - 800),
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
    // 띠의 밝기를 되살리며 이전 불티의 위치·색상·수명은 유지한다.
    beam = { color: colors[sample.label], midi: sample.targetMidi, cent: sample.targetCentOffset, bornAt: now, successful };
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
    updateLayout();
  };

  /**
   * 숨김 탭에서는 잔여 효과를 버리고 뒤늦게 재생하지 않는다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  const onVisibilityChange = (): void => { if (document.hidden) clear(true); };
  // scroll/resize는 진행 중 RAF에 합쳐 같은 프레임의 전체 입자 재계산을 중복하지 않는다.
  /** 화면 변경을 다음 RAF에 합친다. 인수 없음. 반환값 없음. */
  const onViewportChange = (): void => { viewportDirty = true; requestFrame(); };
  const resizeObserver = new ResizeObserver(onViewportChange);
  resizeObserver.observe(dom.scoreArea);
  resizeObserver.observe(dom.scoreArea.parentElement!);
  dom.scoreArea.addEventListener("scroll", onViewportChange, { passive: true });
  window.addEventListener("resize", onViewportChange);
  document.addEventListener("visibilitychange", onVisibilityChange);

  /**
   * 앱 종료 시 RAF·Canvas·리스너·캐시를 모두 해제한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    resizeObserver.disconnect();
    sprites.clear();
    canvas.remove();
    originalParent.append(dom.gameHitOverlay);
    clear();
    analysis = null;
    cachedLayout = null;
    pitchYCache.clear();
    dom.scoreArea.removeEventListener("scroll", onViewportChange);
    window.removeEventListener("resize", onViewportChange);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
  return { handleSample, updateLayout, setMode, clear, dispose };
}
