/**
 * src/audio/oscillator_backend.ts
 * oscillator/sample source를 공통 출력·주법·voice 수명으로 재생한다.
 */

import type {
  AudioAutomationEvent,
  AudioBackend,
  AudioGlissChainScheduleEvent,
  AudioGlissScheduleEvent,
  AudioNoteScheduleEvent,
  AudioScheduleEffect,
  AudioScheduleEvent,
  AudioSourceConfig,
} from "./audio_types";
import { createSamplePlaybackPath, createSamplePlaybackPlan, type SamplePlaybackPath } from "./sample_playback_path";

/** oscillator backend 생성 옵션. */
export type OscillatorBackendOptions = {
  waveType?: OscillatorType;
  masterVolume?: number;
  attackSeconds?: number;
  releaseSeconds?: number;
};

/** 공통 backend 옵션. 기존 oscillator 전용 진입점도 이 구현을 사용한다. */
export type WebAudioBackendOptions = Omit<OscillatorBackendOptions, "waveType"> & { source: AudioSourceConfig };

type ActiveVoice = {
  source: OscillatorNode | AudioBufferSourceNode;
  gain: GainNode;
  tremoloGain: GainNode | null;
  dynamicsGain: GainNode;
  scaleGain: GainNode;
  auxiliaryNodes: AudioNode[];
  auxiliaryOscillators: OscillatorNode[];
};

type AudioPlayableScheduleEvent =
  | AudioNoteScheduleEvent
  | AudioGlissScheduleEvent
  | AudioGlissChainScheduleEvent;

const DEFAULT_WAVE_TYPE: OscillatorType = "sine";
const DEFAULT_MASTER_VOLUME = 0.7;
const DEFAULT_ATTACK_SECONDS = 0.005;
const DEFAULT_RELEASE_SECONDS = 0.03;
const MIN_NOTE_SECONDS = 0.03;
const SILENT_GAIN = 0.0001;
const DEFAULT_VIBRATO_RATE_HZ = 5;
const DEFAULT_VIBRATO_DEPTH_CENTS = 35;
const TREMOLO_GATE_MIN_GAIN = 0.0001;
const TREMOLO_GATE_DUTY_RATIO = 0.6;
const TREMOLO_GATE_RAMP_SECONDS = 0.002;
const MAX_ACTIVE_VOICES = 256;
const MAX_TREMOLO_PULSES = 2048;
const LIMITER_THRESHOLD_DB = -6;
const LIMITER_KNEE_DB = 6;
const LIMITER_RATIO = 12;
const LIMITER_ATTACK_SECONDS = 0.003;
const LIMITER_RELEASE_SECONDS = 0.08;

type EdgeEnvelope = {
  attackEndTime: number;
  releaseStartTime: number;
};

/**
 * MIDI note number와 cent offset을 주파수로 변환한다.
 * - 인수 : midi : MIDI note number. A4는 69이다.
 * - 인수 : centOffset : cent 단위 미세 음정 보정
 * - 반환값 : Hz 단위 frequency
 */
export function midiToFrequency(midi: number, centOffset = 0): number {
  if (!Number.isFinite(midi) || !Number.isFinite(centOffset)) {
    throw new Error("midiToFrequency requires finite midi and centOffset.");
  }

  return 440 * 2 ** ((midi - 69 + centOffset / 100) / 12);
}

/**
 * Web Audio API 기반 oscillator backend를 만든다.
 * - 인수 : options : 파형, master volume, envelope 설정
 * - 반환값 : AudioBackend : scheduler가 사용할 backend 구현체
 */
export function createOscillatorBackend(
  options: OscillatorBackendOptions = {},
): AudioBackend {
  return createWebAudioBackend({ ...options, source: { kind: "oscillator", waveType: options.waveType ?? DEFAULT_WAVE_TYPE } });
}

/** 준비된 source 설정으로 Web Audio backend를 만든다.
 * - 인수 : options : source와 공통 출력 설정. sample lease는 dispose 이후 호출자가 해제한다.
 * - 반환값 : 다운로드 없이 준비된 버퍼만 예약하는 backend
 */
