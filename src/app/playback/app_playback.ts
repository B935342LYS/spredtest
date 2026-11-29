/**
 * src/app/playback/app_playback.ts
 * app 상태와 DOM 입력값에서 playback controller와 tick mapper를 생성한다.
 */

import { buildAudioSchedule } from "../../audio/audio_schedule_builder";
import { createAudioEventQueue } from "../../audio/audio_event_queue";
import { createAudioLookaheadScheduler } from "../../audio/audio_scheduler";
import type {
  AudioBackend,
  AudioSourceConfig,
  TickTimeMapper,
} from "../../audio/audio_types";
import type { PlaybackLoopState } from "../../audio/audio_types";
import { createWebAudioBackend } from "../../audio/oscillator_backend";
import type { PlaybackController } from "../../audio/playback_controller";
import { createPlaybackController } from "../../audio/playback_controller";
import { createTickTimeMapper } from "../../audio/tick_time_mapper";
import type {
  AppDom,
  AppState,
} from "../app_types";
import { measurePerf } from "../../infra/perf_profiler";

const PLAYBACK_LOOKAHEAD_SECONDS = 0.2;
const PLAYBACK_SCHEDULER_INTERVAL_MS = 25;

/** app 계층에서 함께 보관하는 playback runtime 객체 묶음. */
export type AppPlaybackRuntime = {
  controller: PlaybackController;
  timeMapper: TickTimeMapper;
  backend: AudioBackend;
  isReady?: () => boolean;
};

/** practice mode에서 Loop UI를 구간 연습 범위로 해석한 결과. */
export type PracticeRangeState =
  | { enabled: false }
  | { enabled: true; startSeconds: number; endSeconds: number };

/**
 * AppState의 loop column range를 playback controller용 seconds range로 변환한다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : playbackRuntime : tick/seconds 변환기를 포함한 playback runtime
 * - 반환값 : playback controller에 넘길 loop 상태
 */
export function createPlaybackLoopStateFromApp(
  state: AppState,
  playbackRuntime: AppPlaybackRuntime,
): PlaybackLoopState {
  if (!state.loop.enabled || state.renderInput.columnCount <= 0) {
    return { enabled: false };
  }

  const startTick = state.loop.startTick ?? 0;
  const endTick = state.loop.endTick ?? state.renderInput.columnCount;

  if (endTick <= startTick) {
    return { enabled: false };
  }

  return {
    enabled: true,
    startSeconds: playbackRuntime.timeMapper.tickToSeconds({
      numerator: startTick,
      denominator: 1,
    }),
    endSeconds: playbackRuntime.timeMapper.tickToSeconds({
      numerator: endTick,
      denominator: 1,
    }),
  };
}

/**
 * AppState의 loop column range를 practice 구간 연습용 1회 재생 범위로 변환한다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : playbackRuntime : tick/seconds 변환기를 포함한 playback runtime
 * - 반환값 : practice range 상태. loop가 꺼져 있거나 잘못된 범위이면 disabled
 */
export function createPracticeRangeStateFromApp(
  state: AppState,
  playbackRuntime: AppPlaybackRuntime,
): PracticeRangeState {
  if (!state.loop.enabled || state.renderInput.columnCount <= 0) {
    return { enabled: false };
  }

  const startTick = state.loop.startTick ?? 0;
  const endTick = state.loop.endTick ?? state.renderInput.columnCount;

  if (endTick <= startTick) {
    return { enabled: false };
  }

  return {
    enabled: true,
    startSeconds: playbackRuntime.timeMapper.tickToSeconds({
      numerator: startTick,
      denominator: 1,
    }),
    endSeconds: playbackRuntime.timeMapper.tickToSeconds({
      numerator: endTick,
      denominator: 1,
    }),
  };
}

/**
 * 현재 app 상태와 playback UI 입력값으로 playback runtime을 만든다.
 * - 인수 : dom : playback 설정을 읽을 DOM 묶음
 * - 인수 : state : 현재 score/analyzer 상태
 * - 인수 : source : 확정된 oscillator/sample 설정
 * - 인수 : isReady : 현재 레이아웃과 준비 집합의 유효성 검사
 * - 반환값 : AppPlaybackRuntime : controller와 tick mapper 묶음
 */
export function createAppPlaybackRuntime(
  dom: AppDom,
  state: AppState,
  source: AudioSourceConfig = { kind: "oscillator", waveType: "sine" },
  isReady: () => boolean = () => true,
): AppPlaybackRuntime {
  const schedule = measurePerf("playbackRuntime.buildAudioSchedule", () =>
    buildAudioSchedule({
      analysis: state.analysis,
      activeTrackIds: state.activeTrackIds,
    })
  );
  const queue = measurePerf("playbackRuntime.createAudioEventQueue", () =>
    createAudioEventQueue(schedule)
  );
  const backend = measurePerf("playbackRuntime.createWebAudioBackend", () =>
    createWebAudioBackend({
      source,
      masterVolume: Number(dom.volumeInput.value) / 100,
    })
  );
  const ensureStarted = backend.ensureStarted.bind(backend);
  backend.ensureStarted = async () => {
    if (!isReady()) throw new Error("Instrument samples are not ready. Retry or select another tone.");
    await ensureStarted();
  };
  try {
    const scheduler = measurePerf("playbackRuntime.createAudioLookaheadScheduler", () =>
      createAudioLookaheadScheduler({
        queue,
        backend,
        lookaheadSeconds: PLAYBACK_LOOKAHEAD_SECONDS,
      })
    );

    return {
      controller: measurePerf("playbackRuntime.createPlaybackController", () =>
        createPlaybackController({
          schedule,
          scheduler,
          backend,
          schedulerIntervalMs: PLAYBACK_SCHEDULER_INTERVAL_MS,
        })
      ),
      timeMapper: measurePerf("playbackRuntime.createTickTimeMapper", () =>
        createTickTimeMapper(state.analysis.timingTimeline)
      ),
      backend,
      isReady,
    };
  } catch (error: unknown) {
    // backend 생성 이후 나머지 runtime 준비가 실패하면 후보의 오디오 자원을 회수한다.
    backend.dispose();
    throw error;
  }
}
