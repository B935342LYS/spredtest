import assert from "node:assert/strict";
import { PitchDetector } from "pitchy";
import { calculateRms, frequencyToMidiPitch, sensitivityPositionToRms, rmsToSensitivityPosition } from "../src/app/game/game_pitch_math";
import { resolvePitchRejectReason } from "../src/app/game/game_pitch_input";
import { loadGameMinRmsFromLocalStorage, saveGameMinRmsToLocalStorage } from "../src/infra/game_preferences";

for (let position = 0; position <= 100; position++) {
  const rms = sensitivityPositionToRms(position);
  assert.equal(rmsToSensitivityPosition(rms), position);
  if (position > 0) assert(rms < sensitivityPositionToRms(position - 1));
}
assert.equal(sensitivityPositionToRms(0), 0.02);
assert.equal(rmsToSensitivityPosition(0.01), 30);
assert(Math.abs(sensitivityPositionToRms(30) - 0.010023744672545445) < 1e-12);
assert.equal(sensitivityPositionToRms(100), 0.002);
const detector = PitchDetector.forFloat32Array(4096); detector.clarityThreshold = 0.75;
for (const rms of [0, 0.001, 0.003, 0.009, 0.011, 0.06]) {
  const samples = Float32Array.from({ length: 4096 }, (_, i) => Math.SQRT2 * rms * Math.sin(2 * Math.PI * 440 * i / 48000));
  const [frequency, clarity] = detector.findPitch(samples, 48000);
  const measured = calculateRms(samples);
  for (const minRms of [0.002, 0.01, 0.02]) {
    const reason = resolvePitchRejectReason({ midiPitch: frequencyToMidiPitch(frequency), clarity, rms: measured, minRms, isFrequencyInRange: true });
    assert.equal(reason === null, measured >= minRms);
  }
}
const input = { midiPitch: { midi: 69, centOffset: 0 }, clarity: 1, rms: 0.01, minRms: 0.01, isFrequencyInRange: true };
let seed = 12345;
const noise = Float32Array.from({ length: 4096 }, () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return (seed / 0x100000000 - 0.5) * 0.1;
});
const [noiseFrequency, noiseClarity] = detector.findPitch(noise, 48000);
assert.notEqual(resolvePitchRejectReason({ ...input, midiPitch: frequencyToMidiPitch(noiseFrequency),
  clarity: noiseClarity, rms: calculateRms(noise), minRms: 0.002 }), null, "Sensitive RMS must not accept unpitched noise.");
assert.equal(resolvePitchRejectReason(input), null);
assert.equal(resolvePitchRejectReason({ ...input, rms: 0.009999 }), "low rms");
assert.equal(resolvePitchRejectReason({ ...input, clarity: 0.5, minRms: 0.002 }), "low clarity");
assert.equal(resolvePitchRejectReason({ ...input, isFrequencyInRange: false, minRms: 0.002 }), "out of range");
const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let stored: string | null = null;
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; },
} });
for (const value of [null, "", "oops", "NaN", "Infinity", "0", "0.001", "0.020001", "0.05"]) {
  stored = value; assert.equal(loadGameMinRmsFromLocalStorage(), 0.01);
}
for (const value of [0.002, 0.01, 0.02]) {
  assert.equal(saveGameMinRmsToLocalStorage(value), value);
  assert.equal(loadGameMinRmsFromLocalStorage(), value);
}
Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("blocked"); } });
assert.equal(loadGameMinRmsFromLocalStorage(), 0.01);
assert.equal(saveGameMinRmsToLocalStorage(0.002), 0.002);
if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
else Reflect.deleteProperty(globalThis, "localStorage");
console.log("Sensitivity mapping, actual Pitchy low-volume tones, RMS boundaries, unchanged clarity/range, storage failures passed.");
