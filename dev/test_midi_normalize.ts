/** 실제 byte 해독부터 정규화까지 수행하여 그룹·FIFO·원본 시간 계약을 검사한다. */
import assert from "node:assert/strict";
import { decodeMidi } from "../src/import/midi/decode";
import { normalizeMidi, midiTickToSeconds } from "../src/import/midi/normalize";
import type { NormalizedMidi } from "../src/import/midi/types";
import { decodeCases, smf, trackBytes, type RawEvent } from "./midi-import-fixtures/decode_cases";

let count = 0;
/**
 * 자체 byte fixture를 해독·정규화하고 입력 불변성/반복 결정성을 검사한다.
 * - 인수 : tracks : 원본 절대 tick 이벤트
 * - 반환값 : 제품 정규화 결과
 */
function run(tracks: RawEvent[][]): NormalizedMidi {
  const decoded = decodeMidi(smf(tracks.map(trackBytes)));
  assert(decoded.ok, JSON.stringify(decoded));
  const before = structuredClone(decoded.midi);
  const normalized = normalizeMidi(decoded.midi);
  assert.deepEqual(decoded.midi, before);
  assert.deepEqual(normalizeMidi(decoded.midi), normalized);
  assert.deepEqual(structuredClone(normalized), normalized);
  count++;
  return normalized;
}
/**
 * 원본 채널 이벤트를 만든다.
 * - 인수 : tick : 절대 tick
 * - 인수 : body : status 포함 데이터
 * - 반환값 : fixture 이벤트
 */
function ev(tick: number, ...body: number[]): RawEvent { return [tick, body]; }
/**
 * Note On을 만든다.
 * - 인수 : tick : 시작
 * - 인수 : pitch : 음정
 * - 인수 : channel : 채널
 * - 반환값 : fixture 이벤트
 */
function on(tick: number, pitch = 60, channel = 0): RawEvent { return ev(tick, 0x90 + channel, pitch, 100); }
/**
 * Note Off를 만든다.
 * - 인수 : tick : 종료
 * - 인수 : pitch : 음정
 * - 인수 : channel : 채널
 * - 반환값 : fixture 이벤트
 */
function off(tick: number, pitch = 60, channel = 0): RawEvent { return ev(tick, 0x80 + channel, pitch, 0); }
/**
 * EOT를 만든다.
 * - 인수 : tick : 종료 tick
 * - 반환값 : fixture 이벤트
 */
function end(tick: number): RawEvent { return ev(tick, 0xff, 0x2f, 0); }
/**
 * Program Change를 만든다.
 * - 인수 : tick : 적용 tick
 * - 인수 : value : program
 * - 반환값 : fixture 이벤트
 */
function program(tick: number, value: number): RawEvent { return ev(tick, 0xc0, value); }
/**
 * Controller를 만든다.
 * - 인수 : tick : 적용 tick
 * - 인수 : controller : CC 번호
 * - 인수 : value : 값
 * - 반환값 : fixture 이벤트
 */
function cc(tick: number, controller: number, value = 0): RawEvent { return ev(tick, 0xb0, controller, value); }
/**
 * Port Prefix를 만든다.
 * - 인수 : tick : 적용 tick
 * - 인수 : value : port
 * - 반환값 : fixture 이벤트
 */
function port(tick: number, value: number): RawEvent { return ev(tick, 0xff, 0x21, 1, value); }
/**
 * Tempo를 만든다.
 * - 인수 : tick : 적용 tick
 * - 인수 : us : microseconds/quarter
 * - 반환값 : fixture 이벤트
 */
function tempo(tick: number, us: number): RawEvent { return ev(tick, 0xff, 0x51, 3, us >> 16, (us >> 8) & 255, us & 255); }
/**
 * 박자 이벤트를 만든다.
 * - 인수 : tick : 적용 tick
 * - 인수 : n : 분자
 * - 인수 : exponent : 분모 지수
 * - 반환값 : fixture 이벤트
 */
