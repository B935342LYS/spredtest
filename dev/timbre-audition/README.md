# 피아노 후보 청취 페이지

2026-11-29 사용자 요청에 따라 VSCO 2 CE의 업라이트 피아노와 Salamander Grand Piano v3를 같은 조건으로 비교한다. 제품 backend나 배포 페이지에는 연결하지 않았다.

현재 사용자는 **VSCO를 채택**했으며 배포 포맷을 FLAC/MP3/Opus로 비교하는 단계다. 기존 `index.html`은 두 악기 비교를 유지하며, 상단 링크로 새 `codec.html`에 들어간다. 동일 VSCO 4개 음원의 형식별 청취본을 준비했고 사용자 청취를 기다린다. 상세 조건은 `docs/3.12-playback-timbre-spec.md` 19절을 따른다.

## 손실 압축 비교 열기

- 서버: `http://127.0.0.1:5197/dev/timbre-audition/codec.html`
- 서버 없이 직접 열기: `codec-portable.html` (음원·고지 내장)
- A=FLAC, B=MP3 192 kbps CBR, C=Ogg Opus 목표 128 kbps VBR. 개별 재생, 정순/역순, FLAC↔손실 후보 비교, ±2반음/±1옥타브 이동을 제공한다. 두 형식 비교 버튼은 FLAC부터 재생한다.
- 세 형식에 FLAC에서 계산한 동일 gain을 적용한다. 손실 파일을 별도로 정규화하지 않는다. 출력에서 발견된 압축에 따른 음량 차이도 그대로 남긴다.
- 4개 합계 실측: FLAC 7,328,717 bytes / MP3 1,675,356 bytes / Opus 1,033,297 bytes. 23개 전체 크기나 전송 지연 실측은 아니다.
- `prepare-codecs.mjs`는 기존 WAV의 blob·FLAC의 SHA-256을 확인하고 WAV에서 두 손실 후보를 각각 만든다. 인수로 FFmpeg 실행 파일 경로를 받으며 인수가 없으면 PATH의 `ffmpeg`를 사용한다. `node dev/timbre-audition/prepare-codecs.mjs "C:/Program Files/FFmpeg/Providers/org.buanzo.ffmpeg8.1/bin/ffmpeg.exe"`
- 사용한 FFmpeg는 `8.1-full_build-www.gyan.dev`. encoder 옵션·버전·파일 해시·실제 크기는 `codec-manifest.json`에 기록한다. 기존 파일은 기록과 일치해야 재사용하며 사용자 파일은 덮어쓰지 않는다. 샘플과 portable은 추적 제외다.
- [FFmpeg 공식 문서](https://ffmpeg.org/ffmpeg-codecs.html)의 libmp3lame/libopus 옵션을 참고했다. 로컬 실행 도구만 사용했고 FFmpeg 코드·바이너리·라이브러리를 제품에 복사하거나 배포하지 않았다. 자산은 기존 VSCO CC0 고지를 유지한다.
- Chrome: 12파일 decode, 72개 주법 출력, 순서/정지/Escape, 4개 화면 폭, 오프라인 portable 및 기존 악기 비교 48개 출력 검사 통과. 정식 build 통과. 자동 발음 검사는 청감 평가가 아니며 Safari/iOS·전체 제품 pause/seek·padding 좌표 검증은 남아 있다.

## 열기

`regression-code/`에서 실행한다.

```powershell
node dev/timbre-audition/prepare.mjs
npm.cmd run dev -- --port 5197 --strictPort
```

브라우저에서 `http://127.0.0.1:5197/dev/timbre-audition/`을 연다. 포트가 사용 중이면 기존 서버를 먼저 확인한다. 또는 생성된 `portable.html`을 직접 연다. portable에는 재생용 FLAC과 고지 전문이 내장되므로 서버와 인터넷 없이 동작한다.

`prepare.mjs`는 고정 Git 커밋의 원본 샘플 8개(총 24,585,010 bytes)와 출처·라이선스를 받는다. manifest의 Git blob SHA-1 및 파일 크기로 대조하며, 검증된 로컬 파일은 다시 받지 않는다. VSCO 재생에는 사용자가 수동 변환한 `samples/vsco-A2.flac`~`vsco-A5.flac`이 추가로 필요하다. 변환본의 SHA-256·크기를 대조하고 없거나 다르면 명시적으로 실패하며 파일을 덮어쓰지 않는다. 새 인코더로 다시 변환한 파일은 PCM 일치 확인 후 manifest의 playback 기록을 갱신해야 한다.

실제 재생 파일 합계는 13,510,115 bytes(VSCO 7,328,717 + Salamander 6,181,398)다. portable에는 WAV 대신 FLAC을 넣는다. 음원과 portable은 로컬 산출물로 git 추적에서 제외한다. 배포에 넣기 전 채택할 악기·샘플 수·용량 정책을 별도로 정해야 한다.

## 비교 조건

- A: VSCO 2 CE Upright Piano, Simon Dalzell / Ivy Audio · Versilian Studios. CC0-1.0, dyn2/rr1.
- B: Salamander Grand Piano v3, Alexander Holm. CC BY 3.0, velocity layer 8/16.
- A2/A3/A4/A5 각각의 원본 파일을 사용한다. 라이브러리 전체 또는 같은 타건 세기 전체를 비교하는 것은 아니다.
- 자연 감쇠를 유지한다. VSCO는 원본과 PCM이 같은 FLAC 변환본, Salamander는 원본 FLAC을 재생한다. 절단·loop·리버브·별도 release/resonance 샘플은 없다. 악기 SFZ 전체를 재현하는 구현도 아니다.
- 비브라토 5 Hz / ±35 cents, Hz 선형 한 옥타브 gliss, tremolo gate 8 Hz / on 60% / 2ms 경계, gliss+vibrato를 비교한다. 기존 제품 주법의 처리 방향을 자체 구현한 시청본이며 실제 backend 연결·seek/loop 계약의 검증은 후속 단계다.
- 시작 음량 맞추기는 처음 0.4초 RMS 기준 −24 dBFS 목표·peak −6 dBFS 상한의 고정 gain이다. 감쇠를 보상하지 않는다. 보정 해제 시 모든 샘플에 같은 0.5 gain을 적용한다.
- 4/4 두 마디는 120 BPM에서 4초, 60 BPM에서 8초다. 원본 녹음 길이와 실제 가청 감쇠 시간은 구분한다. 원본이 먼저 끝나면 무음이며 임의 연장은 없다.

## 출처·변경 사항

`manifest.json`에 파일별 원본 URL·커밋·크기·blob 해시를 기록했다. `notices/`에 원본 라이선스와 설명을 보존했고 페이지에 전문을 표시한다. 음원 자산은 실제 사용했으며 외부 샘플러 엔진의 코드를 복사하지 않았다. Web Audio의 AudioBufferSourceNode와 기존 프로젝트 oscillator_backend의 주법 정책을 기준으로 작성했다.

- [VSCO 2 CE](https://github.com/sgossner/VSCO-2-CE/tree/440300901dfe9275fd84e0b7763af1f8443ae62e), [제작사 CC0 안내](https://versilian-studios.com/vsco-community/)
- [Salamander Grand Piano](https://github.com/sfzinstruments/SalamanderGrandPiano/tree/3382bf9496bba2486f5ab0de55a264d1dfc38404), [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/)
- [Web Audio AudioBufferSourceNode](https://www.w3.org/TR/webaudio/#AudioBufferSourceNode)

Salamander 음원 자체는 변경하지 않았다. VSCO는 사용자가 WAV→FLAC 무손실 변환했으며 44.1 kHz·24-bit·스테레오·전체 프레임을 보존했다. 재생 시 gain·피치·gate를 처리하며 portable에는 재생할 FLAC을 base64로 포장한다. CC0 자료도 원작자와 출처를 표시한다.

## 검증 기록

Chrome에서 8개 파일의 디코딩, 2종 × 4음역 × 6모드 = 48개 오프라인 출력의 유한 신호·발음·변조 차이·종료 후 무음·클리핑 여유를 검사했다. Pitchy로 원본 음역 매핑과 gliss 상승/하강을 확인했다. VSCO 감쇠 구간에는 배음을 선택하는 옥타브 검출이 있어 주파수 검사에서 이를 별도로 구분했다. 청감 품질의 자동 평가로 해석하지 않는다.

A/B와 B/A 예약 순서·정지·Escape, 320/390/768/1120px 가로 넘침 없음, 인터넷을 끈 상태의 portable 재생을 확인했다. 이후 사용자 청취로 VSCO를 채택했으며 배포 codec은 후속 비교 대상이다.

2026-11-29 FLAC 확인: VSCO 4개 합계가 18,403,612→7,328,717 bytes로 60.18% 감소했다. 원본 WAV PCM MD5와 FLAC STREAMINFO MD5가 모두 일치하며, Chrome에서 44.1 kHz로 각각 디코딩한 두 채널의 모든 sample 값도 일치했다. 원본 WAV는 비교와 출처 검증용으로 보존한다. 이 압축률을 전체 23개 샘플의 실측 결과로 일반화하지 않는다.
