/** 제품 MP3·manifest·출처 고지의 누락/변경과 무손실 원본의 배포 혼입을 검사한다. */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";

const project = fileURLToPath(new URL("../", import.meta.url));
const root = path.join(project, process.argv.includes("--bundle") ? "dist" : "public");
const folder = path.join(root, "audio/vsco-upright/v1");
const manifest = JSON.parse(readFileSync(path.join(folder, "manifest.json"), "utf8"));
const roots = [21,25,29,33,37,41,45,49,53,57,61,65,69,73,77,81,85,89,93,97,101,105,108];

/** 배포 파일이 기록된 해시와 일치하는지 확인한다.
 * - 인수 : target : 파일 경로
 * - 인수 : expected : 기록된 SHA-256
 * - 반환값 : 파일 바이트 수
 */
function verify(target, expected) {
  const bytes = readFileSync(target);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), expected, target);
  return bytes.length;
}

assert.equal(manifest.instrumentId, "piano-vsco");
assert.equal(manifest.version, "v1");
assert.equal(manifest.commit, "440300901dfe9275fd84e0b7763af1f8443ae62e");
assert.equal(manifest.license, "CC0-1.0");
assert.equal(manifest.sampleRate, 44100);
assert.equal(manifest.channels, 2);
assert.deepEqual(manifest.samples.map(sample => sample.rootMidi), roots);
assert.deepEqual(readdirSync(folder).sort(), ["manifest.json", ...roots.map(midi => `piano-${midi}.mp3`)].sort());
let mp3Bytes = 0;
let originalBytes = 0;
let decodedPcmBytes = 0;
for (const sample of manifest.samples) {
  assert.equal(sample.id, `piano-${sample.rootMidi}`);
  assert.equal(sample.file, `${sample.id}.mp3`);
  const bytes = verify(path.join(folder, sample.file), sample.sha256);
  assert.equal(bytes, sample.bytes);
  assert(Number.isInteger(sample.frames) && sample.frames > 0);
  assert.equal(sample.decodedPcmBytes, sample.frames * 8);
  assert.equal(sample.durationSeconds, sample.frames / 44100);
  assert(Number.isFinite(sample.gain) && sample.gain > 0);
  assert(sample.gain * sample.peak <= 10 ** (-6 / 20) + 1e-10);
  assert.match(sample.sourceBlob, /^[a-f0-9]{40}$/);
  assert.match(sample.pcmFloat32Md5, /^[a-f0-9]{32}$/);
  mp3Bytes += bytes;
  originalBytes += sample.sourceBytes;
  decodedPcmBytes += sample.decodedPcmBytes;
}
assert.deepEqual(manifest.totals, { mp3Bytes, originalBytes, decodedPcmBytes });
assert.equal(originalBytes, 90344504);
assert.deepEqual(manifest.notices.map(item => item.file).sort(), ["vsco-LICENSE.txt", "vsco-Readme.txt", "vsco-Info.txt", "vsco-MappingChart.txt"].sort());
for (const notice of manifest.notices) verify(path.join(root, "licenses/vsco-upright", notice.file), notice.sha256);
assert(readFileSync(path.join(root, "licenses/index.html"), "utf8").includes("vsco-upright/NOTICE.txt"));
const notice = readFileSync(path.join(root, "licenses/vsco-upright/NOTICE.txt"), "utf8");
for (const required of [manifest.commit, "CC0-1.0", "Simon Dalzell", "Versilian Studios", "192 kbps"]) assert(notice.includes(required));
// public/dist 전체에서 개발용 원본 또는 청취 HTML이 잘못 복사됐는지 확인한다.
for (const file of readdirSync(root, { recursive: true })) {
  assert(!/\.(wav|flac)$/i.test(file), `Lossless source in deployment: ${file}`);
  assert(!/(^|[\\/])(timbre-audition|timbre-assets)([\\/]|$)/.test(file), `Development assets in deployment: ${file}`);
}
console.log(`Piano assets verified: 23 MP3, ${mp3Bytes} bytes; decoded PCM ${decodedPcmBytes} bytes (${path.basename(root)})`);
