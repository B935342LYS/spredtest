/** 고정 VSCO 원본을 검증하고 제품 MP3·manifest·고지를 생성한다. FFmpeg는 개발 시에만 필요하다. */
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, access, rename } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const project = fileURLToPath(new URL("../", import.meta.url));
const archive = path.join(project, "dev/timbre-assets/vsco-upright/v1");
const output = path.join(project, "public/audio/vsco-upright/v1");
const ffmpeg = process.argv[2] || "ffmpeg";
const commit = "440300901dfe9275fd84e0b7763af1f8443ae62e";
const repository = "https://github.com/sgossner/VSCO-2-CE";
const rawBase = `https://raw.githubusercontent.com/sgossner/VSCO-2-CE/${commit}/`;
const roots = [21,25,29,33,37,41,45,49,53,57,61,65,69,73,77,81,85,89,93,97,101,105,108];
const encoderOptions = ["-map", "0:a:0", "-map_metadata", "-1", "-c:a", "libmp3lame", "-b:a", "192k", "-ar", "44100", "-ac", "2"];

/** 파일 내용의 해시를 구한다.
 * - 인수 : bytes : 파일 바이트
 * - 인수 : algorithm : 해시 종류
 * - 반환값 : 16진수 해시
 */
function hash(bytes, algorithm = "sha256") { return createHash(algorithm).update(bytes).digest("hex"); }

/** Git blob 식별자를 계산한다.
 * - 인수 : bytes : 파일 바이트
 * - 반환값 : 원본 tree와 비교할 SHA-1
 */
function blobHash(bytes) { return hash(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]), "sha1"); }

/** 파일이 있으면 읽고, 없는 경우만 null을 반환한다.
 * - 인수 : target : 파일 경로
 * - 반환값 : Buffer 또는 null
 */
