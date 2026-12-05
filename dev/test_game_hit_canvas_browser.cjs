/** Canvas 표시 수명·좌표·상한과 장시간 실행을 실제 브라우저에서 검사한다. */
exports.runCanvasChecks = async function runCanvasChecks(page) {
  return page.evaluate(async () => {
    const { createGameHitEffectController } = await import('/src/app/game/game_hit_effect.ts');
    let checks = 0;
    const check = (ok, label) => { if (!ok) throw Error(label); checks++; };
    const host = document.createElement('div');
    host.style.cssText = 'position:relative;width:820px;height:420px';
    const area = document.createElement('div');
    area.style.cssText = 'width:800px;height:400px;overflow:scroll';
    const stage = document.createElement('div');
    stage.style.cssText = 'width:200000px;height:2000px';
    const overlay = document.createElement('div'); overlay.className = 'game-hit-overlay';
    stage.append(overlay); area.append(stage); host.append(area); document.body.append(host);
    let state = { gameHitEffectMode: 'glow', gameMode: { kind: 'playing' }, analysis: {}, layout: { rows: [{ kind: 'note', midi: 69, y: 190, height: 20 }] } };
    let now = 0, id = 0, sampleTime = 0, draws = 0;
    const frames = new Map();
    const saved = { raf: window.requestAnimationFrame, cancel: window.cancelAnimationFrame, random: Math.random, now: Object.getOwnPropertyDescriptor(performance, 'now') };
    window.requestAnimationFrame = cb => { frames.set(++id, cb); return id; };
    window.cancelAnimationFrame = id => frames.delete(id);
    Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
    Math.random = () => 0.5;
    const effect = createGameHitEffectController({scoreArea: area, gameHitOverlay: overlay}, () => state);
    const canvas = overlay.querySelector('canvas');
    const ctx = canvas.getContext('2d');
    const drawImage = ctx.drawImage.bind(ctx);
    ctx.drawImage = (...args) => { draws++; return drawImage(...args); };
    const emit = (label = 'Perfect', extra = {}) => { const sample = { trackId: 'basic', targetEventId: 'note', scoreSeconds: ++sampleTime, targetMidi: 69, targetCentOffset: 0, scoreEligible: true, label, ...extra }; effect.handleSample(sample); return sample; };
    const step = time => { now = time; draws = 0; const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(now); };
    const visible = () => ctx.getImageData(0, 0, canvas.width, canvas.height).data.some((v, i) => i % 4 === 3 && v > 0);
    try {
      const sample = emit();
      check(overlay.parentElement === host, 'overlay must be outside scrolling stage');
      check(canvas.clientWidth === 73, 'canvas width must follow maximum travel bound');
      check(canvas.clientHeight === area.clientHeight, 'canvas height must exclude scrollbar');
      check(canvas.width === Math.ceil(73 * devicePixelRatio), 'DPR backing dimensions');
      check(overlay.children.length === 1 && visible(), 'one canvas renders all visuals');
      const before = draws; effect.handleSample(sample); check(draws === before, 'duplicate sample ignored');
      const x = canvas.getBoundingClientRect().x;
      area.scrollLeft = 180000; area.dispatchEvent(new Event('scroll')); step(16);
      check(canvas.getBoundingClientRect().x === x, 'horizontal scroll must not move canvas');
      area.scrollTop = 50; area.dispatchEvent(new Event('scroll')); step(32);
      check(ctx.getImageData(5 * devicePixelRatio, 150 * devicePixelRatio, 1, 1).data[3] > 0, 'vertical scroll tracks pitch');
      state = { ...state, layout: { rows: [{ kind: 'note', midi: 69, y: 220, height: 20 }] } }; effect.updateLayout();
      check(ctx.getImageData(5 * devicePixelRatio, 180 * devicePixelRatio, 1, 1).data[3] > 0, 'layout change invalidates cached pitch');
      step(1500); check(!visible() && frames.size === 0, 'expiry clears pixels and RAF');
      for (const label of ['Bad','Miss']) { effect.clear(); draws=0; emit(label); check(draws===1, 'failure draws beam only'); effect.setMode('simple'); effect.setMode('glow'); step(now+16); check(draws===1, 'failure mode change adds no success core'); }
      effect.clear(); effect.setMode('glow'); emit(); step(now+300); check(visible(), 'sparks outlive beam');
      effect.setMode('simple'); check(!visible() && frames.size===0, 'simple clears remaining sparks');
      effect.setMode('glow'); check(!visible(), 'mode switch does not replay old samples');
      emit(); effect.setMode('off'); check(!visible() && frames.size===0, 'off clears pixels');
      effect.setMode('glow'); emit('Perfect',{scoreEligible:false}); check(!visible(), 'ineligible ignored');
      emit(); state.gameMode={kind:'paused'}; step(now+16); check(!visible() && frames.size===0,'pause clears'); state.gameMode={kind:'playing'};
      emit(); state.analysis={}; step(now+16); check(!visible(),'analysis replacement clears');
      effect.clear(); for(let i=0;i<100;i++)emit(); step(now+16);
      check(draws===50,'burst capped at 48 sparks plus beam/core');
      const hiddenDescriptor=Object.getOwnPropertyDescriptor(document,'hidden');
      try {
        Object.defineProperty(document,'hidden',{configurable:true,value:true});
        document.dispatchEvent(new Event('visibilitychange'));
        check(!visible()&&frames.size===0,'hidden tab clears immediately');
      } finally { if(hiddenDescriptor)Object.defineProperty(document,'hidden',hiddenDescriptor);else delete document.hidden; }
      emit('Perfect',{targetMidi:20}); check(!visible(),'missing pitch creates no visual');
      const dprDescriptor=Object.getOwnPropertyDescriptor(window,'devicePixelRatio');
      try {
        Object.defineProperty(window,'devicePixelRatio',{configurable:true,value:1.5}); emit(); step(now+16);
        check(canvas.width===Math.ceil(73*1.5),'DPR change rebuilds backing and sprites');
      } finally { if(dprDescriptor)Object.defineProperty(window,'devicePixelRatio',dprDescriptor);else delete window.devicePixelRatio; }
      // 20분 분량의 성공을 진행하며 Canvas·RAF 수와 그리기 상한을 확인한다.
      for(let i=0;i<12000;i++){step(now+100);emit();check(overlay.children.length===1 && frames.size===1 && draws<=100,'bounded long run');}
      step(now+1500); check(!visible()&&frames.size===0,'long run drains');
      // 스크롤하지 않는 프레임은 DOM 크기를 다시 읽지 않는다.
      let reads=0; const descriptor=Object.getOwnPropertyDescriptor(Element.prototype,'clientHeight');
      Object.defineProperty(area,'clientHeight',{configurable:true,get(){reads++;return descriptor.get.call(this)}});
      emit(); effect.updateLayout(); reads=0; for(let i=0;i<10;i++)step(now+16);
      check(reads===0,'stable RAF uses cached viewport'); delete area.clientHeight;
      effect.clear(); area.style.height='300px'; effect.updateLayout(); emit();
      check(canvas.clientHeight===area.clientHeight,'resize updates backing dimensions');
      effect.dispose(); check(!overlay.querySelector('canvas')&&frames.size===0,'dispose clears canvas and RAF');
      return checks;
    } finally {
      effect.dispose(); host.remove(); window.requestAnimationFrame=saved.raf; window.cancelAnimationFrame=saved.cancel; Math.random=saved.random;
      if(saved.now)Object.defineProperty(performance,'now',saved.now);else delete performance.now;
    }
  });
};
