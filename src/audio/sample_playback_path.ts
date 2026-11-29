/** 원본 이벤트의 기본 음정/gliss 경로를 rate와 누적 샘플 읽기 위치로 변환한다. */
import type { AudioScheduleEvent } from "./audio_types";
import { selectNearestSample, type PianoSample } from "./sample_bank";

/** score time의 상수 또는 Hz 선형 구간. offset은 해당 구간 시작까지 읽은 원음 초다. */
export type SampleRateSegment = Readonly<{
  startSeconds: number;
  endSeconds: number;
  startRate: number;
  endRate: number;
  offsetSeconds: number;
}>;

/** 한 원본 이벤트에서 고정한 샘플과 재사용할 기본 rate 경로. */
export type SamplePlaybackPath = Readonly<{
  sample: PianoSample;
  startSeconds: number;
  endSeconds: number;
  segments: readonly SampleRateSegment[];
  totalOffsetSeconds: number;
}>;

/** 실제 출력 구간의 sample 시작 인수와 rate 예약 목록. */
export type SamplePlaybackPlan = Readonly<{
  sample: PianoSample;
  startSeconds: number;
  endSeconds: number;
  bufferOffsetSeconds: number;
  segments: readonly SampleRateSegment[];
}>;

/** MIDI/cent를 root 대비 재생 속도로 바꾼다.
 * - 인수 : midi : 발음 MIDI
 * - 인수 : cent : cent 보정
 * - 인수 : rootMidi : 선택한 원음 MIDI
 * - 반환값 : 양의 유한 playbackRate
 */
function pitchRate(midi: number, cent: number, rootMidi: number): number {
  const value = 2 ** ((midi + cent / 100 - rootMidi) / 12);
  if (![midi, cent, rootMidi, value].every(Number.isFinite) || value <= 0) throw new Error("Invalid sample pitch rate.");
  return value;
}

/** 원본 이벤트에서 샘플을 한 번 선택하고 구간별 누적 면적을 준비한다.
 * - 인수 : event : clip하기 전 원본 이벤트
 * - 인수 : candidates : 현재 레이아웃 준비 집합
 * - 반환값 : 기본 rate 경로. 후보가 없거나 출력 길이가 0이면 null
 */
export function createSamplePlaybackPath(event: AudioScheduleEvent, candidates: readonly PianoSample[]): SamplePlaybackPath | null {
  if (!Number.isFinite(event.startSeconds) || !Number.isFinite(event.endSeconds) || event.endSeconds < event.startSeconds) {
    throw new Error("Invalid sample event interval.");
  }
  if (event.endSeconds === event.startSeconds) return null;
  const ramps = event.sourceEventKind === "glissChain" ? event.segments : event.sourceEventKind === "gliss" ? [event] : [{
    startSeconds: event.startSeconds, endSeconds: event.endSeconds,
    startMidi: event.midi, startCentOffset: event.centOffset, endMidi: event.midi, endCentOffset: event.centOffset,
  }];
  if (ramps.length === 0) throw new Error("Sample chain requires pitch segments.");
  const first = ramps[0];
  const sample = selectNearestSample(first.startMidi + first.startCentOffset / 100, candidates);
  if (sample === null) return null;
  const segments: SampleRateSegment[] = [];
  let cursor = event.startSeconds;
  let rate = pitchRate(first.startMidi, first.startCentOffset, sample.rootMidi);
  let offset = 0;

  /** 정규화 구간과 누적 면적을 추가한다.
   * - 인수 : end : 구간 끝 score seconds
   * - 인수 : startRate : 구간 시작 속도
   * - 인수 : endRate : 구간 끝 속도
   * - 반환값 : 없음
   */
  function append(end: number, startRate: number, endRate: number): void {
    if (end === cursor) return;
    segments.push(Object.freeze({ startSeconds: cursor, endSeconds: end, startRate, endRate, offsetSeconds: offset }));
    offset += (end - cursor) * (startRate + endRate) / 2;
    cursor = end;
    rate = endRate;
  }

  // 진동 위상이나 gain gate는 읽지 않는다. 빈 구간은 직전 음정을 유지한다.
  for (const ramp of ramps) {
    if (!Number.isFinite(ramp.startSeconds) || !Number.isFinite(ramp.endSeconds)
      || ramp.startSeconds < cursor || ramp.endSeconds <= ramp.startSeconds || ramp.endSeconds > event.endSeconds) {
      throw new Error("Sample pitch segments must be ordered and inside the event.");
    }
    append(ramp.startSeconds, rate, rate);
    append(ramp.endSeconds, pitchRate(ramp.startMidi, ramp.startCentOffset, sample.rootMidi),
      pitchRate(ramp.endMidi, ramp.endCentOffset, sample.rootMidi));
  }
  append(event.endSeconds, rate, rate);
  return Object.freeze({ sample, startSeconds: event.startSeconds, endSeconds: event.endSeconds,
    segments: Object.freeze(segments), totalOffsetSeconds: offset });
}

