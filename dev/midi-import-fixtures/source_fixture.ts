/** 단계 0의 수기 입력을 실제 SMF 해독/정규화에 연결하는 공용 테스트 helper. */
import assert from "node:assert/strict";
import { decodeMidi } from "../../src/import/midi/decode";
import { normalizeMidi } from "../../src/import/midi/normalize";
import { smf, trackBytes, type RawEvent } from "./decode_cases";
import type { OutputFixture, Fraction } from "./contract_cases";

/**
 * 수기 칸 위치를 fixture 박자 변화에서 MIDI tick으로 역산한다. 제품 칸 변환기를 사용하지 않는다.
 * - 인수 : position : 수기 칸 위치
 * - 인수 : fixture : 원본 시간 조건
 * - 반환값 : 정수 MIDI tick
 */
export function fixtureTick(position: Fraction, fixture: OutputFixture): number {
  const ppq = fixture.sourceMidiTiming?.ppq ?? 25200;
  let remaining = position[0] / position[1];
  let previousTick = 0, denominator = 4;
  for (const [tick, , nextDenominator] of fixture.sourceMidiTiming?.meter ?? []) {
    const columns = (tick - previousTick) / ppq * denominator;
    if (remaining <= columns) break;
    remaining -= columns;
    previousTick = tick;
    denominator = nextDenominator;
  }
  const tick = previousTick + remaining * ppq / denominator;
  assert(Math.abs(tick - Math.round(tick)) < 1e-8, `${fixture.id}: fixture tick must be integral`);
  return Math.round(tick);
}

/**
 * 단계 0 수기 입력을 자체 SMF로 구성하여 실제 해독/정규화를 거친다.
 * - 인수 : fixture : 원본 음/tempo/박자 조건
 * - 반환값 : 제품 정규화 결과
 */
export function fixtureMidi(fixture: OutputFixture) {
  const events: RawEvent[] = [];
  for (const [tick, us] of fixture.sourceMidiTiming?.tempo ?? [[0, Math.round(60000000 / Number(fixture.expected.bpm ?? 120))]]) {
    events.push([tick, [0xff, 0x51, 3, us >> 16, (us >> 8) & 255, us & 255]]);
  }
  for (const [tick, n, d] of fixture.sourceMidiTiming?.meter ?? []) events.push([tick, [0xff, 0x58, 4, n, Math.log2(d), 24, 8]]);
  for (const [pitch, start, end] of fixture.sourceNotes) {
    events.push([fixtureTick(start, fixture), [0x90, pitch, 100]], [fixtureTick(end, fixture), [0x80, pitch, 0]]);
  }
  events.sort((a, b) => a[0] - b[0]);
  events.push([fixture.sourceMidiTiming?.endTick ?? fixtureTick(fixture.sourceEnd, fixture), [0xff, 0x2f, 0]]);
  const decoded = decodeMidi(smf([trackBytes(events)], 0, fixture.sourceMidiTiming?.ppq ?? 25200));
  assert(decoded.ok, `${fixture.id}: ${JSON.stringify(decoded)}`);
  return normalizeMidi(decoded.midi);
}

