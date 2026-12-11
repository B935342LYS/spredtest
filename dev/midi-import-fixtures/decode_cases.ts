/** 이전 라이브러리 평가 24사례의 입력을 독립적인 byte fixture로 재작성한다. 음 연결 기대값은 후속 단계 대상이다. */
import type { MidiDecodeErrorCode } from "../../src/import/midi/types";

/** 절대 tick과 MIDI 이벤트 본문의 수작업 표현. */
export type RawEvent = readonly [tick: number, body: readonly number[]];

/** 이전 평가 ID와 원본 트랙, 해독 경계에서 기대하는 실패. */
export type DecodeCase = {
  id: string;
  format: number;
  tracks: RawEvent[][];
  error?: MidiDecodeErrorCode;
};

/**
 * 검사 입력에 사용하는 VLQ를 만든다. 제품 파서/라이브러리 writer를 사용하지 않는다.
 * - 인수 : value : 0~0x0fffffff 정수
 * - 반환값 : big-endian VLQ 바이트
 */
export function vlq(value: number): number[] {
  const bytes = [value % 128];
  while ((value = Math.floor(value / 128)) > 0) bytes.unshift((value % 128) | 128);
  return bytes;
}

/**
 * chunk를 작성한다. 길이 변형은 호출 측에서 수행한다.
 * - 인수 : id : 네 글자 chunk ID
 * - 인수 : body : payload
 * - 반환값 : chunk 바이트
 */
export function chunk(id: string, body: readonly number[]): number[] {
  const length = body.length;
  return [...Array.from(id, (char) => char.charCodeAt(0)),
    (length >>> 24) & 255, (length >>> 16) & 255, (length >>> 8) & 255, length & 255, ...body];
}

/**
 * 트랙 본문을 SMF에 넣는다.
 * - 인수 : tracks : delta를 포함한 트랙 본문
 * - 인수 : format : header format
 * - 인수 : division : PPQ 또는 SMPTE 원시값
 * - 반환값 : 자체 작성한 SMF
 */
export function smf(tracks: readonly (readonly number[])[], format = 1, division = 480): Uint8Array {
  return Uint8Array.from([
    ...chunk("MThd", [format >> 8, format & 255, tracks.length >> 8, tracks.length & 255, division >> 8, division & 255]),
    ...tracks.flatMap((track) => chunk("MTrk", track)),
  ]);
}

/**
 * 절대 tick 입력을 원래 순서의 delta로 바꾼다. 정렬하지 않는다.
 * - 인수 : track : tick 오름차순의 이벤트
 * - 반환값 : 트랙 payload
 */
export function trackBytes(track: readonly RawEvent[]): number[] {
  let previous = 0;
  return track.flatMap(([tick, body]) => {
    if (tick < previous) throw new Error("Fixture tick order");
    const encoded = [...vlq(tick - previous), ...body];
    previous = tick;
    return encoded;
  });
}

/**
 * 비교용 채널 0 Note On을 만든다.
 * - 인수 : tick : 절대 tick
 * - 인수 : velocity : 0이면 종료 표현
 * - 반환값 : 원시 이벤트
 */
function on(tick: number, velocity = 100): RawEvent { return [tick, [0x90, 60, velocity]]; }
/**
 * 비교용 Note Off를 만든다.
 * - 인수 : tick : 절대 tick
 * - 반환값 : 원시 이벤트
 */
function off(tick: number): RawEvent { return [tick, [0x80, 60, 0]]; }
/**
 * 비교용 EOT를 만든다.
 * - 인수 : tick : 절대 tick
 * - 반환값 : 원시 이벤트
 */
function eot(tick: number): RawEvent { return [tick, [0xff, 0x2f, 0]]; }
/**
 * 비교용 tempo를 만든다.
 * - 인수 : tick : 절대 tick
 * - 인수 : us : microseconds/quarter
 * - 반환값 : 원시 이벤트
 */
function tempo(tick: number, us: number): RawEvent { return [tick, [0xff, 0x51, 3, us >> 16, (us >> 8) & 255, us & 255]]; }
/**
 * 비교용 Program Change를 만든다.
 * - 인수 : tick : 절대 tick
 * - 인수 : program : program 값
 * - 반환값 : 원시 이벤트
 */