/** score time이 들어 있는 구간을 이진 탐색한다. anchor에서는 뒤 구간을 선택한다.
 * - 인수 : path : 준비된 경로
 * - 인수 : seconds : 유한 score time
 * - 반환값 : 구간 인덱스 (경로 밖은 첫/마지막 구간)
 */
function findSegment(path: SamplePlaybackPath, seconds: number): number {
  if (!Number.isFinite(seconds)) throw new Error("Sample time must be finite.");
  let low = 0;
  let high = path.segments.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (path.segments[middle].endSeconds <= seconds) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** 한 구간에서 Hz 선형 속도를 평가한다.
 * - 인수 : segment : rate 구간
 * - 인수 : seconds : 평가 score time (구간 밖이면 끝값)
 * - 반환값 : 기본 playbackRate
 */
function segmentRate(segment: SampleRateSegment, seconds: number): number {
  const position = Math.max(0, Math.min(1, (seconds - segment.startSeconds) / (segment.endSeconds - segment.startSeconds)));
  return segment.startRate + (segment.endRate - segment.startRate) * position;
}

/** 준비된 경로의 기본 playbackRate를 구한다.
 * - 인수 : path : 원본 이벤트 경로
 * - 인수 : seconds : score time
 * - 반환값 : vibrato 미세변동을 제외한 속도
 */
export function evaluateSampleRate(path: SamplePlaybackPath, seconds: number): number {
  return segmentRate(path.segments[findSegment(path, seconds)], seconds);
}

/** 누적 면적과 현재 구간의 사다리꼴 면적으로 원음 읽기 위치를 구한다.
 * - 인수 : path : 원본 이벤트 경로
 * - 인수 : seconds : 재개 score time (이벤트 범위로 제한)
 * - 반환값 : AudioBuffer 내 초 단위 offset
 */
export function integrateSampleOffset(path: SamplePlaybackPath, seconds: number): number {
  const segment = path.segments[findSegment(path, seconds)];
  const time = Math.max(segment.startSeconds, Math.min(segment.endSeconds, seconds));
  return segment.offsetSeconds + (time - segment.startSeconds) * (segment.startRate + segmentRate(segment, time)) / 2;
}

/** 준비된 원본 경로를 실제 출력 범위로 잘라 backend 시작/예약 인수를 만든다.
 * - 인수 : path : 재개 전후 공유하는 원본 경로와 고정 샘플
 * - 인수 : startSeconds : 실제 출력 시작 score time
 * - 인수 : endSeconds : hard clip을 반영한 출력 끝 score time
 * - 인수 : bufferDurationSeconds : 실제 decode한 버퍼 길이
 * - 반환값 : 발음 계획. 출력 범위가 없거나 샘플이 소진되었으면 null
 */
export function createSamplePlaybackPlan(path: SamplePlaybackPath, startSeconds: number, endSeconds: number,
  bufferDurationSeconds: number): SamplePlaybackPlan | null {
  if (![startSeconds, endSeconds, bufferDurationSeconds].every(Number.isFinite)
    || endSeconds < startSeconds || bufferDurationSeconds < 0) throw new Error("Invalid sample playback interval.");
  const start = Math.max(path.startSeconds, startSeconds);
  const end = Math.min(path.endSeconds, endSeconds);
  if (end <= start) return null;
  const offset = integrateSampleOffset(path, start);
  if (offset >= bufferDurationSeconds) return null;
  const segments: SampleRateSegment[] = [];
  // 시작 구간부터 실제 출력 끝까지의 예약만 복사하며 이전 구간은 재적분하지 않는다.
  for (let i = findSegment(path, start); i < path.segments.length; i++) {
    const segment = path.segments[i];
    if (segment.startSeconds >= end) break;
    const from = Math.max(start, segment.startSeconds);
    const to = Math.min(end, segment.endSeconds);
    segments.push(Object.freeze({ startSeconds: from, endSeconds: to, startRate: segmentRate(segment, from),
      endRate: segmentRate(segment, to), offsetSeconds: from === start ? offset : segment.offsetSeconds }));
  }
  return Object.freeze({ sample: path.sample, startSeconds: start, endSeconds: end,
    bufferOffsetSeconds: offset, segments: Object.freeze(segments) });
}
