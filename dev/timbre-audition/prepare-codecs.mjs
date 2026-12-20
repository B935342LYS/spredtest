/** 무손실 원본에서 압축 비교 자산과 서버 없이 여는 HTML을 준비한다. */
import { readFile, writeFile, access } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const ffmpeg = process.argv[2] || 'ffmpeg';
const encoderVersion = execFileSync(ffmpeg, ['-version'], { encoding: 'utf8' }).split(/\r?\n/)[0];
const original = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8')).instruments[0];
const configurations = [
  { id: 'flac', name: 'FLAC · 무손실 기준', options: [] },
  { id: 'mp3', name: 'MP3 · 192 kbps CBR', options: ['-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '44100'] },
  { id: 'opus', name: 'Opus · 목표 128 kbps VBR', options: ['-c:a', 'libopus', '-b:a', '128k', '-vbr', 'on', '-application', 'audio', '-ar', '48000'] },
];
const manifest = { encoderVersion, reference: 'https://ffmpeg.org/ffmpeg-codecs.html', instruments: [] };
const embedded = {};
let previous;
try { previous = JSON.parse(await readFile(path.join(root, 'codec-manifest.json'), 'utf8')); } catch { /* 최초 준비 */ }

/** 바이트의 SHA-256을 구한다. - 인수 : bytes : 파일 내용 / - 반환값 : 해시 문자열 */
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

for (const config of configurations) {
  const instrument = { ...original, id: config.id, name: config.name,
    ...(config.id === 'flac' ? {} : { gainReference: 'flac' }), samples: [], notices: [] };
  for (const entry of original.samples) {
    const wav = await readFile(path.join(root, entry.local));
    const blob = createHash('sha1').update(`blob ${wav.length}\0`).update(wav).digest('hex');
    if (wav.length !== entry.bytes || blob !== entry.blob) throw new Error(`원본 불일치: ${entry.local}`);
    const local = config.id === 'flac' ? entry.playback.local : `samples/vsco-${entry.note}-${config.id === 'mp3' ? '192' : '128'}.${config.id}`;
    const target = path.join(root, local);
    const options = ['-hide_banner', '-loglevel', 'error', '-n', '-i', entry.local, '-map', '0:a:0', '-map_metadata', '-1', ...config.options, local];
    let exists = false;
    try { await access(target); exists = true; } catch { /* 새 비교 파일 */ }
    // 기존 사용자 파일을 덮어쓰지 않고, 이전 실행에서 기록한 파일만 재사용한다.
    if (!exists && config.id !== 'flac') execFileSync(ffmpeg, options, { cwd: root, stdio: 'pipe' });
    const bytes = await readFile(target);
    if (config.id === 'flac') {
      if (sha256(bytes) !== entry.playback.sha256) throw new Error(`FLAC 불일치: ${local}`);
    } else if (exists) {
      const recorded = previous?.instruments.find(item => item.id === config.id)?.samples.find(item => item.midi === entry.midi)?.playback;
      if (!recorded || recorded.sha256 !== sha256(bytes) || previous.encoderVersion !== encoderVersion || JSON.stringify(recorded.encoderOptions) !== JSON.stringify(options)) {
        throw new Error(`기존 파일의 출처/설정 확인이 필요합니다. 덮어쓰지 않았습니다: ${local}`);
      }
    }
    const playback = config.id === 'flac' ? entry.playback : {
      local, bytes: bytes.length, sha256: sha256(bytes), encoderOptions: options,
      conversion: `${encoderVersion}; WAV → ${config.name}; stereo; no trimming, EQ or gain change`,
    };
    instrument.samples.push({ ...entry, playback });
    embedded[local] = bytes.toString('base64');
  }
  for (const notice of original.notices) instrument.notices.push({ ...notice, text: await readFile(path.join(root, notice.local), 'utf8') });
  manifest.instruments.push(instrument);
}
await writeFile(path.join(root, 'codec-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
let html = await readFile(path.join(root, 'codec.html'), 'utf8');
const css = await readFile(path.join(root, 'audition.css'), 'utf8');
const js = await readFile(path.join(root, 'audition.js'), 'utf8');
html = html.replace('<link rel="stylesheet" href="audition.css">', () => `<style>${css}</style>`);
html = html.replace('<script src="audition.js" defer></script>', () =>
  `<script>window.__AUDITION_DATA__=${JSON.stringify({ manifest, embedded }).replaceAll('<', '\\u003c')};</script><script>${js}</script>`);
await writeFile(path.join(root, 'codec-portable.html'), html);
console.log(JSON.stringify(manifest.instruments.map(item => ({ format: item.id, bytes: item.samples.reduce((sum, sample) => sum + sample.playback.bytes, 0) })), null, 2));
console.log('Ready: codec.html / codec-portable.html');
