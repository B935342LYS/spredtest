/** GM program의 사실상 번호/악기 대응. 원본 음색을 재현한다는 의미가 아니다.
 * 대조: https://www.midi.com.au/gm-1-soundset/ (2026-12-11).
 * 표준 식별 사실을 자체 문자열로 작성했으며 외부 소스 코드/설명문을 복사하지 않았다.
 */
import type { MidiGroupSummary } from "../../import/midi/worker_protocol";

const GM_NAMES = [
  "Acoustic Grand Piano", "Bright Piano", "Electric Grand Piano", "Honky-tonk Piano", "Electric Piano 1", "Electric Piano 2", "Harpsichord", "Clavinet",
  "Celesta", "Glockenspiel", "Music Box", "Vibraphone", "Marimba", "Xylophone", "Tubular Bells", "Dulcimer",
  "Drawbar Organ", "Percussive Organ", "Rock Organ", "Church Organ", "Reed Organ", "Accordion", "Harmonica", "Tango Accordion",
  "Nylon Guitar", "Steel Guitar", "Jazz Guitar", "Clean Guitar", "Muted Guitar", "Overdriven Guitar", "Distortion Guitar", "Guitar Harmonics",
  "Acoustic Bass", "Finger Bass", "Pick Bass", "Fretless Bass", "Slap Bass 1", "Slap Bass 2", "Synth Bass 1", "Synth Bass 2",
  "Violin", "Viola", "Cello", "Contrabass", "Tremolo Strings", "Pizzicato Strings", "Orchestral Harp", "Timpani",
  "String Ensemble 1", "String Ensemble 2", "Synth Strings 1", "Synth Strings 2", "Choir Aahs", "Voice Oohs", "Synth Voice", "Orchestra Hit",
  "Trumpet", "Trombone", "Tuba", "Muted Trumpet", "French Horn", "Brass Section", "Synth Brass 1", "Synth Brass 2",
  "Soprano Sax", "Alto Sax", "Tenor Sax", "Baritone Sax", "Oboe", "English Horn", "Bassoon", "Clarinet",
  "Piccolo", "Flute", "Recorder", "Pan Flute", "Blown Bottle", "Shakuhachi", "Whistle", "Ocarina",
  "Square Lead", "Sawtooth Lead", "Calliope Lead", "Chiff Lead", "Charang Lead", "Voice Lead", "Fifths Lead", "Bass + Lead",
  "New Age Pad", "Warm Pad", "Polysynth Pad", "Choir Pad", "Bowed Pad", "Metallic Pad", "Halo Pad", "Sweep Pad",
  "Rain FX", "Soundtrack FX", "Crystal FX", "Atmosphere FX", "Brightness FX", "Goblins FX", "Echoes FX", "Sci-fi FX",
  "Sitar", "Banjo", "Shamisen", "Koto", "Kalimba", "Bagpipe", "Fiddle", "Shanai",
  "Tinkle Bell", "Agogo", "Steel Drums", "Woodblock", "Taiko Drum", "Melodic Tom", "Synth Drum", "Reverse Cymbal",
  "Guitar Fret Noise", "Breath Noise", "Seashore", "Bird Tweet", "Telephone Ring", "Helicopter", "Applause", "Gunshot",
] as const;

/**
 * 같은 이름의 원본도 출처/port/bank/program으로 구별한다.
 * - 인수 : group : 해석된 그룹 요약
 * - 반환값 : 화면/확인 상세용 이름. channel/program은 1 기반, port/bank는 원본 값이다.
 */
export function midiGroupLabel(group: MidiGroupSummary): string {
  if (group.grouping === "track") return `${group.trackName} · Track ${group.trackIndex + 1} · ${group.assignable ? "Original track" : "Drums (unavailable)"}`;
  const instrument = midiInstrumentLabel(group);
  return `${group.trackName} · Track ${group.trackIndex + 1} · Ch ${group.channel + 1} · ${instrument} · Port ${group.port} / Bank ${group.bankMsb}:${group.bankLsb} / PC ${group.program + 1}`;
}

/**
 * 목록의 보조 줄에 표시할 악기 이름을 만든다.
 * - 인수 : group : 입력 그룹 요약
 * - 반환값 : GM 이름 또는 번호 기반 식별
 */
export function midiInstrumentLabel(group: MidiGroupSummary): string {
  if (group.grouping === "track") return group.assignable ? "Original track" : "Drums (unavailable)";
  return !group.assignable ? "Drums (unavailable)" : group.bankMsb === 0 && group.bankLsb === 0
    ? GM_NAMES[group.program] : `Program ${group.program + 1}`;
}
