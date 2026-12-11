/** 단계 0의 수기 기대값. 제품 MIDI 변환기 없이 출력 표현과 정책 산술을 검증한다. */

/** 기약 여부와 무관한 정확한 유리수 [분자, 양의 분모]. */
export type Fraction = readonly [number, number];
/** MIDI 음정과 시작/배타적 종료의 칸 위치. 원본 delta tick이 아니다. */
export type NoteInterval = readonly [midi: number, start: Fraction, end: Fraction];
/** 생성할 note 셀의 음정 행, 정수 열, rawText. */
export type ExpectedCell = readonly [midi: number, col: number, rawText: string];
/** 시각 경계 검산에 사용할 원본 SMF의 시간 관련 입력. tempo 값 단위는 us/quarter다. */
export type MidiTimingInput = {
  ppq: number;
  endTick: number;
  tempo: readonly (readonly [tick: number, microsecondsPerQuarter: number])[];
  meter?: readonly (readonly [tick: number, numerator: number, denominator: number])[];
  durationSeconds: number;
};
/** 원본 정규화 결과와 기대 출력. 이 입력을 실제로 변환하는 검사는 단계 3/4에 연결한다. */
export type OutputFixture = {
  id: string;
  purpose: string;
  sourceNotes: readonly NoteInterval[];
  sourceEnd: Fraction;
  sourceTiming?: string;
  sourceMidiTiming?: MidiTimingInput;
  expected: {
    columns: number;
    cells: readonly ExpectedCell[];
    notes: readonly NoteInterval[];
    rests?: readonly (readonly [Fraction, Fraction])[];
    tuplets?: readonly (readonly [col: number, division: number])[];
    bpm?: string;
    bpmChanges?: readonly (readonly [col: number, value: string])[];
    bpbChanges?: readonly (readonly [col: number, value: string])[];
    durationSeconds?: number;
    mode: 'normal' | 'approximate';
  };
};

