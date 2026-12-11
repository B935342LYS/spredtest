/** 제품 해독 경계 검사. 자체 SMF writer로 정상/잘린 이벤트를 작성하고 원본 순서/숫자를 대조한다. */
import assert from "node:assert/strict";
import type { MidiEvent } from "midi-file";
import { decodeMidi } from "../src/import/midi/decode";
import type { DecodedMidi, MidiDecodeErrorCode } from "../src/import/midi/types";
import { chunk, decodeCases, smf, trackBytes, vlq } from "./midi-import-fixtures/decode_cases";

let assertions = 0;
/**
 * 성공 결과를 꺼내고 입력 불변성을 검사한다.
 * - 인수 : bytes : MIDI 파일
 * - 반환값 : 해독 결과
 */
function accept(bytes: Uint8Array): DecodedMidi {
  const before = bytes.slice();
  const result = decodeMidi(bytes);
  assert.deepEqual(bytes, before);
  assert(result.ok, JSON.stringify(result));
  assertions++;
  return result.midi;
}
/**
 * 실패 코드와 부분 결과 미노출을 검사한다.
 * - 인수 : bytes : MIDI 파일
 * - 인수 : code : 기대 실패 코드
 * - 반환값 : 없음
 */
function reject(bytes: Uint8Array, code: MidiDecodeErrorCode): void {
  const before = bytes.slice();
  const result = decodeMidi(bytes);
  assert.deepEqual(bytes, before);
  assert(!result.ok, `Expected ${code}`);
  assert.equal(result.error.code, code);
  assert.equal("midi" in result, false);
  assert(result.error.message.length > 0);
  assertions++;
}
/**
 * 이번 24사례에서 사용하는 이벤트를 원시 body로 되돌려 비교한다.
 * - 인수 : event : 해독 이벤트
 * - 반환값 : 원본 body와 비교할 바이트
 */
function comparisonBody(event: MidiEvent): number[] {
  switch (event.type) {
    case "noteOn": return [0x90 | event.channel, event.noteNumber, event.velocity];
    case "noteOff": return [(event.byte9 ? 0x90 : 0x80) | event.channel, event.noteNumber, event.velocity];
    case "programChange": return [0xc0 | event.channel, event.programNumber];
    case "controller": return [0xb0 | event.channel, event.controllerType, event.value];
    case "portPrefix": return [0xff, 0x21, 1, event.port];
    case "setTempo": return [0xff, 0x51, 3, event.microsecondsPerBeat >> 16, (event.microsecondsPerBeat >> 8) & 255, event.microsecondsPerBeat & 255];
    case "timeSignature": return [0xff, 0x58, 4, event.numerator, Math.log2(event.denominator), event.metronome, event.thirtyseconds];
    case "endOfTrack": return [0xff, 0x2f, 0];
    default: throw new Error(`Unexpected fixture type ${event.type}`);
  }
}

// 이전 평가의 입력 트랙·동시각 순서·원본 이벤트 숫자를 보존한다. 아직 음 연결 결과는 검사하지 않는다.
for (const fixture of decodeCases) {
  const bytes = smf(fixture.tracks.map(trackBytes), fixture.format);
  if (fixture.error) {
    reject(bytes, fixture.error);
    continue;
  }
  const midi = accept(bytes);
  assert.equal(midi.format, fixture.format, fixture.id);
  assert.equal(midi.ticksPerBeat, 480, fixture.id);
  assert.equal(midi.tracks.length, fixture.tracks.length, fixture.id);
  midi.tracks.forEach((track, index) => {
    let tick = 0;
    const actual = track.events.map((event) => {
      tick += event.deltaTime;
      return [tick, comparisonBody(event)];
    });
    assert.deepEqual(actual, fixture.tracks[index], fixture.id);
    assert.equal(track.endTick, fixture.tracks[index].at(-1)![0], fixture.id);
    assert.equal(track.hasEndOfTrack, true, fixture.id);
  });
}

