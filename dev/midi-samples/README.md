# MIDI 실사용 테스트 파일

2026-12-11 Mutopia에서 내려받은 원본 MIDI 4개다. 각 작품 소개 페이지의 **Public Domain** 표기를 확인했다. MIDI를 수정하지 않았으며 원본 URL·담당자·취득일·byte 수·SHA-256은 [manifest.json](manifest.json)에 보관한다. 개발/수동 검사 자료이며 앱의 공개 Examples 카탈로그에는 추가하지 않았다.

| 파일 | 원본 길이 | 용도 | 출처·이용 조건 |
| --- | ---: | --- | --- |
| [bach-invention-10.mid](bach-invention-10.mid) | 약 50초 | 두 성부 배정, 빠른 연속음과 쉼 | [Mutopia 62](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=62), Public Domain, Allen Garvin |
| [bach-prelude-c-major.mid](bach-prelude-c-major.mid) | 2분 20초 | 반복 아르페지오, 성부별 음 길이 | [Mutopia 5](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=5), Public Domain, Tobias Erbsland |
| [joplin-entertainer.mid](joplin-entertainer.mid) | 약 4분 13초 | 당김음·화음·다수 음표 표시 | [Mutopia 263](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=263), Public Domain, Chris Sawer |
| [beethoven-moonlight-guitar-duo.mid](beethoven-moonlight-guitar-duo.mid) | 4분 34초 | 셋잇단음·긴 음/성부 연결 | [Mutopia 2101](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=2101), Public Domain, Jeffrey Olson |

월광은 **기타 2중주 편곡**이며 피아노 원전판이 아니다. 네 파일은 LilyPond의 악보 기반 출력이다. 실제 사람의 연주 흔들림, 특정 DAW의 내보내기 관행, sustain/pitch bend 재현 품질을 검증하는 표본으로 간주하지 않는다. 첫음 앞 무음·MIDI 자체의 tempo/박자값을 포함한 원본 길이이며 일반 음반 길이와 다를 수 있다.

## 직접 시험하는 순서

1. 앱의 **File → MIDI Import**를 열고 파일을 선택한다.
2. 첫 비교는 **Full MIDI range (0–127), SPB 4**로 한다. 음역 제외 없이 변환 자체를 살펴볼 수 있다.
3. **Basic 카드 → 첫 그룹**, **Optional 카드 → 둘째 그룹** 순서로 배정한다. Extra는 비워 둔다. 파일에 원본 트랙은 3개지만 전역 이벤트용 트랙을 제외한 입력 그룹은 모두 2개다.
4. **Convert → Import** 후 두 활성 트랙의 표시와 재생을 확인한다. 첫 추천은 짧은 인벤션이며, 다음은 월광의 잇단음 표현이다.
5. 재생·일시정지·중간 위치 이동·재개·정지를 시험하고, JSON Download로 저장한 뒤 JSON Load로 다시 열어 같은 구간을 확인한다.
6. 다시 가져올 때 **Keep current layout**으로 바꾸어 없는 음정의 제외 확인을 확인한다. 필요한 경우 Normal Score 등 좁은 레이아웃을 먼저 적용한다. 승인 취소 후 기존 악보가 유지되는지도 확인한다.

그룹 순서는 인벤션 `one / two`, 전주곡 `lower:2 / upper:`, Entertainer `up: / down:`, 월광 `up: / dn:`이다. Basic이 항상 선율/오른손을 뜻하지 않으므로 필요하면 원하는 순서로 배정한다.

직접 듣고 볼 때는 같은 음 재발음이 hold로 합쳐지지 않는지, 쉼이 있는 잇단음과 긴 음의 연결, 두 성부를 켜고 끌 때의 재생, 긴 악보 스크롤 및 편집 후 Undo를 확인한다. 문제가 있으면 파일명·대상 배정·layout/SPB·문제가 보인 열/시간을 함께 기록한다.

## 자동 검사 결과

Node 24.22.3 / Chrome 159.0.8154.58, 2026-12-11. 전 음역·SPB 4·두 그룹 전체 배정 기준이다.

| 파일 | 음 수 | 열 수 | 전역 포함 셀 | 잇단음 셀 |
| --- | ---: | ---: | ---: | ---: |
| 인벤션 10 | 439 | 1,152 | 2,200 | 0 |
| 전주곡 1 | 549 | 560 | 1,518 | 0 |
| Entertainer | 2,621 | 1,214 | 4,812 | 0 |
| 월광 기타 2중주 | 1,061 | 1,096 | 3,428 | 1,061 |

모두 normal 양자화, 원본 음 경계 이동 0ms, 구조/parser/analyzer 검사와 JSON 왕복 분석 일치. 이는 원본 악보와 모든 음을 사람이 대조한 결과는 아니다. 외부 파일을 독립적인 수기 정답으로 취급하지 않는다.

- `npm run test:midi-samples`: 원본 hash/크기 → 제품 변환 → JSON 왕복/분석 검사.
- `npm run test:midi-samples-browser`: 위 검사와 build 후, production 앱을 `/spred-midi-test/` 하위 경로에서 실행하여 실제 파일 입력·배정·Import·재생 예약·중간 seek 후 재생·정지·JSON 다운로드/재로드 검사. 기존 브라우저 시험과 같이 `PLAYWRIGHT_MODULE`, `CHROME_PATH` 환경변수를 지원한다.
- 결과: [변환 통계](../midi-import-evaluation/results-stage7-samples.json), [production 브라우저 결과](../midi-import-evaluation/results-stage7-production.json).

브라우저에서 Web Audio 음 예약 호출을 확인했으며 사람이 전체 곡을 청음한 것은 아니다. 실제 DAW 내보내기/사람 연주 MIDI, 저메모리 기기, 대형 악보와 기존 문서를 함께 보유할 때의 peak/RSS는 추가 확인 대상이다. 이 파일들의 성공만으로 단계 7 전체를 완료 처리하지 않는다.