export function createWebAudioBackend(options: WebAudioBackendOptions): AudioBackend {
  let context: AudioContext | null = null;
  let masterGain: GainNode | null = null;
  let masterLimiter: DynamicsCompressorNode | null = null;
  const activeNodes = new Set<ActiveVoice>();
  const sourceConfig = options.source.kind === "sample"
    ? { ...options.source, samples: [...options.source.samples] } : { ...options.source };
  const paths = new WeakMap<AudioScheduleEvent, SamplePlaybackPath | null>();
  let disposed = false;
  let masterVolume = clamp01(options.masterVolume ?? DEFAULT_MASTER_VOLUME);
  const attackSeconds = normalizePositiveSeconds(
    options.attackSeconds ?? DEFAULT_ATTACK_SECONDS,
    DEFAULT_ATTACK_SECONDS,
  );
  const releaseSeconds = normalizePositiveSeconds(
    options.releaseSeconds ?? DEFAULT_RELEASE_SECONDS,
    DEFAULT_RELEASE_SECONDS,
  );

  return {
    async ensureStarted(): Promise<void> {
      ensureSamplesReady();
      const audioContext = getOrCreateAudioContext();

      if (audioContext.state === "suspended") {
        await audioContext.resume();
      }
    },
    scheduleEvent(event: AudioScheduleEvent, offsetSeconds: number, sourceContext?: AudioScheduleEvent): void {
      if (disposed) return;
      if (sourceConfig.kind === "sample") {
        scheduleSampleEvent(event, offsetSeconds, sourceContext ?? event);
        return;
      }
      if (event.sourceEventKind === "glissChain") {
        scheduleGlissChainEvent(event, offsetSeconds);
        return;
      }

      if (event.sourceEventKind === "gliss") {
        scheduleGlissEvent(event, offsetSeconds);
        return;
      }

      scheduleNoteEvent(event, offsetSeconds);
    },
    getCurrentTime(): number {
      return getOrCreateAudioContext().currentTime;
    },
    setMasterVolume(volume: number): void {
      masterVolume = clamp01(volume);

      if (masterGain === null || context === null) {
        return;
      }

      masterGain.gain.setValueAtTime(getEffectiveMasterGain(masterVolume), context.currentTime);
    },
    stopAll(): void {
      const audioContext = context;

      for (const activeNode of activeNodes) {
        try {
          activeNode.gain.gain.cancelScheduledValues(0);
          activeNode.dynamicsGain.gain.cancelScheduledValues(0);
          activeNode.scaleGain.gain.cancelScheduledValues(0);
          activeNode.gain.gain.setValueAtTime(SILENT_GAIN, audioContext?.currentTime ?? 0);
          activeNode.source.stop();
          for (const oscillator of activeNode.auxiliaryOscillators) {
            oscillator.stop();
          }
        } catch {
          // 이미 stop된 node는 ended handler 정리만 기다린다.
        }

        cleanupActiveNode(activeNode);
      }

      activeNodes.clear();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      this.stopAll();

      if (context !== null) {
        void context.close();
      }

      context = null;
      masterGain = null;
      masterLimiter = null;
    },
  };

  /** 준비 집합의 일부만 발음하지 않도록 확인한다. 인수 없음. 반환값 없음. */
  function ensureSamplesReady(): void {
    if (disposed) throw new Error("Audio backend disposed.");
    if (sourceConfig.kind === "sample" && !sourceConfig.samples.every(sample => sourceConfig.lease.getBuffer(sample))) {
      throw new Error("Instrument samples are not ready.");
    }
  }

  /** source와 공통 gain/주법 노드를 연결하고 voice 수명을 등록한다.
   * - 인수 : source : oscillator 또는 buffer source
   * - 인수 : event : 실제 출력 구간의 이벤트
   * - 인수 : startTime : audio clock 시작
   * - 인수 : endTime : audio clock 종료
   * - 인수 : attack : edge attack 초
   * - 인수 : release : edge release 초
   * - 인수 : sampleGain : 원음 고정 보정 계수
   * - 반환값 : 없음
   */
  function connectVoice(source: OscillatorNode | AudioBufferSourceNode, event: AudioScheduleEvent,
    startTime: number, endTime: number, attack: number, release: number, sampleGain = 1): void {
    const audioContext = getOrCreateAudioContext();
    const gain = audioContext.createGain();
    const dynamicsGain = audioContext.createGain();
    const scaleGain = audioContext.createGain();
    const tremoloGain = event.effects.some(effect => effect.kind === "tremolo") ? audioContext.createGain() : null;
    const activeNode: ActiveVoice = {
      source, gain, dynamicsGain, scaleGain, tremoloGain, auxiliaryNodes: [], auxiliaryOscillators: [],
    };
    applyVibratoEffects(audioContext, event, source, startTime, endTime, activeNode);
    applyTremoloEffects(event, tremoloGain, startTime, endTime);
    applyDynamicsAutomation(event, dynamicsGain, startTime, endTime);
    applyGainScaleAutomation(event, scaleGain, startTime, endTime);
    scheduleEdgeGainEnvelope(gain.gain, startTime, endTime, event.velocity * sampleGain, attack, release);
    if (tremoloGain !== null) { source.connect(tremoloGain); tremoloGain.connect(dynamicsGain); }
    else source.connect(dynamicsGain);
    dynamicsGain.connect(scaleGain);
    scaleGain.connect(gain);
    gain.connect(getMasterGain());
    activeNodes.add(activeNode);
    source.addEventListener("ended", () => cleanupActiveNode(activeNode), { once: true });
  }

  /** 기존 note의 최소 길이와 oscillator 종료 여유를 유지한다.
   * - 인수 : event : note 이벤트
   * - 인수 : offsetSeconds : audio clock 예약 지연
   * - 반환값 : 없음
   */
  function scheduleNoteEvent(event: AudioNoteScheduleEvent, offsetSeconds: number): void {
    if (sourceConfig.kind !== "oscillator" || activeNodes.size >= MAX_ACTIVE_VOICES) return;
    const audioContext = getOrCreateAudioContext();
    const startTime = audioContext.currentTime + Math.max(0, offsetSeconds);
    const endTime = startTime + Math.max(MIN_NOTE_SECONDS, event.endSeconds - event.startSeconds);
    const oscillator = audioContext.createOscillator();
    oscillator.type = sourceConfig.waveType;
    oscillator.frequency.setValueAtTime(midiToFrequency(event.midi, event.centOffset), startTime);
    connectVoice(oscillator, event, startTime, endTime, attackSeconds, releaseSeconds);
    oscillator.start(startTime);
    oscillator.stop(endTime + 0.02);
  }

  /** 기존 gliss의 Hz 선형 ramp와 edge fade를 유지한다.
   * - 인수 : event : gliss 이벤트
   * - 인수 : offsetSeconds : audio clock 예약 지연
   * - 반환값 : 없음
   */
  function scheduleGlissEvent(event: AudioGlissScheduleEvent, offsetSeconds: number): void {
    if (sourceConfig.kind !== "oscillator" || activeNodes.size >= MAX_ACTIVE_VOICES || event.endSeconds <= event.startSeconds) return;
    const audioContext = getOrCreateAudioContext();
    const startTime = audioContext.currentTime + Math.max(0, offsetSeconds);
    const endTime = startTime + event.endSeconds - event.startSeconds;
    const fade = Math.min(Math.max(0, event.crossfadeSeconds), (endTime - startTime) / 2);
    const oscillator = audioContext.createOscillator();
    oscillator.type = sourceConfig.waveType;
    oscillator.frequency.setValueAtTime(midiToFrequency(event.startMidi, event.startCentOffset), startTime);
    oscillator.frequency.linearRampToValueAtTime(midiToFrequency(event.endMidi, event.endCentOffset), endTime);
    connectVoice(oscillator, event, startTime, endTime, fade, fade);
    oscillator.start(startTime);
    oscillator.stop(endTime + 0.02);
  }

  /** 기존 chain을 하나의 oscillator로 예약한다.
   * - 인수 : event : chain 이벤트
   * - 인수 : offsetSeconds : audio clock 예약 지연
   * - 반환값 : 없음
   */
  function scheduleGlissChainEvent(event: AudioGlissChainScheduleEvent, offsetSeconds: number): void {
    if (sourceConfig.kind !== "oscillator" || activeNodes.size >= MAX_ACTIVE_VOICES
      || event.endSeconds <= event.startSeconds || event.segments.length === 0) return;
    const audioContext = getOrCreateAudioContext();
    const startTime = audioContext.currentTime + Math.max(0, offsetSeconds);
    const endTime = startTime + event.endSeconds - event.startSeconds;
    const fade = Math.min(Math.max(0, event.fadeSeconds), (endTime - startTime) / 2);
    const oscillator = audioContext.createOscillator();
    oscillator.type = sourceConfig.waveType;
    scheduleGlissChainFrequency(event, oscillator, startTime);
    connectVoice(oscillator, event, startTime, endTime, fade, fade);
    oscillator.start(startTime);
    oscillator.stop(endTime + 0.02);
  }

  /** 원본 경로에서 sample을 예약하고 짧은 출력 구간도 늘리지 않는다.
   * - 인수 : event : 실제 출력 구간/주법/음량 이벤트
   * - 인수 : offsetSeconds : audio clock 예약 지연
   * - 인수 : original : clip 전 원본 이벤트
   * - 반환값 : 없음
   */
  function scheduleSampleEvent(event: AudioScheduleEvent, offsetSeconds: number, original: AudioScheduleEvent): void {
    if (sourceConfig.kind !== "sample" || activeNodes.size >= MAX_ACTIVE_VOICES) return;
    ensureSamplesReady();
    // 원본 이벤트별 경로를 재사용하므로 loop/seek마다 전체 chain을 다시 적분하지 않는다.
    if (!paths.has(original)) paths.set(original, createSamplePlaybackPath(original, sourceConfig.samples));
    const path = paths.get(original);
    if (!path) return;
    const buffer = sourceConfig.lease.getBuffer(path.sample);
    if (!buffer) throw new Error("Instrument sample unavailable.");
    const plan = createSamplePlaybackPlan(path, event.startSeconds, event.endSeconds, buffer.duration);
    if (!plan) return;
    const audioContext = getOrCreateAudioContext();
    const startTime = audioContext.currentTime + Math.max(0, offsetSeconds);
    const endTime = startTime + plan.endSeconds - plan.startSeconds;
    const source = audioContext.createBufferSource();
    source.buffer = buffer;
    source.loop = false;
    for (const segment of plan.segments) {
      source.playbackRate.setValueAtTime(segment.startRate, startTime + segment.startSeconds - plan.startSeconds);
      source.playbackRate.linearRampToValueAtTime(segment.endRate, startTime + segment.endSeconds - plan.startSeconds);
    }
    const fade = event.sourceEventKind === "gliss" ? event.crossfadeSeconds
      : event.sourceEventKind === "glissChain" ? event.fadeSeconds : null;
    connectVoice(source, event, startTime, endTime, fade === null ? attackSeconds : Math.max(0, fade),
      fade === null ? releaseSeconds : Math.max(0, fade), path.sample.gain);
    source.start(startTime, plan.bufferOffsetSeconds);
    source.stop(endTime);
  }

  /**
   * gliss chain segment 목록을 하나의 oscillator frequency automation으로 이어 붙인다.
   * - 인수 : event : 예약할 gliss chain event
   * - 인수 : oscillator : frequency를 자동화할 oscillator
   * - 인수 : startTime : chain 시작 audio time
   * - 반환값 : 없음
   */
  function scheduleGlissChainFrequency(
    event: AudioGlissChainScheduleEvent,
    oscillator: OscillatorNode,
    startTime: number,
  ): void {
    const firstSegment = event.segments[0];

    if (firstSegment === undefined) {
      return;
    }

    oscillator.frequency.setValueAtTime(
      midiToFrequency(firstSegment.startMidi, firstSegment.startCentOffset),
      startTime,
    );

    for (const segment of event.segments) {
      const segmentEndTime = startTime + segment.endSeconds - event.startSeconds;

      if (segmentEndTime <= startTime) {
        continue;
      }

      // 연결된 segment의 시작 pitch는 직전 ramp의 끝 pitch와 같으므로 내부 anchor에 set event를 추가하지 않는다.
      oscillator.frequency.linearRampToValueAtTime(
        midiToFrequency(segment.endMidi, segment.endCentOffset),
        segmentEndTime,
      );
    }
  }

  /**
   * AudioContext를 지연 생성하고 master gain까지 초기화한다.
   * - 인수 : 없음
   * - 반환값 : AudioContext : backend가 공유하는 audio context
   */
  function getOrCreateAudioContext(): AudioContext {
    if (disposed) throw new Error("Audio backend disposed.");
    if (context === null) {
      const AudioContextCtor = getAudioContextConstructor();

      context = new AudioContextCtor();
      masterGain = context.createGain();
      masterLimiter = createMasterLimiter(context);
      masterGain.gain.value = getEffectiveMasterGain(masterVolume);
      masterGain.connect(masterLimiter);
      masterLimiter.connect(context.destination);
    }

    return context;
  }

  /**
   * master GainNode를 반환한다.
   * - 인수 : 없음
   * - 반환값 : GainNode : 모든 note가 연결될 master gain
   */
  function getMasterGain(): GainNode {
    if (masterGain === null) {
      getOrCreateAudioContext();
    }

    if (masterGain === null) {
      throw new Error("Master gain could not be initialized.");
    }

    return masterGain;
  }

  /**
   * 종료된 source와 보조 LFO 연결을 정리한다.
   * - 인수 : activeNode : 정리할 source/gain 묶음
   * - 반환값 : 없음
   */
  function cleanupActiveNode(activeNode: ActiveVoice): void {
    if (!activeNodes.has(activeNode)) return;
    try {
      activeNode.source.disconnect();
    } catch {
      // 이미 disconnect된 node는 추가 처리가 필요 없다.
    }

    try {
      activeNode.gain.disconnect();
    } catch {
      // 이미 disconnect된 node는 추가 처리가 필요 없다.
    }

    try {
      activeNode.dynamicsGain.disconnect();
    } catch {
      // 이미 disconnect된 node는 추가 처리가 필요 없다.
    }

    try {
      activeNode.scaleGain.disconnect();
    } catch {
      // 이미 disconnect된 node는 추가 처리가 필요 없다.
    }

    if (activeNode.tremoloGain !== null) {
      try {
        activeNode.tremoloGain.disconnect();
      } catch {
        // 이미 disconnect된 node는 추가 처리가 필요 없다.
      }
    }

    for (const oscillator of activeNode.auxiliaryOscillators) {
      try { oscillator.stop(); } catch { /* 이미 종료한 LFO */ }
      try {
        oscillator.disconnect();
      } catch {
        // 이미 disconnect된 node는 추가 처리가 필요 없다.
      }
    }

    for (const node of activeNode.auxiliaryNodes) {
      try {
        node.disconnect();
      } catch {
        // 이미 disconnect된 node는 추가 처리가 필요 없다.
      }
    }

    activeNodes.delete(activeNode);
  }
}

