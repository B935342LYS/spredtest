/** 실제 Chrome IndexedDB를 격리된 이름으로 사용한다. 제품 DB에 쓰거나 삭제하지 않는다. */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

/** 브라우저 검사를 실행한다. - 인수 : 없음. - 반환값 : 완료 Promise. */
async function main() {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(process.env.TEST_URL || 'http://127.0.0.1:5199/', { waitUntil: 'networkidle' });
    const result = await page.evaluate(async fixture => {
      const { createPracticeRecordDb } = await import('/src/infra/practice_record_db.ts');
      const { createPracticeRecordService } = await import('/src/app/game/records/practice_record_service.ts');
      const { createPracticeRecordCandidate } = await import('/src/app/game/records/practice_record_codec.ts');
      const { planPracticeRecordSave } = await import('/src/app/game/records/practice_record_policy.ts');
      const { serializePracticeChart, hashPracticeChart } = await import('/src/app/game/records/practice_record_identity.ts');
      const { loadRuntimeDocument } = await import('/src/core/score/create_runtime_document.ts');
      const { buildParsedDocument } = await import('/src/core/parse/build_parsed_document.ts');
      const { createPracticeStartConditions, buildPracticeResult } = await import('/src/app/game/result/practice_result_builder.ts');
      const { createEmptyGameScoreSummary } = await import('/src/app/game/game_types.ts');
      const check = (value, message) => { if (!value) throw new Error(message); };
      const equal = (a, b, message) => check(JSON.stringify(a) === JSON.stringify(b), `${message}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
      const delay = () => new Promise(resolve => setTimeout(resolve, 10));
      const until = async predicate => { for (let i = 0; i < 300; i++) { if (await predicate()) return; await delay(); } throw new Error('wait timeout'); };
      const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
      const rejects = async (promise, name) => { try { await promise; } catch (error) { if (name) check(error.name === name, `error ${error.name} expected ${name}`); return; } throw new Error('expected rejection'); };
      const names = [], adapters = [], rawConnections = [];
      const prefix = `spred-test-records-${crypto.randomUUID()}`;
      const makeDb = (suffix, onNotice) => {
        const name = `${prefix}-${suffix}`; if (!names.includes(name)) names.push(name);
        const db = createPracticeRecordDb({ name, onNotice }); adapters.push(db); return db;
      };
      const raw = name => new Promise((resolve, reject) => {
        const request = indexedDB.open(name); request.onerror = () => reject(request.error);
        request.onsuccess = () => { rawConnections.push(request.result); resolve(request.result); };
      });
      const mutate = async (suffix, action) => {
        const connection = await raw(`${prefix}-${suffix}`);
        try { await new Promise((resolve, reject) => {
          const tx = connection.transaction(['records', 'details'], 'readwrite');
          tx.oncomplete = resolve; tx.onabort = () => reject(tx.error);
          action(tx.objectStore('records'), tx.objectStore('details'));
        }); } finally { connection.close(); }
      };
      const loaded = loadRuntimeDocument(fixture); check(loaded.ok, 'fixture');
      const serialized = serializePracticeChart(loaded.document, buildParsedDocument(loaded.document));
      const hash = await hashPracticeChart(serialized);
      const conditions = createPracticeStartConditions({ title: 'Stored title', artist: 'Artist', mode: 'standard',
        activeTrackIds: ['basic'], effectiveTrackDifficulty: { basic: 1, optional: 2, extra: 3 } });
      const result = buildPracticeResult(conditions, { ...createEmptyGameScoreSummary(), missCount: 1 }, { kind: 'missing' });
      const input = { conditions, startSeconds: 0, isRangePractice: false, chartDurationMs: 1000, chartNoteCount: 1 };
      const candidate = (score, completedAtMs = 100) => createPracticeRecordCandidate({
        run: { ...input, runId: crypto.randomUUID() }, result: { ...result, totalScore: score },
        reason: 'targets-complete', completedAtMs, eligibility: { kind: 'eligible' } }, hash);
      const saveInput = (value, limit = 100) => ({ runId: value.summary.runId, chartHash: value.summary.chartHash,
        judgeVersion: value.summary.judgeVersion, summary: value.summary, detail: value.detail,
        canStart: () => true, onStarted: () => {}, decide: snapshot => {
          const plan = planPracticeRecordSave(value, snapshot.duplicate, snapshot.rows, snapshot.count, limit);
          return plan.kind === 'insert' ? { kind: 'write', replaceKey: plan.replaceSequence, result: plan } : { kind: 'skip', result: plan };
        } });
      try {
        const a = makeDb('atomic'), b = makeDb('atomic');
        const nativeOpen = indexedDB.open;
        let opens = 0;
        indexedDB.open = function (...args) { opens++; return nativeOpen.apply(this, args); };
        try { await Promise.all([a.query(), a.query(), a.query()]); } finally { indexedDB.open = nativeOpen; }
        equal(opens, 1, 'same adapter shares initial open');
        const openFailure = makeDb('open-failure');
        indexedDB.open = () => { throw new DOMException('injected permission failure', 'SecurityError'); };
        try { await rejects(openFailure.query(), 'SecurityError'); }
        finally { indexedDB.open = nativeOpen; }
        equal((await openFailure.query()).count, 0, 'failed open can be retried explicitly');
        const first = candidate(1);
        const concurrent = await Promise.all([a.save(saveInput(first)), b.save(saveInput(first))]);
        equal(concurrent.map(value => value.result.kind).sort(), ['already-saved', 'insert'], 'same runId serializes across connections');
        equal((await a.query()).count, 1, 'duplicate did not add row');
        for (let score = 2; score <= 10; score++) await a.save(saveInput(candidate(score), 10));
        const upgraded = await b.save(saveInput(candidate(11), 10));
        check(upgraded.result.kind === 'insert' && upgraded.result.rank === 1, 'replace at capacity');
        equal((await a.query()).count, 10, 'replace keeps count');
        equal(await a.readPair(1), { summary: null, detail: null }, 'replaced pair removed');
        const tied = await a.save(saveInput(candidate(2), 10));
        check(tied.result.kind === 'insert' && tied.result.rank === 10, 'equal score/time newer sequence wins');
        const outside = await a.save(saveInput(candidate(0), 10));
        equal(outside.result.kind, 'outside-top-ten', 'outside rank');
        const foreignBase = candidate(1000), foreign = { ...foreignBase, summary: { ...foreignBase.summary, judgeVersion: 2 } };
        const foreignInput = { ...saveInput(foreign, 10), judgeVersion: 2 };
        equal((await a.save(foreignInput)).result.kind, 'capacity-reached', 'new version needs physical capacity');

        // 상세 복제가 실패해도 먼저 추가한 요약과 교체 삭제를 함께 되돌린다.
        const before = await a.query();
        const malformed = candidate(100);
        await rejects(a.save({ ...saveInput(malformed, 10), detail: { ...malformed.detail, uncloneable: () => {} } }), 'DataCloneError');
        equal(await a.query(), before, 'sync detail error rolls back summary and replacement');
        const nativeAdd = IDBObjectStore.prototype.add;
        IDBObjectStore.prototype.add = function (...args) {
          if (this.name === 'details') throw new DOMException('injected quota', 'QuotaExceededError');
          return nativeAdd.apply(this, args);
        };
        try { await rejects(a.save(saveInput(candidate(101), 10)), 'QuotaExceededError'); }
        finally { IDBObjectStore.prototype.add = nativeAdd; }
        equal(await a.query(), before, 'quota failure rollback');
        await rejects(a.save({ ...saveInput(candidate(101)), decide: () => { throw new Error('policy failure'); } }));
        equal(await a.query(), before, 'policy exception rollback');
        await Promise.all([a.save(saveInput(candidate(200), 10)), b.save(saveInput(candidate(300), 10))]);
        const simultaneous = await a.query();
        equal(simultaneous.count, 10, 'concurrent replacements preserve top-ten count');
        check(simultaneous.rows.some(row => row.value.totalScore === 200) && simultaneous.rows.some(row => row.value.totalScore === 300),
          'each concurrent writer plans against the committed previous transaction');
        const conflict = makeDb('conflict'); await conflict.query();
        await mutate('conflict', (_records, details) => details.add({ ...first.detail, sequence: 1 }));
        await rejects(conflict.save(saveInput(candidate(1))), 'ConstraintError');
        equal((await conflict.query()).count, 0, 'asynchronous request error rolls back summary');

        const damaged = makeDb('damaged');
        for (let score = 1; score <= 9; score++) await damaged.save(saveInput(candidate(score)));
        const bad = candidate(100);
        await mutate('damaged', records => {
          records.add({ ...bad.summary, sequence: 50, totalScore: NaN });
          records.add({ ...candidate(100).summary, sequence: 51, recordSchemaVersion: 2 });
          records.add({ ...candidate(100).summary, sequence: 52, chartHash: null });
        });
        equal((await damaged.save(saveInput(candidate(0), 12))).result.kind, 'capacity-reached', 'nine normal plus damaged at cap');
        equal((await damaged.save(saveInput(candidate(0), 13))).result.kind, 'insert', 'nine normal plus damaged with capacity');
        equal((await damaged.query()).count, 13, 'corrupt rows preserved');
        const damagedService = createPracticeRecordService(() => {}, { db: damaged, limit: 100 });
        const listing = await damagedService.listAll();
        equal(listing.groups[0].count, 10, 'only valid summaries grouped');
        equal(listing.corruptedKeys, [50, 52], 'full scan finds missing index row');
        equal(listing.unsupportedCount, 1, 'unsupported separately counted');
        equal((await damagedService.listChart(serialized, 1)).records.length, 10, 'not limited to first ten physical rows');
        const badDuplicate = await damaged.save(saveInput(bad));
        equal(badDuplicate.result.kind, 'cleanup-required', 'damaged same run not success');
        const unknown = (await damaged.readPair(51)).summary.value;
        const unknownCandidate = { summary: { ...first.summary, runId: unknown.runId }, detail: first.detail };
        equal((await damaged.save(saveInput(unknownCandidate))).result.kind, 'duplicate-unavailable', 'unknown same run preserved');
        await mutate('damaged', (_records, details) => details.delete(1));
        equal(await damagedService.readRecord(1), { kind: 'unavailable', reason: 'missing' }, 'missing detail preserves summary');
        await mutate('damaged', (_records, details) => details.put({ ...first.detail, sequence: 2, graph: { kind: 'data', data: {} } }));
        equal((await damagedService.readRecord(2)).result.graph.kind, 'error', 'graph-only damage restores score');
        const nativeGet = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function () { throw new DOMException('injected read failure', 'UnknownError'); };
        try { await rejects(damagedService.readRecord(2), 'UnknownError'); }
        finally { IDBObjectStore.prototype.get = nativeGet; }
        equal((await damagedService.listAll()).corruptedKeys, [50, 52], 'read failure does not classify valid row as corrupted');

        const cleanup = await damagedService.prepareDeletion({ kind: 'corrupted' });
        await mutate('damaged', records => records.put({ ...bad.summary, sequence: 50 }));
        equal(await damagedService.deleteRecords(cleanup), 'changed', 'normal row stops entire cleanup');
        check((await damaged.readPair(52)).summary !== null, 'other damaged row retained on changed target');
        await mutate('damaged', records => records.put({ ...bad.summary, sequence: 50, title: null }));
        const confirmed = await damagedService.prepareDeletion({ kind: 'corrupted' });
        await mutate('damaged', records => {
          records.put({ ...bad.summary, sequence: 50, artist: null });
          records.add({ ...candidate(1).summary, sequence: 60, chartHash: null });
        });
        equal(await damagedService.deleteRecords(confirmed), 'deleted', 'still damaged need not have identical payload');
        check((await damaged.readPair(60)).summary !== null, 'new damage excluded from old confirmation');
        check((await damaged.readPair(51)).summary !== null, 'unsupported never cleanup target');
        const deletionDb = makeDb('deletion');
        await deletionDb.save(saveInput(candidate(1)));
        const deletionService = createPracticeRecordService(() => {}, { db: deletionDb, limit: 100 });
        // 개별 삭제 준비는 상세 저장소를 읽지 않는다. 상세 읽기가 실패해도 확인할 수 있다.
        const summaryGet = IDBObjectStore.prototype.get;
        const readStores = [];
        IDBObjectStore.prototype.get = function (...args) {
          readStores.push(this.name);
          if (this.name === 'details') throw new Error('details must not be read for deletion');
          return summaryGet.apply(this, args);
        };
        try {
          equal((await deletionService.prepareDeletion({ kind: 'single', key: 1 })).keys, [1], 'single deletion reads summary');
          equal(await deletionDb.readSummary(999), null, 'absent summary');
          equal(readStores, ['records', 'records'], 'no detail requests');
        } finally {
          IDBObjectStore.prototype.get = summaryGet;
        }
        const deletion = await deletionService.prepareDeletion({ kind: 'chart', chart: [hash, 1] });
        await deletionDb.save(saveInput(candidate(2)));
        equal(await deletionService.deleteRecords(deletion), 'changed', 'added row invalidates group deletion confirmation');
        const currentDeletion = await deletionService.prepareDeletion({ kind: 'chart', chart: [hash, 1] });
        const nativeDelete = IDBObjectStore.prototype.delete;
        IDBObjectStore.prototype.delete = function (...args) {
          if (this.name === 'details') throw new Error('injected delete failure');
          return nativeDelete.apply(this, args);
        };
        try { await rejects(deletionService.deleteRecords(currentDeletion)); }
        finally { IDBObjectStore.prototype.delete = nativeDelete; }
        equal((await deletionDb.query()).count, 2, 'delete failure rollback');
        check((await deletionDb.readPair(1)).detail !== null, 'details kept on failed delete');
        equal(await deletionService.deleteRecords(currentDeletion), 'deleted', 'confirmed group delete');
        equal(await deletionDb.readPair(1), { summary: null, detail: null }, 'no orphan details');

        // 실제 완료 → 승인 → 저장 → 별도 서비스에서 복원하는 경로를 검사한다.
        const serviceDb = makeDb('service');
        const gate = deferred(), events = [], completions = [];
        const service = createPracticeRecordService(value => completions.push(value), { db: serviceDb, limit: 100,
          hash: async () => { await gate.promise; return hash; }, onStatus: value => events.push(value.kind) });
        const complete = (owner, capture = () => serialized) => {
          const run = owner.prepareRun(input, capture); check(owner.confirmStart(run, 0), 'confirm run');
          check(owner.completeRun(run, 'targets-complete', 2468, result), 'complete run'); return run;
        };
        const run = complete(service);
        equal(service.getStatus().kind, 'checking', 'result displays before identity lookup');
        equal(completions.length, 1, 'immediate result');
        equal((await serviceDb.query()).count, 0, 'no write before consent');
        service.setSaveChoice(true, run.runId); service.setSaveChoice(true, run.runId);
        check(!(await service.retry()), 'no concurrent retry');
        service.leavePractice(); gate.resolve();
        await until(async () => (await serviceDb.query()).count === 1);
        equal(service.getStatus().kind, 'idle', 'late success does not reopen UI');
        equal(service.getSaveChoice(), true, 'choice survives mode exit');
        const reader = createPracticeRecordService(() => {}, { db: makeDb('service'), limit: 100 });
        const saved = await reader.listChart(serialized, 1);
        equal(saved.records[0].runId, run.runId, 'run identity retained');
        equal(saved.records[0].completedAtMs, 2468, 'original completion time');
        equal((await reader.readRecord(saved.records[0].sequence)).result.title, 'Stored title', 'restores without current score');
        complete(service); await until(() => service.getStatus().kind === 'saved');
        service.chartChanged(); equal(service.getSaveChoice(), null, 'chart change resets choice');
        check(!service.setSaveChoice(true, run.runId), 'stale result cannot approve new chart');

        const revokeGate = deferred();
        const revoked = createPracticeRecordService(() => {}, { db: serviceDb, limit: 100, hash: async () => { await revokeGate.promise; return hash; } });
        const revokeRun = complete(revoked); revoked.setSaveChoice(true, revokeRun.runId);
        revoked.setSaveChoice(false, revokeRun.runId); revokeGate.resolve(); await delay();
        equal((await serviceDb.query()).count, 2, 'revoked hash wait does not write');
        equal(revoked.getStatus().kind, 'declined', 'decline is not failure');
        check(!(await revoked.retry()), 'declined result is not a failed retry');
        revoked.setSaveChoice(true, revokeRun.runId);
        await until(() => revoked.getStatus().kind === 'saved');
        equal((await serviceDb.query()).count, 3, 'reapprove still-held result');

        let txOwner;
        const txDb = { ...serviceDb, save: value => serviceDb.save({ ...value, onStarted: () => { value.onStarted(); txOwner.setSaveChoice(false); } }) };
        txOwner = createPracticeRecordService(() => {}, { db: txDb, limit: 100 });
        const txRun = complete(txOwner); txOwner.setSaveChoice(true, txRun.runId);
        await until(() => txOwner.getStatus().kind === 'saved');
        equal((await serviceDb.query()).count, 4, 'revoke after tx start finishes write');

        let hashCalls = 0; const hashInputs = [];
        const retryOwner = createPracticeRecordService(() => {}, { db: serviceDb, limit: 100, hash: async text => {
          hashInputs.push(text); if (++hashCalls === 1) throw new Error('injected hash failure'); return hash;
        } });
        const retryRun = complete(retryOwner);
        await until(() => retryOwner.getStatus().kind === 'check-failed');
        equal(hashCalls, 1, 'no implicit hash retry');
        retryOwner.prepareRun(input, () => 'other input'); retryOwner.discardRun();
        check(await retryOwner.retry(), 'cancelled preparation keeps retry');
        await until(() => retryOwner.getStatus().kind === 'saved');
        equal(hashInputs.at(-1), serialized, 'retry uses original serialized chart');
        const retried = (await serviceDb.query()).rows.find(row => row.value.runId === retryRun.runId);
        equal(retried.value.completedAtMs, 2468, 'retry retains completedAt');

        const lateFailure = deferred();
        const failed = createPracticeRecordService(() => {}, { db: { ...serviceDb, save: async () => { await lateFailure.promise; throw new Error('injected late failure'); } }, limit: 100 });
        const failedRun = complete(failed); failed.setSaveChoice(true, failedRun.runId);
        await delay(); failed.leavePractice(); lateFailure.resolve(); await delay();
        equal(failed.getStatus().kind, 'idle', 'late failure after exit cannot resurrect retry');
        check(!(await failed.retry()), 'no retry after exit');
        const failedAgain = createPracticeRecordService(() => {}, { db: { ...serviceDb, save: async () => { throw new Error('injected failure'); } }, limit: 100 });
        const oldRun = complete(failedAgain); failedAgain.setSaveChoice(true, oldRun.runId); await until(() => failedAgain.getStatus().kind === 'failed');
        const nextRun = failedAgain.prepareRun(input, () => serialized); failedAgain.confirmStart(nextRun, 0);
        check(!(await failedAgain.retry()), 'actual new start discards retry');
        const unconfigured = createPracticeRecordService(() => {}, { db: serviceDb, limit: null });
        const unconfiguredRun = complete(unconfigured);
        const countBefore = (await serviceDb.query()).count;
        unconfigured.setSaveChoice(true, unconfiguredRun.runId);
        await until(() => unconfigured.getStatus().kind === 'failed');
        equal((await serviceDb.query()).count, countBefore, 'no invented product capacity');

        const openGate = deferred();
        const beforeTx = createPracticeRecordService(() => {}, { db: { ...serviceDb,
          save: async value => { await openGate.promise; return serviceDb.save(value); } }, limit: 100 });
        const beforeTxRun = complete(beforeTx); beforeTx.setSaveChoice(true, beforeTxRun.runId);
        await delay(); beforeTx.setSaveChoice(false, beforeTxRun.runId); openGate.resolve(); await delay();
        equal((await serviceDb.query()).count, countBefore, 'revoke while DB open is pending prevents transaction');
        let captureCalls = 0;
        service.prepareRun({ ...input, isRangePractice: true }, () => { captureCalls++; return serialized; });
        service.prepareRun({ ...input, startSeconds: 1 }, () => { captureCalls++; return serialized; });
        equal(captureCalls, 0, 'range/mid-start skip identity');

        // 별도 설정 없이 버전 독립 존재 조회, 전부 삭제 후 재질문, 지연 응답 수명을 확인한다.
        const lookupDb = makeDb('lookup');
        equal(await lookupDb.hasChart(hash), false, 'new chart has no records');
        const legacy = candidate(1);
        const oldVersion = { ...legacy, summary: { ...legacy.summary, judgeVersion: 2 } };
        await lookupDb.save(saveInput(oldVersion));
        equal(await lookupDb.hasChart(hash), true, 'existing judge version counts');
        equal(await lookupDb.hasChart('f'.repeat(64)), false, 'another hash is not consent');
        const rankDb = makeDb('weighted-rank');
        for (let i = 0; i < 10; i++) {
          const base = candidate(100 + i);
          await rankDb.save(saveInput({ ...base, summary: { ...base.summary, pitchAccuracyPercent: 100 - i * 5, timingAccuracyPercent: 100 } }));
        }
        const weightedBase = candidate(104);
        const weightedResult = await rankDb.save(saveInput({ ...weightedBase, summary: { ...weightedBase.summary, pitchAccuracyPercent: 98, timingAccuracyPercent: 98 } }, 10));
        equal(weightedResult.result.rank, 2, 'DB ranks by score times accuracy');
        equal(weightedResult.result.replaceSequence, 10, 'replace weighted last place, not lowest raw score');
        const rankReader = createPracticeRecordService(() => {}, { db: rankDb, limit: 10 });
        equal((await rankReader.listGroup(hash, 1)).records[1].runId, weightedBase.summary.runId, 'DB decision and display order agree');
        equal((await rankDb.query()).count, 10, 'weighted replacement preserves capacity');
        const lookupEvents = [];
        const lookupOwner = createPracticeRecordService(() => {}, { db: lookupDb, limit: 100, onStatus: value => lookupEvents.push(value.kind) });
        complete(lookupOwner); await until(() => lookupOwner.getStatus().kind === 'saved');
        check(!lookupEvents.includes('awaiting-choice'), 'existing chart auto saves without question');
        const removeCurrent = await lookupOwner.prepareDeletion({ kind: 'chart', chart: [hash, 1] });
        await lookupOwner.deleteRecords(removeCurrent);
        equal(await lookupDb.hasChart(hash), true, 'another version still retains chart');
        const removeOld = await lookupOwner.prepareDeletion({ kind: 'chart', chart: [hash, 2] });
        await lookupOwner.deleteRecords(removeOld);
        equal(await lookupDb.hasChart(hash), false, 'all chart records deleted');
        const resetRun = complete(lookupOwner); await until(() => lookupOwner.getStatus().kind === 'awaiting-choice');
        lookupOwner.setSaveChoice(false, resetRun.runId);
        complete(lookupOwner); await until(() => lookupOwner.getStatus().kind === 'declined');
        const reloadedOwner = createPracticeRecordService(() => {}, { db: lookupDb, limit: 100 });
        complete(reloadedOwner); await until(() => reloadedOwner.getStatus().kind === 'awaiting-choice');
        let lookupFails = true;
        const queryFailure = createPracticeRecordService(() => {}, { db: { ...lookupDb, hasChart: async value => {
          if (lookupFails) { lookupFails = false; throw new Error('injected lookup failure'); }
          return lookupDb.hasChart(value);
        } }, limit: 100 });
        complete(queryFailure); await until(() => queryFailure.getStatus().kind === 'check-failed');
        equal((await lookupDb.query()).count, 0, 'lookup error never grants consent');
        await queryFailure.retry(); equal(queryFailure.getStatus().kind, 'awaiting-choice', 'retry lookup before permission');
        for (const end of ['leavePractice', 'chartChanged', 'new-start']) {
          const lookupGate = deferred(); let entered = false;
          const lateLookup = createPracticeRecordService(() => {}, { db: { ...lookupDb, hasChart: async () => { entered = true; await lookupGate.promise; return true; } }, limit: 100 });
          complete(lateLookup); await until(() => entered);
          if (end === 'new-start') { const run = lateLookup.prepareRun(input, () => serialized); lateLookup.confirmStart(run, 0); }
          else lateLookup[end]();
          lookupGate.resolve(); await delay();
          equal(lateLookup.getStatus().kind, 'idle', `${end}: stale lookup stays idle`);
          equal((await lookupDb.query()).count, 0, `${end}: stale lookup cannot auto save`);
        }

        // versionchange 연결 해제와 다른 연결로 인한 blocked를 실제 upgrade로 확인한다.
        const notices = [];
        const lifecycle = makeDb('lifecycle', notice => notices.push(notice)); await lifecycle.query();
        const blocker = await raw(`${prefix}-lifecycle`); blocker.onversionchange = () => {};
        let blocked = false;
        const upgrade = new Promise((resolve, reject) => {
          const request = indexedDB.open(`${prefix}-lifecycle`, 2);
          request.onblocked = () => { blocked = true; blocker.close(); };
          request.onerror = () => reject(request.error);
          request.onsuccess = () => { request.result.close(); resolve(); };
        });
        await upgrade;
        check(blocked && notices.includes('versionchange'), 'real upgrade blocked, adapter closes on versionchange');
        await rejects(lifecycle.query(), 'VersionError');
        const preserved = await raw(`${prefix}-lifecycle`); equal(preserved.version, 2, 'no automatic reset'); preserved.close();
        const closeNotices = []; const closed = makeDb('closed', notice => closeNotices.push(notice));
        let ownedConnection;
        indexedDB.open = function (...args) {
          const request = nativeOpen.apply(this, args);
          request.addEventListener('success', () => { ownedConnection = request.result; });
          return request;
        };
        try { await closed.query(); } finally { indexedDB.open = nativeOpen; }
        ownedConnection.close(); ownedConnection.dispatchEvent(new Event('close'));
        equal(closeNotices, ['closed'], 'simulated unexpected-close notice');
        equal((await closed.query()).count, 0, 'next explicit operation reopens after close notice');
        const persisted = navigator.storage.persisted, persist = navigator.storage.persist;
        try {
          navigator.storage.persisted = async () => false; navigator.storage.persist = async () => false;
          equal(await serviceDb.persistence(true), 'not-persistent', 'persist denial');
          navigator.storage.persist = async () => true;
          equal(await serviceDb.persistence(true), 'persistent', 'persist acceptance');
          navigator.storage.persisted = async () => { throw new Error('blocked'); };
          equal(await serviceDb.persistence(), 'error', 'persist failure isolated');
          navigator.storage.persisted = undefined;
          equal(await serviceDb.persistence(), 'unsupported', 'persist unsupported');
        } finally { navigator.storage.persisted = persisted; navigator.storage.persist = persist; }
        return 'atomic write/replace/delete, rollback, duplicate connections, corrupt/unsupported preservation, consent/hash/retry lifetimes, upgrade blocking and persistence outcomes';
      } finally {
        adapters.forEach(db => db.close()); rawConnections.forEach(db => db.close());
        for (const name of names) await new Promise((resolve, reject) => {
          check(name.startsWith(prefix), 'only isolated test DB deletion');
          const request = indexedDB.deleteDatabase(name); request.onsuccess = resolve; request.onerror = () => reject(request.error);
        });
      }
    }, readFileSync(join(__dirname, 'test_cases/minimal-valid-score.json'), 'utf8'));
    assert.deepEqual(errors, []);
    console.log(`Practice records browser passed: ${result}`);
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
