/** 공유 요청·동시성·시간 초과·소유권·LRU를 네트워크와 오디오 출력 없이 검사한다. */
import assert from "node:assert/strict";
import { createSampleBank, PIANO_SAMPLES, SAMPLE_PREPARATION_TIMEOUT_MS, type PianoSample } from "../src/audio/sample_bank";

/** 외부에서 완료시킬 비동기 작업을 만든다.
 * - 인수 : 없음
 * - 반환값 : promise와 resolve/reject
 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** 비동기 작업의 microtask를 처리한다. 인수 없음. 반환값 : 다음 turn Promise */
function flush(): Promise<void> { return new Promise(resolve => setImmediate(resolve)); }

/** 가짜 압축 파일을 만든다.
 * - 인수 : sample : 바이트 수와 root 정보
 * - 반환값 : fetch Response
 */
function response(sample: PianoSample): Response {
  const bytes = new Uint8Array(sample.bytes);
  bytes[0] = sample.rootMidi;
  return new Response(bytes);
}

/** PCM 할당 없이 형식 검사용 AudioBuffer를 만든다.
 * - 인수 : sample : 원본 길이
 * - 반환값 : bank가 사용하는 metadata만 가진 테스트 buffer
 */
function buffer(sample: PianoSample): AudioBuffer {
  return { length: sample.frames, sampleRate: 44100, numberOfChannels: 2 } as AudioBuffer;
}

const baseUrl = "https://example.test/project/audio/vsco-upright/v1/";
const a = PIANO_SAMPLES[0], b = PIANO_SAMPLES[1];
const successfulFetch: typeof fetch = async input => {
  const sample = PIANO_SAMPLES.find(item => String(input).endsWith(item.file));
  assert(sample, String(input));
  return response(sample);
};
const successfulDecode = async (bytes: ArrayBuffer) => buffer(PIANO_SAMPLES.find(item => item.rootMidi === new Uint8Array(bytes)[0])!);
assert.equal(SAMPLE_PREPARATION_TIMEOUT_MS, 60_000);

// 동시 요청은 같은 fetch/decode와 buffer를 공유한다.
{
  let fetched = 0, decoded = 0;
  const bank = createSampleBank({ baseUrl,
    fetch: async (...args) => { fetched++; return successfulFetch(...args); },
    decode: async bytes => { decoded++; return successfulDecode(bytes); } });
  assert.equal(fetched, 0);
  const [first, second] = await Promise.all([bank.prepare([a, a]), bank.prepare([a])]);
  assert.equal(fetched, 1); assert.equal(decoded, 1);
  assert.equal(first.getBuffer(a), second.getBuffer(a));
  first.release(); first.release();
  assert(second.getBuffer(a)); assert.equal(first.getBuffer(a), undefined);
  assert.equal(bank.getStats().usedBytes, a.frames * 8);
  second.release();
  assert.equal(bank.getStats().unusedBytes, a.frames * 8);
  const cached = await bank.prepare([a]); cached.release();
  assert.equal(fetched, 1); assert.equal(decoded, 1);
  bank.dispose(); assert.equal(bank.hasAll([a]), false);
  await assert.rejects(bank.prepare([a]), /disposed/);
}

// fetch 본문 읽기까지 3개, 실제 decode는 1개만 진행한다.
{
  const downloads: Array<ReturnType<typeof deferred<Response>>> = [];
  const decoding: Array<ReturnType<typeof deferred<AudioBuffer>>> = [];
  const samples: PianoSample[] = [];
  const bank = createSampleBank({ baseUrl,
    fetch: async input => { const wait = deferred<Response>(); downloads.push(wait);
      samples.push(PIANO_SAMPLES.find(item => String(input).endsWith(item.file))!); return wait.promise; },
    decode: async () => { const wait = deferred<AudioBuffer>(); decoding.push(wait); return wait.promise; } });
  const prepared = bank.prepare(PIANO_SAMPLES.slice(0, 6));
  await flush(); assert.equal(downloads.length, 3);
  for (let i = 0; i < 6; i++) { downloads[i].resolve(response(samples[i])); await flush(); }
  assert.equal(decoding.length, 1);
  for (let i = 0; i < 6; i++) { decoding[i].resolve(buffer(samples[i])); await flush(); }
  const lease = await prepared; lease.release(); bank.dispose();
}

// 사용 중 buffer는 작은 LRU 상한에서도 보호하고 해제 후에만 회수한다.
{
  const bank = createSampleBank({ baseUrl, fetch: successfulFetch, decode: successfulDecode, unusedCacheBytes: b.frames * 8 });
  const first = await bank.prepare([a]); const second = await bank.prepare([b]);
  assert.equal(bank.getStats().buffers, 2);
  first.release(); second.release();
  assert.equal(bank.hasAll([a]), false); assert(bank.hasAll([b]));
  const third = await bank.prepare([a]); assert(third.getBuffer(a));
  assert(bank.hasAll([b])); // 사용 중인 a는 미사용 캐시 예산에 포함하지 않는다.
  third.release(); bank.dispose();
}

