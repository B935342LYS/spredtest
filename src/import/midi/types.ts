/** MIDI 해독 경계의 반환 계약. 원본 트랙·이벤트 순서를 유지하며 음 연결은 수행하지 않는다. */
import type { MidiEvent } from "midi-file";

/** 지원하는 PPQ 파일의 해독 결과. endTick은 EOT 또는 마지막 완전한 이벤트의 tick이다. */
export type DecodedMidi = {
  format: 0 | 1;
  ticksPerBeat: number;
  tracks: { events: MidiEvent[]; endTick: number; hasEndOfTrack: boolean }[];
};

/** UI/Worker가 문자열 파싱 없이 구분할 수 있는 해독 실패 분류. */
export type MidiDecodeErrorCode =
  | "invalid-header" | "unsupported-format" | "unsupported-division"
  | "invalid-chunk" | "track-count" | "truncated-event" | "invalid-event"
  | "invalid-vlq" | "invalid-running-status" | "invalid-eot"
  | "invalid-timing" | "decode-failed";

/** 파일 기준 byte offset과 0부터 시작하는 트랙/이벤트 위치를 선택적으로 포함한다. */
export type MidiDecodeIssue = {
  code: MidiDecodeErrorCode;
  message: string;
  byteOffset?: number;
  trackIndex?: number;
  eventIndex?: number;
};

/** 실패 시 부분 악보나 부분 해독 결과를 노출하지 않는다. */
export type MidiDecodeResult =
  | { ok: true; midi: DecodedMidi }
  | { ok: false; error: MidiDecodeIssue };

/** 같은 그룹/음정의 실제 중첩을 합친 양수 길이 구간. 맞닿는 구간은 별개다. */
export type MidiNoteInterval = {
  pitch: number;
  startTick: number;
  endTick: number;
  startEventIndex: number;
};

/** 배정 전 입력 그룹. 악기 상태는 음 시작 시점의 값이며 숫자는 모두 MIDI의 0 기반이다. */
export type MidiInputGroup = {
  grouping?: "track";
  id: string;
  trackIndex: number;
  trackName: string;
  port: number;
  channel: number;
  bankMsb: number;
  bankLsb: number;
  program: number;
  assignable: boolean;
  sourceNoteCount: number;
  notes: MidiNoteInterval[];
};

/** 기본 악기별 해석 또는 명시적으로 선택하는 원본 트랙 격리 해석. */
export type MidiGrouping = "instrument" | "track";

/** 전역 충돌에서 선택된 원본 이벤트의 위치. 기본값은 null로 표시한다. */
export type MidiEventSource = { trackIndex: number; eventIndex: number };

/** tick부터 유효한 원본 tempo/박자 결합 상태와 그 지점의 누적 초. */
export type MidiTimingPoint = {
  tick: number;
  seconds: number;
  microsecondsPerBeat: number;
  numerator: number;
  denominator: number;
  tempoSource: MidiEventSource | null;
  meterSource: MidiEventSource | null;
};

/** 파일당 한 번 생성하고 선택/레이아웃/SPB 변경에도 재사용하는 정규화 결과. */
export type NormalizedMidi = {
  ticksPerBeat: number;
  endTick: number;
  durationSeconds: number;
  trackEnds: number[];
  groups: MidiInputGroup[];
  timing: MidiTimingPoint[];
};
