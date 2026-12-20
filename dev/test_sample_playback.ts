/** 레이아웃 선택과 원본 이벤트의 감쇠 위치 계산을 Web Audio 없이 검사한다. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { RowDefinition } from "../src/core/score/types";
import type { AudioGlissChainScheduleEvent, AudioGlissScheduleEvent, AudioNoteScheduleEvent } from "../src/audio/audio_types";
import { PIANO_SAMPLES, prepareLayoutSampleSet, selectNearestSample } from "../src/audio/sample_bank";
import { createSamplePlaybackPath, createSamplePlaybackPlan, evaluateSampleRate, integrateSampleOffset } from "../src/audio/sample_playback_path";

/** 허용 오차를 포함해 두 수치를 비교한다.
 * - 인수 : actual : 계산값
 * - 인수 : expected : 기대값
 * - 인수 : tolerance : 절대 오차 상한
 * - 반환값 : 없음
 */
function near(actual: number, expected: number, tolerance = 1e-9): void {
  assert(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
}

/** 레이아웃 note 행을 만든다.
 * - 인수 : midi : 행 음정
 * - 인수 : stringId : 소속 string
 * - 반환값 : note row
 */
function row(midi: number, stringId = "s1"): RowDefinition {
  return { type: "note", rowId: `${stringId}-${midi}`, stringId, midi, height: 20, displayLabel: String(midi) };
}

const note: AudioNoteScheduleEvent = {
  eventId: "test-note", trackId: "basic", sourceEventKind: "note", startSeconds: 10, endSeconds: 14,
  startTick: { numerator: 0, denominator: 1 }, endTick: { numerator: 4, denominator: 1 },
  midi: 69, centOffset: 0, velocity: 1, effects: [], automation: [],
};
const allRows = Array.from({ length: 128 }, (_, midi) => row(midi));
assert.equal(PIANO_SAMPLES.length, 23);
assert.deepEqual(prepareLayoutSampleSet(allRows).samples, PIANO_SAMPLES);
assert.deepEqual(prepareLayoutSampleSet([]), { pitchKey: "", samples: [], downloadBytes: 0 });
assert.equal(selectNearestSample(69, []), null);
assert.throws(() => selectNearestSample(NaN, PIANO_SAMPLES));

// 행 순서·string·표시 크기·중복이 달라도 동일한 음정 집합을 사용한다.
const prepared = prepareLayoutSampleSet([row(69), row(57, "s2"), row(69, "s3"),
  { type: "gap", rowId: "gap", stringId: "s1", fromMidi: 0, toMidi: 127, height: 2 },
  { type: "global", rowId: "bpm", kind: "bpm", height: 12 }]);
assert.deepEqual(prepared.samples.map(sample => sample.rootMidi), [57, 69]);
assert.equal(prepared.pitchKey, "57,69");
assert.deepEqual(prepareLayoutSampleSet([row(57), { ...row(69), height: 99 }]), prepared);
assert.equal(selectNearestSample(63, [...prepared.samples].reverse())?.rootMidi, 57);
assert.equal(selectNearestSample(63.001, prepared.samples)?.rootMidi, 69);
assert.equal(selectNearestSample(-1, prepared.samples)?.rootMidi, 57);
assert.equal(selectNearestSample(128, prepared.samples)?.rootMidi, 69);
assert.equal(selectNearestSample(61, prepared.samples)?.rootMidi, 57);
assert.equal(selectNearestSample(61, PIANO_SAMPLES)?.rootMidi, 61);
// 같은 root를 준비하더라도 실제 레이아웃 음정 키는 구분한다.
assert.notEqual(prepareLayoutSampleSet([row(69)]).pitchKey, prepareLayoutSampleSet([row(70)]).pitchKey);
assert.deepEqual(prepareLayoutSampleSet([row(69)]).samples, prepareLayoutSampleSet([row(70)]).samples);

const score = JSON.parse(readFileSync(new URL("../src/assets/templates/default-score.json", import.meta.url), "utf8"));
const defaultSet = prepareLayoutSampleSet(score.layout.rowDefinitions);
assert.equal(defaultSet.samples.length, 9);
assert.equal(defaultSet.downloadBytes, 3108129);

// 전체 MIDI와 cent 경계의 변조 속도가 root 주파수 비율과 일치한다.
for (let midi = 0; midi <= 127; midi++) for (const centOffset of [-100, -0.1, 0, 0.1, 100]) {
  const path = createSamplePlaybackPath({ ...note, midi, centOffset }, prepared.samples)!;
  const frequency = 440 * Math.pow(2, (midi - 69 + centOffset / 100) / 12);
  const rootFrequency = 440 * Math.pow(2, (path.sample.rootMidi - 69) / 12);
  near(evaluateSampleRate(path, 12), frequency / rootFrequency);
  near(integrateSampleOffset(path, 12), 2 * frequency / rootFrequency);
  assert(prepared.samples.includes(path.sample));
}
assert.equal(createSamplePlaybackPath(note, []), null);
const oneRoot = PIANO_SAMPLES.filter(sample => sample.rootMidi === 69);
const constant = createSamplePlaybackPath({ ...note, midi: 81 }, oneRoot)!;
near(integrateSampleOffset(constant, 9), 0);
near(integrateSampleOffset(constant, 12), 4);
near(integrateSampleOffset(constant, 99), 8);
assert.equal(createSamplePlaybackPlan(constant, 12, 14, 4), null);
assert(createSamplePlaybackPlan(constant, 12, 14, 4.001));
assert.equal(createSamplePlaybackPlan(constant, 14, 20, 100), null);
assert.equal(createSamplePlaybackPlan(constant, 0, 5, 100), null);
assert.equal(createSamplePlaybackPlan(constant, 10, 14, 0), null);
assert.equal(createSamplePlaybackPath({ ...note, endSeconds: 10 }, oneRoot), null);
assert.throws(() => createSamplePlaybackPath({ ...note, endSeconds: 9 }, oneRoot));
assert.throws(() => integrateSampleOffset(constant, Infinity));
assert.throws(() => createSamplePlaybackPlan(constant, 13, 12, 10));

const gliss: AudioGlissScheduleEvent = { ...note, sourceEventKind: "gliss", startMidi: 69, startCentOffset: 0,
  endMidi: 81, endCentOffset: 0, curve: "linear", crossfadeSeconds: 0.03 };
const rising = createSamplePlaybackPath(gliss, PIANO_SAMPLES)!;
const saved = JSON.stringify(gliss);
near(evaluateSampleRate(rising, 12), 1.5); // MIDI 선형의 sqrt(2)와 구분한다.
near(integrateSampleOffset(rising, 12), 2.5);
near(rising.totalOffsetSeconds, 6);
const clipped = createSamplePlaybackPlan(rising, 12, 13, 20)!;
assert.equal(clipped.sample.rootMidi, 69);
near(clipped.bufferOffsetSeconds, 2.5);
near(clipped.segments[0].startRate, 1.5);
near(clipped.segments[0].endRate, 1.75);
assert.equal(clipped.endSeconds, 13);
assert.equal(JSON.stringify(gliss), saved);
assert.equal(createSamplePlaybackPlan(rising, 10, 11, 20)!.bufferOffsetSeconds, 0);

const falling = createSamplePlaybackPath({ ...gliss, startMidi: 81, endMidi: 69 }, oneRoot)!;
near(evaluateSampleRate(falling, 12), 1.5);
near(integrateSampleOffset(falling, 12), 3.5);
near(falling.totalOffsetSeconds, 6);

const chain: AudioGlissChainScheduleEvent = { ...note, sourceEventKind: "glissChain", endSeconds: 18, fadeSeconds: 0.03,
  segments: [
    { startSeconds: 11, endSeconds: 13, startMidi: 69, endMidi: 81, startCentOffset: 0, endCentOffset: 0, curve: "linear" },
    { startSeconds: 15, endSeconds: 17, startMidi: 81, endMidi: 69, startCentOffset: 0, endCentOffset: 0, curve: "linear" },
  ] };
const chained = createSamplePlaybackPath(chain, PIANO_SAMPLES)!;
near(integrateSampleOffset(chained, 11), 1);
near(integrateSampleOffset(chained, 13), 4);
near(integrateSampleOffset(chained, 15), 8);
near(integrateSampleOffset(chained, 17), 11);
near(chained.totalOffsetSeconds, 12);
assert.equal(createSamplePlaybackPlan(chained, 15, 18, 20)!.sample.rootMidi, 69);
near(createSamplePlaybackPlan(chained, 15, 18, 20)!.bufferOffsetSeconds, 8);
assert.throws(() => createSamplePlaybackPath({ ...chain, segments: [] }, oneRoot));
assert.throws(() => createSamplePlaybackPath({ ...chain, segments: [...chain.segments].reverse() }, oneRoot));
assert.throws(() => createSamplePlaybackPath({ ...chain, segments: [{ ...chain.segments[0], endSeconds: 19 }] }, oneRoot));

const effects = [{ kind: "vibrato" as const, startSeconds: 10, endSeconds: 18 },
  { kind: "tremolo" as const, startSeconds: 10, endSeconds: 18, durationTicks: 8, division: 4 }];
assert.deepEqual(createSamplePlaybackPath({ ...chain, effects }, PIANO_SAMPLES), chained);

// 넓은 음역과 cent의 상하 gliss를 독립적인 세분 사다리꼴 계산과 비교한다.
for (const [from, to, cent] of [[21, 108, -100], [108, 21, 100], [57, 69, 35], [69, 57, -25]]) {
  const event = { ...gliss, startMidi: from, endMidi: to, startCentOffset: cent, endCentOffset: -cent, endSeconds: 27.3 };
  const path = createSamplePlaybackPath(event, defaultSet.samples)!;
  const rootHz = 440 * 2 ** ((path.sample.rootMidi - 69) / 12);
  const fromHz = 440 * 2 ** ((from - 69 + cent / 100) / 12);
  const toHz = 440 * 2 ** ((to - 69 - cent / 100) / 12);
  for (const fraction of [0.001, 0.25, 0.5, 0.99, 1]) {
    const elapsed = (event.endSeconds - event.startSeconds) * fraction;
    const steps = 10000;
    let sum = 0;
    for (let i = 0; i <= steps; i++) {
      const progress = fraction * i / steps;
      sum += (fromHz + (toHz - fromHz) * progress) / rootHz * (i === 0 || i === steps ? 0.5 : 1);
    }
    near(integrateSampleOffset(path, event.startSeconds + elapsed), sum * elapsed / steps, 1e-8);
  }
}
console.log("Sample selection, rate paths and resume plans verified.");