/**
 * vibrato effect 구간을 oscillator detune LFO로 예약한다.
 * - 인수 : audioContext : backend가 사용하는 AudioContext
 * - 인수 : event : 예약 대상 note event
 * - 인수 : oscillator : 발음 oscillator
 * - 인수 : startTime : note 시작 audio time
 * - 인수 : endTime : note 종료 audio time
 * - 인수 : activeNode : stop/disconnect 정리를 위한 active node 묶음
 * - 반환값 : 없음
 */
function applyVibratoEffects(
  audioContext: AudioContext,
  event: AudioPlayableScheduleEvent,
  oscillator: OscillatorNode | AudioBufferSourceNode,
  startTime: number,
  endTime: number,
  activeNode: ActiveVoice,
): void {
  const vibratoEffects = event.effects.filter((effect) => effect.kind === "vibrato");

  if (vibratoEffects.length === 0) {
    return;
  }

  const lfo = audioContext.createOscillator();
  const depth = audioContext.createGain();

  lfo.type = "sine";
  lfo.frequency.setValueAtTime(DEFAULT_VIBRATO_RATE_HZ, startTime);
  depth.gain.setValueAtTime(0, startTime);

  // Tone.js의 Vibrato처럼 LFO 출력에 depth를 곱해 detune cents를 흔든다.
  lfo.connect(depth);
  depth.connect(oscillator.detune);

  for (const effect of vibratoEffects) {
    const effectRange = clampEffectTimeRange(effect, event, startTime, endTime);

    if (effectRange === null) {
      continue;
    }

    depth.gain.setValueAtTime(DEFAULT_VIBRATO_DEPTH_CENTS, effectRange.startTime);
    depth.gain.setValueAtTime(0, effectRange.endTime);
  }

  activeNode.auxiliaryOscillators.push(lfo);
  activeNode.auxiliaryNodes.push(depth);
  lfo.start(startTime);
  lfo.stop(endTime + 0.02);
}