/** 고정 rawText와 음 구간. 생성 알고리즘으로 기대값을 역산하지 않는다. */
export const outputFixtures: readonly OutputFixture[] = [
  {
    id: 'Q01-integer-jitter', purpose: '작은 흔들림을 정수 칸으로 정리하되 두 발음 유지',
    sourceNotes: [[60, [1, 50], [49, 50]], [60, [51, 50], [99, 50]]], sourceEnd: [2, 1],
    expected: { columns: 2, cells: [[60, 0, 'C4'], [60, 1, 'C4']], notes: [[60, [0, 1], [1, 1]], [60, [1, 1], [2, 1]]], mode: 'normal' },
  },
  {
    id: 'Q02-half-start', purpose: '반 칸 시작 후 일반 hold 연결',
    sourceNotes: [[60, [1, 2], [3, 1]]], sourceEnd: [3, 1],
    expected: { columns: 3, cells: [[60, 0, '/2(|C4@n(60))'], [60, 1, '-'], [60, 2, '-']], notes: [[60, [1, 2], [3, 1]]], rests: [[[0, 1], [1, 2]]], tuplets: [[0, 2]], mode: 'normal' },
  },
  {
    id: 'Q03-half-end', purpose: '일반 hold에서 반 칸 종료 슬롯으로 연결',
    sourceNotes: [[60, [0, 1], [5, 2]]], sourceEnd: [5, 2],
    expected: { columns: 3, cells: [[60, 0, 'C4'], [60, 1, '-'], [60, 2, '/2(-@n(60)|)']], notes: [[60, [0, 1], [5, 2]]], rests: [[[5, 2], [3, 1]]], tuplets: [[2, 2]], durationSeconds: 0.375, mode: 'normal' },
  },
  {
    id: 'Q04-triplet-first-rest', purpose: '음표 두 개와 선행 쉼으로 셋잇단 표현',
    sourceNotes: [[60, [1, 3], [2, 3]], [60, [2, 3], [1, 1]]], sourceEnd: [1, 1],
    expected: { columns: 1, cells: [[60, 0, '/3(|C4@n(60)|C4@n(60))']], notes: [[60, [1, 3], [2, 3]], [60, [2, 3], [1, 1]]], rests: [[[0, 1], [1, 3]]], tuplets: [[0, 3]], mode: 'normal' },
  },
  {
    id: 'Q05-triplet-middle-rest', purpose: '중간 한 슬롯 쉼을 음 개수와 별개로 유지',
    sourceNotes: [[60, [0, 1], [1, 3]], [60, [2, 3], [1, 1]]], sourceEnd: [1, 1],
    expected: { columns: 1, cells: [[60, 0, '/3(C4@n(60)||C4@n(60))']], notes: [[60, [0, 1], [1, 3]], [60, [2, 3], [1, 1]]], rests: [[[1, 3], [2, 3]]], tuplets: [[0, 3]], mode: 'normal' },
  },
  {
    id: 'Q06-triplet-last-rest', purpose: '셋잇단 내부 hold와 마지막 쉼',
    sourceNotes: [[60, [0, 1], [2, 3]]], sourceEnd: [1, 1],
    expected: { columns: 1, cells: [[60, 0, '/3(C4@n(60)|-@n(60)|)']], notes: [[60, [0, 1], [2, 3]]], rests: [[[2, 3], [1, 1]]], tuplets: [[0, 3]], mode: 'normal' },
  },
  {
    id: 'Q07-quarter-boundaries', purpose: '양 끝 분수와 장음 중간 일반 hold',
    sourceNotes: [[60, [1, 4], [11, 4]]], sourceEnd: [3, 1],
    expected: { columns: 3, bpm: '15', cells: [[60, 0, '/4(|C4@n(60)|-@n(60)|-@n(60))'], [60, 1, '-'], [60, 2, '/4(-@n(60)|-@n(60)|-@n(60)|)']], notes: [[60, [1, 4], [11, 4]]], rests: [[[0, 1], [1, 4]], [[11, 4], [3, 1]]], tuplets: [[0, 4], [2, 4]], mode: 'normal' },
  },
  {
    id: 'Q08-two-notes-one-cell', purpose: '같은 행·칸의 두 음과 두 쉼을 하나의 셀로 생성',
    sourceNotes: [[60, [0, 1], [1, 4]], [60, [1, 2], [3, 4]]], sourceEnd: [1, 1],
    expected: { columns: 1, cells: [[60, 0, '/4(C4@n(60)||C4@n(60)|)']], notes: [[60, [0, 1], [1, 4]], [60, [1, 2], [3, 4]]], rests: [[[1, 4], [1, 2]], [[3, 4], [1, 1]]], tuplets: [[0, 4]], mode: 'normal' },
  },
  {
    id: 'Q09-two-fractional-edges', purpose: '두 칸에 걸친 슬롯 hold 연결',
    sourceNotes: [[60, [49, 100], [151, 100]]], sourceEnd: [2, 1],
    expected: { columns: 2, cells: [[60, 0, '/2(|C4@n(60))'], [60, 1, '/2(-@n(60)|)']], notes: [[60, [1, 2], [3, 2]]], rests: [[[0, 1], [1, 2]], [[3, 2], [2, 1]]], tuplets: [[0, 2], [1, 2]], mode: 'normal' },
  },
  {
    id: 'Q10-gap-collapse-keeps-attack', purpose: '0.02칸 쉼 소실과 별개 재발음 보존',
    sourceNotes: [[60, [0, 1], [49, 100]], [60, [51, 100], [1, 1]]], sourceEnd: [1, 1],
    expected: { columns: 1, cells: [[60, 0, '/2(C4@n(60)|C4@n(60))']], notes: [[60, [0, 1], [1, 2]], [60, [1, 2], [1, 1]]], tuplets: [[0, 2]], mode: 'normal' },
  },
  {
    id: 'Q11-source-overlap-first', purpose: '원본 실제 중첩을 양자화 전에 합쳐 중간 재발음 방지',
    sourceNotes: [[60, [0, 1], [51, 100]], [60, [1, 2], [3, 2]]], sourceEnd: [2, 1],
    expected: { columns: 2, cells: [[60, 0, 'C4'], [60, 1, '/2(-@n(60)|)']], notes: [[60, [0, 1], [3, 2]]], rests: [[[3, 2], [2, 1]]], tuplets: [[1, 2]], mode: 'normal' },
  },
  {
    id: 'Q12-start-snaps-to-cell-edge', purpose: '0.98 시작을 공유 경계 1로 이동해 다음 칸에서 발음',
    sourceNotes: [[60, [49, 50], [37, 25]]], sourceEnd: [2, 1],
    expected: { columns: 2, cells: [[60, 1, '/2(C4@n(60)|)']], notes: [[60, [1, 1], [3, 2]]], rests: [[[3, 2], [2, 1]]], tuplets: [[1, 2]], mode: 'normal' },
  },
  {
    id: 'Q13-neighbor-cell-reattack', purpose: '공유 경계의 쉼이 없어져도 앞뒤 슬롯을 hold로 합치지 않음',
    sourceNotes: [[60, [1, 2], [99, 100]], [60, [101, 100], [3, 2]]], sourceEnd: [2, 1],
    expected: { columns: 2, cells: [[60, 0, '/2(|C4@n(60))'], [60, 1, '/2(C4@n(60)|)']], notes: [[60, [1, 2], [1, 1]], [60, [1, 1], [3, 2]]], rests: [[[0, 1], [1, 2]], [[3, 2], [2, 1]]], tuplets: [[0, 2], [1, 2]], mode: 'normal' },
  },
  {
    id: 'Q14-sixth-slow-tempo', purpose: '20ms 상한이 작동하는 느린 곡에서 6분할 선택',
    sourceNotes: [[60, [1, 6], [1, 3]]], sourceEnd: [1, 1],
    expected: { columns: 1, bpm: '15', cells: [[60, 0, '/6(|C4@n(60)||||)']], notes: [[60, [1, 6], [1, 3]]], tuplets: [[0, 6]], mode: 'normal' },
  },
  {
    id: 'Q15-fifth-extra-candidate', purpose: '기본 후보가 20ms를 넘는 경우 추가 5분할',
    sourceNotes: [[60, [1, 5], [2, 5]]], sourceEnd: [1, 1],
    expected: { columns: 1, bpm: '15', cells: [[60, 0, '/5(|C4@n(60)|||)']], notes: [[60, [1, 5], [2, 5]]], tuplets: [[0, 5]], mode: 'normal' },
  },
  {
    id: 'Q16-seventh-extra-candidate', purpose: '기본 후보와 5분할 실패 후 7분할',
    sourceNotes: [[60, [1, 7], [2, 7]]], sourceEnd: [1, 1],
    expected: { columns: 1, bpm: '15', cells: [[60, 0, '/7(|C4@n(60)|||||)']], notes: [[60, [1, 7], [2, 7]]], tuplets: [[0, 7]], mode: 'normal' },
  },
  {
    id: 'Q17-tiny-positive-fallback', purpose: '허용 오차 밖이라도 양수 음을 삭제하지 않고 한 슬롯으로 근사',
    sourceNotes: [[60, [1, 100], [1, 50]]], sourceEnd: [1, 1],
    expected: { columns: 1, cells: [[60, 0, '/7(C4@n(60)||||||)']], notes: [[60, [0, 1], [1, 7]]], tuplets: [[0, 7]], mode: 'approximate' },
  },
  {
    id: 'Q18-mixed-adjacent-divisions', purpose: '인접 칸의 분할이 달라도 정수 경계에서 hold 연결',
    sourceNotes: [[60, [1, 2], [4, 3]]], sourceEnd: [2, 1],
    expected: { columns: 2, cells: [[60, 0, '/2(|C4@n(60))'], [60, 1, '/3(-@n(60)||)']], notes: [[60, [1, 2], [4, 3]]], tuplets: [[0, 2], [1, 3]], mode: 'normal' },
  },
  {
    id: 'Q19-full-range-chord', purpose: 'MIDI 0과 127의 동시 음은 서로 다른 행에서 유지',
    sourceNotes: [[0, [0, 1], [1, 1]], [127, [0, 1], [1, 1]]], sourceEnd: [1, 1],
    expected: { columns: 1, cells: [[0, 0, 'C\\-1'], [127, 0, 'G9']], notes: [[0, [0, 1], [1, 1]], [127, [0, 1], [1, 1]]], mode: 'normal' },
  },
  {
    id: 'Q20-tiny-note-across-integer', purpose: '양 경계가 정수 1로 붕괴하는 독립 반올림을 피하고 동률은 앞 배치',
    sourceNotes: [[60, [49, 50], [51, 50]]], sourceEnd: [2, 1],
    expected: { columns: 2, cells: [[60, 0, '/7(||||||C4@n(60))']], notes: [[60, [6, 7], [1, 1]]], tuplets: [[0, 7]], mode: 'approximate' },
  },
  {
    id: 'Q21-tiny-note-valid-fifth', purpose: '기본 후보 실패 후 5분할이 정상 오차를 만족하면 더 정확한 7분할보다 우선',
    sourceNotes: [[60, [49, 100], [51, 100]]], sourceEnd: [1, 1],
    expected: { columns: 1, cells: [[60, 0, '/5(||C4@n(60)||)']], notes: [[60, [2, 5], [3, 5]]], tuplets: [[0, 5]], mode: 'normal' },
  },
  {
    id: 'E01-exact-integer-end', purpose: '정확한 끝에 무조건 한 열 추가하지 않음',
    sourceNotes: [[60, [0, 1], [1, 1]]], sourceEnd: [2, 1],
    sourceMidiTiming: { ppq: 480, endTick: 240, tempo: [], durationSeconds: 0.25 },
    expected: { columns: 2, cells: [[60, 0, 'C4']], notes: [[60, [0, 1], [1, 1]]], durationSeconds: 0.25, mode: 'normal' },
  },
  {
    id: 'E02-tempo-at-exact-eot', purpose: 'EOT 정확한 위치의 값은 길이 증가 근거가 아님',
    sourceNotes: [[60, [0, 1], [1, 1]]], sourceEnd: [2, 1], sourceTiming: 'BPM120, original end=2, BPM60 at 2 (zero duration)',
    sourceMidiTiming: { ppq: 480, endTick: 240, tempo: [[240, 1000000]], durationSeconds: 0.25 },
    expected: { columns: 2, cells: [[60, 0, 'C4']], notes: [[60, [0, 1], [1, 1]]], durationSeconds: 0.25, mode: 'normal' },
  },
  {
    id: 'E03-late-slow-tempo-padding', purpose: '끝으로 반올림된 느린 tempo를 포함해 조기 종료 보완',
    sourceNotes: [[60, [0, 1], [1, 1]]], sourceEnd: [2, 1], sourceTiming: 'BPM120 until 1.8, then BPM60; source duration=0.275s',
    sourceMidiTiming: { ppq: 480, endTick: 240, tempo: [[216, 1000000]], durationSeconds: 0.275 },
    expected: { columns: 3, bpmChanges: [[2, '60']], cells: [[60, 0, 'C4']], notes: [[60, [0, 1], [1, 1]]], durationSeconds: 0.5, mode: 'normal' },
  },
  {
    id: 'E04-late-fast-tempo-no-padding', purpose: '기본 끝이 이미 원본 이상이면 끝 열의 변화를 위해 추가하지 않음',
    sourceNotes: [[60, [0, 1], [1, 1]]], sourceEnd: [2, 1], sourceTiming: 'BPM120 until 1.8, then BPM240; source duration=0.2375s',
    sourceMidiTiming: { ppq: 480, endTick: 240, tempo: [[216, 250000]], durationSeconds: 0.2375 },
    expected: { columns: 2, cells: [[60, 0, 'C4']], notes: [[60, [0, 1], [1, 1]]], durationSeconds: 0.25, mode: 'normal' },
  },
  {
    id: 'E05-source-output-time-separation', purpose: 'note 이동 0ms와 전역 정수화 50ms를 구분',
    sourceNotes: [[60, [1, 1], [2, 1]]], sourceEnd: [2, 1], sourceTiming: 'BPM120 until 0.4, then BPM60; source note 0.2s..0.45s',
    sourceMidiTiming: { ppq: 480, endTick: 240, tempo: [[48, 1000000]], durationSeconds: 0.45 },
    expected: { columns: 2, bpm: '60', cells: [[60, 1, 'C4']], notes: [[60, [1, 1], [2, 1]]], durationSeconds: 0.5, mode: 'normal' },
  },
  {
    id: 'E06-denominator-change', purpose: 'PPQ480에서 4/4→6/8 변경, BPM120→240 환산',
    sourceNotes: [[60, [0, 1], [12, 1]]], sourceEnd: [12, 1], sourceTiming: 'PPQ480, u500000; 4/4 until tick480, 6/8 until EOT960; continuous col4..12',
    sourceMidiTiming: { ppq: 480, endTick: 960, tempo: [], meter: [[480, 6, 8]], durationSeconds: 1 },
    expected: { columns: 12, bpmChanges: [[4, '240']], bpbChanges: [[4, '6']], cells: [[60, 0, 'C4'], [60, 1, '-'], [60, 2, '-'], [60, 3, '-'], [60, 4, '-'], [60, 5, '-'], [60, 6, '-'], [60, 7, '-'], [60, 8, '-'], [60, 9, '-'], [60, 10, '-'], [60, 11, '-']], notes: [[60, [0, 1], [12, 1]]], durationSeconds: 1, mode: 'normal' },
  },
  {
    id: 'E07-decimal-bpm-roundtrip', purpose: 'tempo 500001us의 BPM을 소수 자릿수 절삭 없이 저장',
    sourceNotes: [[60, [0, 1], [1, 1]]], sourceEnd: [8, 1],
    sourceMidiTiming: { ppq: 480, endTick: 960, tempo: [[0, 500001]], durationSeconds: 1.000002 },
    expected: { columns: 8, bpm: '119.99976000048', cells: [[60, 0, 'C4']], notes: [[60, [0, 1], [1, 1]]], durationSeconds: 1.000002, mode: 'normal' },
  },
];