const eot = [0, 0xff, 0x2f, 0];
const basic = smf([[0, 0x90, 60, 100, 0x83, 0x60, 0x80, 60, 0, ...eot]], 0);
// 정상 파일의 모든 접두부 잘림은 선언 길이/헤더 단계에서 실패해야 한다.
for (let length = 0; length < basic.length; length++) {
  const result = decodeMidi(basic.subarray(0, length));
  assert(!result.ok, `File prefix ${length}`);
  assertions++;
}
// 실제 Uint8Array offset을 존중하며 입력 앞뒤의 버퍼 데이터는 읽지 않는다.
const backing = new Uint8Array(basic.length + 20).fill(0xcc);
backing.set(basic, 7);
assert.deepEqual(accept(backing.subarray(7, 7 + basic.length)), accept(basic));
assert.equal(accept(smf([[]])).tracks[0].endTick, 0);
const missingEot = accept(smf([[0, 0x90, 60, 100, ...vlq(960), 0xb0, 1, 0]])).tracks[0];
assert.equal(missingEot.hasEndOfTrack, false);
assert.equal(missingEot.endTick, 960);
assert.equal(accept(smf([eot], 1, 1)).ticksPerBeat, 1);
assert.equal(accept(smf([eot], 1, 32767)).ticksPerBeat, 32767);
reject(smf([eot], 1, 0), "invalid-timing");
reject(smf([eot], 1, 0xe728), "unsupported-division");
reject(smf([eot], 3), "unsupported-format");
reject(smf([], 1), "track-count");
reject(smf([eot, eot], 0), "track-count");
const missingTrack = smf([eot]); missingTrack[11] = 2;
reject(missingTrack, "track-count");
const extraTrack = smf([eot, eot]); extraTrack[11] = 1;
reject(extraTrack, "track-count");
const oversized = basic.slice(); oversized[21] += 4;
reject(oversized, "invalid-chunk");
const hugeChunk = basic.slice(); hugeChunk.set([0xff, 0xff, 0xff, 0xff], 18);
reject(hugeChunk, "invalid-chunk");
const shortHeader = basic.slice(); shortHeader[7] = 5;
reject(shortHeader, "invalid-header");
const duplicateHeader = Uint8Array.from([...basic, ...chunk("MThd", [0, 1, 0, 1, 1, 224])]);
reject(duplicateHeader, "invalid-header");
reject(Uint8Array.from([...basic, 0]), "invalid-chunk");
const extended = Uint8Array.from([
  ...chunk("MThd", [0, 0, 0, 1, 1, 224, 99, 88]),
  ...chunk("Xtra", [1, 2, 3]), ...basic.subarray(14), ...chunk("Tail", []),
]);
assert.deepEqual(accept(extended), accept(basic));

