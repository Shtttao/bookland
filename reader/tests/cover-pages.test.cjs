'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm'),fs=require('node:fs');
const blank={kind:'blank',text:'',review:true};
const art={kind:'artwork',text:'',review:true};
const scraps={kind:'artwork',text:'竖排印记',ocr:true};
const copyright={text:'版权信息\n作者名'};
const title='海上行记·第3部 远帆';
const volume={text:title};
const body={text:'风吹动了窗帘。'};

// A single draft in memory. Drive the same worker, inspection, publication,
// chapter and agent paths as the app without opening a browser or real IDB.
async function convert(inputs,toc=[],{ocr={},ai=false}={}){
  const book={id:'test',pages:inputs.length,ocr,toc},rows=[],requests=[],found=[];
  let record;
  const request=result=>{
    const req={result};queueMicrotask(()=>req.onsuccess());return req
  };
  const db={transaction(_,mode){
    const tx={objectStore:name=>name==='records'?{
      put:r=>{record=r},getAll:()=>request(record?[record]:[])
    }:{
      put:(row,key)=>{rows[key[2]]=row},
      get:key=>request(rows[key[2]]),
      getAll:([from,to])=>request(rows.slice(from[2],to[2]+1))
    }};
    if(mode==='readwrite')queueMicrotask(()=>tx.oncomplete());
    return tx
  }};
  const ctx=vm.createContext({AbortController,DOMException,console,crypto:{randomUUID:()=>'draft'},indexedDB:{open:()=>request(db)},
    IDBKeyRange:{bound:(from,to)=>[from,to]},
    ShuWorker:{available:true,open:async()=>({extract:async n=>inputs[n-1],close:async()=>{}})},
    ShuAI:{call:async(_,payload)=>{requests.push(...payload.blocks);return {headings:[],joins:[],hide:[]}}},
    publishChapters:async(_,items)=>found.push(...items)});
  const load=name=>vm.runInContext(fs.readFileSync(__dirname+'/../web/'+name+'.js','utf8'),ctx);
  for(const name of ['text','chapters','fullbook','conversion'])load(name);
  await ctx.ShuLayout.init([book]);
  await ctx.ShuLayout.start(book,ai);
  await new Promise(done=>setImmediate(done));
  assert.equal(record.state,'done',record.detail);
  load('conversion');
  await ctx.ShuLayout.init([book]);
  return {stats:structuredClone(ctx.ShuLayout.status(book)),rows,found,requests,parts:n=>ctx.ShuLayout.parts(book,n)}
}
test('两张卷首图和跨批次分册封面保留原页，重开不再将竖排印记当正文',async()=>{
  const {stats,rows,found,requests,parts}=await convert([art,art,blank,copyright,body,scraps,blank,volume,body],
      [{page:6,title}],{ai:true});
  assert.equal(stats.engine,7);
  assert.deepEqual(stats.covers.map(x=>x.page),[1,2,6]);
  assert.equal(stats.covers[2].title,title);
  assert.equal(stats.blankCount,2);
  assert.equal(stats.skipped,5);assert.equal(stats.suspect,0);assert.deepEqual(stats.issues,[]);
  for(const n of [1,2,3,6,7])assert.equal(await parts(n),null);
  assert.equal((await parts(8))[0].text,title);
  assert.equal(rows[6].blocks[0].text,scraps.text);
  assert.ok(requests.length&&!requests.some(r=>r.page===6));
  assert.ok(!found.some(t=>t.page===6));
});
test('单张卷首图可紧邻版权页，分卷扉页允许原书字间空格',async()=>{
  const {stats}=await convert([art,copyright,scraps,{text:'海上行记·第 3 部 远帆'},body],[{page:3,title}]);
  assert.deepEqual(stats.covers.map(x=>x.page),[1,3]);
});
test('未获佐证、手动目录、自动目录、错误扫描或普通短正文不按封面处理',async()=>{
  for(const item of [{manual:true},{auto:true},{title:'海上行记·第4部 远帆'}]){
    const {stats,parts}=await convert([body,scraps,volume],[{page:2,title,...item}]);
    assert.deepEqual(stats.covers,[]);
    assert.equal((await parts(2))[0].text,scraps.text);
  }
  const {stats,parts}=await convert([body,art,body,{text:'序'},volume,{text:'',reason:'损坏'},blank,body],[{page:4,title}]);
  assert.deepEqual(stats.covers,[]);
  assert.equal(stats.suspect,2);assert.equal(stats.blankCount,1);
  assert.deepEqual(stats.issues.map(i=>i.page),[2,6]);
  assert.deepEqual(stats.unread,[2,6]);
  assert.equal((await parts(4))[0].text,'序');
});
test('人工 OCR 优先，纯白页不挤占核对清单的前 40 项',async()=>{
  const {stats,parts}=await convert([art,copyright,...Array(45).fill(blank),...Array(44).fill(art),body],[],
      {ocr:{1:'我校对的标题'}});
  assert.deepEqual(stats.covers,[]);
  assert.equal((await parts(1))[0].text,'我校对的标题');
  assert.equal(stats.blankCount,45);assert.equal(stats.suspect,44);assert.equal(stats.issues.length,40);
  assert.equal(stats.issues[0].page,48);assert.equal(stats.unread.length,12);
});
test('版权页标签与扉页分成多个印刷块时仍核对完整卷名，不混入紧随的正文',async()=>{
  const {stats}=await convert([art,art,blank,{text:'书名\n印次\n版权\n信息\n作者'},
    body,scraps,blank,{text:'海上行记·\n第3部\n远帆'},body,scraps,{text:title+'\n风停了。'}],
    [{page:6,title},{page:10,title}]);
  assert.deepEqual(stats.covers.map(t=>t.page),[1,2,6]);
});