/** 후보별 수기 경계 오차. 후보 탐색기가 아니라 주어진 후보의 순위 산술 검사에 사용한다. */
export type RankedCandidate = {
  id: string;
  division: number;
  errors: readonly { col: Fraction; ms: Fraction }[];
  positions: readonly Fraction[];
};
/** 경계 전체의 max 정규화 오차·기본 후보 우선·동률 비교 기대값. */
export type RankingFixture = {
  id: string;
  candidates: readonly RankedCandidate[];
  expectedId: string;
  expectedMode: 'normal' | 'approximate';
};

/** 순서가 섞인 후보에서 결정적인 결과를 검증한다. 오차는 절댓값이다. */
export const rankingFixtures: readonly RankingFixture[] = [
  { id: 'R01-basic-before-extra', candidates: [
    { id: 'exact-five', division: 5, errors: [{ col: [0, 1], ms: [0, 1] }], positions: [[1, 5]] },
    { id: 'near-six', division: 6, errors: [{ col: [1, 30], ms: [25, 6] }], positions: [[1, 6]] },
  ], expectedId: 'near-six', expectedMode: 'normal' },
  { id: 'R02-inclusive-col-limit', candidates: [
    { id: 'integer', division: 1, errors: [{ col: [1, 10], ms: [25, 2] }], positions: [[0, 1]] },
  ], expectedId: 'integer', expectedMode: 'normal' },
  { id: 'R03-inclusive-ms-limit', candidates: [
    { id: 'integer', division: 1, errors: [{ col: [1, 50], ms: [20, 1] }], positions: [[0, 1]] },
  ], expectedId: 'integer', expectedMode: 'normal' },
  { id: 'R04-ms-limit-not-average', candidates: [
    { id: 'one-bad-edge', division: 1, errors: [{ col: [0, 1], ms: [0, 1] }, { col: [21, 1000], ms: [21, 1] }], positions: [[0, 1], [1, 1]] },
    { id: 'all-pass', division: 2, errors: [{ col: [1, 100], ms: [10, 1] }, { col: [1, 100], ms: [10, 1] }], positions: [[0, 1], [1, 2]] },
  ], expectedId: 'all-pass', expectedMode: 'normal' },
  { id: 'R05-both-dimensions-required', candidates: [
    { id: 'col-too-far', division: 1, errors: [{ col: [100001, 1000000], ms: [1, 1] }], positions: [[0, 1]] },
    { id: 'passes', division: 2, errors: [{ col: [1, 20], ms: [5, 1] }], positions: [[1, 2]] },
  ], expectedId: 'passes', expectedMode: 'normal' },
  { id: 'R06-fallback-normalized-max', candidates: [
    { id: 'small-col-large-ms', division: 2, errors: [{ col: [11, 100], ms: [40, 1] }], positions: [[1, 2]] },
    { id: 'balanced', division: 3, errors: [{ col: [3, 20], ms: [25, 1] }], positions: [[1, 3]] },
  ], expectedId: 'balanced', expectedMode: 'approximate' },
  { id: 'R07-fallback-division-tie', candidates: [
    { id: 'five', division: 5, errors: [{ col: [1, 5], ms: [25, 1] }], positions: [[1, 5]] },
    { id: 'six', division: 6, errors: [{ col: [1, 5], ms: [25, 1] }], positions: [[1, 6]] },
  ], expectedId: 'six', expectedMode: 'approximate' },
  { id: 'R08-same-division-sum', candidates: [
    { id: 'larger-sum', division: 7, errors: [{ col: [1, 5], ms: [25, 1] }, { col: [3, 20], ms: [75, 4] }], positions: [[0, 1], [2, 7]] },
    { id: 'smaller-sum', division: 7, errors: [{ col: [1, 5], ms: [25, 1] }, { col: [1, 10], ms: [25, 2] }], positions: [[0, 1], [1, 7]] },
  ], expectedId: 'smaller-sum', expectedMode: 'approximate' },
  { id: 'R09-same-score-lexical-boundaries', candidates: [
    { id: 'later', division: 2, errors: [{ col: [1, 20], ms: [25, 4] }], positions: [[1, 2], [1, 1]] },
    { id: 'earlier', division: 2, errors: [{ col: [1, 20], ms: [25, 4] }], positions: [[0, 1], [1, 2]] },
  ], expectedId: 'earlier', expectedMode: 'normal' },
];

