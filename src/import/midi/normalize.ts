/** 전체 원본 상태를 해석한 뒤 양수 음 구간·그룹·시간 맵을 만든다. 선택 필터나 양자화는 하지 않는다. */
import type { MidiEvent } from "midi-file";
import type { DecodedMidi, MidiInputGroup, MidiNoteInterval, MidiTimingPoint, NormalizedMidi, MidiGrouping } from "./types";

type TimedEvent = { tick: number; trackIndex: number; eventIndex: number; event: MidiEvent };
// FIFO에서 매번 배열을 shift하지 않도록 아직 끝나지 않은 시작만 연결한다.
type PendingNote = { group: MidiInputGroup; note: MidiNoteInterval; next?: PendingNote };
type NoteQueue = { first: PendingNote; last: PendingNote };
type ChannelState = {
  pendingMsb: number; pendingLsb: number; bankMsb: number; bankLsb: number; program: number;
  pitches: Map<number, NoteQueue>;
};

/**
 * decodeMidi 성공 결과를 원본 정규화 데이터로 변환한다.
 * - 인수 : midi : 완전성/수치 검사를 통과한 PPQ MIDI
 * - 인수 : grouping : 기본 악기별 또는 사용자 선택 원본 트랙별 해석
 * - 반환값 : 입력을 수정하거나 참조 공유하지 않는 정규화 결과
 */
export function normalizeMidi(midi: DecodedMidi, grouping: MidiGrouping = "instrument"): NormalizedMidi {
  const events: TimedEvent[] = [];
  const trackEnds = midi.tracks.map((track) => track.endTick);
  const names = midi.tracks.map((_, index) => `Track ${index + 1}`);
  let endTick = 0;
  // 원본 배열은 그대로 두고 정규화에 필요한 이벤트만 절대 tick과 함께 수집한다.
  midi.tracks.forEach((track, trackIndex) => {
    endTick = Math.max(endTick, track.endTick);
    let tick = 0;
    let named = false;
    track.events.forEach((event, eventIndex) => {
      tick += event.deltaTime;
      if (event.type === "trackName" && !named && event.text.trim()) {
        names[trackIndex] = event.text.trim();
        named = true;
      }
      if (RELEVANT_TYPES.has(event.type)) events.push({ tick, trackIndex, eventIndex, event });
    });
  });
  events.sort((a, b) => a.tick - b.tick || a.trackIndex - b.trackIndex || a.eventIndex - b.eventIndex);
  const ports = midi.tracks.map(() => 0);
  const states = new Map<string, ChannelState>();
  const groups = new Map<string, MidiInputGroup>();
  const timing: MidiTimingPoint[] = [{ tick: 0, seconds: 0, microsecondsPerBeat: 500000,
    numerator: 4, denominator: 4, tempoSource: null, meterSource: null }];
  let tempoTrack = -1;
  let meterTrack = -1;
  let globalTick = -1;

  for (const item of events) {
    const { event, trackIndex, eventIndex, tick } = item;
    if (event.type === "setTempo" || event.type === "timeSignature") {
      // 정확한 전체 EOT의 변화에는 길이가 없다. 경계 밖 근사는 끝 직전 상태를 연장한다.
      if (tick >= endTick) continue;
      if (tick !== globalTick) {
        globalTick = tick;
        tempoTrack = meterTrack = -1;
      }
      const previous = timing[timing.length - 1];
      let point = previous;
      if (point.tick !== tick) {
        point = { ...previous, tick, seconds: previous.seconds
          + (tick - previous.tick) * previous.microsecondsPerBeat / midi.ticksPerBeat / 1e6 };
        timing.push(point);
      }
      // 낮은 track index가 먼저 온다. 그 트랙 안의 마지막 값만 같은 종류의 값을 갱신한다.
      if (event.type === "setTempo" && (tempoTrack < 0 || tempoTrack === trackIndex)) {
        tempoTrack = trackIndex;
        point.microsecondsPerBeat = event.microsecondsPerBeat;
        point.tempoSource = { trackIndex, eventIndex };
      }
      if (event.type === "timeSignature" && (meterTrack < 0 || meterTrack === trackIndex)) {
        meterTrack = trackIndex;
        point.numerator = event.numerator;
        point.denominator = event.denominator;
        point.meterSource = { trackIndex, eventIndex };
      }
      continue;
    }
    if (event.type === "portPrefix") {
      ports[trackIndex] = event.port;
      continue;
    }
    if (!("channel" in event)) continue;
    const port = ports[trackIndex];
    // 원본 트랙 모드에서는 다른 트랙의 악기/종료 제어/Note Off도 영향을 주지 않는다.
    const stateKey = `${grouping === "track" ? trackIndex : "shared"}:${port}:${event.channel}`;
    let state = states.get(stateKey);
    if (!state) {
      state = { pendingMsb: 0, pendingLsb: 0, bankMsb: 0, bankLsb: 0, program: 0, pitches: new Map() };
      states.set(stateKey, state);
    }
    if (event.type === "programChange") {
      state.program = event.programNumber;
      state.bankMsb = state.pendingMsb;
      state.bankLsb = state.pendingLsb;
    } else if (event.type === "controller") {
      if (event.controllerType === 0) state.pendingMsb = event.value;
      if (event.controllerType === 32) state.pendingLsb = event.value;
      if (event.controllerType === 120 || event.controllerType >= 123 && event.controllerType <= 127) {
        for (const queue of state.pitches.values()) {
          for (let note: PendingNote | undefined = queue.first; note; note = note.next) closeNote(note, tick);
        }
        state.pitches.clear();
      }
    } else if (event.type === "noteOn" && event.velocity > 0) {
      const id = grouping === "track" ? `${trackIndex}:track:${event.channel === 9 ? "drums" : "notes"}`
        : [trackIndex, port, event.channel, state.bankMsb, state.bankLsb, state.program].join(":");
      let group = groups.get(id);
      if (!group) {
        group = { id, trackIndex, trackName: names[trackIndex], port, channel: event.channel,
          bankMsb: state.bankMsb, bankLsb: state.bankLsb, program: state.program,
          assignable: event.channel !== 9, sourceNoteCount: 0, notes: [] };
        if (grouping === "track") group.grouping = "track";
        groups.set(id, group);
      }
      const note: PendingNote = { group, note: { pitch: event.noteNumber, startTick: tick, endTick: tick, startEventIndex: eventIndex } };
      const queue = state.pitches.get(event.noteNumber);
      if (queue) { queue.last.next = note; queue.last = note; }
      else state.pitches.set(event.noteNumber, { first: note, last: note });
    } else if (event.type === "noteOff" || event.type === "noteOn") {
      const queue = state.pitches.get(event.noteNumber);
      if (!queue) continue;
      closeNote(queue.first, tick);
      if (queue.first.next) queue.first = queue.first.next;
      else state.pitches.delete(event.noteNumber);
    }
  }
  // 다른 트랙의 실제 종료까지 연결한 뒤 남은 시작만 출처 EOT로 닫는다.
  for (const state of states.values()) {
    for (const queue of state.pitches.values()) {
      for (let pending: PendingNote | undefined = queue.first; pending; pending = pending.next) {
        closeNote(pending, trackEnds[pending.group.trackIndex]);
      }
    }
  }
  const resultGroups = [...groups.values()].filter((group) => group.notes.length > 0);
  for (const group of resultGroups) group.notes = mergeIntervals(group.notes);
  resultGroups.sort((a, b) => a.trackIndex - b.trackIndex || a.port - b.port || a.channel - b.channel
    || a.bankMsb - b.bankMsb || a.bankLsb - b.bankLsb || a.program - b.program);
  const result: NormalizedMidi = { ticksPerBeat: midi.ticksPerBeat, endTick, trackEnds,
    groups: resultGroups, timing, durationSeconds: 0 };
  result.durationSeconds = midiTickToSeconds(result, endTick);
  return result;
}

