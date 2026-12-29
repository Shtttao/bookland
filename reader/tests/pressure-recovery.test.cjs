'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const tick=()=>new Promise(done=>setImmediate(done));
const sample={id:'scan',pages:3,toc:[]};
const failure=kind=>'内存保护已暂停识别，[shuyu:'+kind+'] 已保留断点。page=2 pid=123 physMiB=96 level=2';

// Each launch gets fresh JS state and timers. Only committed rows, records
// and the wall clock survive. No files, native calls or actual delays.
function library(book=sample,saved){
  const meta=new Map(),rows=new Map(),calls=[],gates=[];
  if(saved)meta.set(book.id,saved);
  const request=result=>{
    const req={result:structuredClone(result)};
    queueMicrotask(()=>req.onsuccess());return req;
  };
  const db={transaction(_,mode){
    const tx={objectStore:name=>name==='records'?{
      getAll:()=>request([...meta.values()]),put:(r,id)=>meta.set(id,structuredClone(r)),
    }:{
      get:key=>request(rows.get(String(key))),
      put:(row,key)=>rows.set(String(key),structuredClone(row)),
      getAll:([from,to])=>request([...rows.entries()].filter(([key,r])=>
        key.startsWith(from.slice(0,2).join(',')+',')&&r.number>=from[2]&&r.number<=to[2]).map(([,r])=>r))
    }};
    if(mode==='readwrite')queueMicrotask(()=>tx.oncomplete());
    return tx;
  }};
  let now=100000,timers=[],layout;
  const env={
    meta,rows,calls,gates,errors:[],busy:false,
    pending:()=>timers.length,record:()=>meta.get(book.id),status:()=>layout.status(book),
    async launch(books=[book]){
      timers=[];
      const ctx=vm.createContext({AbortController,DOMException,console,crypto:{randomUUID:()=>'draft'},
        Date:{now:()=>now},setTimeout:(fn,delay)=>{assert.equal(delay,15000);timers.push(fn)},
        indexedDB:{open:()=>{const req={result:db};queueMicrotask(()=>req.onsuccess());return req}},
        IDBKeyRange:{bound:(from,to)=>[from,to]},
        ShuFiles:{call:async(op,args)=>{
          assert.equal(op,'pressure');gates.push(args?.page);
          if(env.gate)await env.gate;
          return {busy:env.busy,mode:env.busy?'waiting':'slow',detail:env.busy?'内存保护已暂停队列，[shuyu:admission] 压力过高。':''};
        }},
        ShuWorker:{available:true,open:async(b,signal,slow,page)=>({
          extract:async(n,retry)=>{
            calls.push({id:b.id,n,retry,slow,page});
            if(n===env.failAt&&env.errors.length)throw Error(env.errors.shift());
            return {text:'这是一页合成的扫描正文。',ocr:true};
          },close:async()=>{}
        })},
        publishChapters:async()=>{}});
      for(const name of ['text','chapters','fullbook','conversion'])
        vm.runInContext(fs.readFileSync(__dirname+'/../web/'+name+'.js','utf8'),ctx);
      layout=ctx.ShuLayout;
      await layout.init(books);await tick();
    },
    failAt:2,
    async start(b=book){await layout.start(b,false);await tick()},
    async stop(b=book){await layout.stop(b);await tick()},
    async poll(ms=15000){
      now+=ms;assert.equal(timers.length,1);
      await timers.shift()();await tick();
    }
  };
  return env;
}

