/** Practice 기록 전용 IndexedDB 경계. payload 해석과 순위 정책은 호출자가 제공한다. */
export const PRACTICE_RECORD_DB_NAME = "spred-practice-records";
const DB_VERSION = 1;

/** 읽기에 성공한 원본 행. 실제 주키와 payload를 분리한다. */
export type PracticeDbRow = Readonly<{ key: IDBValidKey; value: unknown }>;
/** 저장 정책에 필요한 단일 트랜잭션의 읽기 결과. */
export type PracticeDbSnapshot = Readonly<{ duplicate: PracticeDbRow | null; rows: PracticeDbRow[]; count: number }>;
/** 동기 정책 함수가 반환하는 쓰기 명령과 호출자 결과. */
export type PracticeDbDecision<T> = { kind: "write"; replaceKey: IDBValidKey | null; result: T } | { kind: "skip"; result: T };
/** 승인 철회는 트랜잭션 시작 전까지 가능하다. 성공은 complete 뒤 반환한다. */
export type PracticeDbSaveResult<T> = { kind: "committed"; sequence: number | null; result: T } | { kind: "cancelled" };
/** UI/앱 타입을 가져오지 않는 저장 입력. */
export type PracticeDbSaveInput<T> = {
  runId: string; chartHash: string; judgeVersion: number;
  summary: Readonly<Record<string, unknown>>; detail: Readonly<Record<string, unknown>>;
  decide(snapshot: PracticeDbSnapshot): PracticeDbDecision<T>;
  canStart(): boolean;
  onStarted(): void;
};
/** 요약 조회 결과. 전체 건수에는 손상/미지원 행도 포함한다. */
export type PracticeDbQuery = { rows: PracticeDbRow[]; count: number };
/** 연결 상태 안내. blocked를 실패나 롤백으로 간주하지 않는다. */
export type PracticeDbNotice = "blocked" | "versionchange" | "closed";
/** 영구 보존 요청은 쓰기 성공과 별개의 결과다. */
export type PracticePersistence = "persistent" | "not-persistent" | "unsupported" | "error";
/** 서비스가 사용하는 좁은 DB 인터페이스. */
export type PracticeRecordDb = {
  hasChart(chartHash: string): Promise<boolean>;
  query(chart?: readonly [string, number]): Promise<PracticeDbQuery>;
  readSummary(key: IDBValidKey): Promise<PracticeDbRow | null>;
  readPair(key: IDBValidKey): Promise<{ summary: PracticeDbRow | null; detail: PracticeDbRow | null }>;
  save<T>(input: PracticeDbSaveInput<T>): Promise<PracticeDbSaveResult<T>>;
  remove(keys: readonly IDBValidKey[], validate: (rows: PracticeDbRow[]) => boolean,
    chart?: readonly [string, number]): Promise<"deleted" | "changed">;
  persistence(request?: boolean): Promise<PracticePersistence>;
  close(): void;
};

/**
 * DB 연결과 최초 open Promise를 공유한다. 생성만으로 DB를 열지 않는다.
 * - 인수 : options : 격리 시험용 이름과 연결 안내 콜백
 * - 반환값 : 기록 전용 DB 어댑터
 */