function meter(tick: number, n: number, exponent: number): RawEvent { return ev(tick, 0xff, 0x58, 4, n, exponent, 24, 8); }
/**
 * 간결한 그룹/음 기대값으로 투영한다.
 * - 인수 : midi : 정규화 결과
 * - 반환값 : track/port/channel/bank/program 및 각 음의 pitch/start/end
 */
function snapshot(midi: NormalizedMidi): unknown[] {
  return midi.groups.map((group) => [group.trackIndex, group.port, group.channel, group.bankMsb, group.bankLsb, group.program,
    group.notes.map((note) => [note.pitch, note.startTick, note.endTick])]);
}

// 기존 24사례 중 성공 22개의 합집합 음 구간/전체 종료/실제 초를 수작업 기대값과 대조한다.
const expected: Record<string, [number[][], number, number]> = {
  "01": [[[240, 1200]], 1440, 1.75], "02": [[[0, 960]], 960, 1.5],
  "03": [[[0, 480]], 480, 0.5], "04": [[[240, 1200]], 1440, 1.75],
  "05": [[[0, 480]], 480, 0.5], "06": [[[0, 2880]], 2880, 3],
  "07": [[[0, 2880]], 2880, 3], "08": [[[0, 480]], 2400, 2.5],
  "09": [[[0, 960]], 960, 1], "10": [[[0, 480]], 960, 1],
  "11": [[[0, 480]], 960, 1], "12": [[[0, 480]], 960, 1],
  "13": [[[0, 240], [480, 720]], 960, 1], "14": [[[0, 240], [480, 720]], 960, 1],
  "15": [[[0, 720]], 960, 1], "16": [[[0, 480], [480, 960]], 960, 1],
  "17": [[[0, 480]], 960, 1], "18": [[[0, 480]], 960, 1],
  "21": [[[0, 240], [480, 720]], 960, 1], "22": [[[240, 1200]], 1440, 1.75],
  "23": [[[0, 960]], 960, 1.5], "24": [[[0, 480]], 960, 1],
};
for (const fixture of decodeCases) {
  if (fixture.error) continue;
  const midi = run(fixture.tracks);
  const [notes, endTick, seconds] = expected[fixture.id.slice(0, 2)];
  assert.deepEqual(midi.groups.flatMap((g) => g.notes.map((n) => [n.startTick, n.endTick])), notes, fixture.id);
  assert.equal(midi.endTick, endTick, fixture.id);
  assert.equal(midi.durationSeconds, seconds, fixture.id);
  if (fixture.id.startsWith("11")) assert.equal(midi.groups[0].program, 40);
  if (fixture.id.startsWith("15")) assert.equal(midi.groups[0].sourceNoteCount, 2);
}
const shared = run([[program(0, 40), end(960)], [on(0), off(480), end(960)]]);
assert.deepEqual(snapshot(shared), [[1, 0, 0, 0, 0, 40, [[60, 0, 480]]]]);
// 같은 tick 순서: 트랙 인덱스 → 파일 순서. 미래 시작을 앞선 Off와 연결하지 않는다.
assert.deepEqual(snapshot(run([[on(0), program(0, 40), off(480), end(480)]])), [[0, 0, 0, 0, 0, 0, [[60, 0, 480]]]]);
assert.equal(run([[on(0), end(480)], [program(0, 40), off(480), end(480)]]).groups[0].program, 0);
assert.deepEqual(snapshot(run([[off(0), end(480)], [on(0), end(480)]])), [[1, 0, 0, 0, 0, 0, [[60, 0, 480]]]]);

// FIFO는 program/출처를 선호하지 않는다. 서로 다른 그룹으로 종료 연결 결과를 관찰한다.
const fifo = run([[on(0), program(10, 40), on(10), off(20), off(30), end(40)]]);
assert.deepEqual(snapshot(fifo), [[0, 0, 0, 0, 0, 0, [[60, 0, 20]]], [0, 0, 0, 0, 0, 40, [[60, 10, 30]]]]);
assert.deepEqual(snapshot(run([[on(0), end(10)], [on(5), off(20), off(30), end(40)]])),
  [[0, 0, 0, 0, 0, 0, [[60, 0, 20]]], [1, 0, 0, 0, 0, 0, [[60, 5, 30]]]]);
