/** 그래프 집계의 유효 표본·확정 평균·특이점 계약. 저장 DTO와 표시 보간은 다음 단계다. */

/** 독립적으로 평균과 경계를 유지하는 두 그래프 선. */
export type PracticeGraphSeries = "pitch" | "timing";

/** 상위 입력 변환에서 중복 제거한 유효 원표본. 정확도는 0~1, 시각은 원곡 ms다. */
export type PracticeGraphSample = Readonly<{
  sequence: number;
  atMs: number;
  targetKey: string | number;
  accuracy: number;
  rawError?: number | null;
  errorSource?: "measured" | "trem";
}>;

/** 이동 창 안에서의 순서를 보존하는 내부 표본. */
export type PracticeGraphIndexedSample = PracticeGraphSample & Readonly<{ ordinal: number }>;

/** 중심 창이 확정된 표시 후보. 부족한 평균은 null이며 원표본과 분모를 유지한다. */
export type PracticeGraphAveragePoint = Readonly<{
  series: PracticeGraphSeries;
  segmentId: number;
  sequence: number;
  atMs: number;
  rawAccuracy: number;
  shortMean: number | null;
  longMean: number | null;
  shortSum: number;
  longSum: number;
  shortCount: number;
  longCount: number;
  shortFailureCount: number;
  // 타이밍 2초 초과 연결 단절은 평균 창의 경계와 별개다.
  breakBefore: boolean;
}>;

/** 압축 전에 판별한 실제 실패 범위. 최저점 시각은 평균 위치가 아닌 원표본에서 가져온다. */
export type PracticeGraphFeature = Readonly<{
  series: PracticeGraphSeries;
  segmentId: number;
  kind: "instant" | "drop" | "sustained" | "repeated";
  startMs: number;
  endMs: number;
  atMs: number;
  minimum: number;
  rawError?: number | null;
  errorSource?: "measured" | "trem";
  count: number;
}>;

/** 확정 결과를 다음 단계로 전달한다. 집계기는 연주 전체 출력 배열을 소유하지 않는다. */
export type PracticeGraphAggregateSink = {
  /** 확정 평균을 받는다. - 인수 : point : 평균 후보. - 반환값 : 없음. */
  onPoint(point: PracticeGraphAveragePoint): void;
  /** 확정 특이점을 받는다. - 인수 : feature : 같은 유형 병합까지 끝난 특이점. - 반환값 : 없음. */
  onFeature(feature: PracticeGraphFeature): void;
};

/** 시간순 유효 표본을 받는 한 선의 스트리밍 집계기. */
export type PracticeGraphAggregator = {
  /**
   * 중복 제거한 유효 표본을 넣는다. 보간·무효 표본은 넣지 않는다.
   * - 인수 : sample : 귀속 시각으로 정렬된 표본
   * - 반환값 : 없음
   */
  push(sample: PracticeGraphSample): void;
  /**
   * 해당 시각까지 새 표본이 더 오지 않음을 알린다. noOnset은 경계 대신 이 경로를 사용한다.
   * - 인수 : throughMs : 확정 가능한 원곡 시각
   * - 반환값 : 없음
   */
  advance(throughMs: number): void;
  /**
   * 쉼·미측정·득점 제외·수집 지연 경계에서 남은 평균과 특이점을 확정한다.
   * - 인수 : 없음
   * - 반환값 : 없음. 이후 push는 새 구간으로 처리
   */
  endSegment(): void;
  /** 연주 종료를 확정하고 버퍼를 해제한다. - 인수 : 없음. - 반환값 : 없음. */
  finish(): void;
  /** 시간 창에 남은 표본 수를 검사한다. - 인수 : 없음. - 반환값 : 표본 참조 수. */
  getBufferedSampleCount(): number;
};
