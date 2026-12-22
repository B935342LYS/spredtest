/** Isolated IndexedDB benchmark. Never connects to the product DB. */
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
/** Run reproducible synthetic workloads; return timings, not paint completion. */
async function main(){
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH});
 try{
 const page=await browser.newPage({viewport:{width:1280,height:900}});
 await page.addInitScript(()=>{window.__benchName='spred-flow-'+crypto.randomUUID(); navigator.storage.persisted=async()=>true;});
 await page.route('**/src/app/main.ts*',async route=>{const response=await route.fetch();let body=await response.text();if(!body.includes('const appSession = {'))throw Error('probe');body=body.replace('limit: null','limit: 1000').replace('createPracticeRecordDb({','createPracticeRecordDb({ name: window.__benchName,').replace('const appSession = {','window.__benchApp={db:practiceRecordDb,service:practiceRecords,getState:()=>state,setState:s=>appSession.setState(s)}; const appSession = {');await route.fulfill({response,body});});
 await page.goto(process.env.TEST_URL||'http://127.0.0.1:5199/');
 const throttle=Number(process.env.CPU_RATE||1);
 const profiler=await page.context().newCDPSession(page);await profiler.send('Emulation.setCPUThrottlingRate',{rate:throttle});

 const fixture=JSON.parse(fs.readFileSync(path.join(__dirname,'test_cases/minimal-valid-score.json'),'utf8'));
 const report=await page.evaluate(async fixture=>{
 const {loadRuntimeDocument}=await import('/src/core/score/create_runtime_document.ts');
 const {buildParsedDocument}=await import('/src/core/parse/build_parsed_document.ts');
 const identity=await import('/src/app/game/records/practice_record_identity.ts');
 const stats=a=>{const b=a.slice().sort((x,y)=>x-y);return {first:a[0],median:b[Math.floor(b.length/2)],p95:b[Math.ceil(b.length*.95)-1],max:b.at(-1),samples:a}};
 const measure=async fn=>{const a=[];for(let i=0;i<31;i++){const t=performance.now();await fn();a.push(performance.now()-t)}return stats(a)};
 const identityRows=[];
 for(const cells of [100,1000,5000,10000]){
 const score=structuredClone(fixture);score.globalLines.columnCount=cells;
 for(const [index,track] of score.tracks.entries())track.cells=index?[]:Array.from({length:cells},(_,col)=>({rowId:'s1-note-60',col,rawText:'C4'}));
 const loaded=loadRuntimeDocument(JSON.stringify(score));if(!loaded.ok)throw Error(JSON.stringify(loaded));
 const parsed=buildParsedDocument(loaded.document),serialized=identity.serializePracticeChart(loaded.document,parsed),bytes=new TextEncoder().encode(serialized);
 identityRows.push({cells,bytes:bytes.byteLength,normalizeSortSerializeMs:await measure(()=>identity.serializePracticeChart(loaded.document,parsed)),utf8Ms:await measure(()=>new TextEncoder().encode(serialized)),digestApiMs:await measure(()=>crypto.subtle.digest('SHA-256',bytes)),fullHashMs:await measure(()=>identity.hashPracticeChart(serialized))});
 }
 const {createBaselineFixture}=await import('/dev/practice-graph-baseline/fixtures.ts');
 const {createPracticeGraphSession}=await import('/src/app/game/graph/practice_graph_session.ts');
 const {createPracticeStartConditions,buildPracticeResult}=await import('/src/app/game/result/practice_result_builder.ts');
 const f=createBaselineFixture('memory',6000,'standard'),session=createPracticeGraphSession(f.timeline,f.mode);
 for(const o of f.observations)session.observe(o.seconds,o.sample);
 const conditions=createPracticeStartConditions({title:'Memory',artist:'Synthetic',mode:'standard',activeTrackIds:['basic'],effectiveTrackDifficulty:{basic:1,optional:2,extra:3}});
 const base=buildPracticeResult(conditions,f.summary,{kind:'data',data:session.finish()});
 const app=window.__benchApp;app.db.save=async()=>{throw Error('injected save failure')};
 const runInput={conditions,startSeconds:0,isRangePractice:false,chartDurationMs:600000,chartNoteCount:100};
 window.__weakResults=[];
 window.__lifetimeCycle=async(status,ending)=>{
 app.service.chartChanged();document.querySelectorAll('dialog[open]').forEach(d=>d.close());
 app.setState({...app.getState(),gameMode:{kind:'finished',summary:f.summary,pitchFrame:null}});
 const run=app.service.prepareRun(runInput,()=> '[]');app.service.confirmStart(run,0);
 const result=structuredClone(base);window.__weakResults.push(new WeakRef(result),new WeakRef(result.graph.data.scatter.pitch.atMs.buffer));
 app.service.completeRun(run,'targets-complete',Date.now(),result);
 for(let i=0;i<1000&&app.service.getStatus().kind==='checking';i++)await new Promise(r=>setTimeout(r,1));
 if(app.service.getStatus().kind!=='awaiting-choice')throw Error('initial chart lookup did not reach consent');
 if(status==='failed'){app.service.setSaveChoice(true,run.runId);for(let i=0;i<100&&app.service.getStatus().kind!=='failed';i++)await new Promise(r=>setTimeout(r,1));if(app.service.getStatus().kind!=='failed'||app.service.getStatus().error?.message!=='injected save failure')throw Error('failure not reached')}
 else if(status==='declined')app.service.setSaveChoice(false,run.runId);
 if(ending==='exit')app.service.leavePractice();
 else if(ending==='chart')app.service.chartChanged();
 else {const next=app.service.prepareRun(runInput,()=> '[]');app.service.confirmStart(next,0);app.service.discardRun()}
 document.querySelector('#practice-result').close();for(let i=0;i<100&&document.querySelectorAll('.practice-graph').length;i++)await new Promise(r=>setTimeout(r,1));
 if(app.service.getStatus().kind!=='idle'||document.querySelectorAll('.practice-graph').length)throw Error('cleanup incomplete');
 };
 return {identityRows};
 },fixture);
 const cdp=await page.context().newCDPSession(page),lifetimes=[];
 for(const status of ['awaiting-choice','failed','declined'])for(const ending of ['exit','chart','restart']){
 await page.evaluate(async({status,ending})=>{window.__weakResults=[];for(let i=0;i<20;i++)await window.__lifetimeCycle(status,ending)},{status,ending});
 await cdp.send('HeapProfiler.collectGarbage');
 const live=await page.evaluate(()=>window.__weakResults.filter(ref=>ref.deref()!==undefined).length);
 if(live!==0)throw Error('retained results '+status+' '+ending+' '+live);
 lifetimes.push({status,ending,cycles:20,liveWeakReferences:live,heap:await cdp.send('Runtime.getHeapUsage')});
 }
 const dest=path.join(__dirname,'../../.agents/tmp/practice-identity-lifetime-'+throttle+'x.json');fs.writeFileSync(dest,JSON.stringify({at:new Date().toISOString(),cpu:os.cpus()[0].model,browser:browser.version(),throttle,...report,lifetimes},null,2));console.log(dest);console.log(JSON.stringify({identity:report.identityRows.map(r=>({cells:r.cells,serialize:r.normalizeSortSerializeMs.p95,utf8:r.utf8Ms.p95,digest:r.digestApiMs.p95})),lifetimes:lifetimes.map(({status,ending,liveWeakReferences})=>({status,ending,liveWeakReferences}))},null,2));
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});