/**
 * dynamics timeline에서 온 gain automation을 별도 dynamics gain node에 예약한다.
 * - 인수 : event : 예약 대상 note 또는 gliss event
 * - 인수 : dynamicsGain : dynamics 전용 GainNode
 * - 인수 : startTime : event 시작 audio time
 * - 인수 : endTime : event 종료 audio time
 * - 반환값 : 없음
 */
function applyDynamicsAutomation(
  event: AudioPlayableScheduleEvent,
  dynamicsGain: GainNode,
  startTime: number,
  endTime: number,
): void {
  dynamicsGain.gain.setValueAtTime(1, startTime);

  const gainAutomations = event.automation
    .filter((automation): automation is Extract<AudioAutomationEvent, { kind: "gainRamp" }> =>
      automation.kind === "gainRamp",
    )
    .sort((left, right) => left.startSeconds - right.startSeconds);

  for (const automation of gainAutomations) {
    const automationRange = clampAutomationTimeRange(
      automation,
      event,
      startTime,
      endTime,
    );

    if (automationRange === null) {
      continue;
    }

    const startValue = clampDynamicsGain(automation.startValue);
    const endValue = clampDynamicsGain(automation.endValue);

    dynamicsGain.gain.setValueAtTime(startValue, automationRange.startTime);

    if (automation.curve === "linear") {
      dynamicsGain.gain.linearRampToValueAtTime(endValue, automationRange.endTime);
    } else {
      dynamicsGain.gain.setValueAtTime(startValue, automationRange.endTime);
    }
  }
}

