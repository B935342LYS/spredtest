/** 고정 피아노 목록·레이아웃 준비 집합과 세션 공유 fetch/decode 캐시를 관리한다. */
import manifest from "../../public/audio/vsco-upright/v1/manifest.json";
import type { RowDefinition } from "../core/score/types";

/** 검증된 배포 manifest에서 발음과 준비에 필요한 샘플 메타데이터. */
export type PianoSample = Readonly<{
  id: string;
  rootMidi: number;
  file: string;
  bytes: number;
  frames: number;
  durationSeconds: number;
  gain: number;
}>;

/** 레이아웃의 음정 키와 재생/미리듣기가 공유할 준비 집합. */
export type LayoutSampleSet = Readonly<{
  pitchKey: string;
  samples: readonly PianoSample[];
  downloadBytes: number;
}>;

export const PIANO_ASSET_VERSION = manifest.version;
export const PIANO_SAMPLE_RATE = manifest.sampleRate;
export const SAMPLE_PREPARATION_TIMEOUT_MS = 60_000;
export const PIANO_SAMPLES: readonly PianoSample[] = Object.freeze(
  manifest.samples.map(({ id, rootMidi, file, bytes, frames, durationSeconds, gain }) =>
    Object.freeze({ id, rootMidi, file, bytes, frames, durationSeconds, gain })),
);

/** 주어진 후보 집합에서만 nearest root를 고른다. 같은 거리면 낮은 root를 사용한다.
 * - 인수 : midi : cent를 합산한 유한 MIDI 음정
 * - 인수 : candidates : 현재 레이아웃의 전체 준비 후보 (다운로드 완료 목록이 아님)
 * - 반환값 : 가장 가까운 샘플. 빈 집합이면 null
 */
export function selectNearestSample(midi: number, candidates: readonly PianoSample[]): PianoSample | null {
  if (!Number.isFinite(midi)) throw new Error("Sample pitch must be finite.");
  let selected: PianoSample | null = null;
  for (const candidate of candidates) {
    if (selected === null || Math.abs(candidate.rootMidi - midi) < Math.abs(selected.rootMidi - midi)
      || (Math.abs(candidate.rootMidi - midi) === Math.abs(selected.rootMidi - midi) && candidate.rootMidi < selected.rootMidi)) {
      selected = candidate;
    }
  }
  return selected;
}

/** 모든 string의 note 행만 읽어 동일한 음정 구성의 준비 집합을 만든다.
 * - 인수 : rows : 현재 레이아웃 전체 행 (가시성/이벤트/트랙과 무관)
 * - 반환값 : 정렬된 음정 키·중복 없는 샘플 목록·압축 파일 바이트 합계
 */
export function prepareLayoutSampleSet(rows: readonly RowDefinition[]): LayoutSampleSet {
  const pitches = [...new Set(rows.filter(row => row.type === "note").map(row => row.midi))].sort((a, b) => a - b);
  const selected = new Set<PianoSample>();
  // 레이아웃 준비는 전체 catalog를 사용하고 실제 발음은 반환된 부분집합만 사용한다.
  for (const midi of pitches) {
    const sample = selectNearestSample(midi, PIANO_SAMPLES);
    if (sample !== null) selected.add(sample);
  }
  const samples = Object.freeze([...selected].sort((a, b) => a.rootMidi - b.rootMidi));
  return Object.freeze({ pitchKey: pitches.join(","), samples,
    downloadBytes: samples.reduce((sum, sample) => sum + sample.bytes, 0) });
}

/** 준비/runtime 소유권. 재생과 preview가 모두 끝난 뒤 release하며 매 voice마다 만들지 않는다. */
export type SampleLease = {
  getBuffer(sample: PianoSample): AudioBuffer | undefined;
  release(): void;
};

/** 기존 busy message에 표시할 준비 진행량. 별도 앱 상태 머신은 아니다. */
export type SamplePreparationProgress = Readonly<{ ready: number; total: number; downloadBytes: number }>;

