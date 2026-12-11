/** MIDI 대화상자와 독립 import 세션을 연결한다. 앱 교체는 검증 후보 인계 후 callback만 담당한다. */
import type { AppDom, AppState } from "../app_types";
import { isGameModeLocked } from "../game/game_types";
import { syncLeftStatus, syncUiControls } from "../app_ui_sync";
import { createMidiImportSession } from "../../import/midi/session";
import { snapshotMidiLayout, type MidiLayoutSnapshot, type MidiScoreCandidate } from "../../import/midi/scorefile";
import { TRACK_IDS, type TrackId } from "../../core/score/score_definition";
import { midiGroupLabel, midiInstrumentLabel } from "./midi_labels";
import type { MidiGroupSummary } from "../../import/midi/worker_protocol";

/** 앱의 문서 적용 경계. false는 교체 전 실패이며 출력 실패 후에는 true를 반환한다. */
export type MidiBindingSession = {
  getState(): AppState;
  setState(state: AppState): void;
  applyCandidate(candidate: MidiScoreCandidate): boolean;
  beforeOpen(): boolean;
};

/**
 * File 메뉴와 반응형 MIDI 대화상자를 만든다.
 * - 인수 : dom : 기존 앱 DOM
 * - 인수 : app : 상태/잠금 및 검증 후보 적용 callback
 * - 반환값 : 앱 문서 교체 시 대기 후보를 닫는 invalidateDocument 함수
 */
