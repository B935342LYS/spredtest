# Practice 그래프 단계 0 기준선

제품 소스 기준: `b371e2c27f5e6f72339c1c62a7fcc74575f4c262`. 캡처 시 `regression-code/src/`에는 이 커밋과 다른 작업 변경이 없었다. 해당 커밋을 별도 checkout에서 실행하면 기존 streaming/SVG 구현을 비교할 수 있다. 사용자 작업 트리 reset/checkout으로 비교하지 않는다.

Node는 프로젝트 `.nvmrc`/engines 기준 24.22.3을 사용했다. 이 PC의 기본 Node 26 대신 다음 경로를 사용했다.

```powershell
$env:Path = "$env:LOCALAPPDATA/spred-tools/node-v24.22.3-win-x64;" + $env:Path
```

`regression-code/`에서 실행한다.

```powershell
npm run test:practice-graph-baseline
npm run bench:practice-graph
```

검사는 `expected.json`의 DTO/점수와 대조하되 아래 승인된 차이를 별도로 검사한다. 측정은 `node-latest.json`에 기록하며 원본 `node-baseline.json`은 보존한다. `capture:practice-graph-baseline`은 최초 캡처 전용이며 expected 파일이 있으면 거부한다. 후속 구현을 통과시키기 위해 expected를 다시 생성하지 않는다.

2026-12-20 실연·비교 후 음정 환산 보완: 임시 600cent 선형 환산을 대체하여 음정 Trend는 반감 기준 80cent의 곡선 환산을 사용한다. 타이밍은 기존 100ms 곡선이다. 원본 기준선은 보존하며 타이밍 행 전체·점수·특이점·메타데이터를 계속 대조한다. 음정 행의 값과 압축 대표 시각은 달라질 수 있으므로 원시 산점도 오차를 각각 환산한 뒤 ±500ms 중심 창에서 평균하여 독립 계산한 값과 비교한다. 비압축 시 모든 시각, 압축 시 실제 관측 여부와 첫/끝 시각도 검사한다. 산점도 원시 값·압축 규칙은 기존 개별 회귀 검사에서 확인한다.

2026-12-20 3.19.a 2절 적용: `mixed-easy`의 합성 OnTime 16→0 및 내부 타이밍 정확도 100→0만 승인된 차이로 검사한다. runner가 원본의 이전 값을 명시적으로 확인하고 메모리에서 이 두 기대값만 바꾼다. 나머지 전체 DTO/점수와 다른 7개 사례는 그대로 비교하며 `expected.json`은 변경하지 않는다. 확정 결과의 Easy 타이밍 정확도 `null`과 타이밍 소비 집합 부재는 `test_game_judge_consistency.ts`에서 별도로 검사한다.

8개 fixture는 빈/단일, Easy/Standard/Pro 혼합, 3분/1시간/2시간 입력이다. 실제 판정기로 합성 frame/target/onset을 처리한 뒤 그래프 관측을 측정한다. 대상 탐색·마이크·실제 경과시간은 포함하지 않는다. 혼합 Standard에는 null 24회, 득점 제외 4회, Trem 합성 16회, 원음정 Miss 19회, noOnset 101회가 포함된다(일부 범주 중첩). 같은 시각 그래프 중복 호출을 점수에 두 번 적용하지 않는다.

제품 개발 서버를 별도 터미널에서 연다.

```powershell
npm run dev -- --port 5199 --strictPort
```

브라우저 검사는 기존 저장소 방식대로 설치된 Playwright와 Chrome 경로를 환경변수로 지정한다. TEST_URL 기본값은 `http://127.0.0.1:5199/`다. 의존성을 제품 package.json에 새로 추가하지 않았다.

```powershell
$env:PLAYWRIGHT_MODULE = '설치된 playwright 패키지 절대 경로'
$env:CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
npm run bench:practice-graph-browser
npm run test:practice-graph-browser
```

브라우저 측정도 `browser-latest.json`에 기록한다. 최초 `--capture` 결과는 SVG의 `browser-baseline.json`이며 덮어쓰기를 거부한다. 단계 4 이후 도구는 Canvas Trend 구성/그리기·강제 layout을 측정한다. paint/composite 완료·heap·GC·실연 지연으로 해석하지 않는다. 단계 4에서는 도구의 경로/범위 설명만 갱신하고 측정 원자료를 다시 생성하지 않았다.

단계 3부터 포맷 4의 기존 Trend 전 필드와 점수를 명시적으로 투영하여 expected와 대조한다. 추가 산점도·포맷 4 필드는 `dev/test_practice_graph_calculate.ts`에서 별도 검사한다. 현재 세션은 연주 중 평균 버퍼가 없으므로 측정의 `peakBufferedReferences`는 0이고 기록 사용/할당 bytes는 별도 필드로 보고한다. 과거 dispose 측정에는 잔여 집계가 포함되지만 현재 dispose는 기록 해제만 수행한다. 새 기록 경로의 실제 성능 비교는 단계 5에서 수행하며 기존 측정 원자료는 변경하지 않는다. 개발 fixture는 고정된 회귀 사례이지 제품 기능이나 실제 연주 기록이 아니다.

계약·수명·bytes·검증 결과: [3.17.6](../../../docs/3.17.6-practice-graph-record-contract.md).

## 단계 5 비교

기존 dev 서버를 종료한 뒤 같은 Node/Playwright/Chrome 환경에서 실행한다. 도구가 5199 포트에 임시 Vite 서버를 열고 종료한다.

```powershell
$env:PERF_TAG = 'new-run'
npm run bench:practice-graph-compare
```

`compare-<tag>.json`에 원시 회차·요약·CPU 프로파일 상위 함수·강제 GC 단계별 heap/backing을 기록한다. tag는 결과 이름이며 소스 버전을 전환하지 않는다. 기존 파일을 보존하려면 새 이름을 사용한다. 기준 커밋의 그래프 모듈/CSS는 `.agents/tmp/practice-perf/`에 격리 추출되며 제품 분기로 포함하지 않는다.

`compare-before.json`은 단계 4 직후, `compare-after.json`은 256점 경로/청크 열 선택 개선 후의 원자료다. 큰 정지를 반복하지 않도록 before tag에서 일부 스트레스 사례의 반복 수를 제한했으며 각 row의 warmups/repeats/skipped가 실제 조건이다. 개선 전 두 파일은 `reference-stage4/*.ts.txt`에 비교 자료로 보존했다. 제품에서 import하지 않는다. 필요하면 별도 checkout에서만 대응하는 render/calculate 파일을 이 내용으로 교체해 개선 전 조건을 재현한다. 사용자 작업 트리를 되돌리지 않는다.

[3.17.7 보고서](../../../docs/3.17.7-practice-graph-performance-report.md)에 수집/종료 교환관계, 화면 전환 개선, 메모리 증가, 타이머/강제 GC 한계와 남은 장시간 동기 지연을 기록했다. 단계 5 비교는 dev/headless 합성 입력이며 실제 마이크·오디오 동시 부하나 저사양 실기기 검증은 아니다.
