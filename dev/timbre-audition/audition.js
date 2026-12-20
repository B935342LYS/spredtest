/** 음색 선택 전 비교 청취 전용. 실제 제품 backend/scheduler와 독립된 Web Audio 시청본. */
(async function initializeAudition() {
  const bundled = window.__AUDITION_DATA__;
  const manifest = bundled?.manifest ?? await readJson(document.body.dataset.manifest || 'manifest.json');
  const decoder = new OfflineAudioContext(2, 1, 48000);
  const cache = new Map();
  const voices = new Set();
  let context;
  let master;
  let generation = 0;
  let animation = 0;
  let timeline = [];
  const descriptions = {
    plain: '음정·음량 변조 없이 원래의 타건과 감쇠를 듣습니다.',
    vibrato: '기존 비브라토와 같은 5 Hz / ±35 cents로 음높이를 흔듭니다.',
    'gliss-up': '선택한 음에서 한 옥타브 위까지 연속 이동합니다. 재생 속도가 올라가 감쇠도 빨라집니다.',
    'gliss-down': '선택한 음에서 한 옥타브 아래까지 연속 이동합니다. 재생 속도가 내려가 감쇠도 느려집니다.',
    tremolo: '초당 8번, 음량을 on 60% / off 40%로 조절합니다. 샘플을 다시 타건하지 않습니다.',
    combined: '한 옥타브 올라가는 글리산도에 5 Hz / ±35 cents 비브라토를 함께 적용합니다.',
  };

  /** 요소를 찾는다. - 인수 : id : 요소 ID / - 반환값 : 해당 요소 */
  function el(id) { return document.getElementById(id); }

  /** JSON을 읽고 HTTP 실패를 처리한다. - 인수 : url : 경로 / - 반환값 : JSON 객체 */
  async function readJson(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`파일을 읽을 수 없습니다: ${url}`);
    return response.json();
  }

  /** 상태를 표시한다. - 인수 : message : 표시 내용 / - 인수 : error : 실패 여부 / - 반환값 : 없음 */
  function status(message, error = false) {
    el('status').textContent = message;
    document.body.dataset.error = String(error);
  }

  /** 원본 또는 내장 base64에서 파일을 읽는다. - 인수 : entry : 샘플 항목 / - 반환값 : ArrayBuffer */
  async function sampleBytes(entry) {
    if (bundled?.embedded[entry.local]) {
      const binary = atob(bundled.embedded[entry.local]);
      return Uint8Array.from(binary, character => character.charCodeAt(0)).buffer;
    }
    const response = await fetch(entry.local);
    if (!response.ok) throw new Error(`샘플 준비 필요: ${entry.local} (prepare.mjs 실행)`);
    return response.arrayBuffer();
  }

  /** 한 녹음의 peak와 최초 0.4초 RMS로 고정 보정값을 구한다.
   * - 인수 : buffer : 디코딩한 원음
   * - 반환값 : peak, RMS, 고정 gain
   */
  function measure(buffer) {
    let peak = 0;
    let squares = 0;
    const count = Math.min(buffer.length, Math.round(buffer.sampleRate * 0.4));
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const data = buffer.getChannelData(channel);
      for (let i = 0; i < data.length; i++) {
        peak = Math.max(peak, Math.abs(data[i]));
        if (i < count) squares += data[i] ** 2;
      }
    }
    const rms = Math.sqrt(squares / (count * buffer.numberOfChannels));
    const gain = Math.min(10 ** (-24 / 20) / Math.max(rms, 1e-8),
      10 ** (-6 / 20) / Math.max(peak, 1e-8));
    return { peak, rms, gain };
  }

  /** 한 번 읽은 원본 샘플의 버퍼를 재사용한다.
   * - 인수 : id : 악기 ID
   * - 인수 : midi : 원본 음높이
   * - 반환값 : 디코딩 버퍼, 측정값과 원본 항목
   */
  async function loadSample(id, midi) {
    const key = `${id}:${midi}`;
    if (!cache.has(key)) {
      const instrument = manifest.instruments.find(item => item.id === id);
      const entry = instrument.samples.find(item => item.midi === midi);
      const pending = (async () => {
        const playback = { ...entry, ...entry.playback };
        const buffer = await decoder.decodeAudioData(await sampleBytes(playback));
        const measured = measure(buffer);
        // 압축 비교는 FLAC 기준 gain을 공유해 형식별 재정규화를 피한다.
        const reference = instrument.gainReference ? await loadSample(instrument.gainReference, midi) : null;
        return { buffer, entry: playback, ...measured, gain: reference?.gain ?? measured.gain };
      })();
      cache.set(key, pending);
      pending.catch(() => { if (cache.get(key) === pending) cache.delete(key); });
    }
    return cache.get(key);
  }

  /** 현재 선택을 복사한다. - 인수 : 없음 / - 반환값 : 재생 중 바뀌지 않는 선택값 */
  function settings() {
    return { midi: Number(el('note').value), bpm: Number(el('bpm').value),
      length: el('length').value, mode: document.querySelector('input[name=effect]:checked').value,
      match: el('match').checked, transpose: Number(el('transpose')?.value || 0) };
  }

  /** 두 후보에 같은 청취 시간을 정한다.
   * - 인수 : options : 선택값
   * - 인수 : samples : 준비된 두 녹음
   * - 반환값 : 초 단위 길이
   */
  function durationFor(options, samples) {
    return options.length === 'full'
      ? Math.max(...samples.map(sample => sample.buffer.duration)) + 0.04
      : Number(options.length) * 4 * 60 / options.bpm;
  }

  /** 같은 그래프로 실시간/오프라인 청취를 예약한다.
   * - 인수 : audio : Web Audio context
   * - 인수 : destination : 출력 노드
   * - 인수 : sample : 원음과 측정값
   * - 인수 : options : 주법·보정 여부
   * - 인수 : start : audio clock 시작 시간
   * - 인수 : duration : 선택한 발음 길이
   * - 반환값 : source와 정리 함수
   */
  function scheduleVoice(audio, destination, sample, options, start, duration) {
    const source = audio.createBufferSource();
    const envelope = audio.createGain();
    const gate = audio.createGain();
    const nodes = [source, gate, envelope];
    const oscillators = [];
    const end = start + duration;
    source.buffer = sample.buffer;
    source.loop = false;
    const rate = 2 ** ((options.transpose || 0) / 12);
    source.playbackRate.setValueAtTime(rate, start);
    const amplitude = options.match ? sample.gain : 0.5;
    envelope.gain.setValueAtTime(0, start);
    envelope.gain.linearRampToValueAtTime(amplitude, start + 0.005);
    envelope.gain.setValueAtTime(amplitude, end - 0.03);
    envelope.gain.linearRampToValueAtTime(0, end);

    // 현재 oscillator의 Hz 선형 gliss를 같은 재생 속도 비율로 옮긴다.
    if (['gliss-up', 'gliss-down', 'combined'].includes(options.mode)) {
      source.playbackRate.linearRampToValueAtTime(rate * (options.mode === 'gliss-down' ? 0.5 : 2), end);
    }
    if (['vibrato', 'combined'].includes(options.mode)) {
      const lfo = audio.createOscillator();
      const depth = audio.createGain();
      lfo.frequency.value = 5;
      depth.gain.value = 35;
      lfo.connect(depth).connect(source.detune);
      nodes.push(lfo, depth);
      oscillators.push(lfo);
      lfo.start(start);
      lfo.stop(end + 0.01);
    }
    if (options.mode === 'tremolo') {
      // 현재 backend와 같은 gate 방식으로 음량만 조절하고 타건을 반복하지 않는다.
      gate.gain.setValueAtTime(0.0001, start);
      const period = 1 / 8;
      const ramp = 0.002;
      for (let time = start; time < end; time += period) {
        const pulseEnd = Math.min(end, time + period);
        const onEnd = Math.min(pulseEnd, time + period * 0.6);
        const edge = Math.min(ramp, (onEnd - time) / 2);
        gate.gain.linearRampToValueAtTime(1, time + edge);
        gate.gain.setValueAtTime(1, Math.max(time + edge, onEnd - edge));
        gate.gain.linearRampToValueAtTime(0.0001, onEnd);
        gate.gain.setValueAtTime(0.0001, pulseEnd);
      }
    }
    source.connect(gate).connect(envelope).connect(destination);
    let cleaned = false;
    /** 발음이 끝난 노드의 연결을 회수한다. - 인수 : 없음 / - 반환값 : 없음 */
    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      for (const lfo of oscillators) { try { lfo.stop(); } catch { /* 이미 종료됨 */ } }
      for (const node of nodes) node.disconnect();
    }
    source.addEventListener('ended', cleanup, { once: true });
    source.start(start);
    source.stop(end + 0.005);
    return { source, cleanup };
  }

  /** 현재 발음과 예약된 발음을 멈추고 이전 준비 요청을 무효화한다.
   * - 인수 : announce : 상태 메시지 표시 여부
   * - 반환값 : 없음
   */
  function stop(announce = true) {
    generation++;
    cancelAnimationFrame(animation);
    animation = 0;
    timeline = [];
    for (const voice of voices) {
      try { voice.source.stop(); } catch { /* 이미 끝난 source */ }
      voice.cleanup();
    }
    voices.clear();
    document.querySelectorAll('.is-playing').forEach(card => card.classList.remove('is-playing'));
    el('progress').value = 0;
    if (announce) status('정지했습니다.');
  }

  /** 오디오 시계에 맞춰 현재 후보와 진행률을 표시한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  function animate() {
    if (!timeline.length) return;
    const now = context.currentTime;
    const first = timeline[0].start;
    const last = timeline.at(-1).end;
    const active = timeline.find(item => now >= item.start && now < item.end);
    for (const instrument of manifest.instruments) {
      el(`card-${instrument.id}`).classList.toggle('is-playing', active?.id === instrument.id);
    }
    el('progress').value = Math.max(0, Math.min(1, (now - first) / (last - first)));
    if (now >= last) {
      status('재생을 마쳤습니다. 같은 주법으로 다른 후보를 들어보세요.');
      timeline = [];
      animation = 0;
      return;
    }
    if (active) {
      const label = manifest.instruments.find(item => item.id === active.id).name;
      status(`${label} 재생 중 · ${(now - active.start).toFixed(1)} / ${(active.end - active.start).toFixed(1)}초`);
    } else status('다음 후보를 기다리는 중 · 0.7초 간격');
    animation = requestAnimationFrame(animate);
  }

  /** 선택한 후보 또는 같은 조건의 A/B를 순서대로 예약한다.
   * - 인수 : ids : 재생 순서
   * - 반환값 : 준비/예약 완료 Promise
   */
  async function play(ids) {
    stop(false);
    const token = generation;
    const options = settings();
    status('원본 샘플을 준비하고 있습니다…');
    try {
      // 사용자 조작 시 resume을 시작하고 비동기 준비 후 요청 세대를 확인한다.
      context ??= new AudioContext({ sampleRate: 48000 });
      if (!master) {
        master = context.createGain();
        master.gain.value = Number(el('volume').value) / 100;
        master.connect(context.destination);
      }
      const [samples] = await Promise.all([
        Promise.all(ids.map(id => loadSample(id, options.midi))),
        context.resume(),
      ]);
      if (token !== generation) return;
      const duration = durationFor(options, samples);
      const start = context.currentTime + 0.06;
      timeline = ids.map((id, index) => ({ id, start: start + index * (duration + 0.7),
        end: start + index * (duration + 0.7) + duration }));
      for (const [index, item] of timeline.entries()) {
        const voice = scheduleVoice(context, master, samples[index], options, item.start, duration);
        voices.add(voice);
        voice.source.addEventListener('ended', () => voices.delete(voice), { once: true });
      }
      animate();
    } catch (error) {
      if (token !== generation) return;
      stop(false);
      status(`재생 실패: ${error.message}. 다시 재생하면 재시도합니다.`, true);
    }
  }

  /** 현재 음역의 길이·보정량을 표시한다. - 인수 : 없음 / - 반환값 : 준비 완료 Promise */
  async function refresh() {
    stop(false);
    const token = generation;
    const options = settings();
    el('effect-description').textContent = descriptions[options.mode];
    el('duration-label').textContent = options.length === 'full'
      ? '원본 녹음 길이 확인 중…' : `4/4 · ${options.length}마디 = ${durationFor(options, []).toFixed(1)}초`;
    status('선택한 음역의 샘플 준비 중…');
    try {
      const samples = await Promise.all(manifest.instruments.map(item => loadSample(item.id, options.midi)));
      if (token !== generation) return;
      for (let i = 0; i < samples.length; i++) {
        const sample = samples[i];
        el(`info-${manifest.instruments[i].id}`).textContent = `${sample.entry.note} · 원본 ${sample.buffer.duration.toFixed(1)}초 · ${(sample.entry.bytes / 1048576).toFixed(1)} MiB\n고정 음량 보정 ${(20 * Math.log10(options.match ? sample.gain : 0.5)).toFixed(1)} dB`;
      }
      if (options.length === 'full') el('duration-label').textContent = `긴 쪽 원본 기준 · ${durationFor(options, samples).toFixed(1)}초씩 비교`;
      status('준비됐습니다. 원하는 형식의 재생 또는 이어 듣기를 누르세요.');
    } catch (error) {
      if (token === generation) status(`샘플 준비 실패: ${error.message}. 다시 재생하면 재시도합니다.`, true);
    }
  }

  /** 같은 재생 그래프를 오프라인 출력하여 발음·음정·음량 검증에 사용한다.
   * - 인수 : id : 악기 ID
   * - 인수 : midi : 샘플 음높이
   * - 인수 : mode : 주법 ID
   * - 인수 : duration : 렌더 길이(초)
   * - 반환값 : 렌더 버퍼
   */
  async function renderOffline(id, midi, mode, duration = 4) {
    const sample = await loadSample(id, midi);
    const offline = new OfflineAudioContext(2, Math.ceil((duration + 0.1) * 48000), 48000);
    scheduleVoice(offline, offline.destination, sample, { mode, match: true }, 0, duration);
    return offline.startRendering();
  }

  document.querySelectorAll('[data-play]').forEach(button => button.addEventListener('click', () => play([button.dataset.play])));
  el('compare').addEventListener('click', () => play(manifest.instruments.map(item => item.id)));
  el('reverse').addEventListener('click', () => play(manifest.instruments.map(item => item.id).reverse()));
  document.querySelectorAll('[data-sequence]').forEach(button => button.addEventListener('click', () => play(button.dataset.sequence.split(','))));
  el('stop').addEventListener('click', () => stop());
  for (const id of ['note', 'bpm', 'length', 'match']) el(id).addEventListener('change', refresh);
  el('transpose')?.addEventListener('change', refresh);
  document.querySelectorAll('input[name=effect]').forEach(input => input.addEventListener('change', refresh));
  el('volume').addEventListener('input', () => {
    el('volume-label').textContent = `${el('volume').value}%`;
    if (master) master.gain.setTargetAtTime(Number(el('volume').value) / 100, context.currentTime, 0.02);
  });
  document.addEventListener('keydown', event => { if (event.key === 'Escape') stop(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
  window.addEventListener('pagehide', () => {
    stop(false);
    void context?.close();
    context = undefined;
    master = undefined;
  });

  // 로컬 검사 진입점이며 제품 앱 상태나 backend에는 연결하지 않는다.
  window.timbreAudition = { loadSample, renderOffline, play, stop,
    state: () => ({ activeVoices: voices.size, scheduled: timeline.map(item => ({ ...item })) }) };
  await refresh();
  const notes = [];
  for (const instrument of manifest.instruments) {
    notes.push(`${instrument.name}\n${instrument.author}\n${instrument.license}\n${instrument.repository}/tree/${instrument.commit}`);
    notes.push(...instrument.samples.map(entry => `${entry.sourcePath}\n${entry.url}\nGit blob: ${entry.blob}` +
      (entry.playback ? `\n재생 파일: ${entry.playback.local}\n${entry.playback.conversion}\nSHA-256: ${entry.playback.sha256}` : '')));
    for (const notice of instrument.notices) {
      const text = notice.text ?? await fetch(notice.local).then(response => {
        if (!response.ok) throw new Error(`고지 파일 읽기 실패: ${notice.local}`);
        return response.text();
      });
      notes.push(`${notice.sourcePath}\n${text}`);
    }
  }
  el('source-notices').textContent = notes.join('\n\n');
})().catch(error => {
  document.getElementById('status').textContent = `준비 실패: ${error.message}. 서버 없이 열 때는 portable.html을 사용하세요.`;
  document.body.dataset.error = 'true';
});