/**
 * 실제 동시 발음 수 기준 gain scale automation을 별도 gain node에 예약한다.
 * - 인수 : event : 예약 대상 note 또는 gliss event
 * - 인수 : scaleGain : 동시 발음 정규화 전용 GainNode
 * - 인수 : startTime : event 시작 audio time
 * - 인수 : endTime : event 종료 audio time
 * - 반환값 : 없음
 */
function applyGainScaleAutomation(
  event: AudioPlayableScheduleEvent,
  scaleGain: GainNode,
  startTime: number,
  endTime: number,
): void {
  scaleGain.gain.setValueAtTime(1, startTime);

  const scaleAutomations = event.automation
    .filter((automation): automation is Extract<AudioAutomationEvent, { kind: "gainScale" }> =>
      automation.kind === "gainScale",
    )
    .sort((left, right) => left.startSeconds - right.startSeconds);

  for (const automation of scaleAutomations) {
    const automationRange = clampAutomationTimeRange(
      automation,
      event,
      startTime,
      endTime,
    );

    if (automationRange === null) {
      continue;
    }

    const startValue = clampGainScale(automation.startValue);
    const endValue = clampGainScale(automation.endValue);

    scaleGain.gain.setValueAtTime(startValue, automationRange.startTime);

    if (automation.curve === "linear") {
      scaleGain.gain.linearRampToValueAtTime(endValue, automationRange.endTime);
    } else {
      scaleGain.gain.setValueAtTime(startValue, automationRange.endTime);
    }
  }
}

