/** 세션의 경쟁/취소/승인/소유권과 실제 Worker 계산 엔진을 함께 검증한다. */
import assert from "node:assert/strict";
import { createMidiImportSession, type MidiWorkerPort } from "../src/import/midi/session";
import { createMidiWorkerEngine } from "../src/import/midi/worker_engine";
import type { MidiWorkerRequest, MidiWorkerResponse } from "../src/import/midi/worker_protocol";
import type { MidiScoreOptions } from "../src/import/midi/scorefile";
import { smf, trackBytes } from "./midi-import-fixtures/decode_cases";

/**
 * 길이 조절 가능한 단음 MIDI를 만든다.
 * - 인수 : ticks : 종료 tick, PPQ 120
 * - 반환값 : 재선택 가능한 Blob
 */
function source(ticks = 120): Blob {
  return new Blob([smf([trackBytes([[0, [0x90, 60, 100]], [ticks, [0x80, 60, 0]], [ticks, [0xff, 0x2f, 0]]])], 0, 120) as Uint8Array<ArrayBuffer>]);
}

/**
 * 비동기 구조화 복제와 transfer를 재현하는 Worker 대역을 만든다.
 * - 인수 : 없음
 * - 반환값 : 세션, 요청 기록, 보류/종료/오류 주입 가능한 Worker들
 */
function harness() {
  const ports: (MidiWorkerPort & { stopped: boolean; release: (() => void)[] })[] = [];
  const requests: MidiWorkerRequest[] = [];
  let hold: MidiWorkerRequest["type"] | null = null;
  const session = createMidiImportSession(() => {
    const handle = createMidiWorkerEngine();
    const port: MidiWorkerPort & { stopped: boolean; release: (() => void)[] } = {
      onmessage: null, onerror: null, onmessageerror: null, stopped: false, release: [],
      terminate() { this.stopped = true; },
      postMessage(message: MidiWorkerRequest) {
        requests.push(message);
        const copied = structuredClone(message, { transfer: message.type === "load" ? [message.bytes] : [] });
        if (message.type === "load") assert.equal(message.bytes.byteLength, 0);
        const listener = this.onmessage;
        // 종료 후에도 캡처한 listener를 호출하여 이미 큐에 들어온 늦은 메시지를 주입한다.
        const deliver = () => listener?.call(this as unknown as Worker, { data: structuredClone(handle(copied)) } as MessageEvent<MidiWorkerResponse>);
        if (message.type === hold) this.release.push(deliver);
        else queueMicrotask(deliver);
      },
    };
    ports.push(port);
    return port;
  });
  return { session, ports, requests, hold: (type: typeof hold) => { hold = type; } };
}

/**
 * 선택 목록의 첫 그룹을 basic에 배정한다.
 * - 인수 : h : 해독 완료 harness
 * - 반환값 : 기본 전 음역 설정
 */
function options(h: ReturnType<typeof harness>): MidiScoreOptions {
  return { layout: { mode: "full" }, assignments: [{ trackId: "basic", groupId: h.session.getState().source!.groups[0].id }] };
}

const h = harness();
assert.equal(await h.session.load(source()), true);
assert.equal("notes" in h.session.getState().source!.groups[0], false);
const opts = options(h);
assert.equal(await h.session.convert(opts), true);
const firstId = h.session.getState().summary!.candidateId;
assert.equal(h.session.getState().phase, "ready");
assert.equal(h.session.takeCandidate(firstId + 1), null);
h.session.invalidate();
assert.equal(h.session.takeCandidate(firstId), null);
assert.equal(await h.session.convert(opts), true);
assert.equal(h.requests.filter(r => r.type === "load").length, 1, "idle setting change reuses normalization");
const candidate = h.session.takeCandidate(h.session.getState().summary!.candidateId)!;
assert(candidate);
assert.equal(h.session.getState().phase, "closed");
assert.equal(h.session.takeCandidate(firstId), null);
assert(h.ports.every(p => p.stopped));
assert.equal(await h.session.load(source()), false);

const warning = harness();
assert(await warning.session.load(source(6000000)));
assert(await warning.session.convert(options(warning)));
let summary = warning.session.getState().summary!;
assert.deepEqual(summary.confirmations, { duration: true, columns: true, bytes: true, excludedPitches: false });
assert.equal(warning.requests.some(r => r.type === "build"), false, "no cells before combined approval");
assert.equal(warning.session.takeCandidate(summary.candidateId), null);
summary.confirmations.bytes = false;
assert.equal(warning.session.getState().summary!.confirmations.bytes, true);
assert.equal(await warning.session.confirm(summary.candidateId, false), false);
assert.equal(warning.session.getState().summary, null);
assert(await warning.session.convert(options(warning)));
assert.equal(await warning.session.confirm(summary.candidateId, true), false, "old confirmation ignored");
warning.session.close();