export function bindMidiImport(dom: AppDom, app: MidiBindingSession) {
  const dialog = document.createElement("dialog");
  dialog.className = "midi-dialog";
  dialog.setAttribute("aria-labelledby", "midi-title");
  // 정적 UI만 HTML로 조립하며 파일명/트랙명 등 입력 문자열은 textContent로 넣는다.
  dialog.innerHTML = `<header><div><h2 id="midi-title">MIDI Import (Beta)</h2><p class="midi-subtitle">Turn a MIDI file into your next score.</p></div><button type="button" class="midi-close" aria-label="Close MIDI Import">Close</button></header>
    <section class="midi-file-panel"><div><span class="midi-eyebrow">SOURCE FILE</span><p class="midi-filename">No file selected</p></div><button type="button" class="midi-choose-file">Choose MIDI file</button><input class="midi-file" type="file" accept=".mid,.midi,audio/midi,audio/x-midi" hidden></section>
    <fieldset class="midi-settings"><legend>Score setup</legend>
      <div class="midi-layout-options"><label><input type="radio" name="midi-layout" value="current" checked> Keep current layout</label>
      <label><input type="radio" name="midi-layout" value="full"> Full MIDI range <span class="midi-muted">(0–127)</span></label></div>
      <label class="midi-resolution">Steps per beat <span class="midi-muted">(SPB)</span> <input class="midi-spb" type="number" min="1" max="999" step="1" value="4"></label>
      <label class="midi-string-label" hidden>String <select class="midi-string"></select></label>
    </fieldset>
    <div class="midi-assignment-heading"><h3>Assign parts</h3><p>Select a score track, then choose a MIDI part.</p>
      <label>Group by <select class="midi-grouping"><option value="instrument">Instrument / 악기별</option><option value="track">Original track / 원본 트랙별</option></select></label>
      <p class="midi-grouping-help">For incorrect or split instruments in an exported MIDI, try Original track.</p></div>
    <div class="midi-columns"><section><h4>From MIDI <span class="midi-group-count"></span></h4><div class="midi-groups"></div></section><section><h4>Score tracks</h4><div class="midi-targets"></div><p class="midi-help">Release a part before assigning it to another track.</p></section></div>
    <p class="midi-status" role="status" aria-live="polite"></p>
    <section class="midi-confirmation" hidden><h3>Confirm this conversion</h3><p class="midi-warning"></p><details><summary>Excluded pitches</summary><div class="midi-excluded"></div></details>
      <button type="button" class="midi-approve">Continue</button><button type="button" class="midi-reject">Cancel conversion</button></section>
    <footer><span class="midi-footer-hint">Convert to review, then import.</span><div class="midi-actions"><button type="button" class="midi-cancel">Cancel work</button><button type="button" class="midi-convert">Convert</button><button type="button" class="midi-apply">Import</button></div></footer>`;
  document.body.append(dialog);
  /**
   * 내부 정적 요소를 조회한다.
   * - 인수 : selector : dialog 안 CSS 선택자
   * - 반환값 : 해당 요소
   */
  function element<T extends HTMLElement>(selector: string): T { return dialog.querySelector<T>(selector)!; }
  /**
   * 입력 문자열을 제목/악기/식별값으로 나누어 안전하게 표시한다.
   * - 인수 : group : 표시할 입력 그룹
   * - 반환값 : 그룹 요약 요소
   */
  function groupDescription(group: MidiGroupSummary): HTMLElement {
    const content = document.createElement("span");
    content.className = "midi-group-description";
    const title = document.createElement("strong");
    title.textContent = group.trackName;
    const instrument = document.createElement("span");
    instrument.className = "midi-group-instrument";
    instrument.textContent = `${midiInstrumentLabel(group)} · ${group.noteCount.toLocaleString()} ${group.noteCount === 1 ? "note" : "notes"}`;
    const identifiers = document.createElement("small");
    identifiers.textContent = `Track ${group.trackIndex + 1} · Ch ${group.channel + 1} · Port ${group.port} · Bank ${group.bankMsb}:${group.bankLsb} · PC ${group.program + 1}`;
    if (group.grouping === "track") identifiers.textContent = `Track ${group.trackIndex + 1} · ${group.assignable ? "Melodic notes across channels" : "Percussion only"}`;
    content.append(title, instrument, identifiers);
    return content;
  }
  const fileInput = element<HTMLInputElement>(".midi-file");
  const spb = element<HTMLInputElement>(".midi-spb");
  const stringSelect = element<HTMLSelectElement>(".midi-string");
  const status = element(".midi-status");
  const convertButton = element<HTMLButtonElement>(".midi-convert");
  const importButton = element<HTMLButtonElement>(".midi-apply");
  const settings = element<HTMLFieldSetElement>(".midi-settings");
  let session = createMidiImportSession();
  let snapshot: MidiLayoutSnapshot;
  let baseDocument: AppState["document"] | null = null;
  let lock: AppState["busy"] | null = null;
  let target: TrackId = "basic";
  let assignments: Partial<Record<TrackId, string>> = {};
  let operation = 0;
  let busy = false;

  /**
   * 이 대화상자가 획득한 busy만 해제하고 세션과 표시를 닫는다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  function close() {
    operation++;
    session.close();
    baseDocument = null;
    busy = false;
    if (dialog.open) dialog.close();
    if (app.getState().busy === lock) app.setState({ ...app.getState(), busy: { kind: "idle" } });
    lock = null;
    syncLeftStatus(dom, app.getState());
    syncUiControls(dom, app.getState());
  }

  /**
   * 문서 교체가 발생하면 이전 layout/후보를 폐기한다.
   * - 인수 : 없음
   * - 반환값 : 현재 문서와 열린 세션이 여전히 같은지 여부
   */
  function current(): boolean {
    if (!dialog.open || baseDocument === null) return false;
    if (app.getState().document !== baseDocument || isGameModeLocked(app.getState().gameMode)) { close(); return false; }
    return true;
  }

  /**
   * 그룹/배정/세션 요약과 버튼 상태를 갱신한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  function refresh() {
    const view = session.getState();
    const groups = view.source?.groups ?? [];
    const list = element(".midi-groups");
    list.replaceChildren();
    for (const group of groups) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "midi-group";
      button.dataset.groupId = group.id;
      const assigned = TRACK_IDS.find(id => assignments[id] === group.id);
      button.append(groupDescription(group));
      if (assigned) {
        const badge = document.createElement("span");
        badge.className = "midi-assigned-badge";
        badge.textContent = `→ ${assigned[0].toUpperCase() + assigned.slice(1)}`;
        button.append(badge);
      }
      button.dataset.assigned = String(assigned !== undefined);
      button.disabled = busy || !group.assignable || assigned !== undefined;
      button.onclick = () => { if (!current()) return; assignments[target] = group.id; changed(); };
      list.append(button);
    }
    if (!groups.length) list.textContent = view.source ? "No positive-length notes available. Choose another file." : "Choose a MIDI file.";
    list.classList.toggle("midi-empty", groups.length === 0);
    element(".midi-group-count").textContent = groups.length ? String(groups.length) : "";
    const targets = element(".midi-targets");
    targets.replaceChildren();
    for (const id of TRACK_IDS) {
      const card = document.createElement("div");
      card.className = "midi-target";
      card.dataset.selected = String(target === id);
      const select = document.createElement("button");
      select.type = "button";
      select.dataset.trackId = id;
      select.textContent = id[0].toUpperCase() + id.slice(1);
      select.setAttribute("aria-pressed", String(target === id));
      select.disabled = busy;
      select.onclick = () => { target = id; refresh(); element<HTMLButtonElement>(`[data-track-id="${id}"]`).focus(); };
      const name = document.createElement("div");
      name.className = "midi-target-name";
      const group = groups.find(g => g.id === assignments[id]);
      if (group) name.append(groupDescription(group));
      else name.textContent = "Unassigned";
      const release = document.createElement("button");
      release.type = "button";
      release.textContent = "Release";
      release.setAttribute("aria-label", `Release ${id}`);
      release.className = "midi-release";
      release.disabled = busy || !group;
      release.onclick = () => { delete assignments[id]; changed(); };
      const heading = document.createElement("div");
      heading.className = "midi-target-heading";
      heading.append(select, release);
      card.append(heading, name);
      targets.append(card);
    }
    settings.disabled = busy;
    fileInput.disabled = busy;
    element<HTMLSelectElement>(".midi-grouping").disabled = busy;
    element<HTMLButtonElement>(".midi-choose-file").disabled = busy;
    const full = element<HTMLInputElement>('input[value="full"]').checked;
    element(".midi-string-label").hidden = full || snapshot.instData.strings.length < 2;
    convertButton.disabled = busy || !groups.length || !Object.keys(assignments).length;
    importButton.disabled = busy || view.phase !== "ready";
    element<HTMLButtonElement>(".midi-cancel").disabled = !busy;
    element(".midi-cancel").hidden = !busy;
    dialog.dataset.phase = busy ? "working" : view.phase;
    element(".midi-footer-hint").textContent = view.phase === "ready" ? "Ready — Import replaces the current score." : "Convert to review, then import.";
    element(".midi-confirmation").hidden = view.phase !== "confirming";
    const summary = view.summary;
    if (summary) {
      const excluded = summary.excluded.reduce((n, item) => n + item.count, 0);
      status.replaceChildren();
      const metrics = [
        ["Duration", summary.durationSeconds < 60 ? `${summary.durationSeconds.toFixed(2)} s` : `${Math.floor(summary.durationSeconds / 60)}:${Math.floor(summary.durationSeconds % 60).toString().padStart(2, "0")}`],
        ["Notes kept", summary.noteCount.toLocaleString()], ["Excluded", excluded.toLocaleString()],
        ["Columns", summary.columnCount.toLocaleString()], ["Score size", `${(summary.jsonBytes / 1048576).toFixed(2)} MiB`],
      ];
      for (const [label, value] of metrics) {
        const metric = document.createElement("span");
        const caption = document.createElement("small");
        caption.textContent = label;
        const number = document.createElement("strong");
        number.textContent = value;
        metric.append(caption, number);
        status.append(metric);
      }
      const reasons = [];
      if (summary.confirmations.duration) reasons.push("Duration exceeds 20 minutes.");
      if (summary.confirmations.columns) reasons.push("More than 10,000 columns.");
      if (summary.confirmations.bytes) reasons.push("Score JSON exceeds 8 MiB.");
      if (excluded) reasons.push(`${excluded} notes have no row in the selected layout and will be excluded; ${summary.noteCount} remain.`);
      element(".midi-warning").textContent = reasons.join(" ");
      const detail = element(".midi-excluded");
      detail.replaceChildren();
      for (const item of summary.excluded) {
        const line = document.createElement("p");
        const group = groups.find(g => g.id === item.groupId)!;
        line.textContent = `${midiGroupLabel(group)} · MIDI ${item.pitch}: ${item.count} notes`;
        detail.append(line);
      }
      element<HTMLDetailsElement>(".midi-confirmation details").hidden = excluded === 0;
    } else status.textContent = view.error?.message ?? (busy ? "Processing MIDI…" : view.source ? `${view.source.durationSeconds.toFixed(2)} s · Assign groups, then Convert.` : "");
    if (busy) status.textContent = "Processing MIDI… You can cancel this work.";
  }

  /**
   * 설정 변경은 후보/승인을 없애고 명시적 재변환을 기다린다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  function changed() { if (!current()) return; operation++; session.invalidate(); refresh(); }

  /**
   * 현재 UI 작업만 결과를 표시하고 닫힌 창의 응답은 무시한다.
   * - 인수 : task : 세션 작업
   * - 반환값 : 완료 Promise
   */
  async function run(task: () => Promise<unknown>) {
    if (!current() || busy) return;
    const token = ++operation;
    let failure = "";
    busy = true;
    refresh();
    try { await task(); }
    catch { failure = "MIDI operation failed. Please retry."; }
    finally {
      if (token === operation && current()) {
        busy = false;
        refresh();
        if (failure) status.textContent = failure;
        if (session.getState().phase === "confirming") element(".midi-approve").focus();
        else if (session.getState().phase === "ready") importButton.focus();
      }
    }
  }

  dom.midiImportButton.addEventListener("click", () => {
    const state = app.getState();
    if (state.busy.kind !== "idle" || isGameModeLocked(state.gameMode) || dom.layoutDialog.open || dialog.open || !app.beforeOpen()) return;
    session.close();
    session = createMidiImportSession();
    baseDocument = app.getState().document;
    snapshot = snapshotMidiLayout(baseDocument.score);
    assignments = {};
    target = "basic";
    element<HTMLSelectElement>(".midi-grouping").value = "instrument";
    busy = false;
    spb.value = "4";
    element<HTMLInputElement>('input[value="current"]').checked = true;
    stringSelect.replaceChildren(new Option("Select string", ""), ...snapshot.instData.strings.map(s => new Option(s.stringName, s.stringId)));
    fileInput.value = "";
    element(".midi-filename").textContent = "No file selected";
    lock = { kind: "loadingScore", message: "MIDI Import — close or import to return to the score." };
    app.setState({ ...app.getState(), busy: lock });
    syncLeftStatus(dom, app.getState());
    syncUiControls(dom, app.getState());
    refresh();
    dialog.showModal();
    element(".midi-choose-file").focus();
  });
  element(".midi-choose-file").onclick = () => fileInput.click();
  element<HTMLSelectElement>(".midi-grouping").onchange = () => {
    assignments = {};
    const mode = element<HTMLSelectElement>(".midi-grouping").value === "track" ? "track" : "instrument";
    void run(() => session.regroup(mode));
  };
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.item(0);
    fileInput.value = ""; // 같은 파일을 다시 선택해도 change가 발생하도록 초기화한다.
    if (!file || !current()) return;
    assignments = {};
    element(".midi-filename").textContent = file.name;
    void run(() => session.load(file));
  });
  settings.addEventListener("input", changed);
  settings.addEventListener("change", changed);
  convertButton.onclick = () => {
    if (!spb.checkValidity() || !Number.isInteger(spb.valueAsNumber)) { spb.reportValidity(); return; }
    const full = element<HTMLInputElement>('input[value="full"]').checked;
    if (!full && snapshot.instData.strings.length > 1 && !stringSelect.value) { status.textContent = "Select a destination string."; stringSelect.focus(); return; }
    void run(() => session.convert({
      layout: full ? { mode: "full" } : { mode: "current", snapshot, stringId: stringSelect.value || undefined },
      assignments: TRACK_IDS.flatMap(trackId => assignments[trackId] ? [{ trackId, groupId: assignments[trackId]! }] : []),
      stepsPerBeat: spb.valueAsNumber,
    }));
  };
  element(".midi-approve").onclick = () => { const id = session.getState().summary?.candidateId; if (id !== undefined) void run(() => session.confirm(id, true)); };
  element(".midi-reject").onclick = () => { const id = session.getState().summary?.candidateId; if (id !== undefined) void run(() => session.confirm(id, false)); };
  element(".midi-cancel").onclick = () => { operation++; session.cancel(); busy = false; refresh(); };
  importButton.onclick = () => {
    if (!current() || busy) return;
    const id = session.getState().summary?.candidateId;
    const candidate = id === undefined ? null : session.takeCandidate(id);
    if (!candidate) return;
    app.applyCandidate(candidate);
    close();
  };
  element(".midi-close").onclick = close;
  dialog.addEventListener("cancel", event => { event.preventDefault(); close(); });
  dialog.addEventListener("close", () => { if (baseDocument !== null && !dialog.open) close(); });
  window.addEventListener("pagehide", close);
  return { invalidateDocument: () => { if (dialog.open) current(); } };
}