/**
 * tremolo effect 구간을 note 내부 gain gate automation으로 예약한다.
 * - 인수 : event : 예약 대상 note event
 * - 인수 : tremoloGain : oscillator와 envelope 사이에 놓인 tremolo gate
 * - 인수 : startTime : note 시작 audio time
 * - 인수 : endTime : note 종료 audio time
 * - 반환값 : 없음
 */
function applyTremoloEffects(
  event: AudioPlayableScheduleEvent,
  tremoloGain: GainNode | null,
  startTime: number,
  endTime: number,
): void {
  if (tremoloGain === null) {
    return;
  }

  tremoloGain.gain.value = 1;

  const tremoloEffects = event.effects
    .filter((effect) => effect.kind === "tremolo")
    .sort((left, right) => left.startSeconds - right.startSeconds);

  for (let index = 0; index < tremoloEffects.length; index += 1) {
    const effect = tremoloEffects[index];
    const effectRange = clampEffectTimeRange(effect, event, startTime, endTime);

    if (effectRange === null || effect.division < 2) {
      continue;
    }

    const nextEffect = tremoloEffects[index + 1];
    const restoreToUnity = nextEffect === undefined ||
      nextEffect.startSeconds > effect.endSeconds + 1e-9;

    scheduleTremoloGate(
      tremoloGain.gain,
      effectRange.startTime,
      effectRange.endTime,
      effect.division,
      effect.durationTicks,
      restoreToUnity,
    );
  }
}

/**
 * tremolo gate gain에 on/off pulse를 예약한다.
 * - 인수 : gain : tremolo gate로 사용할 AudioParam
 * - 인수 : startTime : tremolo 시작 audio time
 * - 인수 : endTime : tremolo 종료 audio time
 * - 인수 : division : tick당 tremolo 분할 수
 * - 인수 : durationTicks : effect segment의 tick 길이
 * - 인수 : restoreToUnity : 다음 tremolo 구간과 맞닿지 않을 때 gain을 1로 복귀할지 여부
 * - 반환값 : 없음
 */
