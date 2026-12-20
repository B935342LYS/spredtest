/** scheduler/controller의 실제 clip 경로가 원본 샘플 좌표를 보존하는지 검사한다. */
import assert from "node:assert/strict";
import type { AudioBackend, AudioScheduleEvent } from "../src/audio/audio_types";
import { createAudioEventQueue } from "../src/audio/audio_event_queue";
import { createAudioLookaheadScheduler } from "../src/audio/audio_scheduler";
import { createPlaybackController } from "../src/audio/playback_controller";
import { PIANO_SAMPLES } from "../src/audio/sample_bank";
import { createSamplePlaybackPath, createSamplePlaybackPlan, type SamplePlaybackPlan } from "../src/audio/sample_playback_path";

/** 허용 오차 안에서 수치를 비교한다.
 * - 인수 : actual : 실제 값
 * - 인수 : expected : 기대값
 * - 반환값 : 없음
 */
function near(actual: number, expected: number): void { assert(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`); }

const base = { eventId: "source", trackId: "basic" as const, startSeconds: 0, endSeconds: 4,
  startTick: { numerator: 0, denominator: 1 }, endTick: { numerator: 4, denominator: 1 }, velocity: 1,
  effects: [{ kind: "vibrato" as const, startSeconds: 0, endSeconds: 4 },
    { kind: "tremolo" as const, startSeconds: 0, endSeconds: 4, durationTicks: 4, division: 4 }],
  automation: [{ kind: "gainRamp" as const, startSeconds: 0, endSeconds: 4, startValue: 0.2, endValue: 1, curve: "linear" as const }],
};
const events: AudioScheduleEvent[] = [
  { ...base, sourceEventKind: "note", midi: 69, centOffset: 0 },
  { ...base, sourceEventKind: "gliss", startMidi: 69, startCentOffset: 0, endMidi: 81, endCentOffset: 0, curve: "linear", crossfadeSeconds: 0.03 },
  { ...base, sourceEventKind: "glissChain", fadeSeconds: 0.03, segments: [
    { startSeconds: 0, endSeconds: 1, startMidi: 69, endMidi: 69, startCentOffset: 0, endCentOffset: 0, curve: "linear" },
    { startSeconds: 1, endSeconds: 3, startMidi: 69, endMidi: 81, startCentOffset: 0, endCentOffset: 0, curve: "linear" },
    { startSeconds: 3, endSeconds: 4, startMidi: 81, endMidi: 81, startCentOffset: 0, endCentOffset: 0, curve: "linear" },
  ] },
];

/** 원본 전달을 검사하면서 순수 sample 계획까지 연결하는 테스트 backend다.
 * - 인수 : original : queue가 가진 원본 이벤트
 * - 인수 : bufferDuration : 합성 원음 길이
 * - 반환값 : 실제 scheduler/controller와 기록·가상 clock
 */
function fixture(original: AudioScheduleEvent, bufferDuration = 20) {
  const calls: Array<{ event: AudioScheduleEvent; delay: number; plan: SamplePlaybackPlan | null }> = [];
  let clock = 100;
  let stops = 0;
  const backend: AudioBackend = {
    ensureStarted: async () => {},
    scheduleEvent(event, delay, sourceContext) {
      assert.equal(sourceContext, original, "clip된 이벤트 대신 queue 원본 객체를 전달해야 함");
      const path = createSamplePlaybackPath(sourceContext, PIANO_SAMPLES)!;
      const plan = createSamplePlaybackPlan(path, event.startSeconds, event.endSeconds, bufferDuration);
      calls.push({ event, delay, plan });
    },
    getCurrentTime: () => clock, setMasterVolume: () => {},
    stopAll: () => { stops++; }, dispose: () => {},
  };
  const schedule = { events: [original], durationSeconds: 4 };
  const scheduler = createAudioLookaheadScheduler({ queue: createAudioEventQueue(schedule), backend, lookaheadSeconds: 0.2 });
  const controller = createPlaybackController({ schedule, scheduler, backend, schedulerIntervalMs: 100_000 });
  return { calls, scheduler, controller, setClock: (value: number) => { clock = value; }, stopCount: () => stops };
}

for (const [index, original] of events.entries()) {
  const saved = JSON.stringify(original);
  const test = fixture(original);
  try {
    assert.equal(test.scheduler.scheduleLookahead(0, { enabled: false }), 1);
    near(test.calls[0].plan!.bufferOffsetSeconds, 0);
    assert.equal(test.calls[0].event, original);
    assert.equal(test.scheduler.scheduleLookahead(0.05, { enabled: false }), 0);

    test.scheduler.resetScheduledEvents(); test.calls.length = 0;
    test.scheduler.scheduleLookahead(1.5, { enabled: false });
    near(test.calls[0].plan!.bufferOffsetSeconds, [1.5, 1.78125, 1.5625][index]);
    assert.equal(test.calls[0].plan!.sample.rootMidi, 69);
    near(test.calls[0].delay, 0);
    const gain = test.calls[0].event.automation[0];
    assert(gain.kind === "gainRamp"); near(gain.startValue, 0.5);

    // 중간 진입과 다음 cycle 선행 예약 모두 원본 좌표를 유지한다.
    test.scheduler.resetScheduledEvents(); test.calls.length = 0;
    const loop = { enabled: true as const, startSeconds: 0.5, endSeconds: 1.5 };
    assert.equal(test.scheduler.scheduleLookahead(1.4, loop), 2);
    near(test.calls[0].event.endSeconds, 1.5);
    near(test.calls[1].event.startSeconds, 0.5);
    near(test.calls[1].delay, 0.1);
    near(test.calls[1].plan!.bufferOffsetSeconds, index === 1 ? 0.53125 : 0.5);
    assert.equal(test.calls[1].plan!.sample.rootMidi, 69);
    assert.equal(test.scheduler.scheduleLookahead(0.5, loop, 1), 0);

    // 원래 시작점에서 hard clip할 때도 전체 gliss 기울기를 유지한다.
    test.scheduler.resetScheduledEvents(); test.calls.length = 0;
    test.scheduler.scheduleLookahead(0, { enabled: true, startSeconds: 0, endSeconds: 0.5 });
    near(test.calls[0].plan!.bufferOffsetSeconds, 0);
    near(test.calls[0].plan!.segments[0].endRate, index === 1 ? 1.125 : 1);

    test.calls.length = 0;
    await test.controller.playFromSeconds(1.25);
    test.setClock(100.25); test.controller.pause();
    near(test.controller.getCurrentScoreSeconds(), 1.5);
    const beforeResume = test.calls.length;
    test.setClock(1000); await test.controller.resume();
    near(test.calls[beforeResume].plan!.bufferOffsetSeconds, [1.5, 1.78125, 1.5625][index]);
    await test.controller.seekToSeconds(2.5);
    near(test.calls.at(-1)!.event.startSeconds, 2.5);
    assert.equal(test.calls.at(-1)!.plan!.sample.rootMidi, 69);
    test.controller.setLoop(loop);
    near(test.calls.at(-1)!.event.startSeconds, 0.5);
    assert(test.stopCount() >= 4);
    assert.equal(JSON.stringify(original), saved);
  } finally { test.controller.dispose(); }

  const exhausted = fixture(original, 0.1);
  exhausted.scheduler.scheduleLookahead(1.5, { enabled: false });
  assert.equal(exhausted.calls[0].plan, null);
  exhausted.controller.dispose();
}
console.log("Sample scheduler source identity, clipping, pause/resume, seek and loop verified.");