function program(tick: number, program: number): RawEvent { return [tick, [0xc0, program]]; }
/**
 * 비교용 박자를 만든다.
 * - 인수 : tick : 절대 tick
 * - 인수 : numerator : 분자
 * - 인수 : power : 분모의 2의 지수
 * - 반환값 : 원시 이벤트
 */
function meter(tick: number, numerator: number, power: number): RawEvent { return [tick, [0xff, 0x58, 4, numerator, power, 24, 8]]; }

const tempos = [tempo(0, 500000), tempo(480, 1000000), tempo(960, 250000), eot(1440)];
const meters = [tempo(0, 500000), meter(0, 4, 2), meter(960, 6, 3), meter(2400, 3, 2), eot(2880)];
const lateTempo = [[tempo(480, 1000000), eot(960)], [on(0), off(960), eot(960)]];
const orphan = [[off(0), on(0), off(480), eot(960)]];

export const decodeCases: DecodeCase[] = [
  { id: "01-multiple-tempos-crossing-note", format: 1, tracks: [tempos, [on(240), off(1200), eot(1440)]] },
  { id: "02-first-tempo-late", format: 1, tracks: lateTempo },
  { id: "03-no-tempo-default", format: 1, tracks: [[on(0), off(480), eot(480)]] },
  { id: "04-tempos-outside-first-track", format: 1, tracks: [[eot(1440)], [tempo(0, 500000), on(240), tempo(480, 1000000), tempo(960, 250000), off(1200), eot(1440)]] },
  { id: "05-conflicting-tempo-tracks", format: 1, tracks: [[tempo(0, 500000), eot(480)], [tempo(0, 1000000), on(0), off(480), eot(480)]] },
  { id: "06-time-signature-events", format: 1, tracks: [meters, [on(0), off(2880), eot(2880)]] },
  { id: "07-measures-across-denominator-change", format: 1, tracks: [meters, [on(0), off(2880), eot(2880)]] },
  { id: "08-trailing-silence-and-conductor-eot", format: 1, tracks: [[tempo(0, 500000), eot(2400)], [on(0), off(480), eot(960)]] },
  { id: "09-missing-note-off", format: 1, tracks: [[on(0), eot(960)]] },
  { id: "10-program-change-during-note", format: 1, tracks: [[program(0, 0), on(0), program(240, 40), off(480), eot(960)]] },
  { id: "11-channel-program-shared-across-tracks", format: 1, tracks: [[program(0, 40), eot(960)], [on(0), off(480), eot(960)]] },
  { id: "12-note-off-in-another-track", format: 1, tracks: [[on(0), eot(960)], [off(480), eot(960)]] },
  { id: "13-bank-grouping", format: 1, tracks: [[program(0, 0), on(0), off(240), [480, [0xb0, 0, 1]], program(480, 0), on(480), off(720), eot(960)]] },
  { id: "14-port-grouping", format: 1, tracks: [[on(0), off(240), [480, [0xff, 0x21, 1, 1]], on(480), off(720), eot(960)]] },
  { id: "15-fifo-overlap-primitive", format: 1, tracks: [[on(0), on(240), off(480), off(720), eot(960)]] },
  { id: "16-touching-repeated-notes", format: 1, tracks: [[on(0), off(480), on(480), off(960), eot(960)]] },
  { id: "17-orphan-off-before-on-same-tick", format: 1, tracks: orphan },
  { id: "18-zero-velocity-note-off", format: 1, tracks: [[on(0), on(480, 0), eot(960)]] },
  { id: "19-format-two-guard", format: 2, tracks: [[on(0), off(480), eot(960)]], error: "unsupported-format" },
  { id: "20-events-after-eot-guard", format: 1, tracks: [[on(0), eot(240), off(480)]], error: "invalid-eot" },
  { id: "21-program-change-between-notes", format: 1, tracks: [[program(0, 0), on(0), off(240), program(480, 40), on(480), off(720), eot(960)]] },
  { id: "22-format-zero-multiple-tempos", format: 0, tracks: [[tempo(0, 500000), on(240), tempo(480, 1000000), tempo(960, 250000), off(1200), eot(1440)]] },
  { id: "23-prepend-default-tempo-repair", format: 1, tracks: lateTempo },
  { id: "24-orphan-off-order-without-empty-track-removal", format: 0, tracks: orphan },
];