function scheduleTremoloGate(
  gain: AudioParam,
  startTime: number,
  endTime: number,
  division: number,
  durationTicks: number,
  restoreToUnity: boolean,
): void {
  const durationSeconds = endTime - startTime;

  if (durationSeconds <= 0) {
    return;
  }

  const pulseCount = Math.min(
    MAX_TREMOLO_PULSES,
    Math.max(
      1,
      Math.round(Math.max(1, durationTicks) * Math.max(1, division)),
    ),
  );
  const pulseSeconds = durationSeconds / pulseCount;
  const rampSeconds = Math.min(TREMOLO_GATE_RAMP_SECONDS, pulseSeconds * 0.25);

  gain.setValueAtTime(TREMOLO_GATE_MIN_GAIN, startTime);

  for (let index = 0; index < pulseCount; index += 1) {
    const pulseStart = startTime + index * pulseSeconds;
    const pulseEnd = index === pulseCount - 1
      ? endTime
      : pulseStart + pulseSeconds;
    const onEnd = Math.min(
      pulseEnd,
      pulseStart + pulseSeconds * TREMOLO_GATE_DUTY_RATIO,
    );

    gain.linearRampToValueAtTime(1, pulseStart + rampSeconds);
    gain.setValueAtTime(1, Math.max(pulseStart + rampSeconds, onEnd - rampSeconds));
    gain.linearRampToValueAtTime(TREMOLO_GATE_MIN_GAIN, onEnd);
    gain.setValueAtTime(TREMOLO_GATE_MIN_GAIN, pulseEnd);
  }

  if (restoreToUnity) {
    gain.linearRampToValueAtTime(1, Math.min(endTime + rampSeconds, endTime + 0.01));
  }
}

/**
 * 짧은 note/gliss에서도 시간이 역전되지 않는 edge gain envelope를 예약한다.
 * - 인수 : gain : event 전체 envelope를 담당하는 GainNode AudioParam
 * - 인수 : startTime : event 시작 audio time
 * - 인수 : endTime : event 종료 audio time
 * - 인수 : velocity : sustain gain 값
 * - 인수 : requestedAttackSeconds : 요청된 attack 길이
 * - 인수 : requestedReleaseSeconds : 요청된 release 길이
 * - 반환값 : 없음
 */
function scheduleEdgeGainEnvelope(
  gain: AudioParam,
  startTime: number,
  endTime: number,
  velocity: number,
  requestedAttackSeconds: number,
  requestedReleaseSeconds: number,
): void {
  if (endTime <= startTime) {
    return;
  }

  const envelope = createEdgeEnvelope(
    startTime,
    endTime,
    requestedAttackSeconds,
    requestedReleaseSeconds,
  );

  gain.setValueAtTime(SILENT_GAIN, startTime);
  gain.linearRampToValueAtTime(velocity, envelope.attackEndTime);
  gain.setValueAtTime(velocity, envelope.releaseStartTime);
  gain.linearRampToValueAtTime(SILENT_GAIN, endTime);
}

/**
 * attack/release automation 시간이 항상 단조 증가하도록 envelope 경계를 만든다.
 * - 인수 : startTime : event 시작 audio time
 * - 인수 : endTime : event 종료 audio time
 * - 인수 : requestedAttackSeconds : 요청된 attack 길이
 * - 인수 : requestedReleaseSeconds : 요청된 release 길이
 * - 반환값 : attack 종료와 release 시작 시간
 */
export function createEdgeEnvelope(
  startTime: number,
  endTime: number,
  requestedAttackSeconds: number,
  requestedReleaseSeconds: number,
): EdgeEnvelope {
  const durationSeconds = Math.max(0, endTime - startTime);
  const attackSeconds = Math.min(
    Math.max(0, requestedAttackSeconds),
    durationSeconds / 2,
  );
  const releaseSeconds = Math.min(
    Math.max(0, requestedReleaseSeconds),
    Math.max(0, durationSeconds - attackSeconds),
  );
  const attackEndTime = startTime + attackSeconds;
  const releaseStartTime = Math.max(attackEndTime, endTime - releaseSeconds);

  return {
    attackEndTime,
    releaseStartTime,
  };
}

/**
 * effect의 score seconds 구간을 현재 예약된 note의 audio time 구간으로 제한한다.
 * - 인수 : effect : schedule effect
 * - 인수 : event : effect가 속한 note event
 * - 인수 : startTime : note 시작 audio time
 * - 인수 : endTime : note 종료 audio time
 * - 반환값 : 유효한 audio time 구간 또는 null
 */
