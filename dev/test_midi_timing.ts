/** 원본 칸 축·전역 양자화·최소 종료 보완을 단계 0 기대값과 대조한다. */
import assert from "node:assert/strict";
import { decodeMidi } from "../src/import/midi/decode";
import { normalizeMidi } from "../src/import/midi/normalize";
import { createMidiGridMap, createMidiOutputTiming, midiPositionSecondsBetween, midiOutputSecondsAt, midiTickToPosition, MidiQuantizeError } from "../src/import/midi/timing";
import { outputFixtures } from "./midi-import-fixtures/contract_cases";
import { smf, trackBytes, type RawEvent } from "./midi-import-fixtures/decode_cases";

/**
 * 수기 시각 이벤트를 제품 해독/정규화에 전달한다.
 * - 인수 : events : 절대 tick 이벤트
 * - 인수 : ppq : 원본 PPQ
 * - 반환값 : 정규화 결과
 */
function source(events: RawEvent[], ppq = 480) {
  const result = decodeMidi(smf([trackBytes(events)], 0, ppq));
  assert(result.ok, JSON.stringify(result));
  return normalizeMidi(result.midi);
}

/**
 * 상대 부동소수 오차만 허용하여 시간을 대조한다.
 * - 인수 : actual : 실제 값
 * - 인수 : expected : 수기 기대값
 * - 반환값 : 없음
 */
function near(actual: number, expected: number): void {
  assert(Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(expected)), `${actual} != ${expected}`);
}

for (const fixture of outputFixtures.filter((item) => item.sourceMidiTiming)) {
  const input = fixture.sourceMidiTiming!;
  const events: RawEvent[] = input.tempo.map(([tick, us]) => [tick, [0xff, 0x51, 3, us >> 16, (us >> 8) & 255, us & 255]]);
  for (const [tick, n, d] of input.meter ?? []) events.push([tick, [0xff, 0x58, 4, n, Math.log2(d), 24, 8]]);
  events.sort((a, b) => a[0] - b[0]);
  events.push([input.endTick, [0xff, 0x2f, 0]]);
  const midi = source(events, input.ppq);
  const grid = createMidiGridMap(midi, 4);
  assert.equal(grid.endPosition * BigInt(fixture.sourceEnd[1]), BigInt(fixture.sourceEnd[0]) * grid.denominator, fixture.id);
  const output = createMidiOutputTiming(grid, midi.durationSeconds, 0n);
  assert.equal(output.columnCount, fixture.expected.columns, fixture.id);
  near(output.durationSeconds, fixture.expected.durationSeconds!);
  const bpm = output.globals.filter((p, i, list) => !i || p.bpm !== list[i - 1].bpm).map((p) => [p.column, String(p.bpm)]);
  assert.deepEqual(bpm, [[0, fixture.expected.bpm ?? "120"], ...(fixture.expected.bpmChanges ?? [])], fixture.id);
  const bpb = output.globals.filter((p, i, list) => !i || p.beatsPerBar !== list[i - 1].beatsPerBar).map((p) => [p.column, String(p.beatsPerBar)]);
  assert.deepEqual(bpb, [[0, "4"], ...(fixture.expected.bpbChanges ?? [])], fixture.id);
  if (fixture.id.startsWith("E03")) assert(midiOutputSecondsAt(output.globals, 4, output.columnCount - 1) < midi.durationSeconds);
}
const midi = source([[480, [0xff, 0x51, 3, 15, 66, 64]], [960, [0xff, 0x2f, 0]]]);
const map = createMidiGridMap(midi, 4);
near(midiPositionSecondsBetween(map, map.denominator * 3n, map.denominator * 5n), 0.375);
near(midiPositionSecondsBetween(map, map.denominator * 5n, map.denominator * 3n), 0.375);
near(midiPositionSecondsBetween(map, map.endPosition, map.endPosition + map.denominator), 0.25);
assert.equal(midiTickToPosition(map, 480), 4n * map.denominator);
for (const spb of [1, 4, 6, 12, 999]) {
  const grid = createMidiGridMap(midi, spb);
  assert.equal(grid.endPosition, BigInt(2 * spb) * grid.denominator);
}
for (const spb of [0, -1, 1.5, 1000, NaN, Infinity]) assert.throws(() => createMidiGridMap(midi, spb), MidiQuantizeError);
for (const events of [
  [[0, [0xff, 0x51, 3, 0, 0, 1]], [480, [0xff, 0x2f, 0]]],
  [[0, [0xff, 0x58, 4, 4, 255, 24, 8]], [480, [0xff, 0x2f, 0]]],
] as RawEvent[][]) assert.throws(() => createMidiGridMap(source(events), 4), MidiQuantizeError);
// 0.5칸의 전역 변화는 뒤 열로 이동한다. 같은 출력 열에서는 마지막 원본 결합 상태가 남는다.
const collisions = source([[60, [0xff, 0x51, 3, 15, 66, 64]], [100, [0xff, 0x58, 4, 6, 3, 24, 8]], [240, [0xff, 0x2f, 0]]]);
const collisionMap = createMidiGridMap(collisions, 4);
const output = createMidiOutputTiming(collisionMap, collisions.durationSeconds, 0n);
assert.deepEqual(output.globals, [{ column: 0, bpm: 120, beatsPerBar: 4 }, { column: 1, bpm: 120, beatsPerBar: 6 }]);
console.log(`MIDI timing: 7 stage-0 end fixtures, tempo integration, SPB/range/collision checks passed (${process.version}).`);
