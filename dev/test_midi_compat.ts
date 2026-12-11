/** UTF-8 이름과 채널 충돌 파일의 명시적 원본 트랙 해석을 검사한다. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeMidi } from "../src/import/midi/decode";
import { normalizeMidi } from "../src/import/midi/normalize";
import { prepareMidiScore, buildMidiScoreCandidate } from "../src/import/midi/scorefile";
import { smf, trackBytes, vlq } from "./midi-import-fixtures/decode_cases";

const name = Array.from(new TextEncoder().encode("피아노 🎹"));
const bytes = smf([
  trackBytes([[0, [0xff, 3, ...vlq(name.length), ...name]], [0, [0xc0, 0]], [0, [0x90, 60, 80]],
    [120, [0x80, 60, 0]], [120, [0x90, 62, 80]], [240, [0x80, 62, 0]], [240, [0xff, 0x2f, 0]]]),
  trackBytes([[120, [0x90, 48, 80]], [240, [0x80, 48, 0]], [240, [0xff, 0x2f, 0]]]),
  trackBytes([[0, [0xc0, 44]], [60, [0x80, 60, 0]], [0 + 240, [0xff, 0x2f, 0]]]),
], 1, 120);
const decoded = decodeMidi(bytes);
assert(decoded.ok);
assert.equal((decoded.midi.tracks[0].events[0] as { text: string }).text, "피아노 🎹");
const shared = normalizeMidi(decoded.midi);
assert.deepEqual(shared.groups.map(g => [g.trackIndex, g.program, g.notes.length]), [[0, 0, 1], [0, 44, 1], [1, 44, 1]]);
assert.equal(shared.groups[0].notes[0].endTick, 60, "default cross-track Note Off contract retained");
const isolated = normalizeMidi(decoded.midi, "track");
assert.deepEqual(isolated.groups.map(g => [g.trackIndex, g.notes.length]), [[0, 2], [1, 1]]);
assert.equal(isolated.groups[0].notes[0].endTick, 120, "other track cannot close this note");
assert(isolated.groups.every(g => g.grouping === "track"));
const prepared = prepareMidiScore(isolated, { layout: { mode: "full" }, assignments: isolated.groups.map((g, i) => ({ trackId: i === 0 ? "basic" : "optional", groupId: g.id })) });
assert(prepared.ok);
assert(buildMidiScoreCandidate(prepared.value).ok);

// UTF-8이 아닌 옛 바이트 문자열은 추정 변환하거나 대체 문자로 손실시키지 않는다.
const legacy = decodeMidi(smf([trackBytes([[0, [0xff, 3, 4, 67, 97, 102, 233]], [0, [0xff, 0x2f, 0]]])]));
assert(legacy.ok);
assert.equal((legacy.midi.tracks[0].events[0] as { text: string }).text, "Café");

// 채널이 달라도 같은 원본 트랙의 선율은 모으되 드럼은 별도의 비활성 그룹이다.
const mixed = decodeMidi(smf([trackBytes([[0, [0x90, 60, 80]], [0, [0x91, 64, 80]], [0, [0x99, 36, 80]],
  [120, [0x80, 60, 0]], [120, [0x81, 64, 0]], [120, [0x89, 36, 0]], [120, [0xff, 0x2f, 0]]])]));
assert(mixed.ok);
assert.deepEqual(normalizeMidi(mixed.midi, "track").groups.map(g => [g.assignable, g.notes.length]), [[true, 2], [false, 1]]);

// 사용자 원본은 환경변수로만 읽는다. 파일을 복사하거나 회귀 자산으로 배포하지 않는다.
if (process.env.MIDI_COMPAT_FILE) {
  const actual = decodeMidi(readFileSync(process.env.MIDI_COMPAT_FILE));
  assert(actual.ok);
  for (const mode of ["instrument", "track"] as const) {
    const normalized = normalizeMidi(actual.midi, mode);
    console.log(JSON.stringify({ mode, groups: normalized.groups.map(g => ({ name: g.trackName, track: g.trackIndex + 1, program: g.program, notes: g.notes.length })) }));
    const plan = prepareMidiScore(normalized, { layout: { mode: "full" }, assignments: normalized.groups.filter(g => g.assignable).slice(0, 3).map((g, i) => ({ trackId: ["basic", "optional", "extra"][i] as "basic" | "optional" | "extra", groupId: g.id })) });
    assert(plan.ok, JSON.stringify(plan));
    assert(buildMidiScoreCandidate(plan.value).ok);
  }
}
console.log("MIDI compatibility: UTF-8/legacy text, default shared state, isolated track state and percussion split passed.");