// HTTP/decode/형식 오류에서 실패 Promise를 제거하고 재시도한다.
for (const failure of ["http", "body", "decode", "format"]) {
  let attempt = 0;
  const bank = createSampleBank({ baseUrl,
    fetch: async input => { attempt++;
      if (attempt === 1 && failure === "http") return new Response("", { status: 503 });
      if (attempt === 1 && failure === "body") return new Response(new Uint8Array(1));
      return successfulFetch(input); },
    decode: async bytes => {
      if (attempt === 1 && failure === "decode") throw new Error("decode failure");
      if (attempt === 1 && failure === "format") return { ...buffer(a), sampleRate: 48000 } as AudioBuffer;
      return successfulDecode(bytes);
    } });
  await assert.rejects(bank.prepare([a]));
  assert.equal(bank.getStats().pending, 0);
  const lease = await bank.prepare([a]); assert(lease.getBuffer(a)); lease.release(); bank.dispose();
}

// fetch/본문 정지에도 timeout을 적용하고 늦은 결과는 진행 알림을 갱신하지 않는다.
for (const phase of ["fetch", "body"]) {
  const wait = deferred<Response>(); const body = deferred<ArrayBuffer>();
  let signal: AbortSignal | undefined;
  let progress = 0;
  const bank = createSampleBank({ baseUrl, timeoutMs: 15,
    fetch: async (_, init) => { signal = init?.signal ?? undefined;
      return phase === "fetch" ? wait.promise : { ok: true, arrayBuffer: () => body.promise } as Response; },
    decode: successfulDecode });
  await assert.rejects(bank.prepare([a], () => { progress++; }), { name: "TimeoutError" });
  assert(signal?.aborted);
  const before = progress;
  if (phase === "fetch") wait.resolve(response(a)); else body.resolve(await response(a).arrayBuffer());
  await flush(); assert.equal(progress, before); assert.equal(bank.getStats().buffers, 0);
  bank.dispose();
}

// 취소 불가능한 decode를 재시도가 공유하며 중복 decode를 시작하지 않는다.
{
  const wait = deferred<AudioBuffer>(); let decoded = 0, fetched = 0;
  const bank = createSampleBank({ baseUrl, timeoutMs: 25,
    fetch: async (...args) => { fetched++; return successfulFetch(...args); },
    decode: async () => { decoded++; return wait.promise; } });
  await assert.rejects(bank.prepare([a]), { name: "TimeoutError" });
  assert.equal(decoded, 1);
  const retry = bank.prepare([a]);
  wait.resolve(buffer(a));
  const lease = await retry;
  assert.equal(fetched, 1); assert.equal(decoded, 1); assert(lease.getBuffer(a));
  lease.release(); bank.dispose();
}

// 한 준비 작업의 실패가 다른 작업의 공유 decode를 중단하지 않는다.
{
  const wait = deferred<AudioBuffer>();
  const bank = createSampleBank({ baseUrl,
    fetch: async input => String(input).endsWith(b.file) ? new Response("", { status: 500 }) : successfulFetch(input),
    decode: async () => wait.promise });
  const kept = bank.prepare([a]);
  await assert.rejects(bank.prepare([a, b]));
  wait.resolve(buffer(a)); const lease = await kept;
  assert(lease.getBuffer(a)); lease.release(); bank.dispose();
}

// 타이머 실행이 늦어져도 성공 직전 경과 시간 검사로 거부한다.
{
  let clock = 0;
  const bank = createSampleBank({ baseUrl, fetch: successfulFetch, now: () => clock,
    decode: async bytes => { clock = 60_001; return successfulDecode(bytes); } });
  await assert.rejects(bank.prepare([a]), { name: "TimeoutError" }); bank.dispose();
}

// dispose는 기다리는 작업을 즉시 거부하고 늦은 decode가 캐시를 복구하지 못한다.
{
  const wait = deferred<AudioBuffer>();
  const bank = createSampleBank({ baseUrl, fetch: successfulFetch, decode: async () => wait.promise });
  const pending = bank.prepare([a]); const rejected = assert.rejects(pending, /disposed/);
  await flush(); bank.dispose(); await rejected;
  wait.resolve(buffer(a)); await flush();
  assert.deepEqual(bank.getStats(), { buffers: 0, pending: 0, usedBytes: 0, unusedBytes: 0 });
}
// 일부 준비 완료 후 timeout이면 정상 버퍼를 재사용하고 나머지 요청만 취소한다.
{
  const wait = deferred<Response>(); let fetched = 0;
  const bank = createSampleBank({ baseUrl, timeoutMs: 25,
    fetch: async input => { fetched++; return String(input).endsWith(b.file) ? wait.promise : successfulFetch(input); },
    decode: successfulDecode });
  await assert.rejects(bank.prepare([a, b]), { name: "TimeoutError" });
  assert(bank.hasAll([a])); assert.equal(bank.hasAll([b]), false);
  const lease = await bank.prepare([a]); assert.equal(fetched, 2); lease.release();
  wait.resolve(response(b)); await flush(); bank.dispose();
}

// timeout 후 미사용 decode 결과는 버리고, 취소된 decode 대기열은 시작하지 않는다.
{
  const wait = deferred<AudioBuffer>(); let decoded = 0;
  const bank = createSampleBank({ baseUrl, timeoutMs: 25, fetch: successfulFetch,
    decode: async () => { decoded++; return wait.promise; } });
  await assert.rejects(bank.prepare([a, b]), { name: "TimeoutError" });
  wait.resolve(buffer(a)); await flush();
  assert.equal(decoded, 1); assert.equal(bank.getStats().buffers, 0);
  const empty = await bank.prepare([]); empty.release(); bank.dispose();
}
console.log("Sample bank sharing, limits, timeout, retry and ownership verified.");