async function existing(target) {
  try { return await readFile(target); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

/** 제한 시간 안에 응답 본문까지 읽는다.
 * - 인수 : url : 고정 원본 URL
 * - 반환값 : 응답 바이트
 */
async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000), headers: { "User-Agent": "SPRED-asset-preparation" } });
  assert(response.ok, `${response.status}: ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

/** 기존 파일이 다르면 덮어쓰지 않고 실패한다.
 * - 인수 : target : 출력 경로
 * - 인수 : bytes : 저장할 내용
 * - 반환값 : 없음
 */
async function preserve(target, bytes) {
  const previous = await existing(target);
  if (previous) { assert(previous.equals(Buffer.from(bytes)), `Existing file differs: ${target}`); return; }
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes, { flag: "wx" });
}

/** 완성된 JSON만 보이도록 임시 파일을 교체한다.
 * - 인수 : target : 결과 경로
 * - 인수 : value : 직렬화할 객체
 * - 반환값 : 없음
 */
async function writeJson(target, value) {
  await writeFile(`${target}.tmp`, JSON.stringify(value, null, 2) + "\n");
  await rename(`${target}.tmp`, target);
}

/** FFmpeg를 제한 시간 안에 실행한다.
 * - 인수 : args : FFmpeg 인수
 * - 반환값 : 표준 출력 바이트
 */
function run(args) {
  return execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", ...args], { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
}

/** 원본을 float PCM으로 읽어 감쇠 길이와 고정 gain을 계산한다.
 * - 인수 : target : 원본 WAV 경로
 * - 반환값 : PCM 프레임 수·해시·RMS·peak·보정 gain
 */
function inspect(target) {
  const pcm = run(["-i", target, "-map", "0:a:0", "-f", "f32le", "-acodec", "pcm_f32le", "pipe:1"]);
  assert.equal(pcm.length % 8, 0);
  const frames = pcm.length / 8;
  const firstSamples = Math.min(44100 * 0.4 * 2, pcm.length / 4);
  let square = 0;
  let peak = 0;
  for (let i = 0; i < pcm.length / 4; i++) {
    const value = pcm.readFloatLE(i * 4);
    assert(Number.isFinite(value));
    peak = Math.max(peak, Math.abs(value));
    if (i < firstSamples) square += value * value;
  }
  const rms = Math.sqrt(square / firstSamples);
  assert(rms > 0 && peak > 0);
  return { frames, pcmFloat32Md5: hash(pcm, "md5"), rmsFirst400ms: rms, peak, gain: Math.min(10 ** (-24 / 20) / rms, 10 ** (-6 / 20) / peak) };
}

await mkdir(archive, { recursive: true });
await mkdir(output, { recursive: true });
const treeFile = path.join(archive, "upstream-tree.json");
const treeBytes = await existing(treeFile) ?? await download(`https://api.github.com/repos/sgossner/VSCO-2-CE/git/trees/${commit}?recursive=1`);
const tree = JSON.parse(treeBytes);
assert(!tree.truncated && Array.isArray(tree.tree));
await preserve(treeFile, treeBytes);
const auditionBytes = await existing(path.join(project, "dev/timbre-audition/manifest.json"));
const audition = auditionBytes ? JSON.parse(auditionBytes).instruments[0] : { samples: [], notices: [] };

/** 고정 tree 크기와 blob을 확인한 뒤 원본을 보관한다.
 * - 인수 : sourcePath : 저장소 안의 원본 경로
 * - 반환값 : 검증한 바이트·원본 메타데이터·보관 경로
 */
async function obtain(sourcePath) {
  const entry = tree.tree.find(item => item.path === sourcePath);
  assert(entry?.type === "blob", `Missing source: ${sourcePath}`);
  const target = path.join(archive, sourcePath);
  const auditionEntry = [...audition.samples, ...audition.notices].find(item => item.sourcePath === sourcePath);
  let bytes = await existing(target);
  if (!bytes && auditionEntry) bytes = await existing(path.join(project, "dev/timbre-audition", auditionEntry.local));
  bytes ??= await download(rawBase + sourcePath.split("/").map(encodeURIComponent).join("/"));
  assert.equal(bytes.length, entry.size, sourcePath);
  assert.equal(blobHash(bytes), entry.sha, sourcePath);
  await preserve(target, bytes);
  return { bytes, entry, target };
}

const mappingSource = await obtain("Keys/Upright Piano/MappingChart.txt");
const mapping = new Map([...mappingSource.bytes.toString().matchAll(/^(\d{3})=(\d+)\r?$/gm)].map(match => [match[1], Number(match[2])]));
const encoderVersion = execFileSync(ffmpeg, ["-version"], { encoding: "utf8" }).split(/\r?\n/)[0];
const manifestFile = path.join(output, "manifest.json");
const progressFile = path.join(archive, "preparation-progress.json");
const oldBytes = await existing(manifestFile) ?? await existing(progressFile);
const old = oldBytes && JSON.parse(oldBytes);
const manifest = {
  instrumentId: "piano-vsco", version: "v1", repository, commit, license: "CC0-1.0",
  author: "Simon Dalzell / Ivy Audio; Versilian Studios", layer: "dyn2/rr1",
  sampleRate: 44100, channels: 2, encoderVersion, encoderOptions,
  conversion: "WAV to MP3 192 kbps CBR, 44100 Hz stereo; no trimming, EQ or gain processing. Gain applied at playback.",
  samples: [], notices: [],
};
for (const [index, rootMidi] of roots.entries()) {
  const suffix = String(index * 2).padStart(3, "0");
  assert.equal(mapping.get(suffix), rootMidi);
  const sourcePath = `Keys/Upright Piano/Player_dyn2_rr1_${suffix}.wav`;
  const source = await obtain(sourcePath);
  // WAV fmt chunk에서 원본 rate/channel을 확인해 검사 과정의 암묵적 변환을 막는다.
  assert.equal(source.bytes.toString("ascii", 0, 4), "RIFF");
  let fmt = null;
  for (let at = 12; at + 8 <= source.bytes.length;) {
    const size = source.bytes.readUInt32LE(at + 4);
    if (source.bytes.toString("ascii", at, at + 4) === "fmt ") fmt = source.bytes.subarray(at + 8, at + 8 + size);
    at += 8 + size + (size % 2);
  }
  assert(fmt);
  assert.equal(fmt.readUInt16LE(2), 2);
  assert.equal(fmt.readUInt32LE(4), 44100);
  const measured = inspect(source.target);
  const file = `piano-${rootMidi}.mp3`;
  const target = path.join(output, file);
  let mp3 = await existing(target);
  if (mp3) {
    assert.equal(old?.encoderVersion, encoderVersion, "Encoder changed; use a new asset version");
    assert.deepEqual(old?.encoderOptions, encoderOptions);
    const recorded = old.samples.find(sample => sample.rootMidi === rootMidi);
    assert.equal(recorded?.sha256, hash(mp3), `Unrecorded/modified output: ${file}`);
  } else {
    // stdout로 인코딩하면 seek 가능한 Xing 정보가 빠질 수 있어 개발 폴더의 실제 파일을 사용한다.
    const encoded = path.join(archive, file);
    try { await access(encoded); throw new Error(`Unrecorded conversion exists: ${encoded}`); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    run(["-n", "-i", source.target, ...encoderOptions, encoded]);
    mp3 = await readFile(encoded);
    await preserve(target, mp3);
  }
  const decoded = inspect(target);
  assert.equal(decoded.frames, measured.frames, `Decoded duration changed: ${file}`);
  manifest.samples.push({ id: `piano-${rootMidi}`, rootMidi, file, bytes: mp3.length, sha256: hash(mp3),
    sourcePath, sourceBlob: source.entry.sha, sourceBytes: source.bytes.length,
    ...measured, durationSeconds: measured.frames / 44100, decodedPcmBytes: measured.frames * 8 });
  // 중간 실패 후에도 이미 검증한 MP3의 출처를 보존하여 재실행할 수 있게 한다.
  await writeJson(progressFile, manifest);
  console.log(`Verified ${file}: ${mp3.length} bytes, ${measured.frames} frames`);
}
for (const [sourcePath, file] of [["LICENSE", "vsco-LICENSE.txt"], ["Readme.txt", "vsco-Readme.txt"], ["Keys/Upright Piano/Info.txt", "vsco-Info.txt"], ["Keys/Upright Piano/MappingChart.txt", "vsco-MappingChart.txt"]]) {
  const source = await obtain(sourcePath);
  await preserve(path.join(project, "public/licenses/vsco-upright", file), source.bytes);
  manifest.notices.push({ file, sourcePath, sourceBlob: source.entry.sha, sha256: hash(source.bytes) });
}
manifest.totals = { mp3Bytes: manifest.samples.reduce((sum, item) => sum + item.bytes, 0),
  originalBytes: manifest.samples.reduce((sum, item) => sum + item.sourceBytes, 0),
  decodedPcmBytes: manifest.samples.reduce((sum, item) => sum + item.decodedPcmBytes, 0) };
assert.equal(manifest.totals.originalBytes, 90344504);
await writeJson(manifestFile, manifest);
console.log(JSON.stringify(manifest.totals));