// 출처 EOT 이후의 실제 Off를 먼저 연결하며 남은 음만 각각의 출처 끝으로 보완한다.
assert.deepEqual(snapshot(run([[on(0), on(1, 62), end(100)], [off(200), end(300)]])),
  [[0, 0, 0, 0, 0, 0, [[60, 0, 200], [62, 1, 100]]]]);
const noEot = run([[on(0), cc(120, 1)], []]);
assert.equal(noEot.endTick, 120);
assert.deepEqual(snapshot(noEot), [[0, 0, 0, 0, 0, 0, [[60, 0, 120]]]]);
assert.equal(run([[on(0), off(0), end(100)]]).groups.length, 0);
assert.equal(run([[on(100), end(100)]]).groups.length, 0);
assert.equal(run([[], [end(100)]]).durationSeconds, 100 / 960);

const bank = run([[on(0), off(5), cc(10, 0, 2), on(10), off(15), program(20, 40), on(20), off(25),
  cc(30, 32, 3), program(30, 41), on(30), off(35), program(40, 40), on(40), off(45), end(50)]]);
assert.deepEqual(snapshot(bank), [
  [0, 0, 0, 0, 0, 0, [[60, 0, 5], [60, 10, 15]]],
  [0, 0, 0, 2, 0, 40, [[60, 20, 25]]],
  [0, 0, 0, 2, 3, 40, [[60, 40, 45]]], [0, 0, 0, 2, 3, 41, [[60, 30, 35]]],
]);
const returning = run([[on(0), off(5), program(10, 40), on(10), off(15), program(20, 0), on(20), off(25), end(30)]]);
assert.equal(returning.groups.length, 2);
assert.deepEqual(returning.groups[0].notes.map((n) => n.startTick), [0, 20]);
const explicitDefault = run([[on(0), off(5), program(10, 0), on(10), off(15), end(20)]]);
assert.equal(explicitDefault.groups.length, 1);
const sharedBank = run([[cc(0, 0, 2), cc(0, 32, 3), program(0, 40), end(20)], [on(0), off(10), end(20)]]);
assert.deepEqual(snapshot(sharedBank), [[1, 0, 0, 2, 3, 40, [[60, 0, 10]]]]);
const partialBank = run([[cc(0, 32, 7), program(0, 40), on(0), off(5), cc(10, 0, 2), program(10, 40), on(10), off(15), end(20)]]);
assert.deepEqual(partialBank.groups.map((g) => [g.bankMsb, g.bankLsb]), [[0, 7], [2, 7]]);
const ports = run([[program(0, 40), on(0), port(5, 1), off(10), on(10), port(15, 0), off(20), on(20), off(25), end(30)]]);
assert.deepEqual(snapshot(ports), [
  [0, 0, 0, 0, 0, 40, [[60, 0, 20], [60, 20, 25]]], [0, 1, 0, 0, 0, 0, [[60, 10, 30]]],
]);
for (const controller of [120, 123, 124, 125, 126, 127]) {
  const midi = run([[on(0), on(5, 62), on(5, 64, 1), end(100)], [cc(20, controller), end(100)]]);
  assert.deepEqual(snapshot(midi), [[0, 0, 0, 0, 0, 0, [[60, 0, 20], [62, 5, 20]]], [0, 0, 1, 0, 0, 0, [[64, 5, 100]]]]);
}
for (const controller of [64, 121, 122]) {
  assert.equal(run([[on(0), cc(20, controller), off(40), end(50)]]).groups[0].notes[0].endTick, 40);
}
assert.equal(run([[on(0), port(1, 1), cc(20, 123), end(50)]]).groups[0].notes[0].endTick, 50);
const overlap = run([[on(0), on(2), off(3), on(4), off(5), off(8), on(8), off(10), end(12)]]);
assert.deepEqual(snapshot(overlap), [[0, 0, 0, 0, 0, 0, [[60, 0, 8], [60, 8, 10]]]]);
assert.equal(overlap.groups[0].sourceNoteCount, 4);
const afterControl = run([[on(0), on(5), cc(10, 123), on(10), off(20), end(30)]]);
assert.deepEqual(snapshot(afterControl), [[0, 0, 0, 0, 0, 0, [[60, 0, 10], [60, 10, 20]]]]);
assert.equal(run([[on(0), on(0), off(2), off(4), end(4)]]).groups[0].notes.length, 1);
assert.equal(run([[on(0), off(2), on(3), off(4), end(4)]]).groups[0].notes.length, 2);
const drums = run([[ev(0, 0xff, 3, 4, 84, 101, 115, 116), on(0, 36, 9), on(0), off(5, 36, 9), off(5), end(100)]]);
assert.deepEqual(drums.groups.map((g) => [g.trackName, g.channel, g.assignable]), [["Test", 0, true], ["Test", 9, false]]);

