/** 확정 결과만으로 현재/재열람 결과창을 표시한다. */

import type { AppDom } from "../../app_types";
import type { PracticeResult } from "./practice_result_types";
import { renderPracticeGraph } from "../graph/render/practice_graph_ui";

/**
 * 확정 결과를 표시하며 점수나 Full Combo를 재산출하지 않는다.
 * - 인수 : dom : 결과 DOM
 * - 인수 : result : 확정 결과
 * - 반환값 : 없음
 */
export function openPracticeResultDialog(dom: AppDom, result: PracticeResult): void {
  dom.practiceResultDialog.dataset.mode = result.mode;
  // 저장 상세/이전 실행의 조작 버튼이 새 결과에 남지 않게 기본 표시부터 복원한다.
  dom.practiceResultDialog.querySelector("h2")!.textContent = "Practice Result";
  (dom.practiceResultDialog.querySelector(".practice-record-save") as HTMLElement).hidden = true;
  const difficulty = dom.practiceResultDialog.querySelector<HTMLElement>(".result-difficulty")!;
  const trackNames = { basic: "Basic", optional: "Optional", extra: "Extra" };
  difficulty.textContent = result.activeTrackIds.map(id => `${trackNames[id]}.${result.effectiveTrackDifficulty[id]}`).join(" / ") || "—";
  difficulty.title = difficulty.textContent;
  const title = result.title;
  const artist = result.artist;

  // 제목과 그래프는 현재 AppState가 아닌 확정 결과에서 읽는다.
  dom.resultTitle.textContent = title;
  renderPracticeGraph(
    dom.practiceResultDialog,
    result.graph.kind === "data" ? result.graph.data : null,
    result.graph.kind === "error"
  );

  // 이전에 연 결과가 Easy였어도 이번 모드에 맞춰 숨김 상태를 다시 설정한다.
  for (const element of [
    dom.resultTimingAccuracy,
    dom.resultTimingEarlyCount,
    dom.resultTimingLateCount,
    dom.resultTimingBadCount,
    dom.resultTimingMissCount,
  ]) {
    if (element.parentElement) {
      element.parentElement.hidden = result.mode === "easy";
    }
  }

  dom.resultTitle.title = title;
  dom.resultArtist.textContent = artist;
  dom.resultArtist.title = artist;
  dom.resultMode.textContent = ({
    easy: "Easy",
    standard: "Standard",
    pro: "Pro",
  }[result.mode]);

  // 확정된 수치는 표시 정밀도만 조정하고 점수·Full Combo는 재판정하지 않는다.
  dom.resultAccuracy.textContent = formatAccuracyPercent(result.pitchAccuracyPercent);
  dom.resultTimingAccuracy.textContent = result.timingAccuracyPercent === null
    ? "—"
    : formatAccuracyPercent(result.timingAccuracyPercent);
  dom.resultScore.textContent = String(result.totalScore);

  dom.resultPerfectCount.textContent = String(result.pitchCounts.perfect);
  dom.resultOkCount.textContent = String(result.pitchCounts.ok);
  dom.resultBadCount.textContent = String(result.pitchCounts.bad);
  dom.resultMissCount.textContent = String(result.pitchCounts.miss);

  dom.resultTimingEarlyCount.textContent = String(result.timingCounts.early);
  dom.resultTimingLateCount.textContent = String(result.timingCounts.late);
  dom.resultTimingBadCount.textContent = String(result.timingCounts.bad);
  dom.resultTimingMissCount.textContent = String(result.timingCounts.miss);

  dom.resultGlissBonusCount.textContent = String(result.effectCounts.gliss);
  dom.resultVibBonusCount.textContent = String(result.effectCounts.vib);
  dom.resultTremBonusCount.textContent = String(result.effectCounts.trem);
  dom.resultEffectBonusScore.textContent = `+${Math.round(result.effectBonusScore)}`;

  dom.resultBestCombo.textContent = String(result.bestCombo);
  dom.resultFullCombo.hidden = !result.fullCombo;

  if (!dom.practiceResultDialog.open) {
    dom.practiceResultDialog.showModal();
  }
}

/**
 * 정확도를 표시한다.
 * - 인수 : value : 확정 백분율.
 * - 반환값 : 소수 한 자리 문자열.
 */
function formatAccuracyPercent(value: number): string {
  return `${value.toFixed(1)}%`;
}
