/** midi-file 호출 전 SMF의 길이·이벤트 경계를 검사한다. 음악적 음 연결/상태 해석은 하지 않는다. */
import type { MidiDecodeErrorCode, MidiDecodeIssue } from "./types";

/** 완전성 검사를 통과한 트랙의 범위와 라이브러리 출력 대조 정보. */
export type MidiTrackFrame = {
  start: number;
  end: number;
  eventCount: number;
  endTick: number;
  hasEndOfTrack: boolean;
  denominators: { eventIndex: number; value: number }[];
};

/** 지원 헤더 및 검사를 통과한 트랙. 알 수 없는 chunk는 범위를 확인한 뒤 건너뛴다. */
export type MidiFileFrame = {
  format: 0 | 1;
  ticksPerBeat: number;
  headerEnd: number;
  tracks: MidiTrackFrame[];
  hasUnknownChunks: boolean;
};

/** 내부 검사 중단용 오류. 공개 진입점에서 직렬화 가능한 실패 결과로 바꾼다. */
export class MidiValidationError extends Error {
  /**
   * 검사 실패의 위치와 원인을 보존한다.
   * - 인수 : issue : 외부에 반환할 오류 정보
   * - 반환값 : 오류 인스턴스
   */
  constructor(readonly issue: MidiDecodeIssue) {
    super(issue.message);
    this.name = "MidiValidationError";
  }
}

/**
 * SMF 헤더와 모든 chunk·이벤트가 선언된 범위 안에 완전히 있는지 확인한다.
 * - 인수 : bytes : 원본 파일의 읽기 전용 사용 바이트
 * - 반환값 : 지원 헤더와 트랙 경계. 잘못된 입력은 MidiValidationError
 */
export function validateMidiBytes(bytes: Uint8Array): MidiFileFrame {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  /**
   * 파일 수준 실패를 발생시킨다.
   * - 인수 : code : 실패 분류
   * - 인수 : message : 안내 문구
   * - 인수 : byteOffset : 원본 위치
   * - 반환값 : 반환하지 않음
   */
  function fail(code: MidiDecodeErrorCode, message: string, byteOffset: number): never {
    throw new MidiValidationError({ code, message, byteOffset });
  }
  if (bytes.length < 14 || view.getUint32(0) !== 0x4d546864) {
    fail("invalid-header", "SMF MIDI 헤더가 없습니다. MIDI 파일로 다시 내보내 주세요.", 0);
  }
  const headerEnd = 8 + view.getUint32(4);
  if (headerEnd < 14 || headerEnd > bytes.length) {
    fail("invalid-header", "MIDI 헤더 길이가 잘못되었거나 파일이 잘렸습니다.", 4);
  }
  const format = view.getUint16(8);
  if (format !== 0 && format !== 1) {
    fail("unsupported-format", "SMF Format 0 또는 1로 내보낸 MIDI가 필요합니다.", 8);
  }
  const numTracks = view.getUint16(10);
  if (!numTracks || (format === 0 && numTracks !== 1)) {
    fail("track-count", "MIDI 형식과 선언된 트랙 수가 맞지 않습니다.", 10);
  }
  const ticksPerBeat = view.getUint16(12);
  if (ticksPerBeat & 0x8000) {
    fail("unsupported-division", "SMPTE 시간 분할은 지원하지 않습니다. PPQ MIDI로 내보내 주세요.", 12);
  }
  if (!ticksPerBeat) fail("invalid-timing", "MIDI PPQ는 양수여야 합니다.", 12);

  const tracks: MidiTrackFrame[] = [];
  let hasUnknownChunks = false;
  // 선언된 트랙 수에서 멈추지 않고 파일 끝까지 검사하여 후행 잘림/추가 트랙을 검출한다.
  for (let position = headerEnd; position < bytes.length;) {
    if (bytes.length - position < 8) fail("invalid-chunk", "MIDI chunk 헤더가 잘렸습니다.", position);
    const id = view.getUint32(position);
    const end = position + 8 + view.getUint32(position + 4);
    if (end > bytes.length) fail("invalid-chunk", "MIDI chunk 본문이 선언된 길이보다 짧습니다.", position + 4);
    if (id === 0x4d54726b) {
      if (tracks.length >= numTracks) fail("track-count", "선언된 수보다 많은 MIDI 트랙이 있습니다.", position);
      tracks.push(validateTrack(bytes, position, end, tracks.length));
    } else {
      if (id === 0x4d546864) fail("invalid-header", "MIDI 헤더가 중복되어 있습니다.", position);
      hasUnknownChunks = true;
    }
    position = end;
  }
  if (tracks.length !== numTracks) fail("track-count", "선언된 MIDI 트랙이 파일에 모두 들어 있지 않습니다.", 10);
  return { format, ticksPerBeat, headerEnd, tracks, hasUnknownChunks };
}

