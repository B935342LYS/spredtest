/** 기록 화면과 저장 선택을 연결한다. 조회/상세/확인은 세대가 맞을 때만 화면에 반영한다. */
import type { AppDom, AppState } from "../../app_types";
import type { PracticeDbNotice, PracticePersistence } from "../../../infra/practice_record_db";
import { openPracticeResultDialog } from "../result/practice_result_ui";
import { PRACTICE_JUDGE_VERSION } from "../practice_score";
import {
  countPracticeChartNotes,
  PRACTICE_RECORD_LIMIT,
  PRACTICE_RECORD_WARNING_COUNT,
} from "./practice_record_policy";
import { serializePracticeChart, hashPracticeChart } from "./practice_record_identity";
import type { PracticeRecordService, PracticeSaveStatus, PracticeDeletion } from "./practice_record_service";
import type { PracticeCompletion, PracticeRecordGroup, PracticeRecordSummary } from "./practice_record_types";

/** main이 전달하는 완료/상태/악보 변경 경계. */
export type PracticeRecordsUi = {
  showCompletion(completion: PracticeCompletion): void;
  onStatus(status: PracticeSaveStatus): void;
  onRecordsChanged(): void;
  onDbNotice(notice: PracticeDbNotice): void;
  chartChanged(): void;
};
const retryKinds = new Set<PracticeSaveStatus["kind"]>(["check-failed", "failed", "capacity-reached", "cleanup-required", "duplicate-unavailable"]);
const labels = { basic: "Basic", optional: "Optional", extra: "Extra" };

/** 목록 조회의 성패와 화면 세대. 무효화된 응답으로 작업 결과 안내를 갱신하지 않는다. */
type RecordsReadOutcome = { kind: "loaded" | "failed" | "stale"; token: number };

/**
 * 활성 트랙 이름을 표시한다.
 * - 인수 : value : 당시 조건.
 * - 반환값 : 고정 트랙명.
 */
function tracks(value: Pick<PracticeRecordSummary, "activeTrackIds">): string {
  return value.activeTrackIds.map(id => labels[id]).join(" + ");
}

/**
 * 현지 날짜와 시각을 일정한 폭으로 표시한다.
 * - 인수 : ms : 완료 시각.
 * - 반환값 : 날짜·시각 문자열.
 */
function localDateTime(ms: number): readonly [string, string] {
  const date = new Date(ms);
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(value => String(value).padStart(2, "0")).join("-");
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(value => String(value).padStart(2, "0")).join(":");
  return [day, time];
}

/**
 * 저장 상태를 사용자 문장으로 바꾼다.
 * - 인수 : status : 작은 상태.
 * - 반환값 : 안내 문장.
 */
function saveMessage(status: PracticeSaveStatus): string {
  switch (status.kind) {
    case "idle":
      return "";
    case "checking":
      return "Checking saved records…";
    case "check-failed":
      return "Could not check saved records. Retry.";
    case "awaiting-choice":
      return "Automatically save results for this chart?";
    case "declined":
      return "Not saved.";
    case "saving":
      return "Saving…";
    case "saved":
      return `Saved. Rank ${status.rank}.`;
    case "already-saved":
      return "Already saved.";
    case "outside-top-ten":
      return "Not in the top 10.";
    case "excluded":
      return "Not saved: finish a full run with judgments.";
    case "invalid-result":
      return "Cannot save this result.";
    case "capacity-reached":
      return "Record limit reached. Delete records and retry.";
    case "cleanup-required":
      return "Remove damaged records and retry.";
    case "duplicate-unavailable":
      return "Unsupported record. Not saved.";
    case "failed":
      {
        const name = status.error instanceof DOMException ? status.error.name : "";
        if (name === "QuotaExceededError") return "Browser storage is full. Delete records and retry.";
        return "Save failed. Retry before leaving Practice.";
      }
  }
}

/**
 * 기존 결과창과 별도 기록 관리창을 연결한다.
 * - 인수 : dom : 앱 DOM
 * - 인수 : service : 기록 서비스
 * - 인수 : getState : 현재 악보/Practice 상태 조회
 * - 인수 : getDurationMs : 현재 재생 runtime의 전체 악보 길이 조회
 * - 인수 : onReviewClosed : 완료 직후 열람을 마치고 연주 화면으로 복귀할 때의 재생 초기화
 * - 반환값 : main의 상태 통지용 컨트롤러
 */