const conflict = run([
  [tempo(480, 800000), tempo(480, 1000000), meter(480, 6, 3), end(1440)],
  [tempo(480, 250000), meter(480, 3, 2), tempo(960, 250000), end(1440)],
]);
assert.deepEqual(conflict.timing.map((p) => [p.tick, p.seconds, p.microsecondsPerBeat, p.numerator, p.denominator]),
  [[0, 0, 500000, 4, 4], [480, 0.5, 1000000, 6, 8], [960, 1.5, 250000, 6, 8]]);
assert.equal(conflict.timing[1].tempoSource?.eventIndex, 1);
assert.equal(conflict.timing[1].tempoSource?.trackIndex, 0);
assert.equal(conflict.durationSeconds, 1.75);
assert.equal(midiTickToSeconds(conflict, 240), 0.25);
assert.equal(midiTickToSeconds(conflict, 1200), 1.625);
const lowest = run([[end(960)], [tempo(0, 1000000), end(960)], [tempo(0, 250000), meter(0, 3, 3), end(960)]]);
assert.equal(lowest.durationSeconds, 2);
assert.equal(lowest.timing[0].denominator, 8);
assert.equal(lowest.timing[0].tempoSource?.trackIndex, 1);
const meterOnly = run([[meter(480, 6, 3), meter(960, 3, 2), end(1440)]]);
assert.equal(meterOnly.durationSeconds, 1.5);
assert.deepEqual(meterOnly.timing.map((p) => [p.tick, p.seconds, p.denominator]), [[0, 0, 4], [480, 0.5, 8], [960, 1, 4]]);
assert.equal(midiTickToSeconds(meterOnly, 480.5), 480.5 / 960);
const fractionalTempo = run([[tempo(0, 500001), end(960)]]);
assert.equal(fractionalTempo.durationSeconds, 1.000002);
const atEnd = run([[tempo(480, 1000000), end(480)]]);
assert.equal(atEnd.durationSeconds, 0.5);
assert.equal(midiTickToSeconds(atEnd, 960), 1);
assert.equal(atEnd.timing.length, 1);
const zero = run([[tempo(0, 1000000), end(0)]]);
assert.equal(zero.durationSeconds, 0);
assert.equal(midiTickToSeconds(zero, 480), 0.5);
assert.throws(() => midiTickToSeconds(zero, -1), RangeError);
assert.throws(() => midiTickToSeconds(zero, NaN), RangeError);
// 전체 후행 무음/미배정 후보의 tempo를 포함한다. 정확한 20분을 잘라내거나 실패시키지 않는다.
assert.equal(run([[on(0), off(480), end(480)], [end(1152000)]]).durationSeconds, 1200);
assert.equal(run([[end(1152480)]]).durationSeconds, 1200.5);
console.log(`MIDI normalization: ${count} cases passed (${process.version}); includes 22 migrated successes. Quantization/UI are not exercised by this test.`);