function clampEffectTimeRange(
  effect: AudioScheduleEffect,
  event: AudioPlayableScheduleEvent,
  startTime: number,
  endTime: number,
): { startTime: number; endTime: number } | null {
  const effectStartTime = startTime + effect.startSeconds - event.startSeconds;
  const effectEndTime = startTime + effect.endSeconds - event.startSeconds;
  const clampedStartTime = Math.max(startTime, effectStartTime);
  const clampedEndTime = Math.min(endTime, effectEndTime);

  if (clampedEndTime <= clampedStartTime) {
    return null;
  }

  return {
    startTime: clampedStartTime,
    endTime: clampedEndTime,
  };
}

/**
 * automation의 score seconds 구간을 현재 예약된 event의 audio time 구간으로 제한한다.
 * - 인수 : automation : schedule automation
 * - 인수 : event : automation이 속한 event
 * - 인수 : startTime : event 시작 audio time
 * - 인수 : endTime : event 종료 audio time
 * - 반환값 : 유효한 audio time 구간 또는 null
 */
function clampAutomationTimeRange(
  automation: AudioAutomationEvent,
  event: AudioPlayableScheduleEvent,
  startTime: number,
  endTime: number,
): { startTime: number; endTime: number } | null {
  const automationStartTime = startTime + automation.startSeconds - event.startSeconds;
  const automationEndTime = startTime + automation.endSeconds - event.startSeconds;
  const clampedStartTime = Math.max(startTime, automationStartTime);
  const clampedEndTime = Math.min(endTime, automationEndTime);

  if (clampedEndTime <= clampedStartTime) {
    return null;
  }

  return {
    startTime: clampedStartTime,
    endTime: clampedEndTime,
  };
}

/**
 * 현재 브라우저의 AudioContext 생성자를 가져온다.
 * - 인수 : 없음
 * - 반환값 : AudioContext 생성자
 */
function getAudioContextConstructor(): typeof AudioContext {
  const audioGlobal = globalThis as typeof globalThis & {
    webkitAudioContext?: typeof AudioContext;
  };
  const AudioContextCtor = audioGlobal.AudioContext ?? audioGlobal.webkitAudioContext;

  if (AudioContextCtor === undefined) {
    throw new Error("Web Audio API is not available in this environment.");
  }

  return AudioContextCtor;
}

/**
 * 3음 이상 화음이나 높은 dynamics에서 생기는 순간 피크를 제한할 master limiter를 만든다.
 * - 인수 : context : backend가 사용하는 AudioContext
 * - 반환값 : destination 앞에 연결할 DynamicsCompressorNode
 */
function createMasterLimiter(context: AudioContext): DynamicsCompressorNode {
  const limiter = context.createDynamicsCompressor();

  limiter.threshold.value = LIMITER_THRESHOLD_DB;
  limiter.knee.value = LIMITER_KNEE_DB;
  limiter.ratio.value = LIMITER_RATIO;
  limiter.attack.value = LIMITER_ATTACK_SECONDS;
  limiter.release.value = LIMITER_RELEASE_SECONDS;

  return limiter;
}

/**
 * volume 값을 0 이상 1 이하로 제한한다.
 * - 인수 : value : 제한할 volume
 * - 반환값 : 0..1 범위 volume
 */
function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_MASTER_VOLUME;
  }

  return Math.min(Math.max(value, 0), 1);
}

/**
 * UI volume 값을 실제 master gain 값으로 변환한다.
 * - 인수 : volume : 0 이상 1 이하의 UI volume
 * - 반환값 : 기존 출력 체감에 맞춘 master gain
 */
function getEffectiveMasterGain(volume: number): number {
  return volume * volume;
}

/**
 * dynamics gain automation 값을 허용 범위로 제한한다.
 * - 인수 : value : dynamics timeline에서 변환된 gain 배율
 * - 반환값 : 0 이상 1.5 이하 gain 배율
 */
function clampDynamicsGain(value: number): number {
  if (!Number.isFinite(value)) {
    return 1;
  }

  return Math.min(Math.max(value, 0), 1.5);
}

/**
 * 동시 발음 수 기준 gain scale 값을 허용 범위로 제한한다.
 * - 인수 : value : schedule builder에서 계산한 gain scale
 * - 반환값 : 0 이상 1 이하 gain scale
 */
function clampGainScale(value: number): number {
  if (!Number.isFinite(value)) {
    return 1;
  }

  return Math.min(Math.max(value, 0), 1);
}

/**
 * 초 단위 옵션을 양수로 정규화한다.
 * - 인수 : value : 사용자가 전달한 초 단위 값
 * - 인수 : fallback : 값이 유효하지 않을 때 사용할 기본값
 * - 반환값 : 양수 초 단위 값
 */
function normalizePositiveSeconds(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }

  return value;
}