/** 앱 세션이 소유할 공유 bank. 준비 성공 시 받은 lease가 버퍼를 보호한다. */
export type SampleBank = {
  prepare(samples: readonly PianoSample[], onProgress?: (progress: SamplePreparationProgress) => void): Promise<SampleLease>;
  hasAll(samples: readonly PianoSample[]): boolean;
  getStats(): { buffers: number; pending: number; usedBytes: number; unusedBytes: number };
  dispose(): void;
};

/** 기본값은 제품 정책이며 네트워크/decoder/시간 주입은 결정적 개발 검사를 위한 경계다. */
export type SampleBankOptions = {
  baseUrl?: string;
  fetch?: typeof fetch;
  decode?: (bytes: ArrayBuffer) => Promise<AudioBuffer>;
  timeoutMs?: number;
  unusedCacheBytes?: number;
  now?: () => number;
};

type SampleEntry = {
  sample: PianoSample;
  users: number;
  touched: number;
  controller: AbortController;
  decoding: boolean;
  buffer?: AudioBuffer;
  pending?: Promise<AudioBuffer>;
};

/** 제한 시간 오류를 만든다.
 * - 인수 : 없음
 * - 반환값 : 호출자가 오류 메시지로 구분할 TimeoutError
 */
function timeoutError(): Error {
  const error = new Error("Instrument sample preparation timed out.");
  error.name = "TimeoutError";
  return error;
}

/** 실제 작업 종료까지 동시성 슬롯을 유지하고 대기 중 취소는 즉시 제거한다.
 * - 인수 : limit : 동시 실행 상한
 * - 반환값 : 슬롯을 얻어 release 함수를 반환하는 비동기 함수
 */
function createSlots(limit: number): (signal: AbortSignal) => Promise<() => void> {
  let running = 0;
  const queue: Array<() => void> = [];
  return (signal) => new Promise((resolve, reject) => {
    /** 대기 요청을 제거한다. 인수 없음. 반환값 없음. */
    function cancel(): void {
      const index = queue.indexOf(start);
      if (index >= 0) queue.splice(index, 1);
      reject(new Error("Sample request cancelled."));
    }
    /** 슬롯을 예약한다. 인수 없음. 반환값 없음. */
    function start(): void {
      signal.removeEventListener("abort", cancel);
      running += 1;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        running -= 1;
        if (running < limit) queue.shift()?.();
      });
    }
    if (signal.aborted) { cancel(); return; }
    if (running < limit) start();
    else { queue.push(start); signal.addEventListener("abort", cancel, { once: true }); }
  });
}

/** 하나의 세션에서 MP3 요청과 44.1 kHz AudioBuffer를 공유한다.
 * - 인수 : options : URL·의존성·검사용 제한값. 기본 준비 제한 60초, 미사용 캐시 32 MiB
 * - 반환값 : UI/busy와 독립적인 SampleBank
 */