export function bindPracticeRecords(
  dom: AppDom,
  service: PracticeRecordService,
  getState: () => AppState,
  getDurationMs: () => number,
  onReviewClosed: () => void,
): PracticeRecordsUi {
  const board = dom.practiceRecordsDialog, confirm = dom.practiceRecordDeleteDialog, resultDialog = dom.practiceResultDialog;

  /**
   * 정적 요소를 조회한다.
   * - 인수 : root : 영역.
   * - 인수 : selector : 선택자.
   * - 반환값 : 요구한 요소.
   */
  function element<T extends HTMLElement>(root: ParentNode, selector: string): T {
    const found = root.querySelector<T>(selector);
    if (!found) throw new Error(`Missing records element: ${selector}`);
    return found;
  }

  // 리더보드 탐색·저장량·기록 목록 요소를 조회한다.
  const currentButton = element<HTMLButtonElement>(board, ".records-current");
  const allButton = element<HTMLButtonElement>(board, ".records-all");
  const picker = element<HTMLElement>(board, ".records-chart-picker");
  const search = element<HTMLInputElement>(board, ".records-search");
  const groupList = element<HTMLElement>(board, ".records-groups");
  const meta = element<HTMLElement>(board, ".records-chart-meta");
  const meter = element<HTMLProgressElement>(board, ".records-storage-meter");
  const manage = element<HTMLButtonElement>(board, ".records-manage");
  const list = element<HTMLElement>(board, ".records-list");
  const title = element<HTMLElement>(board, ".records-chart-title");
  const message = element<HTMLElement>(board, ".records-message");
  const count = element<HTMLElement>(board, ".records-count");
  const corruption = element<HTMLElement>(board, ".records-corruption");
  const context = element<HTMLElement>(board, ".records-context");
  const cleanup = element<HTMLButtonElement>(board, ".records-cleanup");
  const retryPanel = element<HTMLElement>(board, ".records-retry");
  const retryButton = element<HTMLButtonElement>(board, ".records-retry-button");
  const returnResult = element<HTMLButtonElement>(board, ".records-return-result");
  const boardDecline = element<HTMLButtonElement>(board, ".records-dont-save");

  // 현재 연주 결과창의 저장 선택·재시도 요소를 리더보드 요소와 구분해 보관한다.
  const savePanel = element<HTMLElement>(resultDialog, ".practice-record-save");
  const yes = element<HTMLButtonElement>(resultDialog, ".practice-save-yes");
  const no = element<HTMLButtonElement>(resultDialog, ".practice-save-no");
  const retry = element<HTMLButtonElement>(resultDialog, ".practice-save-retry");
  const resultLink = element<HTMLButtonElement>(resultDialog, ".result-records-button");
  const resultClose = element<HTMLButtonElement>(resultDialog, ".practice-result-close-button");
  const resultCloseLabel = resultClose.textContent;

  // 목록과 상세의 요청 세대를 따로 관리하고 결과창이 현재 연주인지 저장 기록인지 구분한다.
  let scope: "current" | "all" = "current";
  let generation = 0, detailGeneration = 0;
  let resultRunId: string | null = null;
  let pendingCompletion: PracticeCompletion | null = null;
  // 저장 완료로 결과 참조가 해제되어도 열람 종료 시점까지 초기화 대기 ID는 유지한다.
  let pendingReviewRunId: string | null = null;
  let savedResult = false;
  let groups: PracticeRecordGroup[] = [];
  let groupsReady = false;
  let selected: readonly [string, number] | null = null;
  let mutation = false;
  let persistenceRequested = false;
  let persistence: PracticePersistence | "checking" = "checking";

  // 곡 목록으로 복귀할 때 검색 결과의 위치와 포커스를 복원할 정보를 유지한다.
  let groupScroll = 0;
  let boardScroll = 0;
  let corruptedCount = 0;
  let groupFocusKey: string | null = null;
  let detailTrigger: HTMLButtonElement | null = null;
  let latestRunId: string | null = null;
  let currentChartHash: string | null = null;

  /**
   * 문장을 안전하게 표시한다.
   * - 인수 : text : 문장.
   * - 인수 : error : 오류 표시.
   * - 반환값 : 없음.
   */
  function tell(text: string, error = false): void {
    message.textContent = text;
    message.dataset.error = String(error);
    element<HTMLElement>(board, ".records-refresh").hidden = !error;
  }

  /**
   * 전체 건수와 사전 안내를 갱신한다.
   * - 인수 : total : 실제 저장 행 수.
   * - 반환값 : 없음.
   */
  function renderCount(total: number): void {
    count.textContent = `Record storage: ${total}/${PRACTICE_RECORD_LIMIT}`;
    if (total >= PRACTICE_RECORD_LIMIT) count.textContent += " Storage full. Delete unused records.";
    else if (total >= PRACTICE_RECORD_WARNING_COUNT) count.textContent += " Storage nearly full.";

    // 950건부터 저장량을 강조하고 전체 목록 밖에서는 관리 화면으로 이동할 수 있게 한다.
    meter.max = PRACTICE_RECORD_LIMIT;
    meter.value = total;
    meter.hidden = false;
    meter.dataset.warning = String(total >= PRACTICE_RECORD_WARNING_COUNT);
    manage.hidden = total < PRACTICE_RECORD_WARNING_COUNT || (scope === "all" && selected === null);
  }

  /**
   * 쿼리 세대와 모달 수명을 확인한다.
   * - 인수 : token : 요청 당시 세대.
   * - 반환값 : 표시 가능한지.
   */
  function active(token: number): boolean {
    return board.open && token === generation;
  }

  /**
   * 곡 목록 선택키를 만든다.
   * - 인수 : value : 곡/버전.
   * - 반환값 : 내부 옵션값.
   */
  function groupKey(value: readonly [string, number]): string {
    return `${value[0]}:${value[1]}`;
  }

  /**
   * 악보 길이를 분·초로 표시한다.
   * - 인수 : ms : 전체 길이.
   * - 반환값 : 표시 문자열.
   */
  function duration(ms: number): string {
    const seconds = Math.floor(ms / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  }

  /**
   * 전체 곡 목록과 곡별 순위 화면을 전환한다.
   * - 인수 : isGroupList : 목록 표시 여부.
   * - 반환값 : 없음.
   */
  function showGroups(isGroupList: boolean): void {
    search.disabled = !groupsReady;
    picker.hidden = groupList.hidden = !isGroupList;
    currentButton.setAttribute("aria-pressed", String(scope === "current"));
    allButton.setAttribute("aria-pressed", String(scope === "all" && isGroupList));
    context.hidden = list.hidden = isGroupList;
    corruption.hidden = !isGroupList || !corruption.textContent;
    cleanup.hidden = !isGroupList || corruptedCount === 0;
    if (isGroupList) manage.hidden = true;
  }

  /**
   * 제목 검색에 맞는 곡 목록을 구성한다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function renderGroups(): void {
    if (!groupsReady) return;
    const term = search.value.trim().toLocaleLowerCase();
    groupList.replaceChildren();
    showGroups(true);

    // 제목 검색에 맞는 묶음마다 열기 버튼과 별도의 삭제 버튼을 구성한다.
    for (const group of groups) {
      if (!group.latest.title.toLocaleLowerCase().includes(term)) continue;
      const pair = [group.chartHash, group.judgeVersion] as const;
      const row = document.createElement("div");
      row.className = "records-group";
      const open = document.createElement("button");
      open.type = "button";
      open.className = "records-group-open";
      open.dataset.key = groupKey(pair);

      // 제목·아티스트를 표시하고 현재 악보와 현행 채점 버전이 모두 맞는 묶음에만 Current를 붙인다.
      const heading = document.createElement("span");
      heading.className = "records-group-heading";
      const name = document.createElement("strong");
      name.textContent = [group.latest.title, group.latest.artist].filter(Boolean).join(" - ");
      heading.append(name);
      if (group.chartHash === currentChartHash && group.judgeVersion === PRACTICE_JUDGE_VERSION) {
        const badge = document.createElement("span");
        badge.className = "records-current-badge";
        badge.textContent = "Current";
        badge.title = "Matches the current chart and scoring rules";
        heading.append(badge);
      }

      // 악보 길이·음표 수·저장 건수와 가장 최근 완료일을 보조 정보로 표시한다.
      const info = document.createElement("span");
      info.textContent = `${duration(group.latest.chartDurationMs)} · ${group.latest.chartNoteCount} notes · ${group.count} ${group.count === 1 ? "record" : "records"}`;
      const date = document.createElement("span");
      date.textContent = `Latest ${localDateTime(group.latest.completedAtMs)[0]}`;
      open.append(heading, info, date);

      // 묶음을 열기 직전 목록 위치와 선택 버튼을 기억해 All records 복귀 시 복원한다.
      open.addEventListener("click", () => {
        groupScroll = groupList.scrollTop;
        boardScroll = board.scrollTop;
        groupFocusKey = groupKey(pair);
        void loadGroup(pair);
      });

      // 삭제 버튼은 열기 버튼과 분리하고 해당 묶음의 주키 집합을 확인받도록 연결한다.
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "record-delete-group";
      remove.textContent = "Delete group";
      remove.setAttribute("aria-label", `Delete group ${group.latest.title}`);
      remove.addEventListener("click", () => {
        void requestDeletion({ kind: "chart", chart: pair }, group.latest.title);
      });
      row.append(open, remove);
      groupList.append(row);
    }
    tell(groupList.childElementCount ? "" : term ? "No matching records." : "No saved scores yet.");
  }

  /**
   * 검색과 스크롤 위치를 보존하며 곡 목록으로 돌아간다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function returnToGroups(): void {
    if (!groupsReady) {
      selected = null;
      void refresh();
      return;
    }
    generation += 1;
    detailGeneration += 1;
    scope = "all";
    selected = null;
    list.replaceChildren();
    renderGroups();

    // 재생성한 목록에서 이전 선택 버튼을 찾아 포커스를 옮긴 뒤 두 스크롤 위치를 복원한다.
    const focus = [...groupList.querySelectorAll<HTMLButtonElement>(".records-group-open")].find(button => button.dataset.key === groupFocusKey);
    (focus ?? search).focus({ preventScroll: true });
    groupList.scrollTop = groupScroll;
    board.scrollTop = boardScroll;
  }

  /**
   * 보존 상태를 표시한다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function renderPersistence(): void {
    // 보존 상태는 저장량의 보조 설명에 두며 하단에 상시 문장을 늘리지 않는다.
    const protection = ({
      checking: "Checking browser storage protection.",
      persistent: "Browser storage protection enabled.",
      "not-persistent": "Browser may clear these records.",
      unsupported: "Browser may clear these records.",
      error: "Storage protection unavailable.",
    })[persistence];
    count.title = meter.title = protection;
  }

  /**
   * 현재 실행 UI에만 저장 상태를 반영한다.
   * - 인수 : status : 서비스 상태.
   * - 반환값 : 없음.
   */
  function onStatus(status: PracticeSaveStatus): void {
    // 새 실제 시작·모드 종료·악보 변경은 이전 열람의 재생 초기화 권한도 끝낸다.
    if (status.kind === "idle") pendingReviewRunId = null;
    // 새 실행/종료와 저장 확정 후에는 복귀용 그래프 참조를 해제한다.
    if (status.kind === "idle"
      || (["saved", "already-saved", "outside-top-ten"].includes(status.kind)
        && pendingCompletion?.run.runId === status.runId)) pendingCompletion = null;

    // 현재 열려 있는 연주 결과의 runId가 일치할 때만 저장 질문·오류·재시도 상태를 갱신한다.
    const applicable = resultDialog.open && !savedResult && resultRunId !== null && resultRunId === status.runId;
    savePanel.hidden = !applicable || status.kind === "declined";
    if (applicable) {
      const line = element<HTMLElement>(resultDialog, ".practice-save-status");
      line.textContent = saveMessage(status);
      line.dataset.error = String(retryKinds.has(status.kind) || status.kind === "invalid-result");
      yes.hidden = no.hidden = status.kind !== "awaiting-choice";
      element<HTMLElement>(resultDialog, ".practice-save-help").hidden = status.kind !== "awaiting-choice";
      retry.hidden = !retryKinds.has(status.kind);
    }

    // 리더보드의 복귀·재시도 영역도 보유 중인 완료 결과와 현재 실행 상태가 일치할 때만 표시한다.
    const hasPending = getState().gameMode.kind !== "off" && pendingCompletion !== null
      && pendingCompletion.run.runId === status.runId;
    const canRetry = hasPending && retryKinds.has(status.kind);
    retryPanel.hidden = !hasPending;
    retryButton.hidden = !canRetry;
    boardDecline.hidden = status.kind !== "awaiting-choice";
    boardDecline.disabled = service.getSaveChoice() === false;
    element<HTMLElement>(board, ".records-retry-status").textContent = hasPending
      ? status.kind === "failed" ? "Save failed." : saveMessage(status) : "";
  }

  /**
   * 저장 요약으로 목록 DOM을 만든다.
   * - 인수 : records : 유효 순위.
   * - 반환값 : 없음.
   */
  function renderRecords(records: PracticeRecordSummary[]): void {
    list.replaceChildren();
    tell(records.length ? "" : "No saved records for this song.");
    if (!records.length) return;

    // 유효 순위가 있을 때 공통 머리글을 만들고 각 행의 표시 순서를 고정한다.
    const table = document.createElement("table");
    table.className = "records-table";
    table.setAttribute("aria-label", "Top 10 scores");
    const head = table.createTHead().insertRow();
    const headings = ["Rank", "Date & time", "Mode / Tracks", "Score", "Pitch", "Timing", "Max combo", "Actions"];
    for (const label of headings) {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = label;
      if (label === "Rank") {
        cell.setAttribute("aria-sort", "ascending");
        cell.title = "Ranked by score × accuracy";
      }
      head.append(cell);
    }

    // 서비스가 반환한 순위 순서대로 행을 만들고 방금 완료한 실행을 강조한다.
    const body = table.createTBody();
    for (const [index, record] of records.entries()) {
      const row = body.insertRow();
      row.className = "practice-record-row";
      if (record.runId === latestRunId) {
        row.classList.add("record-current");
        row.setAttribute("aria-current", "true");
      }
      // 좁은 화면에서는 공유 머리글 대신 각 셀의 라벨을 표시한다.
      const cells = headings.map(label => {
        const cell = row.insertCell();
        cell.dataset.label = label;
        return cell;
      });
      cells[0].className = "record-rank";
      cells[0].textContent = String(index + 1);

      // 모드·연주 트랙과 현지 완료 시각을 구성하며 날짜의 기계 판독값은 ISO 형식을 사용한다.
      const mode = document.createElement("span");
      mode.className = "record-mode";
      mode.dataset.mode = record.mode;
      mode.textContent = `${record.mode[0].toUpperCase()}${record.mode.slice(1)}`;
      const track = document.createElement("span");
      track.className = "record-tracks";
      track.textContent = tracks(record);
      const date = document.createElement("time");
      date.className = "record-date";
      const completed = new Date(record.completedAtMs);
      date.dateTime = completed.toISOString();
      for (const text of localDateTime(record.completedAtMs)) {
        const line = document.createElement("span");
        line.textContent = text;
        date.append(line);
      }
      cells[1].append(date);
      cells[2].append(mode, track);

      // 저장된 총점과 정확도를 표시한다. 미측정 Timing은 실제 0%와 구분한다.
      cells[3].className = "record-score";
      cells[3].textContent = record.totalScore.toLocaleString();
      cells[4].textContent = `${record.pitchAccuracyPercent.toFixed(1)}%`;
      cells[5].textContent = record.timingAccuracyPercent === null ? "—" : `${record.timingAccuracyPercent.toFixed(1)}%`;
      cells[6].textContent = String(record.bestCombo);

      // 상세 열기와 개별 삭제를 현재 행의 순번에 연결하고 확인 문구에 당시 연주 조건을 포함한다.
      const actions = document.createElement("div");
      actions.className = "practice-record-actions record-actions";
      const details = document.createElement("button");
      details.type = "button";
      details.className = "record-details";
      details.textContent = "Details";
      details.setAttribute("aria-label", `Details for rank ${index + 1}`);
      details.addEventListener("click", () => {
        void openDetails(record, details);
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "record-delete";
      remove.textContent = "Delete";
      remove.setAttribute("aria-label", `Delete rank ${index + 1}`);
      const deletionLabel = `${record.title} · ${mode.textContent} · ${tracks(record)} · ${completed.toLocaleString()} · ${record.totalScore.toLocaleString()} points`;
      remove.addEventListener("click", () => {
        void requestDeletion({ kind: "single", key: record.sequence }, deletionLabel);
      });
      actions.append(details, remove);
      cells[7].append(actions);
    }
    list.append(table);
  }

  /**
   * 선택 곡을 읽는다.
   * - 인수 : pair : 곡/버전.
   * - 반환값 : 조회 성패 또는 무효화 여부와 화면 세대
   */
  async function loadGroup(pair: readonly [string, number]): Promise<RecordsReadOutcome> {
    const token = ++generation;
    detailGeneration += 1;

    // 선택한 묶음의 제목과 메타데이터를 먼저 표시하고 같은 요청 세대의 조회 결과만 반영한다.
    selected = pair;
    showGroups(false);
    list.replaceChildren();
    tell("Loading records…");
    const group = groups.find(value => value.chartHash === pair[0] && value.judgeVersion === pair[1]);
    title.textContent = group ? [group.latest.title, group.latest.artist].filter(Boolean).join(" - ") : "Selected song";
    meta.textContent = group ? `${duration(group.latest.chartDurationMs)} · ${group.latest.chartNoteCount} notes` : "";
    try {
      const read = await service.listGroup(...pair);
      if (!active(token)) return { kind: "stale", token };
      renderCount(read.count);
      renderRecords(read.records);
    } catch {
      if (active(token)) {
        meter.hidden = true;
        count.textContent = "Record count unavailable.";
        tell("Could not read records. Please retry.", true);
      }
      return { kind: active(token) ? "failed" : "stale", token };
    }
    return { kind: active(token) ? "loaded" : "stale", token };
  }

  /**
   * 현재 화면의 요약을 다시 읽는다.
   * - 인수 : 없음.
   * - 반환값 : 조회 성패 또는 무효화 여부와 화면 세대
   */
  async function refresh(): Promise<RecordsReadOutcome> {
    if (!board.open) return { kind: "stale", token: generation };
    const token = ++generation;
    detailGeneration += 1;

    // 새 조회 동안 이전 행·경고를 비우고 현재 탭에 맞는 로딩 상태를 표시한다.
    groupsReady = false;
    groups = [];
    groupList.replaceChildren();
    list.replaceChildren();
    cleanup.hidden = true;
    count.textContent = "Loading record count…";
    corruption.textContent = "";
    tell("Loading records…");
    showGroups(scope === "all" && selected === null);
    meter.hidden = true;
    manage.hidden = true;
    meta.textContent = "";
    onStatus(service.getStatus());
    try {
      if (scope === "current") {
        selected = null;
        const state = getState();
        title.textContent = [state.document.score.musicData.musicTitle || "unknown", state.document.score.musicData.musicArtist].filter(Boolean).join(" - ");
        meta.textContent = `${duration(getDurationMs())} · ${countPracticeChartNotes(state.analysis)} notes`;

        // Current song은 현재 악보와 현행 채점 버전으로 조회한다.
        const serialized = serializePracticeChart(state.document, state.parsed);
        const read = await service.listChart(serialized, PRACTICE_JUDGE_VERSION);
        if (!active(token)) return { kind: "stale", token };
        currentChartHash = read.chartHash;
        selected = [read.chartHash, PRACTICE_JUDGE_VERSION];
        renderCount(read.count);
        renderRecords(read.records);
      } else {
        const state = getState();
        // 현재 악보를 await 전에 고정한다. 식별 실패가 전체 기록 열람을 막지는 않는다.
        let identity: Promise<string | null>;
        try {
          identity = hashPracticeChart(serializePracticeChart(state.document, state.parsed)).catch(() => null);
        }
        catch {
          identity = Promise.resolve(null);
        }
        const [read, chartHash] = await Promise.all([service.listAll(), identity]);
        if (!active(token)) return { kind: "stale", token };
        currentChartHash = chartHash;

        // 전체 묶음을 최근 완료순으로 정렬하고 손상·미지원 건수는 정상 목록과 별도로 안내한다.
        groupsReady = true;
        groups = read.groups.slice().sort((a, b) => b.latest.completedAtMs - a.latest.completedAtMs || b.latest.sequence - a.latest.sequence);
        renderCount(read.count);
        corruptedCount = read.corruptedKeys.length;
        corruption.textContent = [corruptedCount ? `${corruptedCount} damaged records` : "", read.unsupportedCount ? `${read.unsupportedCount} unavailable records` : ""].filter(Boolean).join(" · ");
        if (selected
          && groups.some(group => groupKey([group.chartHash, group.judgeVersion]) === groupKey(selected!))) return await loadGroup(selected);
        selected = null;
        renderGroups();
      }
    } catch {
      if (active(token)) {
        selected = null;
        meter.hidden = true;
        count.textContent = "Record count unavailable.";
        tell(
          scope === "current"
            ? "Could not identify or read this chart. Retry, or use All records to view other charts."
            : "Could not read records. Please retry.",
          true
        );
      }
      return { kind: active(token) ? "failed" : "stale", token };
    }
    return { kind: active(token) ? "loaded" : "stale", token };
  }

  /**
   * 저장 당시 결과를 표시한다.
   * - 인수 : record : 선택 요약.
   * - 인수 : trigger : 복귀할 버튼.
   * - 반환값 : 완료 Promise.
   */
  async function openDetails(record: PracticeRecordSummary, trigger: HTMLButtonElement): Promise<void> {
    if (mutation) return;
    const token = generation, detailToken = ++detailGeneration;
    tell("Loading saved result…");
    try {
      const read = await service.readRecord(record.sequence);
      if (!active(token) || detailToken !== detailGeneration) return;
      if (read.kind !== "valid") {
        tell(read.reason === "unsupported"
          ? "This saved result uses an unsupported format. The record has been preserved."
          : "This saved result is missing or damaged and cannot be opened. Valid summary records remain ranked.", true);
        return;
      }

      // 저장 상세를 기존 결과창에 표시하되 현재 연주의 저장 질문과 복귀 버튼은 숨긴다.
      resultRunId = null;
      savedResult = true;
      detailTrigger = trigger;
      openPracticeResultDialog(dom, read.result);
      element<HTMLElement>(resultDialog, "h2").textContent = "Saved Result";
      savePanel.hidden = true;
      resultLink.hidden = true;
      resultClose.textContent = "×";
      resultClose.title = "Close";
      resultClose.classList.add("records-close-icon");
      tell("");
    } catch {
      if (active(token) && detailToken === detailGeneration) tell("Could not read this result. Try Details again; no record has been changed.", true);
    }
  }

  /**
   * 삭제 확인 응답을 기다린다.
   * - 인수 : ticket : 확인 주키.
   * - 인수 : label : 표시 제목.
   * - 반환값 : 사용자 승인 여부.
   */
  function confirmDeletion(ticket: PracticeDeletion, label: string): Promise<boolean> {
    element<HTMLElement>(confirm, ".records-delete-description").textContent = ticket.kind === "corrupted"
      ? `Delete ${ticket.keys.length} corrupted records and their details? Unsupported records will be kept.`
      : `Delete ${ticket.keys.length} record${ticket.keys.length === 1 ? "" : "s"} for “${label}”?`;
    confirm.returnValue = "cancel";
    return new Promise(resolve => {
      confirm.addEventListener("close", () => resolve(confirm.returnValue === "delete"), { once: true });
      confirm.showModal();
    });
  }

  /**
   * 확인한 대상만 삭제한다.
   * - 인수 : target : 삭제 종류.
   * - 인수 : label : 표시 제목.
   * - 반환값 : 완료 Promise.
   */
  async function requestDeletion(
    target: Parameters<PracticeRecordService["prepareDeletion"]>[0],
    label: string
  ): Promise<void> {
    if (mutation) return;
    mutation = true;
    tell("");
    const token = generation;
    try {
      // 확인 대상을 읽은 뒤에도 화면 세대를 검사해 이전 화면에서 시작한 삭제를 차단한다.
      const ticket = await service.prepareDeletion(target);
      if (!active(token)) return;
      if (!ticket.keys.length) {
        const refreshed = await refresh();
        if (refreshed.kind === "loaded" && active(refreshed.token)) {
          tell("The records changed. Review the updated list before deleting.");
        }
        return;
      }
      if (!await confirmDeletion(ticket, label) || !active(token)) return;

      // 사용자가 승인한 집합만 삭제하고 최신 목록으로 갱신해 완료 또는 재확인 필요를 안내한다.
      const outcome = await service.deleteRecords(ticket);
      if (!active(token)) return;
      const refreshed = await refresh();
      if (!active(refreshed.token) || refreshed.kind === "stale") return;

      // 삭제 확정과 목록 갱신은 별개다. 재조회 실패 시 오류와 조회 재시도를 유지한다.
      if (refreshed.kind === "failed") {
        if (outcome === "deleted") tell("Records deleted. Could not refresh the list. Retry.", true);
        return;
      }
      tell(outcome === "deleted"
        ? "Records deleted."
        : "The records changed. Review the updated list and confirm deletion again.");
    } catch {
      if (active(token)) tell("Could not delete records. No partial deletion was committed. Please retry.", true);
    }
    finally {
      mutation = false;
    }
  }

  /**
   * 리더보드를 연다.
   * - 인수 : 없음.
   * - 반환값 : 없음. 최초 열기에 보존을 한 번 요청.
   */
  function openBoard(): void {
    if (dom.practiceRecordsButton.disabled) return;
    if (savedResult && board.open) {
      resultDialog.close();
      return;
    }
    scope = "current";
    selected = null;
    board.dataset.mode = getState().practiceJudgeMode;
    if (resultDialog.open) resultDialog.close();
    if (!board.open) board.showModal();
    renderPersistence();

    // 리더보드를 처음 열 때만 브라우저에 보존을 요청하고 응답은 저장량의 보조 설명에 반영한다.
    if (!persistenceRequested) {
      persistenceRequested = true;
      void service.persistence(true).then(value => {
        persistence = value;
        renderPersistence();
      }, () => {
        persistence = "error";
        renderPersistence();
      });
    }
    void refresh();
  }

  // 상단 탭·검색·정리·저장 선택 이벤트를 연결한다. 곡 목록 복귀는 기존 위치를 보존한다.
  dom.practiceRecordsButton.addEventListener("click", openBoard);
  resultLink.addEventListener("click", openBoard);
  element<HTMLButtonElement>(board, ".records-close").addEventListener("click", () => board.close());
  element<HTMLButtonElement>(board, ".records-refresh").addEventListener("click", () => {
    void refresh();
  });
  currentButton.addEventListener("click", () => {
    scope = "current";
    selected = null;
    void refresh();
  });
  allButton.addEventListener("click", () => {
    if (scope === "all" && selected) returnToGroups();
    else {
      scope = "all";
      selected = null;
      void refresh();
    }
  });
  search.addEventListener("input", () => {
    if (!groupsReady) return;
    groupScroll = 0;
    renderGroups();
  });
  manage.addEventListener("click", () => {
    scope = "all";
    selected = null;
    void refresh();
  });
  cleanup.addEventListener("click", () => {
    void requestDeletion({ kind: "corrupted" }, "");
  });
  yes.addEventListener("click", () => {
    if (resultRunId && service.setSaveChoice(true, resultRunId)) onStatus(service.getStatus());
  });
  no.addEventListener("click", () => {
    if (resultRunId && service.setSaveChoice(false, resultRunId)) onStatus(service.getStatus());
  });
  returnResult.addEventListener("click", () => {
    const completion = pendingCompletion;
    if (!completion || completion.run.runId !== service.getStatus().runId
      || getState().gameMode.kind === "off") return;
    // 보유한 확정 결과를 다시 표시하며 DB나 현재 악보에서 재계산하지 않는다.
    savedResult = false;
    resultRunId = completion.run.runId;
    board.close();
    openPracticeResultDialog(dom, completion.result);
    resultLink.textContent = "Leaderboard";
    resultLink.hidden = false;
    resultClose.textContent = resultCloseLabel;
    resultClose.classList.remove("records-close-icon");
    onStatus(service.getStatus());
  });
  boardDecline.addEventListener("click", () => {
    if (pendingCompletion && service.setSaveChoice(false, pendingCompletion.run.runId)) onStatus(service.getStatus());
  });

  /**
   * 저장을 재시도한다.
   * - 인수 : 없음.
   * - 반환값 : 완료 Promise.
   */
  async function retrySaving(): Promise<void> {
    retry.disabled = retryButton.disabled = true;
    try {
      await service.retry();
    } finally {
      retry.disabled = retryButton.disabled = false;
      onStatus(service.getStatus());
    }
  }
  retry.addEventListener("click", () => {
    void retrySaving();
  });
  retryButton.addEventListener("click", () => {
    void retrySaving();
  });

  /**
   * 결과와 리더보드 열람을 모두 마친 완료 연주에 한 번만 재생 초기화를 요청한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  function finishCompletionReview(): void {
    // close 이벤트는 지연 전달되므로 전환 의도가 아니라 현재 열린 창으로 복귀 여부를 판단한다.
    if (resultDialog.open || board.open || confirm.open || pendingReviewRunId === null) return;
    const runId = pendingReviewRunId;
    pendingReviewRunId = null;
    if (getState().gameMode.kind !== "finished" || service.getStatus().runId !== runId) return;
    onReviewClosed();
  }

  // 목록 닫힘 시 조회 세대를 무효화하고 하위 확인창·저장 상세창을 함께 정리한다.
  board.addEventListener("close", () => {
    if (board.open) return;
    generation += 1;
    detailGeneration += 1;
    groups = [];
    list.replaceChildren();
    if (confirm.open) confirm.close("cancel");
    if (savedResult && resultDialog.open) resultDialog.close();
    finishCompletionReview();
  });

  // 저장 상세를 닫으면 목록 버튼으로 포커스를 돌리고 현재 연주 결과창의 기본 표시를 복원한다.
  resultDialog.addEventListener("close", () => {
    if (resultDialog.open) return;
    if (savedResult && board.open && detailTrigger?.isConnected) detailTrigger.focus({ preventScroll: true });
    resultLink.hidden = false;
    resultClose.textContent = resultCloseLabel;
    resultClose.removeAttribute("title");
    resultClose.classList.remove("records-close-icon");
    detailTrigger = null;
    resultRunId = null;
    savedResult = false;
    savePanel.hidden = true;
    finishCompletionReview();
  });
  return {

    /**
     * 새 실행 결과의 표시 문맥을 설정한다.
     * - 인수 : completion : 완료 결과.
     * - 반환값 : 없음.
     */
    showCompletion(completion) {
      pendingCompletion = completion;
      pendingReviewRunId = completion.run.runId;
      latestRunId = completion.run.runId;
      resultRunId = completion.run.runId;
      savedResult = false;
      resultLink.textContent = "Leaderboard";
      resultLink.hidden = false;
      resultClose.textContent = resultCloseLabel;
      resultClose.classList.remove("records-close-icon");
    },
    onStatus,

    /**
     * 같은 창에서 저장하면 열린 목록을 갱신한다.
     * - 인수 : 없음.
     * - 반환값 : 없음.
     */
    onRecordsChanged() {
      if (board.open) void refresh();
    },

    /**
     * 연결 안내를 별도로 표시한다.
     * - 인수 : notice : 연결 상태.
     * - 반환값 : 없음.
     */
    onDbNotice(notice) {
      element<HTMLElement>(board, ".records-db-notice").textContent = ({
        blocked: "Record access is waiting for another tab. Close other tabs using this site.",
        versionchange: "Record storage changed in another tab. Refresh this page if record access fails.",
        closed: "The browser closed record storage. Please retry.",
      })[notice];
    },

    /**
     * 악보 변경으로 이전 응답과 확인을 무효화한다.
     * - 인수 : 없음.
     * - 반환값 : 없음.
     */
    chartChanged() {
      currentChartHash = null;
      pendingCompletion = null;
      pendingReviewRunId = null;
      latestRunId = null;
      detailTrigger = null;
      generation += 1;
      detailGeneration += 1;
      resultRunId = null;
      savePanel.hidden = true;
      if (confirm.open) confirm.close("cancel");
      if (resultDialog.open) resultDialog.close();
      if (board.open) void refresh();
    },
  };
}