/**
 * 양수 길이만 시작 소속 그룹에 확정한다.
 * - 인수 : pending : FIFO에서 꺼낸 시작
 * - 인수 : endTick : 실제 종료 또는 출처 EOT
 * - 반환값 : 없음
 */
function closeNote(pending: PendingNote, endTick: number): void {
  if (endTick <= pending.note.startTick) return;
  pending.note.endTick = endTick;
  pending.group.notes.push(pending.note);
  pending.group.sourceNoteCount++;
}

/**
 * 같은 음정의 실제 겹침만 합치며 공유 끝/시작의 재발음을 남긴다.
 * - 인수 : notes : 이 정규화 작업에서 소유한 양수 음 구간
 * - 반환값 : 시작 tick·음정 순의 합집합 구간
 */
function mergeIntervals(notes: MidiNoteInterval[]): MidiNoteInterval[] {
  notes.sort((a, b) => a.pitch - b.pitch || a.startTick - b.startTick || a.startEventIndex - b.startEventIndex);
  const merged: MidiNoteInterval[] = [];
  for (const note of notes) {
    const previous = merged[merged.length - 1];
    if (previous && previous.pitch === note.pitch && note.startTick < previous.endTick) {
      previous.endTick = Math.max(previous.endTick, note.endTick);
    } else merged.push(note);
  }
  return merged.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch || a.startEventIndex - b.startEventIndex);
}

/**
 * 원본 tempo map에서 tick을 초로 환산한다. EOT 밖은 끝 직전 tempo를 연장한다.
 * - 인수 : midi : 정규화 결과
 * - 인수 : tick : 0 이상의 유한 tick(후속 양자화의 분수 tick 포함)
 * - 반환값 : 원본 시작 기준 초
 */
export function midiTickToSeconds(midi: NormalizedMidi, tick: number): number {
  if (!Number.isFinite(tick) || tick < 0) throw new RangeError("MIDI tick must be finite and nonnegative");
  let low = 0;
  let high = midi.timing.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (midi.timing[middle].tick <= tick) low = middle;
    else high = middle;
  }
  const point = midi.timing[low];
  return point.seconds + (tick - point.tick) * point.microsecondsPerBeat / midi.ticksPerBeat / 1e6;
}

const RELEVANT_TYPES = new Set(["noteOn", "noteOff", "programChange", "controller", "portPrefix", "setTempo", "timeSignature"]);
