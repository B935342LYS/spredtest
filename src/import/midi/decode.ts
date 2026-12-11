/** 검증된 SMF를 midi-file로 해독하여 후속 정규화에 넘기는 순수 import 진입점. */
import { parseMidi } from "midi-file";
import type { DecodedMidi, MidiDecodeResult } from "./types";
import { MidiValidationError, validateMidiBytes, type MidiFileFrame } from "./validate";

/**
 * Format 0/1 PPQ MIDI를 해독한다. 입력과 현재 악보를 변경하지 않는다.
 * - 인수 : bytes : MIDI 파일 바이트(부분 Uint8Array도 허용)
 * - 반환값 : 트랙 순서/이벤트 순서를 유지한 결과 또는 위치를 포함한 오류
 */
export function decodeMidi(bytes: Uint8Array): MidiDecodeResult {
  try {
    const frame = validateMidiBytes(bytes);
    // 알 수 없는 chunk는 라이브러리에 전달하지 않으며 정상 MThd/MTrk 경로는 복사하지 않는다.
    const parsed = parseMidi(selectSupportedChunks(bytes, frame));
    if (parsed.header.format !== frame.format || parsed.header.ticksPerBeat !== frame.ticksPerBeat
      || parsed.tracks.length !== frame.tracks.length) {
      throw new Error("Decoded MIDI header mismatch");
    }
    const tracks: DecodedMidi["tracks"] = [];
    for (let trackIndex = 0; trackIndex < frame.tracks.length; trackIndex++) {
      const expected = frame.tracks[trackIndex];
      const events = parsed.tracks[trackIndex];
      if (events.length !== expected.eventCount) throw new Error("Decoded MIDI event count mismatch");
      for (const denominator of expected.denominators) {
        const event = events[denominator.eventIndex];
        if (event.type !== "timeSignature") throw new Error("Decoded MIDI meta mismatch");
        event.denominator = denominator.value;
      }
      let tick = 0;
      for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
        const event = events[eventIndex];
        // midi-file은 text 바이트를 1바이트 문자로 반환한다. 유효한 UTF-8만 복원한다.
        if ("text" in event) event.text = decodeMidiText(event.text);
        tick += event.deltaTime;
        // 바이트 경계 검사와 별도로 실제 해독 결과의 시간/상태 숫자를 검증한다.
        const invalidTiming = !Number.isSafeInteger(event.deltaTime) || event.deltaTime < 0
          || !Number.isSafeInteger(tick)
          || (event.type === "setTempo" && (!Number.isInteger(event.microsecondsPerBeat) || event.microsecondsPerBeat <= 0))
          || (event.type === "timeSignature" && (!Number.isInteger(event.numerator) || event.numerator <= 0
            || !Number.isFinite(event.denominator) || event.denominator <= 0));
        if (invalidTiming) {
          throw new MidiValidationError({ code: "invalid-timing", message: "MIDI 시간·템포·박자 값이 잘못되었습니다.", trackIndex, eventIndex });
        }
        if (("channel" in event && (!Number.isInteger(event.channel) || event.channel < 0 || event.channel > 15))
          || (event.type === "portPrefix" && (event.port < 0 || event.port > 127))) {
          throw new MidiValidationError({ code: "invalid-event", message: "MIDI 채널 또는 port 값이 잘못되었습니다.", trackIndex, eventIndex });
        }
      }
      if (tick !== expected.endTick) throw new Error("Decoded MIDI end tick mismatch");
      tracks.push({ events, endTick: tick, hasEndOfTrack: expected.hasEndOfTrack });
    }
    return { ok: true, midi: { format: frame.format, ticksPerBeat: frame.ticksPerBeat, tracks } };
  } catch (error) {
    if (error instanceof MidiValidationError) return { ok: false, error: error.issue };
    // 패키지는 문자열도 throw한다. 임의 오류 원문을 사용자 안내나 악보 데이터로 사용하지 않는다.
    return { ok: false, error: { code: "decode-failed", message: "MIDI 해독에 실패했습니다. 파일을 다시 내보내 주세요." } };
  }
}

/**
 * MIDI 텍스트의 UTF-8을 엄격히 복원하고 다른 인코딩은 기존 바이트 문자열을 유지한다.
 * - 인수 : text : midi-file의 바이트 문자열
 * - 반환값 : UTF-8 문자열 또는 손실 없이 보존한 원문
 */
function decodeMidiText(text: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(text, char => char.charCodeAt(0)));
  } catch { return text; }
}

/**
 * 확장 chunk가 있는 경우에만 라이브러리용 MThd/MTrk 연속 바이트를 만든다.
 * - 인수 : bytes : 원본 파일
 * - 인수 : frame : 검사된 chunk 경계
 * - 반환값 : 원본 view 또는 필요한 chunk만 복사한 임시 바이트
 */
function selectSupportedChunks(bytes: Uint8Array, frame: MidiFileFrame): Uint8Array {
  if (!frame.hasUnknownChunks) return bytes;
  let size = frame.headerEnd;
  for (const track of frame.tracks) size += track.end - track.start;
  const selected = new Uint8Array(size);
  selected.set(bytes.subarray(0, frame.headerEnd));
  let position = frame.headerEnd;
  for (const track of frame.tracks) {
    selected.set(bytes.subarray(track.start, track.end), position);
    position += track.end - track.start;
  }
  return selected;
}
