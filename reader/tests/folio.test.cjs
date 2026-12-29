const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');

// These are the line flags persisted by the native worker. Older editions
// lack coordinates. Simulate read-only storage, never run an OCR job.
const line=(text,flags={})=>({text,heading:false,...flags});
const body=()=>[line('他看了看表，时间是 10:15。'),line('第三次记录的是 101 票。',{flow:-1})];
const page=(footer,lines=body())=>({ocr:true,lines:true,blocks:[...lines,...(footer?[line(footer,{indent:true,flow:-1})]:[])]});
async function open(pages,{manual={},draft=false,overlay={},total=130}={}){
  const book={id:'a'.repeat(64),pages:total,toc:[],ocr:manual};
  const ed={key:'edition',rules:{headers:[],headings:[],joins:[],pages:{}}};
  const record={id:book.id,version:3,total,state:draft?'paused':'done',completed:total,
    [draft?'draft':'active']:ed};
  const req=result=>{const q={result};queueMicrotask(()=>q.onsuccess());return q};
  const store={getAll:()=>req([record]),get([,key,n]){
    const p=key===ed.key&&pages[n];return req(p?{...p,number:n}:undefined)
  }};
  const db={transaction:()=>({objectStore:()=>store})};
  const ctx=vm.createContext({indexedDB:{open:()=>req(db)},ShuProofreader:()=>({
    init:async()=>{},pin:()=>true,overlay:async(b,key,n,source)=>overlay[n]?{...overlay[n],number:n}:source
  })});
  for(const file of ['text','chapters','conversion'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../web/'+file+'.js'),'utf8'),ctx);
  const layout=ctx.ShuLayout;
  await layout.init([book]);
  const parts=n=>layout.parts(book,n);
  return {ctx,book,parts,read:async n=>Array.from(await parts(n)||[],p=>p.text)};
}
test('cached and in-progress editions infer local footer runs through restarts, blank gaps and reverse reads',async()=>{
 const rows={5:page('1'),6:page('2'),7:page('3'),8:page('4'),9:page('1'),10:page('2'),11:page('3'),
   116:page('101'),117:page('102'),118:page('103'),119:page('104'),120:page('105')};
 const before=JSON.stringify(rows);
 for(const draft of [false,true]){
   const {read}=await open(rows,{draft});
   for(const n of [119,6,118,116,120,8,7,5,9,10,11,117])assert.deepEqual(await read(n),body().map(x=>x.text),'PDF '+n);
 }
 assert.equal(JSON.stringify(rows),before);
});
test('a single OCR lookalike requires two exact flanking folios',async()=>{
 const {read}=await open({625:page('610'),626:page('61i'),627:page('612'),628:page('613'),629:page('61i')},{total:827});
 assert.deepEqual(await read(626),body().map(x=>x.text));
 assert.equal((await read(629)).at(-1),'61i');
});
test('confirmed folios disappear before cross-page joining, preserving target offsets and footnotes',async()=>{
 const a='在画纸的另一边他看到了然',z='而后出现的景象。';
 const rows={116:page('101'),117:page('102'),118:page('103'),119:page('104',[line(a,{full:true})]),120:page('105',[line(z,{flush:true}),line('① 生于 1547 年，见第 104 节。',{flow:-1})])};
 const {parts,book,ctx}=await open(rows);
 book.toc=[{page:119,title:'开头'}];
 const win=await ctx.ShuChapters.windowFor(book,{page:119},await parts(119),parts);
 assert.deepEqual(Array.from(win.parts,p=>p.text),[a+z,'① 生于 1547 年，见第 104 节。']);
 const pos={page:120,para:0,offset:4},reader={chapterWindow:win,parts:win.parts};
 const it=ctx.ShuChapters.source(reader,ctx.ShuChapters.local(reader,pos));
 assert.deepEqual([it.page,it.para,it.offset],[120,0,4]);
});
test('non-running numbers, headings, tables, manual text and dates survive',async()=>{
 const rows={4:page('018'),5:page('101'),6:page('103'),7:page('104'),10:page('2005'),11:page('2006'),12:page('2007'),
  20:page('1',[]),21:page('2',[]),22:page('3',[]),30:page('2'),31:page('3'),32:page('4'),
  36:page('19'),37:page('20'),38:page('21'),41:page('①'),42:page('②'),43:page('③'),
  45:page('12',[line('3'),line('8')]),46:page('13',[line('4'),line('9')]),47:page('14',[line('5'),line('10')])};
 rows[31].blocks.at(-1).heading=true;
 const {read}=await open(rows,{manual:{37:rows[37].blocks.map(b=>b.text).join('\n')}});
 for(const n of [4,5,6,7,10,11,12,20,21,22,31,37,41,42,43,45,46,47])assert.equal((await read(n)).at(-1),rows[n].blocks.at(-1).text);
});
test('a proofreading overlay is checked on display, never removed by stale line number',async()=>{
 const rows={116:page('101'),117:page('102'),118:page('103'),119:page('104'),120:page('105')};
 const {read}=await open(rows,{overlay:{117:page('正文中有 102 件物品。'),119:page('１０４')}});
 assert.equal((await read(117)).at(-1),'正文中有 102 件物品。');
 assert.deepEqual(await read(119),body().map(x=>x.text));
});
test('a stray single OCR digit from the gutter between long aligned CJK lines is not inline text',async()=>{
 const flow={full:true,flush:true,flow:1};
 const a='我们顺着山路一直走到树林边上才发现先前一直跟在后头的那位年',
 z='轻人早已停下脚步而且还在悄悄向我们招手示意前面就是他的村庄';
 const sample=value=>page('5',[line('序言',{heading:true}),line(a,flow),line(value,{flush:true,flow:1}),
   line(z,{...flow,flow:-1}),line('回头望去青山连着炊烟远处的云朵遮住了山脚下那一道清澈的溪流',flow)]);
 for(const value of ['7','7月','①','1997']){
   const {read}=await open({20:sample(value),21:page('6'),22:page('7')});
   const text=(await read(20)).join('');
   assert.ok(text.includes(a+(value==='7'?'':value)+z));
 }
});
test('preserve explicit numeric headings while recognizing full-width matching PDF numbers',async()=>{
 const rows={9:page('4'),10:{...page('5'),edits:{2:'headings'}},11:page('6'),
   20:page('２０'),21:page('２１'),22:page('２２')};
 const {read}=await open(rows);
 assert.equal((await read(10)).at(-1),'5');
 assert.deepEqual(await read(21),body().map(b=>b.text));
});
test('new OCR geometry distinguishes right-margin slivers from digits between body lines',async()=>{
 const a='清晨的雾气还没有散尽几个人走到码头把木船缓缓推向下游',
 z='小舟很快便隐没在一片芦苇荡的尽头消失得无影无踪了';
 const {ctx}=await open({});
 for(const x of [.98,.32]){
   const blocks=ctx.PageText.readingLines([a,'7',z,'103'].join('\n'),
      [[.12,.30,.74,.024],[x,.326,.012,.022],[.12,.36,.74,.024],[.49,.94,.03,.016]]);
   const {read}=await open({117:page('102'),118:{lines:true,ocr:true,blocks},119:page('104')});
   assert.equal((await read(118)).join(''),a+(x===.98?'':'7')+z);
 }
});
test('a series of equipment IDs, fractions and a real port number are not folios or gutter noise',async()=>{
 const rows={50:page('9001'),51:page('9002'),52:page('9003'),60:page('1 / 3'),61:page('2 / 5'),62:page('3 / 7')};
 const flow={full:true,flush:true,flow:1};
 rows[20]=page('5',[line('完成测试以后我把控制器的输入端接到了机架上的端口',flow),line('7',{flush:true,flow:1}),
 line('然后按下开关观察屏幕上的数据是否又发生了明显变化',{...flow,flow:-1}),
 line('这时候按住按钮你就能看到这个画面一直在随着时间变化',flow)]);
 rows[21]=page('6');rows[22]=page('7');
 const {read}=await open(rows);
 for(const n of [50,51,52,60,61,62])assert.equal((await read(n)).at(-1),rows[n].blocks.at(-1).text);
 assert.ok((await read(20)).join('').includes('端口7然后'));
});