const cancel = harness();
assert(await cancel.session.load(source(600000)));
assert(await cancel.session.convert(options(cancel)));
summary = cancel.session.getState().summary!;
cancel.hold("build");
const building = cancel.session.confirm(summary.candidateId, true);
assert.equal(cancel.session.getState().phase, "building");
const oldPort = cancel.ports[0];
cancel.session.cancel();
assert(oldPort.stopped);
assert.equal(await building, false);
oldPort.release.forEach(f => f());
assert.equal(cancel.session.getState().summary, null);
cancel.hold(null);
assert(await cancel.session.convert(options(cancel)));
assert.equal(cancel.requests.filter(r => r.type === "load").length, 2, "termination rereads original Blob");
summary = cancel.session.getState().summary!;
assert(await cancel.session.confirm(summary.candidateId, true));
assert.equal(cancel.requests.filter(r => r.type === "build").length, 2);
assert(cancel.session.takeCandidate(summary.candidateId));

const replace = harness();
replace.hold("load");
const loading = replace.session.load(source());
await new Promise(resolve => setTimeout(resolve, 0));
const replacedPort = replace.ports[0];
replace.hold(null);
assert(await replace.session.load(source(240)));
assert.equal(await loading, false);
replacedPort.release.forEach(f => f());
assert.equal(replace.session.getState().source!.durationSeconds, 1);
assert(await replace.session.load(source(240)), "same file selection is allowed");
assert.equal(await replace.session.load(new Blob(["bad midi"])), false);
assert.equal(replace.session.getState().source, null);
assert(await replace.session.load(source()));
assert.equal(await replace.session.convert({ layout: { mode: "full" }, assignments: [] }), false);
assert.equal(replace.session.getState().summary, null);
assert(await replace.session.convert(options(replace)));
const documentCandidateId = replace.session.getState().summary!.candidateId;
replace.session.invalidate(); // 현재 문서의 세대 변경도 같은 무효화 경계를 사용한다.
assert.equal(replace.session.takeCandidate(documentCandidateId), null);
replace.session.close();

// prepare 실행 중 설정 변경은 Worker를 종료하며 이전 계산/승인은 재사용하지 않는다.
const changing = harness();
assert(await changing.session.load(source()));
const before = options(changing);
changing.hold("prepare");
const converting = changing.session.convert(before);
await new Promise(resolve => setTimeout(resolve, 0));
const interrupted = changing.ports[0];
changing.session.invalidate();
assert.equal(await converting, false);
interrupted.release.forEach(f => f());
assert.equal(changing.session.getState().summary, null);
changing.hold(null);
assert(await changing.session.convert({ ...before, stepsPerBeat: 6 }));
assert.equal(changing.session.getState().summary!.columnCount, 6);
changing.session.close();

// Worker 시작/실행/메시지 복원 실패는 미처리 reject 없이 재시도할 수 있다.
const unavailable = createMidiImportSession(() => { throw new Error("worker unavailable"); });
assert.equal(await unavailable.load(source()), false);
assert.equal(unavailable.getState().phase, "error");
unavailable.close();
for (const event of ["onerror", "onmessageerror"] as const) {
  const crash = harness();
  crash.hold("load");
  const request = crash.session.load(source());
  await new Promise(resolve => setTimeout(resolve, 0));
  (crash.ports[0][event] as () => void)();
  assert.equal(await request, false);
  assert.equal(crash.session.getState().phase, "error");
  crash.hold(null);
  assert(await crash.session.load(source()));
  crash.session.close();
}

// Blob 읽기가 늦게 완료되어도 닫힌 세션에서는 Worker를 시작하지 않는다.
const delayed = harness();
let finishRead!: (bytes: ArrayBuffer) => void;
const blob = source();
blob.arrayBuffer = () => new Promise(resolve => { finishRead = resolve; });
const read = delayed.session.load(blob);
delayed.session.close();
finishRead(new ArrayBuffer(0));
assert.equal(await read, false);
assert.equal(delayed.ports.length, 0);

console.log("MIDI session: transfer, cache, confirmation, cancellation, stale results, retry, failures and one-shot ownership passed. App commit/UI are exercised by test:midi-ui.");