export function createPracticeRecordDb(options: { name?: string; onNotice?: (notice: PracticeDbNotice) => void } = {}): PracticeRecordDb {
  let connection: IDBDatabase | null = null;
  let opening: Promise<IDBDatabase> | null = null;
  let generation = 0;

  /** 연결을 연다. - 인수 : 없음. - 반환값 : 공유 연결 Promise. 실패 후 명시적 호출은 다시 시도 가능. */
  function open(): Promise<IDBDatabase> {
    if (connection) return Promise.resolve(connection);
    if (opening) return opening;
    const token = generation;
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(options.name ?? PRACTICE_RECORD_DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        // 버전 1의 두 저장소만 만든다. 알 수 없는 버전을 삭제/초기화하지 않는다.
        const db = request.result;
        const records = db.createObjectStore("records", { keyPath: "sequence", autoIncrement: true });
        records.createIndex("runId", "runId", { unique: true });
        records.createIndex("byChart", ["chartHash", "judgeVersion"]);
        db.createObjectStore("details", { keyPath: "sequence" });
      };
      request.onblocked = () => options.onNotice?.("blocked");
      request.onerror = () => reject(request.error ?? new Error("Practice database open failed."));
      request.onsuccess = () => {
        const db = request.result;
        if (token !== generation) { db.close(); reject(new Error("Practice database open was cancelled.")); return; }
        connection = db;
        db.onversionchange = () => { db.close(); if (connection === db) connection = null; options.onNotice?.("versionchange"); };
        db.onclose = () => { if (connection === db) connection = null; options.onNotice?.("closed"); };
        resolve(db);
      };
    }).finally(() => { opening = null; });
    return opening;
  }

  /**
   * 완료/중단을 기준으로 트랜잭션 결과를 확정한다. 외부 await는 start 이전에만 둔다.
   * - 인수 : db : 열린 연결
   * - 인수 : mode : 트랜잭션 모드
   * - 인수 : start : 동기 요청 예약과 결과 참조 생성
   * - 반환값 : complete 후 결과 또는 abort 오류
   */
  function transact<T>(db: IDBDatabase, mode: IDBTransactionMode, start: (tx: IDBTransaction, fail: (error: unknown) => void) => () => T): Promise<T> {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["records", "details"], mode);
      let failure: unknown;
      let finish: () => T;
      /** 콜백 예외도 두 저장소를 함께 중단한다. - 인수 : error : 원인. - 반환값 : 없음. */
      const fail = (error: unknown): void => { failure = error; tx.abort(); };
      tx.onabort = () => reject(failure ?? tx.error ?? new Error("Practice transaction aborted."));
      tx.onerror = () => { failure ??= tx.error; };
      tx.oncomplete = () => { try { resolve(finish()); } catch (error) { reject(error); } };
      try { finish = start(tx, fail); } catch (error) { fail(error); }
    });
  }

  /**
   * 커서로 실제 주키를 보존하며 요약 행만 읽는다.
   * - 인수 : source : 저장소 또는 곡 인덱스
   * - 인수 : key : 곡 복합 키 또는 전체(null)
   * - 인수 : done : 읽기 완료 시 활성 IDB 콜백 안에서 호출
   * - 반환값 : 없음
   */
  function readRows(source: IDBObjectStore | IDBIndex, key: IDBValidKey | null, done: (rows: PracticeDbRow[]) => void): void {
    const rows: PracticeDbRow[] = [];
    const request = source.openCursor(key);
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) { rows.push({ key: cursor.primaryKey, value: cursor.value }); cursor.continue(); }
      else done(rows);
    };
  }

  return {
    /** 버전과 무관하게 같은 악보의 첫 인덱스 키만 확인한다. - 인수 : chartHash : 악보 식별값. - 반환값 : 기록 존재 여부. */
    async hasChart(chartHash) {
      return transact(await open(), "readonly", tx => {
        let exists = false;
        // 복합 키의 첫 항목 범위만 조회한다. 요약/그래프 전체를 복제하지 않는다.
        const range = IDBKeyRange.bound([chartHash], [chartHash, []]);
        const request = tx.objectStore("records").index("byChart").openKeyCursor(range);
        request.onsuccess = () => { exists = request.result !== null; };
        return () => exists;
      });
    },
    /** 요약 목록을 조회한다. - 인수 : chart : 선택 곡/버전 또는 전체. - 반환값 : 요약과 실제 전체 건수. */
    async query(chart) {
      return transact(await open(), "readonly", tx => {
        const records = tx.objectStore("records");
        let rows: PracticeDbRow[] = [], count = 0;
        readRows(chart ? records.index("byChart") : records, chart ? [...chart] : null, value => { rows = value; });
        const request = records.count(); request.onsuccess = () => { count = request.result; };
        return () => ({ rows, count });
      });
    },
    /**
     * 삭제 확인에 필요한 요약 한 건만 읽는다. 상세 그래프는 복제하지 않는다.
     * - 인수 : key : 실제 주키
     * - 반환값 : 요약 원본 또는 부재
     */
    async readSummary(key) {
      return transact(await open(), "readonly", tx => {
        let summary: PracticeDbRow | null = null;
        const request = tx.objectStore("records").get(key);
        request.onsuccess = () => {
          if (request.result !== undefined) summary = { key, value: request.result };
        };
        return () => summary;
      });
    },
    /** 같은 시점의 요약/상세 한 쌍을 읽는다. - 인수 : key : 실제 주키. - 반환값 : 원본 또는 부재. */
    async readPair(key) {
      return transact(await open(), "readonly", tx => {
        let summary: PracticeDbRow | null = null, detail: PracticeDbRow | null = null;
        const a = tx.objectStore("records").get(key), b = tx.objectStore("details").get(key);
        a.onsuccess = () => { if (a.result !== undefined) summary = { key, value: a.result }; };
        b.onsuccess = () => { if (b.result !== undefined) detail = { key, value: b.result }; };
        return () => ({ summary, detail });
      });
    },
    /** 후보를 원자적으로 추가/교체한다. - 인수 : input : 준비된 payload와 동기 정책. - 반환값 : complete 뒤 결정. */
    async save<T>(input: PracticeDbSaveInput<T>): Promise<PracticeDbSaveResult<T>> {
      const db = await open();
      if (!input.canStart()) return { kind: "cancelled" };
      return transact(db, "readwrite", (tx, fail) => {
        input.onStarted();
        const records = tx.objectStore("records"), details = tx.objectStore("details");
        // 세 요청이 같은 트랜잭션에서 끝난 마지막 콜백에서 정책과 쓰기를 연속 수행한다.
        let duplicate: PracticeDbRow | null = null, rows: PracticeDbRow[] = [], count = 0, remaining = 3;
        let decision: PracticeDbDecision<T>, sequence: number | null = null;
        /** 읽기 완료를 합친다. - 인수 : 없음. - 반환값 : 없음. */
        const ready = (): void => {
          if (--remaining !== 0) return;
          try {
            decision = input.decide({ duplicate, rows, count });
            if (decision.kind === "skip") return;
            if (decision.kind !== "write") throw new Error("Practice save policy must be synchronous.");
            const replaceKey = decision.replaceKey;
            const add = records.add(input.summary);
            add.onsuccess = () => {
              try {
                if (typeof add.result !== "number" || !Number.isSafeInteger(add.result) || add.result < 1) throw new Error("Invalid Practice record sequence.");
                sequence = add.result;
                details.add({ ...input.detail, sequence });
                if (replaceKey !== null) { records.delete(replaceKey); details.delete(replaceKey); }
              } catch (error) { fail(error); }
            };
          } catch (error) { fail(error); }
        };
        const lookup = records.index("runId").openCursor(input.runId);
        lookup.onsuccess = () => { if (lookup.result) duplicate = { key: lookup.result.primaryKey, value: lookup.result.value }; ready(); };
        readRows(records.index("byChart"), [input.chartHash, input.judgeVersion], value => { rows = value; ready(); });
        const total = records.count(); total.onsuccess = () => { count = total.result; ready(); };
        return () => ({ kind: "committed", sequence, result: decision.result });
      });
    },
    /**
     * 확인한 주키만 재검사하고 요약/상세를 함께 삭제한다.
     * - 인수 : keys : 사용자 확인 시점의 실제 주키 목록
     * - 인수 : validate : 재조회 결과에 대한 동기 정책
     * - 인수 : chart : 묶음 삭제의 현재 대상 집합을 읽을 곡/버전. 생략 시 지정 주키만 읽음
     * - 반환값 : complete 뒤 삭제 또는 재확인 필요
     */
    async remove(keys, validate, chart) {
      return transact(await open(), "readwrite", (tx, fail) => {
        const records = tx.objectStore("records");
        let result: "deleted" | "changed" = "changed";
        /** 정책 승인 뒤에만 두 저장소를 삭제한다. - 인수 : rows : 재조회 행. - 반환값 : 없음. */
        const checked = (rows: PracticeDbRow[]): void => {
          try {
            if (validate(rows) !== true) return;
            for (const key of keys) { records.delete(key); tx.objectStore("details").delete(key); }
            result = "deleted";
          } catch (error) { fail(error); }
        };
        if (chart) readRows(records.index("byChart"), [...chart], checked);
        else {
          let remaining = keys.length;
          const rows: PracticeDbRow[] = [];
          if (!remaining) checked(rows);
          for (const key of keys) {
            const request = records.get(key);
            request.onsuccess = () => { if (request.result !== undefined) rows.push({ key, value: request.result }); if (--remaining === 0) checked(rows); };
          }
        }
        return () => result;
      });
    },
    /** 보존 상태를 확인하거나 요청한다. - 인수 : request : 필요 시 요청할지. - 반환값 : 기록 쓰기와 독립된 결과. */
    async persistence(request = false) {
      try {
        if (!navigator.storage?.persisted) return "unsupported";
        if (await navigator.storage.persisted()) return "persistent";
        if (!request) return "not-persistent";
        if (!navigator.storage.persist) return "unsupported";
        return await navigator.storage.persist() ? "persistent" : "not-persistent";
      } catch { return "error"; }
    },
    /** 명시적으로 연결을 닫는다. - 인수 : 없음. - 반환값 : 없음. 진행 중 tx는 브라우저 규칙대로 완료. */
    close() { generation += 1; connection?.close(); connection = null; },
  };
}