/**
 * 이벤트의 VLQ·payload·running status·EOT 경계를 순회 검사한다.
 * - 인수 : bytes : 원본 파일
 * - 인수 : start : MTrk 헤더 시작
 * - 인수 : end : MTrk 끝(미포함)
 * - 인수 : trackIndex : 원본 트랙 번호
 * - 반환값 : 트랙 범위 및 이벤트 수/종료 정보
 */
function validateTrack(bytes: Uint8Array, start: number, end: number, trackIndex: number): MidiTrackFrame {
  let position = start + 8;
  let eventCount = 0;
  let endTick = 0;
  let hasEndOfTrack = false;
  let runningStatus = 0;
  const denominators: MidiTrackFrame["denominators"] = [];
  /**
   * 현재 이벤트의 실패 위치를 보존한다.
   * - 인수 : code : 실패 분류
   * - 인수 : message : 안내 문구
   * - 반환값 : 반환하지 않음
   */
  function fail(code: MidiDecodeErrorCode, message: string): never {
    throw new MidiValidationError({ code, message, byteOffset: position, trackIndex, eventIndex: eventCount });
  }
  /**
   * 트랙 경계를 넘지 않고 한 바이트를 읽는다.
   * - 인수 : 없음
   * - 반환값 : unsigned byte
   */
  function byte(): number {
    if (position >= end) fail("truncated-event", "MIDI 이벤트가 끝나기 전에 트랙이 잘렸습니다.");
    return bytes[position++];
  }
  /**
   * SMF의 최대 4바이트 VLQ를 읽는다.
   * - 인수 : 없음
   * - 반환값 : 0~0x0fffffff 정수
   */
  function vlq(): number {
    let value = 0;
    for (let count = 0; count < 4; count++) {
      const next = byte();
      value = value * 128 + (next & 0x7f);
      if (next < 128) return value;
    }
    return fail("invalid-vlq", "MIDI 가변 길이 값이 4바이트를 초과합니다.");
  }
  // 이벤트 객체를 만들지 않고 payload 경계만 검사하여 해독 배열의 중복 생성을 피한다.
  while (position < end) {
    if (hasEndOfTrack) fail("invalid-eot", "EOT 뒤에 추가 MIDI 이벤트 또는 데이터가 있습니다.");
    endTick += vlq();
    if (!Number.isSafeInteger(endTick)) fail("invalid-timing", "MIDI 누적 tick을 정확한 정수로 표현할 수 없습니다.");
    let status = byte();
    if (status < 0x80) {
      if (!runningStatus) fail("invalid-running-status", "MIDI running status에 앞선 채널 status가 없습니다.");
      position--;
      status = runningStatus;
    }
    if (status < 0xf0) {
      runningStatus = status;
      const size = (status >> 4) === 0xc || (status >> 4) === 0xd ? 1 : 2;
      for (let index = 0; index < size; index++) {
        if (byte() >= 0x80) fail("invalid-event", "MIDI 채널 이벤트의 데이터 바이트가 범위를 벗어났습니다.");
      }
    } else {
      // SMF meta/SysEx를 지나면 이전 채널 running status를 재사용할 수 없다.
      runningStatus = 0;
      if (status !== 0xff && status !== 0xf0 && status !== 0xf7) {
        fail("invalid-event", "SMF에서 지원하지 않는 시스템 status입니다.");
      }
      const metaType = status === 0xff ? byte() : -1;
      if (metaType >= 128) fail("invalid-event", "MIDI meta 종류 바이트가 잘못되었습니다.");
      const length = vlq();
      if (length > end - position) fail("truncated-event", "MIDI meta/SysEx 본문이 선언된 길이보다 짧습니다.");
      const fixedLength = META_LENGTHS.get(metaType);
      if (fixedLength !== undefined && length !== fixedLength) {
        fail("invalid-event", "MIDI 고정 길이 meta 이벤트의 길이가 잘못되었습니다.");
      }
      if (metaType === 0x2f) hasEndOfTrack = true;
      if (metaType === 0x58) {
        // midi-file의 32bit shift가 큰 분모를 음수/작은 값으로 바꾸지 않도록 원본 지수를 보존한다.
        denominators.push({ eventIndex: eventCount, value: 2 ** bytes[position + 1] });
      }
      position += length;
    }
    eventCount++;
  }
  return { start, end, eventCount, endTick, hasEndOfTrack, denominators };
}

const META_LENGTHS = new Map([
  [0x00, 2], [0x20, 1], [0x21, 1], [0x2f, 0], [0x51, 3], [0x54, 5], [0x58, 4], [0x59, 2],
]);