test('交换增长与系统预警不会成为页面错误，重启后仍保留退避和慢速状态',async()=>{
  const env=library();
  env.errors.push(failure('swapGrowth'),failure('warningEvent'));
  await env.launch();await env.start();
  assert.equal(env.status().pressure,true);
  assert.equal(env.record().completed,1);
  assert.equal(env.record().failedAt,null);
  assert.equal(env.status().lastPause.diagnostic,failure('swapGrowth'));
  assert.equal(env.status().recovery.deadline,115000);
  await env.poll();
  assert.equal(env.record().pressure,true);
  assert.equal(env.status().recovery.attempt,2);
  assert.equal(env.status().recovery.deadline,145000);
  await env.launch();
  await env.poll();
  assert.equal(env.calls.length,3);
  env.busy=true;await env.poll();
  assert.equal(env.calls.length,3);
  env.busy=false;await env.poll();
  assert.deepEqual(env.calls.map(c=>c.n),[1,2,2,2,3]);
  assert.ok(env.calls.every(c=>c.retry===false));
  assert.ok(env.calls.slice(2).every(c=>c.slow&&c.page===2));
  assert.equal(env.status().state,'done');
  assert.equal(env.status().autoResumes,2);
  assert.equal(env.status().pauseCount,2);
  assert.equal(env.status().pausesByKind.swapGrowth,1);
  assert.equal(env.status().recovery,null);
  await env.launch();
  assert.equal(env.calls.length,5);
  assert.equal(env.status().state,'done');
});
test('等待入队不消耗页面重试机会，手动暂停后不自动重启',async()=>{
  const env=library();
  env.busy=true;
  await env.launch();await env.start();await env.poll();
  assert.equal(env.calls.length,0);
  assert.equal(env.status().recovery.attempt,0);
  assert.equal(env.status().lastPause.kind,'admission');
  assert.deepEqual(env.gates,[1,1]);
  await env.stop();env.busy=false;
  await env.launch();
  assert.equal(env.pending(),0);
  assert.equal(env.status().pressure,false);
  assert.equal(env.status().state,'paused');
});
test('压力恢复与原生派发之间再次预警时执行退避，不记为单页超限',async()=>{
  const env=library(),denied='内存保护已暂停队列，[shuyu:admission] 等待系统稳定后继续。';
  env.errors.push(denied,denied);
  await env.launch();await env.start();await env.poll();
  const s=env.status();
  assert.equal(s.lastPause.kind,'admission');assert.equal(s.recovery.systemAttempts,2);
  assert.equal(env.record().failedAt,null);
  await env.poll();assert.equal(env.calls.length,3);
  await env.poll();assert.equal(env.status().state,'done');
  assert.ok(env.calls.every(c=>!c.retry));
});
test('七次连续系统中止后需人工确认，失败计数及返回值隔离',async()=>{
  const env=library();
  env.errors.push(...['critical','systemWarning','telemetry','swapGrowth','warningEvent','swapGrowth','critical'].map(failure));
  await env.launch();await env.start();
  for(const delay of [15,30,60,120,240,300]){
    const s=env.status();assert.equal(s.pressure,true);s.recovery.deadline=Infinity;
    await env.poll(delay*1000);
  }
  const s=env.status();
  assert.equal(s.state,'paused');assert.equal(s.pressure,false);
  assert.match(s.detail,/手动/);
  assert.equal(s.autoResumes,6);
  assert.equal(env.pending(),0);
  assert.equal(env.record().failedAt,null);
  assert.ok(env.calls.every(c=>!c.retry));
  await env.launch();assert.equal(env.pending(),0);
});
test('进程实际超限仍按原页计两次，系统波动不抢占后续复核',async()=>{
  const env=library();
  env.errors.push(failure('footprint'),failure('swapGrowth'),failure('rasterBudget'));
  await env.launch();await env.start();await env.poll();
  assert.equal(env.record().pressure,true);
  await env.poll();
  assert.equal(env.record().pressure,false);assert.equal(env.pending(),0);
  assert.deepEqual(env.calls.map(c=>c.retry),[false,false,true,true]);
  assert.equal(env.status().completed,1);
  assert.match(env.status().detail,/手动/);
});
test('旧版 7 / 827 双停只在用户继续后从第八页原样恢复，保留七页和待核对统计',async()=>{
  const book={...sample,pages:827};
  const saved={id:book.id,version:3,total:book.pages,state:'paused',completed:7,ai:false,pressure:false,
    detail:'内存保护已两次中止同一进度，请释放内存后手动继续。内存保护已暂停识别，交换空间用量从低点增加至少 32 MiB，已保留断点。',
    draft:{key:'prior',engine:7,skipped:0,unread:[],reviewed:0,batchesDone:0,suspect:5},failedAt:'prior/7/0'};
  const env=library(book,saved);
  for(let n=1;n<=7;n++)env.rows.set('scan,prior,'+n,{number:n,old:true});
  env.failAt=9;env.errors.push('识别超时，已保留原书和断点。[shuyu:timeout] page=9');
  await env.launch();assert.equal(env.pending(),0);assert.equal(env.calls.length,0);
  await env.start();
  assert.deepEqual(env.calls.map(c=>c.n),[8,9]);
  assert.equal(env.calls[0].retry,false);assert.equal(env.calls[0].slow,true);
  assert.equal(env.status().completed,8);assert.equal(env.status().suspect,5);
  assert.equal(env.status().state,'error');assert.equal(env.pending(),0);
  assert.equal(env.record().draft.key,'prior');
  assert.equal(env.rows.size,8);assert.ok(env.rows.get('scan,prior,7').old);
});
test('同一断点连续异常退出三次阻止重启循环',async()=>{
  const saved={id:sample.id,version:3,total:sample.pages,state:'working',completed:0,ai:false,
    draft:{key:'prior',engine:7,skipped:0,unread:[],reviewed:0,batchesDone:0},restartsWithoutProgress:2};
  const env=library(sample,saved);
  await env.launch();assert.equal(env.calls.length,0);
  assert.equal(env.status().state,'paused');assert.match(env.status().detail,/手动/);
  await env.start();assert.equal(env.status().state,'done');
  assert.equal(env.record().restartsWithoutProgress,0);
});
test('内存退避时下一本不能抢跑，查询压力期间用户仍可取消',async()=>{
  const second={...sample,id:'second'},third={...sample,id:'third'};
  const env=library();
  env.errors.push(failure('critical'));
  await env.launch([sample,second,third]);
  await env.start();await env.start(second);await env.start(third);
  assert.equal(env.calls.length,2);
  assert.equal(env.meta.get(second.id).lastPause.kind,'admission');
  let resolve;
  env.gate=new Promise(done=>{resolve=done});
  const waiting=env.poll();
  await env.stop(third);
  resolve();await waiting;
  assert.deepEqual(env.calls.map(c=>c.id+c.n),['scan1','scan2','scan2','scan3','second1','second2','second3']);
  assert.equal(env.meta.get(third.id).pressure,false);
  assert.equal(env.meta.get(third.id).state,'paused');
});
test('旧版一次交换中止自动恢复不会强制 OCR，旧版未标注异常仍最多尝试两次',async()=>{
  const saved={id:sample.id,version:3,total:sample.pages,state:'paused',completed:1,ai:false,pressure:true,
    detail:'内存保护已暂停识别，交换空间用量从低点增加至少 32 MiB，已保留断点。',
    draft:{key:'prior',engine:7,skipped:0,unread:[],reviewed:0,batchesDone:0},failedAt:'prior/1/0'};
  const env=library(sample,saved);
  env.errors.push('内存保护已暂停识别','内存保护已暂停识别');
  await env.launch();await env.poll();await env.poll();
  assert.deepEqual(env.calls.map(c=>[c.n,c.retry]),[[2,false],[2,true]]);
  assert.equal(env.status().pressure,false);
  assert.match(env.status().detail,/手动/);
});
test('每次成功落盘都重置该页的退避，历史记录仅保留最近八次',async()=>{
  const book={...sample,pages:12};
  const env=library(book);
  await env.launch();
  env.failAt=1;
  for(let n=1;n<book.pages;n++){
    env.failAt=n;
    env.errors.push(failure('swapGrowth'));
    if(n===1)await env.start();else await env.poll();
    assert.equal(env.status().recovery.attempt,1);
    assert.equal(env.status().completed,n-1);
  }
  await env.poll();
  const s=env.status();
  assert.equal(s.state,'done');assert.equal(s.pauseCount,11);assert.equal(s.autoResumes,11);
  assert.equal(s.pauseLog.length,8);assert.equal(s.pauseLog[0].page,4);
});
test('任务面板显示等待、断点与转义后的技术记录，关闭 Codex 自动整理同时取消等待',async()=>{
  const book={...sample,title:'合成样书'},stopped=[],elements={};
  const $=key=>key==='#aiStatus'?null:elements[key]??={dataset:{},querySelector:()=>null};
  const state={whole:true,ai:true,automatic:true,state:'paused',pressure:true,completed:7,total:827,reviewed:0,
    pauseCount:2,autoResumes:1,pauseLog:[{at:1,page:8,diagnostic:'[shuyu:swapGrowth] physMiB=95 <script>'}],
    detail:'内存保护 · 系统交换空间用量上升。系统稳定后将从第 8 页自动慢速继续。'};
  const ctx=vm.createContext({window:{webkit:{messageHandlers:{ai:{}}}},actions:{},books:[book],
    prefs:{agentWholeBooks:true},shelf:{classList:{remove(){}}},$,savePrefs(){},icon:()=>'',modal(){},
    action:(name,icon,label)=>label,esc:text=>text.replaceAll('<','&lt;'),
    ShuLayout:{init(){},status:()=>state,stop:b=>stopped.push(b.id)}});
  vm.runInContext(fs.readFileSync(__dirname+'/../web/plugins.js','utf8'),ctx);
  await ctx.ShuAI.init([book]);ctx.actions.layoutInfo(null,book);
  const html=$('#layoutProgress').innerHTML;
  assert.match(html,/等待内存恢复 · 7 \/ 827/);assert.match(html,/自动慢速继续/);
  assert.match(html,/physMiB=95 &lt;script>/);assert.doesNotMatch(html,/<script>/);
  assert.match($('#layoutActions').innerHTML,/取消自动恢复/);
  ctx.actions.aiSettings();
  await $('#useAuto').onchange({target:{checked:false}});
  assert.deepEqual(stopped,[book.id]);
});