/** 단계 5/6에서 실제 세션에 연결할 동작 시나리오. 단계 0은 목록의 형식만 확인한다. */
export const sessionFixtures = [
  { id: 'S01-before-decode-failure', actions: ['open', 'choose-malformed-file'], document: 'old', candidate: 'none', next: 'choose-file' },
  { id: 'S02-before-semantic-failure', actions: ['open', 'convert-invalid-candidate'], document: 'old', candidate: 'none', next: 'correct-settings' },
  { id: 'S03-cancel-worker', actions: ['convert', 'cancel', 'late-worker-result'], document: 'old', candidate: 'none', next: 'ignore-late-result' },
  { id: 'S04-change-after-approval', actions: ['convert', 'approve', 'change-spb'], document: 'old', candidate: 'invalidated', next: 'convert-and-confirm-again' },
  { id: 'S05-reject-confirmation', actions: ['convert', 'reject-large-score'], document: 'old', candidate: 'unapproved', next: 'no-import' },
  { id: 'S06-render-failure-after-commit', actions: ['valid-import', 'commit', 'render-throws'], document: 'new', candidate: 'applied', next: 'error-and-recovery' },
  { id: 'S07-piano-failure-after-commit', actions: ['valid-import', 'commit', 'piano-prepare-fails'], document: 'new', candidate: 'applied', next: 'retry-or-change-tone' },
  { id: 'S08-empty-result', actions: ['assign', 'exclude-all-pitches', 'convert'], document: 'old', candidate: 'none', next: 'change-assignment-or-layout' },
  { id: 'S09-one-combined-confirmation', actions: ['convert-over-20m-10000cols-8MiB', 'approve', 'import-unchanged-candidate'], document: 'new', candidate: 'applied', next: 'no-duplicate-confirmation' },
  { id: 'S10-stale-document', actions: ['convert', 'document-generation-changes', 'import'], document: 'current', candidate: 'invalidated', next: 'no-stale-commit' },
] as const;

/** 7분할 상한의 실패 기대값. 서로 다른 여덟 발음을 한 칸 밖으로 밀어내지 않는다. */
export const denseFailureFixture = {
  id: 'F01-eight-attacks-one-cell',
  notes: [
    [60, [0, 1], [1, 8]], [60, [1, 8], [1, 4]], [60, [1, 4], [3, 8]], [60, [3, 8], [1, 2]],
    [60, [1, 2], [5, 8]], [60, [5, 8], [3, 4]], [60, [3, 4], [7, 8]], [60, [7, 8], [1, 1]],
  ] as readonly NoteInterval[],
  expected: 'conversion-failure-preserve-current-score',
} as const;
