/** 고정 버전의 청취용 샘플을 내려받고 서버 없이 열 수 있는 HTML을 만든다. */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));

/** Git blob 해시로 원본 파일과 같은 바이트인지 확인한다.
 * - 인수 : bytes : 검사할 파일
 * - 반환값 : Git SHA-1 blob 식별자
 */
function blobHash(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** 검증된 로컬 파일을 재사용하거나 고정 URL에서 받아 저장한다.
 * - 인수 : entry : 원본 URL, 크기, blob 해시와 로컬 경로
 * - 반환값 : 검증된 파일 바이트
 */
async function obtain(entry) {
  const target = path.join(root, entry.local);
  let bytes;
  try { bytes = await readFile(target); } catch { /* 최초 다운로드 */ }
  if (!bytes || blobHash(bytes) !== entry.blob) {
    const response = await fetch(entry.url);
    if (!response.ok) throw new Error(`${response.status}: ${entry.url}`);
    bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== entry.bytes || blobHash(bytes) !== entry.blob) {
      throw new Error(`원본 해시 불일치: ${entry.local}`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
  console.log(`Verified ${entry.local} (${bytes.length} bytes)`);
  return bytes;
}

const embedded = {};
for (const instrument of manifest.instruments) {
  // 원본 출처를 검증하고, 지정된 수동 변환본은 해시가 일치할 때만 포함한다.
  for (const entry of instrument.samples) {
    const original = await obtain(entry);
    const playback = entry.playback ?? entry;
    let bytes = original;
    if (entry.playback) {
      try { bytes = await readFile(path.join(root, playback.local)); }
      catch { throw new Error(`수동 변환한 FLAC이 필요합니다: ${entry.local} → ${playback.local}`); }
      if (bytes.length !== playback.bytes || createHash('sha256').update(bytes).digest('hex') !== playback.sha256) {
        throw new Error(`변환본이 검증 당시와 다릅니다. 원본 PCM 일치 확인 후 manifest를 갱신하세요: ${playback.local}`);
      }
      console.log(`Verified converted ${playback.local} (${bytes.length} bytes)`);
    }
    embedded[playback.local] = bytes.toString('base64');
  }
  for (const entry of instrument.notices) {
    entry.text = (await obtain(entry)).toString('utf8');
  }
}
let html = await readFile(path.join(root, 'index.html'), 'utf8');
const css = await readFile(path.join(root, 'audition.css'), 'utf8');
const js = await readFile(path.join(root, 'audition.js'), 'utf8');
const data = JSON.stringify({ manifest, embedded }).replaceAll('<', '\\u003c');
html = html.replace('<link rel="stylesheet" href="audition.css">', `<style>${css}</style>`);
html = html.replace('<script src="audition.js" defer></script>',
  `<script>window.__AUDITION_DATA__=${data};</script><script>${js}</script>`);
await writeFile(path.join(root, 'portable.html'), html);
console.log('Ready: dev/timbre-audition/portable.html (offline, no server needed)');
