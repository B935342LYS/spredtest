/** Isolated IndexedDB benchmark. Never connects to the product DB. */
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
/** Run reproducible synthetic workloads; return timings, not paint completion. */
async function main(){
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
 const page=await browser.newPage({viewport:{width:1280,height:900}});
 await page.addInitScript(()=>{window.__benchName='spred-flow-'+crypto.randomUUID(); navigator.storage.persisted=async()=>true;});
 await page.route('**/src/app/main.ts*',async route=>{const response=await route.fetch();let body=await response.text();if(!body.includes('const appSession = {'))throw Error('probe');body=body.replace('createPracticeRecordDb({','createPracticeRecordDb({ name: window.__benchName,').replace('const appSession = {','window.__benchApp={db:practiceRecordDb,service:practiceRecords}; const appSession = {');await route.fulfill({response,body});});
 await page.goto(process.env.TEST_URL||'http://127.0.0.1:5199/');
 const throttle=Number(process.env.CPU_RATE||1);
 const profiler=await page.context().newCDPSession(page);await profiler.send('Emulation.setCPUThrottlingRate',{rate:throttle});
 const report=await page.evaluate(async()=>{
 const {createPracticeRecordDb}=await import('/src/infra/practice_record_db.ts');
 const codec=await import('/src/app/game/records/practice_record_codec.ts');
 const policy=await import('/src/app/game/records/practice_record_policy.ts');
 const {createBaselineFixture}=await import('/dev/practice-graph-baseline/fixtures.ts');
 const {createPracticeGraphSession}=await import('/src/app/game/graph/practice_graph_session.ts');
 const {createPracticeStartConditions,buildPracticeResult}=await import('/src/app/game/result/practice_result_builder.ts');
 const {getPracticeGraphByteLength}=await import('/src/app/game/graph/data/practice_graph_data.ts');
 const {renderPracticeGraph}=await import('/src/app/game/graph/render/practice_graph_ui.ts');
 const stats=a=>{const b=a.slice().sort((x,y)=>x-y);return {first:a[0],median:b[Math.floor(b.length/2)],p95:b[Math.ceil(b.length*.95)-1],max:b.at(-1),samples:a}};
 const measure=async fn=>{const a=[];for(let i=0;i<21;i++){const t=performance.now();await fn();a.push(performance.now()-t)}return stats(a)};
 const bases=[];
 for(const minutes of [3,5,10]){
 const f=createBaselineFixture('storage',minutes*600,'standard');
 const session=createPracticeGraphSession(f.timeline,f.mode);
 for(const o of f.observations)session.observe(o.seconds,o.sample);
 const data=session.finish();
 const conditions=createPracticeStartConditions({title:'Benchmark',artist:'Synthetic',mode:'standard',activeTrackIds:['basic'],effectiveTrackDifficulty:{basic:1,optional:2,extra:3}});
 const result=buildPracticeResult(conditions,{...f.summary,missCount:Math.max(1,f.summary.missCount)},{kind:'data',data});
 bases.push({minutes,conditions,result,bytes:getPracticeGraphByteLength(data)});
 }

 const {db,service}=window.__benchApp;
 const input=c=>({runId:c.summary.runId,chartHash:c.summary.chartHash,judgeVersion:1,summary:c.summary,detail:c.detail,canStart:()=>true,onStarted:()=>{},decide:s=>{const p=policy.planPracticeRecordSave(c,s.duplicate,s.rows,s.count,1000);return p.kind==='insert'?{kind:'write',replaceKey:p.replaceSequence,result:p}:{kind:'skip',result:p}}});
 const make=(i,score=i)=>{const b=bases[i%3];return codec.createPracticeRecordCandidate({run:{conditions:b.conditions,runId:crypto.randomUUID(),startSeconds:0,isRangePractice:false,chartDurationMs:b.minutes*60000,chartNoteCount:1},result:{...b.result,title:'Chart '+Math.floor(i/10),totalScore:score},reason:'targets-complete',completedAtMs:1700000000000+i,eligibility:{kind:'eligible'}},Math.floor(i/10).toString(16).padStart(64,'0'))};
 for(let i=0;i<1000;i++)await db.save(input(make(i)));
 const replacementMs=await measure(async()=>{const r=await db.save(input(make(0,9999)));if(r.result.kind!=='insert')throw Error('replacement count')});
 if((await db.query()).count!==1000)throw Error('replacement count');
 // Rollback must preserve both stores; compare keys after a structured clone failure.
 const victim=(await db.query(['0'.repeat(64),1])).rows[0].key;
 const victimBefore=await db.readPair(victim);
 const before=JSON.stringify((await db.query()).rows.map(r=>r.key));
 const rollbackMs=await measure(async()=>{const c=make(0,99999);try{await db.save({...input(c),detail:{...c.detail,invalid:()=>{}}});throw Error('unexpected commit')}catch(e){if(e.name!=='DataCloneError')throw e}});
 if(before!==JSON.stringify((await db.query()).rows.map(r=>r.key)))throw Error('rollback changed keys');
 if(JSON.stringify(victimBefore)!==JSON.stringify(await db.readPair(victim)))throw Error('rollback changed detail');
 const normal=(await db.query())["rows"][0].value;
 await new Promise((resolve,reject)=>{const r=indexedDB.open(window.__benchName);r.onsuccess=()=>{const conn=r.result,tx=conn.transaction(['records'],'readwrite');for(let i=0;i<20;i++){const {sequence,...v}=normal;tx.objectStore('records').add({...v,runId:crypto.randomUUID(),chartHash:'0'.repeat(64),totalScore:null})}tx.oncomplete=()=>{conn.close();resolve()};tx.onabort=()=>reject(tx.error)};r.onerror=()=>reject(r.error)});
 const corruptReadMs=await measure(()=>service.listGroup('0'.repeat(64),1));
 const physical=(await db.query(['0'.repeat(64),1])).rows.length;
 if(physical!==30||(await service.listGroup('0'.repeat(64),1)).records.length!==10)throw Error('corrupt filtering');
 document.querySelectorAll('dialog[open]').forEach(d=>d.close());
 document.querySelector('.practice-records-button').click();
 const tick=()=>new Promise(r=>requestAnimationFrame(r));
 const wait=async predicate=>{for(let i=0;i<300;i++){if(predicate())return;await tick()}throw Error('UI timeout')};
 await wait(()=>!document.querySelector('.records-count').textContent.includes('Loading'));
 const allUiMs=await measure(async()=>{document.querySelector('.records-all').click();await wait(()=>!document.querySelector('.records-count').textContent.includes('Loading'));document.querySelector('#practice-records').getBoundingClientRect()});
 // 새 UI에서는 곡 목록으로 복귀한 뒤 첫 곡을 선택한다. 이전 드롭다운 측정과 표시 비용이 다르다.
 const groupUiMs=await measure(async()=>{if(document.querySelector('.records-all').getAttribute('aria-pressed')!=='true')document.querySelector('.records-all').click();document.querySelector('.records-group-open').click();await wait(()=>document.querySelectorAll('.practice-record-row').length===10);document.querySelector('#practice-records').getBoundingClientRect()});
 const detailsUiMs=await measure(async()=>{document.querySelector('.record-details').click();await wait(()=>document.querySelector('#practice-result').open);document.querySelector('#practice-result').getBoundingClientRect();document.querySelector('.practice-result-close-button').click();await wait(()=>document.querySelectorAll('.practice-graph').length===0)});
 window.__benchCycle=async()=>{document.querySelector('.record-details').click();await wait(()=>document.querySelector('#practice-result').open);document.querySelector('.practice-result-close-button').click();await wait(()=>document.querySelectorAll('.practice-graph').length===0)};
 return {replacementMs,rollbackMs,corruptReadMs,physical,allUiMs,groupUiMs,detailsUiMs};
 });
 const cdp=await page.context().newCDPSession(page);
 const heap=[];
 for(let round=0;round<4;round++){if(round)await page.evaluate(async()=>{for(let i=0;i<30;i++)await window.__benchCycle()});await cdp.send('HeapProfiler.collectGarbage');heap.push(await cdp.send('Runtime.getHeapUsage'));}
 await page.evaluate(async()=>{document.querySelector('#practice-records').close();window.__benchApp.db.close();await new Promise((resolve,reject)=>{const r=indexedDB.deleteDatabase(window.__benchName);r.onsuccess=resolve;r.onerror=()=>reject(r.error)})});
 const dest=path.join(__dirname,'../../.agents/tmp/practice-flow-measurement-'+throttle+'x.json');fs.writeFileSync(dest,JSON.stringify({throttle,at:new Date().toISOString(),cpu:os.cpus()[0].model,browser:browser.version(),heap,...report},null,2));console.log(dest);console.log(JSON.stringify({heap,...Object.fromEntries(Object.entries(report).map(([k,v])=>[k,v.p95??v]))},null,2));
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