const malformed: [string, number[], MidiDecodeErrorCode][] = [
  ["delta only", [0], "truncated-event"],
  ["unterminated delta", [0x81], "truncated-event"],
  ["fifth delta byte", [0x81, 0x80, 0x80, 0x80, 0], "invalid-vlq"],
  ["note pitch missing", [0, 0x90], "truncated-event"],
  ["note velocity missing", [0, 0x90, 60], "truncated-event"],
  ["program missing", [0, 0xc0], "truncated-event"],
  ["invalid data", [0, 0x90, 128, 100], "invalid-event"],
  ["invalid velocity", [0, 0x90, 60, 128], "invalid-event"],
  ["running without status", [0, 60, 100], "invalid-running-status"],
  ["running after meta", [0, 0x90, 60, 100, 0, 0xff, 1, 0, 0, 61, 100], "invalid-running-status"],
  ["running after sysex", [0, 0x90, 60, 100, 0, 0xf0, 0, 0, 61, 100], "invalid-running-status"],
  ["running after escape", [0, 0x90, 60, 100, 0, 0xf7, 0, 0, 61, 100], "invalid-running-status"],
  ["meta type missing", [0, 0xff], "truncated-event"],
  ["meta length missing", [0, 0xff, 1], "truncated-event"],
  ["meta length incomplete", [0, 0xff, 1, 0x81], "truncated-event"],
  ["meta length fifth byte", [0, 0xff, 1, 0x81, 0x80, 0x80, 0x80, 0], "invalid-vlq"],
  ["text truncated", [0, 0xff, 1, 2, 65], "truncated-event"],
  ["unknown meta truncated", [0, 0xff, 0x70, 2, 65], "truncated-event"],
  ["tempo truncated", [0, 0xff, 0x51, 3, 7, 161], "truncated-event"],
  ["zero tempo", [0, 0xff, 0x51, 3, 0, 0, 0], "invalid-timing"],
  ["zero numerator", [0, 0xff, 0x58, 4, 0, 2, 24, 8], "invalid-timing"],
  ["port outside range", [0, 0xff, 0x21, 1, 128], "invalid-event"],
  ["channel prefix outside range", [0, 0xff, 0x20, 1, 16], "invalid-event"],
  ["meta type high bit", [0, 0xff, 128, 0], "invalid-event"],
  ["sysex missing length", [0, 0xf0], "truncated-event"],
  ["sysex truncated", [0, 0xf0, 3, 1, 2], "truncated-event"],
  ["escape truncated", [0, 0xf7, 3, 1, 2], "truncated-event"],
  ["system realtime", [0, 0xf8], "invalid-event"],
  ["duplicate EOT", [...eot, ...eot], "invalid-eot"],
  ["event after EOT", [...eot, 0, 0x90, 60, 100], "invalid-eot"],
];
for (const [name, body, code] of malformed) {
  try { reject(smf([body]), code); } catch (error) { throw new Error(name, { cause: error }); }
}
// 고정 meta 길이 오류와 모든 channel 메시지의 잘림을 검사한다.
for (const [type, length] of [[0, 2], [0x20, 1], [0x21, 1], [0x2f, 0], [0x51, 3], [0x54, 5], [0x58, 4], [0x59, 2]]) {
  reject(smf([[0, 0xff, type, length + 1, ...Array(length + 1).fill(0)]]), "invalid-event");
}
for (const status of [0x80, 0x90, 0xa0, 0xb0, 0xe0]) {
  reject(smf([[0, status, 60]]), "truncated-event");
}
reject(smf([[0, 0xd0]]), "truncated-event");
reject(smf([[0, 0x90, 60, 100], [0, 61, 100]]), "invalid-running-status");
const running = accept(smf([[0, 0x90, 60, 100, 10, 61, 100, 10, 60, 0, ...eot]])).tracks[0];
assert.equal(running.events[1].type, "noteOn");
assert.equal(running.events[2].type, "noteOff");
assert.equal(running.endTick, 20);
const controls = accept(smf([[0, 0xc2, 40, 0, 41, 0, 0xd2, 70, 0, 0xa2, 60, 50, 0, 0xe2, 0, 0, 0, 0xe2, 127, 127, ...eot]])).tracks[0].events;
assert.deepEqual(controls.slice(0, 6).map((event) => event.type), ["programChange", "programChange", "channelAftertouch", "noteAftertouch", "pitchBend", "pitchBend"]);
assert.equal(controls[4].type === "pitchBend" && controls[4].value, -8192);
assert.equal(controls[5].type === "pitchBend" && controls[5].value, 8191);
const metadata = accept(smf([[0, 0xff, 3, 2, 65, 66, 0, 0xff, 0x70, 1, 255, 0, 0xf0, 2, 1, 247, 0, 0xf7, 1, 248, ...eot]])).tracks[0].events;
assert.equal(metadata[0].type === "trackName" && metadata[0].text, "AB");
assert.deepEqual(metadata.map((event) => event.type), ["trackName", "unknownMeta", "sysEx", "endSysEx", "endOfTrack"]);
for (const power of [0, 2, 3, 30, 31, 32, 53, 255]) {
  const event = accept(smf([[0, 0xff, 0x58, 4, 4, power, 24, 8, ...eot]])).tracks[0].events[0];
  assert.equal(event.type === "timeSignature" && event.denominator, 2 ** power);
}
const maximumDelta = accept(smf([[...vlq(0x0fffffff), 0xff, 0x2f, 0]])).tracks[0];
assert.equal(maximumDelta.endTick, 0x0fffffff);
// 한 VLQ의 범위를 넘는 누적 tick도 정확한 정수로 유지하며 임의 곡 길이 제한을 도입하지 않는다.
const longTrack = Array.from({ length: 20 }, () => [...vlq(0x0fffffff), 0xb0, 1, 0]).flat();
assert.equal(accept(smf([[...longTrack, ...eot]])).tracks[0].endTick, 20 * 0x0fffffff);
console.log(`MIDI decode: 24 migrated cases; ${assertions} decode checks passed (${process.version}). Normalization/quantization/UI are not exercised.`);
