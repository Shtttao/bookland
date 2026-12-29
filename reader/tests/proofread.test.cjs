const {test}=require('node:test');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const path=require('node:path');
test('local proof, checkpoint, reboot and reversible reader edition',async t=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});t.after(()=>browser.close());
 const p=await browser.newPage({offline:true});
 const errors=[];p.on('pageerror',e=>errors.push(e.message));
 await p.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<title>Proof</title>'}));
 await p.goto('https://local.test/');
 async function setup(){
  for(const f of ['text','proofread','conversion'])await p.addScriptTag({path:path.join(__dirname,'../web/'+f+'.js')});
  await p.evaluate(async()=>{
   window.current=null;window.prefs={};window.shuyuProofConfig=JSON.parse(localStorage.getItem('config')||'{}');
   window.sample={mode:'auto',id:'a'.repeat(64),pages:46,ocr:{2:'人工保留。'},toc:[]};
   window.books=[sample];window.trace=[];window.locks=0;window.peak=0;
   window.ShuAI={layoutChanged(){},proofChanged(){},call(){throw Error('no upload')}};
   window.ShuFiles={call:async()=>({busy:!!window.busy})};
   window.ShuWorker={available:true,open:async(b,signal)=>{
    window.peak=Math.max(window.peak,++window.locks);
    return {close:async()=>--window.locks,extract:async n=>({text:n===7||n===8?'第一行原文。\n末行原文。':n===5||n===6?'原书文字甲。':'文字甲。',ocr:true,review:true}),
     proofread:async n=>{
      trace.push(n);await new Promise(r=>setTimeout(r,8));signal.throwIfAborted();
      if(window.fail===n)throw Error('内存保护 [shuyu:swapGrowth]');
      const text='文字甲。',after=n===9?'文字乙。':n===10?'文字甲甲。':n===11?'文字。':'文字乙甲。',box=[0.1,0.2,0.6,0.05];
      const changes=[{kind:'replace',line:1,before:text,after,box,parts:[1,4],scores:[1,1]}];
      if(n===12||n===13){
        const layout=[];
        for(let i=0;i<6;i++)for(const x of [.1,.58])layout.push([x,.2+i*.07,.3,.03]);
        if(n===13)layout.at(-1)[0]=.1;
        return {page:n,text,ocr:true,proof:{baseline:{text,layout},regions:[{part:0}],image:{kind:'scan'},changes:[],issues:[]}};
      }
      if(n===7||n===8){
        const text='第一行原文。\n末行原文。';
        return {page:n,text,ocr:true,proof:{version:1,image:{kind:'scan'},issues:[],changes:[],
          baseline:{text,layout:[box,[.1,.5,.6,.05]]},regions:[{part:1,lines:[
            {text:'第二行原文。',box:[.1,.3,.6,.05]},{text:'第三行原文。',box:[.1,.4,.6,.05]}]}]}};
      }
      if(n===5||n===6)return {page:n,text:'原书文字甲。',ocr:true,layout:[box],
       proof:{version:1,baseline:{text:'原书文字甲。',layout:[box]},regions:[
        {part:0,lines:[]},{part:1,lines:[{text:'原书文字乙。',box,confidence:.80}]}],
        image:{kind:'scan'},issues:[{kind:'conflict'}],changes:[]}};
      return {page:n,text:after,ocr:true,layout:[box],peakFootprint:33000000,
       proof:{version:1,baseline:{text:n===4?'不匹配。':text,layout:[box]},regions:[0,1,4].map(part=>({part,side:part===1?3072:part===4?2688:2048,lines:[{text:part?after:text,box,confidence:1}]})),
       image:{kind:'text'},issues:[],changes}};
     }}
   }};
   window.waitFor=async f=>{for(let j=0;j<1500;j++){if(f())return;await new Promise(r=>setTimeout(r,10))}throw Error(JSON.stringify(ShuLayout.status(sample)))};
   window.state=()=>ShuLayout.status(sample).proofread;
   await ShuLayout.init(books);
  });
 }
 await setup();
 const done=await p.evaluate(async()=>{
  await ShuLayout.start(sample,false);
  await waitFor(()=>state()?.completed>=3);
  await ShuLayout.stop(sample);
  const progress=state();await new Promise(r=>setTimeout(r,40));
  return [progress,state().completed,peak];
 });
 assert.equal(done[0].state,'paused');assert.equal(done[0].completed,done[1]);assert.equal(done[2],1);
 await p.reload();await setup();
 const r=await p.evaluate(async()=>{
  const before=state();
  window.current={book:sample};
  const text=async n=>(await ShuLayout.parts(sample,n))?.[0]?.text;
  const first=await text(1);
  await ShuLayout.resumeProofread(sample);
  await waitFor(()=>state()?.state==='done');
  const pinned=await text(1),tablePinned=ShuLayout.originalView(sample,12);window.current=null;
  if(tablePinned||!ShuLayout.originalView(sample,12)||ShuLayout.originalView(sample,13)||
     (await ShuLayout.parts(sample,12))!==null)throw Error('column fallback or pinning');
  sample.mode='text';
  if(ShuLayout.originalView(sample,12)||!(await ShuLayout.parts(sample,12))?.length)throw Error('explicit text override');
  sample.mode='auto';
  const result=[before,first,pinned,state(),trace,await text(1),await text(2),await text(4),ShuLayout.status(sample).suspect,await text(9),await text(10),await text(11)];
  const sum=async text=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))),v=>v.toString(16).padStart(2,'0')).join('');
  const correct={page:5,line:0,part:1,observation:0,from:await sum('原书文字甲。'),to:await sum('原书文字乙。')};
  const visual={visual:true,page:7,original:await sum('第一行原文。\n末行原文。'),
   rows:[0,{part:1,observation:0,observed:await sum('第二行原文。'),insert:true},
    {part:1,observation:1,observed:await sum('第三行原文。'),insert:true},1]};
  const bad=structuredClone(visual);bad.page=8;bad.rows[1].transcript='不可覆盖的外来正文。';
  const choices=[visual,bad,correct,{...correct,page:6,to:'invalid'},{page:1,revert:true}];
  const data={id:sample.id,edition:state().key.slice(8),version:4,choices};
  localStorage.setItem('config',JSON.stringify({only:sample.id,choices:btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(data))))}));
  return result;
 });
 assert.equal(r[0].state,'paused');assert.equal(r[1],'文字甲。');assert.equal(r[2],r[1]);assert.equal(r[3].completed,46);
 assert.equal(r[4][0],done[1]+1);assert.equal(r[4].at(-1),46);assert.equal(r[5],'文字乙甲。');assert.equal(r[6],'人工保留。');assert.equal(r[7],'文字甲。');
 assert.equal(r[8],45);
 // Even two 100% scores cannot replace a glyph, duplicate it, or remove one.
 assert.deepEqual(r.slice(9),['文字甲。','文字甲。','文字甲。']);
 await p.reload();await setup();
 const reviewed=await p.evaluate(async()=>{
  const text=async n=>(await ShuLayout.parts(sample,n))[0].text;
  const result=[await text(5),await text(6),await text(1),await text(3),...(await Promise.all([7,8].map(async n=>(await ShuLayout.parts(sample,n)).map(v=>v.text).join(''))))];
  await ShuLayout.rollbackProofread(sample);
  result.push(await text(5),await text(3));return result;
 });
 assert.deepEqual(reviewed,['原书文字乙。','原书文字甲。','文字甲。','文字乙甲。','第一行原文。第二行原文。第三行原文。末行原文。','第一行原文。末行原文。','原书文字甲。','文字甲。']);
 await p.reload();await setup();
 assert.equal(await p.evaluate(()=>state().state),'reverted');
 const u=await p.evaluate(async()=>{
  await ShuLayout.setProofreadEnabled(false);
  await ShuLayout.start(sample,false,true);
  await waitFor(()=>ShuLayout.status(sample).state==='done');
  const a=trace.length;
  window.fail=3;await ShuLayout.setProofreadEnabled(true);
  await waitFor(()=>state()?.pressure);
  const q=state();window.fail=0;
  await ShuLayout.resumeProofread(sample);
  await waitFor(()=>state()?.completed>=4);
  await ShuLayout.remove(sample);await new Promise(r=>setTimeout(r,100));
  return [a,q,ShuLayout.status(sample).state,peak,locks,trace.slice(0,5)];
 });
 assert.equal(u[0],0);assert.equal(u[1].completed,2);assert.equal(u[2],'idle');assert.equal(u[3],1);assert.equal(u[4],0);assert.deepEqual(u[5],[1,2,3,3,4]);
 assert.deepEqual(errors,[]);
});