export function createSampleBank(options: SampleBankOptions = {}): SampleBank {
  const timeoutMs = options.timeoutMs ?? SAMPLE_PREPARATION_TIMEOUT_MS;
  const cacheLimit = options.unusedCacheBytes ?? 32 * 1024 * 1024;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(cacheLimit) || cacheLimit < 0) {
    throw new Error("Invalid sample bank limits.");
  }
  const now = options.now ?? (() => performance.now());
  const fetchFile = options.fetch ?? globalThis.fetch.bind(globalThis);
  const baseUrl = options.baseUrl ?? new URL(`audio/vsco-upright/${PIANO_ASSET_VERSION}/`, document.baseURI).href;
  const entries = new Map<string, SampleEntry>();
  const catalog = new Map(PIANO_SAMPLES.map(sample => [sample.id, sample]));
  const fetchSlot = createSlots(3);
  const decodeSlot = createSlots(1);
  const operations = new Set<() => void>();
  let decoder: OfflineAudioContext | null = null;
  let disposed = false;
  let clock = 0;

  /** bank 안에서 자산 version/rate를 포함하는 캐시 키를 만든다.
   * - 인수 : sample : 고정 catalog 샘플
   * - 반환값 : 버전별 공유 키
   */
  function key(sample: PianoSample): string {
    return `piano-vsco:${PIANO_ASSET_VERSION}:${PIANO_SAMPLE_RATE}:${sample.id}`;
  }

  /** 미사용 buffer만 오래된 순으로 회수한다. 인수 없음. 반환값 없음. */
  function trim(): void {
    const unused = [...entries.values()].filter(entry => entry.users === 0 && entry.buffer)
      .sort((a, b) => a.touched - b.touched);
    let size = unused.reduce((sum, entry) => sum + bufferBytes(entry.buffer!), 0);
    for (const entry of unused) {
      if (size <= cacheLimit) break;
      size -= bufferBytes(entry.buffer!);
      entries.delete(key(entry.sample));
      entry.buffer = undefined;
    }
  }

  /** 사용 권한을 해제하고 취소 가능한 미사용 요청을 중단한다.
   * - 인수 : owned : 준비/runtime이 보호한 entry 목록
   * - 반환값 : 없음
   */
  function release(owned: readonly SampleEntry[]): void {
    for (const entry of owned) {
      entry.users -= 1;
      entry.touched = ++clock;
      // 실제 decode는 취소할 수 없다. 재시도도 같은 pending을 기다려 중복 decode를 막는다.
      if (entry.users === 0 && !entry.buffer && !entry.decoding) entry.controller.abort();
    }
    trim();
  }

  /** 제한 슬롯에서 fetch 본문과 decode를 순서대로 처리한다.
   * - 인수 : entry : 공유 요청 및 참조 수
   * - 반환값 : 검증된 AudioBuffer
   */
  async function load(entry: SampleEntry): Promise<AudioBuffer> {
    const signal = entry.controller.signal;
    let bytes: ArrayBuffer;
    const releaseFetch = await fetchSlot(signal);
    try {
      signal.throwIfAborted();
      const response = await fetchFile(new URL(entry.sample.file, baseUrl), { signal });
      if (!response.ok) throw new Error(`Sample HTTP ${response.status}: ${entry.sample.id}`);
      bytes = await response.arrayBuffer();
      if (bytes.byteLength !== entry.sample.bytes) throw new Error(`Sample size mismatch: ${entry.sample.id}`);
      signal.throwIfAborted();
    } finally { releaseFetch(); }
    const releaseDecode = await decodeSlot(signal);
    try {
      signal.throwIfAborted();
      entry.decoding = true;
      if (disposed) throw new Error("Sample bank disposed.");
      // OfflineAudioContext는 재생 권한/오디오 출력 없이 고정 rate로만 decode한다.
      if (!options.decode) decoder ??= new OfflineAudioContext(2, 1, PIANO_SAMPLE_RATE);
      const buffer = await (options.decode ? options.decode(bytes) : decoder!.decodeAudioData(bytes));
      if (disposed || entry.users === 0) throw new Error("Sample result no longer needed.");
      if (buffer.sampleRate !== PIANO_SAMPLE_RATE || buffer.numberOfChannels !== 2 || buffer.length !== entry.sample.frames) {
        throw new Error(`Sample decode format mismatch: ${entry.sample.id}`);
      }
      entry.buffer = buffer;
      return buffer;
    } finally {
      entry.decoding = false;
      releaseDecode();
    }
  }

  return {
    /** 필요 집합의 소유권을 확보하고 전체 준비를 기다린다.
     * - 인수 : samples : 레이아웃 전체 준비 후보
     * - 인수 : onProgress : 기존 busy 메시지 갱신 콜백
     * - 반환값 : 성공한 버퍼를 보호하는 lease
     */
    async prepare(samples, onProgress) {
      if (disposed) throw new Error("Sample bank disposed.");
      const started = now();
      // 호출자가 준 URL/메타데이터 대신 이 version의 고정 catalog만 사용한다.
      const selected = [...new Set(samples.map(sample => sample.id))].map(id => {
        const sample = catalog.get(id);
        if (!sample) throw new Error(`Unknown sample: ${id}`);
        return sample;
      });
      const owned = selected.map(sample => {
        const cacheKey = key(sample);
        let entry = entries.get(cacheKey);
        if (!entry || entry.controller.signal.aborted) {
          entry = { sample, users: 0, touched: ++clock, controller: new AbortController(), decoding: false };
          entries.set(cacheKey, entry);
        }
        entry.users += 1;
        entry.touched = ++clock;
        return entry;
      });
      let active = true;
      let success = false;
      let ready = owned.filter(entry => entry.buffer).length;
      const downloadBytes = owned.filter(entry => !entry.buffer).reduce((sum, entry) => sum + entry.sample.bytes, 0);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let stop!: () => void;
      const interruption = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeoutError()), timeoutMs);
        stop = () => reject(new Error("Sample bank disposed."));
        operations.add(stop);
      });
      /** 기한과 수명을 확인하고 진행량을 알린다. 인수 없음. 반환값 없음. */
      function progress(): void {
        if (!active || disposed) return;
        if (now() - started >= timeoutMs) throw timeoutError();
        onProgress?.({ ready, total: owned.length, downloadBytes });
      }
      try {
        progress();
        const pending = owned.map(entry => {
          if (entry.buffer) return Promise.resolve(entry.buffer);
          if (!entry.pending) {
            entry.pending = load(entry).finally(() => {
              entry.pending = undefined;
              // 실패한 이전 요청이 같은 키의 새 요청을 지우지 않도록 참조를 확인한다.
              if (!entry.buffer && entries.get(key(entry.sample)) === entry) entries.delete(key(entry.sample));
            });
          }
          return entry.pending.then(buffer => { ready += 1; progress(); return buffer; });
        });
        await Promise.race([Promise.all(pending), interruption]);
        if (disposed) throw new Error("Sample bank disposed.");
        if (now() - started >= timeoutMs) throw timeoutError();
        success = true;
        let released = false;
        return {
          /** 보호 중인 버퍼를 조회한다. 인수 : sample : 샘플. 반환값 : 버퍼 또는 undefined. */
          getBuffer(sample) { return released || disposed ? undefined : owned.find(entry => entry.sample.id === sample.id)?.buffer; },
          /** runtime 소유권을 한 번만 해제한다. 인수 없음. 반환값 없음. */
          release() { if (!released) { released = true; release(owned); owned.length = 0; } },
        };
      } finally {
        active = false;
        clearTimeout(timer);
        operations.delete(stop);
        if (!success) release(owned);
      }
    },
    /** 필요 집합 준비 여부를 캐시에서 판단한다. 인수 : samples : 후보 목록. 반환값 : 전체 존재 여부. */
    hasAll(samples) { return !disposed && samples.every(sample => entries.get(key(sample))?.buffer !== undefined); },
    /** PCM 합계와 진행 중 파일 수를 반환한다. 인수 없음. 반환값 : 계측값. */
    getStats() {
      let buffers = 0, pending = 0, usedBytes = 0, unusedBytes = 0;
      for (const entry of entries.values()) {
        if (entry.pending) pending += 1;
        if (!entry.buffer) continue;
        buffers += 1;
        if (entry.users) usedBytes += bufferBytes(entry.buffer);
        else unusedBytes += bufferBytes(entry.buffer);
      }
      return { buffers, pending, usedBytes, unusedBytes };
    },
    /** 앱 세션의 대기자와 요청·캐시를 정리한다. 인수 없음. 반환값 없음. */
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const stop of operations) stop();
      operations.clear();
      for (const entry of entries.values()) { entry.controller.abort(); entry.buffer = undefined; }
      entries.clear();
      decoder = null;
    },
  };
}

/** AudioBuffer의 PCM 바이트 수를 계산한다.
 * - 인수 : buffer : decoded float32 PCM
 * - 반환값 : 채널 전체 메모리 바이트
 */
function bufferBytes(buffer: AudioBuffer): number {
  return buffer.length * buffer.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
}
