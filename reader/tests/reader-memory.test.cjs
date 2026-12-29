'use strict';
// A deterministic one-line viewport exercises the actual reader and paginator.
// No browser, PDF, book storage or native bridge required.
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), vm=require('node:vm');

function fixture(grid){
 const nodes=new Map(),stats={measured:0,html:0,pages:[],cleaned:0};
 class Element {
  constructor(tag){this.tag=tag;this.children=[];this.dataset={};this.style={setProperty(k,v){this[k]=v}};this.textContent='';this.hidden=true}
  classList=Object.assign(new Set(),{remove(){},toggle(){}});
  setAttribute(){}
  append(...items){this.children.push(...items)}
  replaceChildren(...items){this.children=items}
  get firstChild(){return this.children[0]}
  querySelector(name){return this.children.find(el=>el.tag===name)}
  set id(value){nodes.set('#'+value,this)}
  remove(){for(const [name,el] of nodes)if(el===this)nodes.delete(name)}
  set className(value){this.cls=value;nodes.set('#paper .'+value,this)}
  set innerHTML(value){
   if(this===paper&&value){
    stats.html+=value.length;
    const label=new Element('div');label.className='paper-label';this.replaceChildren(label)
   }else this.replaceChildren()
  }
  getBoundingClientRect(){
   if(grid){
    const h=18*1.8;
    if(this.tag!=='p')return {top:0,bottom:grid.lines*h,height:grid.lines*h,width:grid.columns*18};
    const siblings=nodes.get('#paper .screen-body').children;
    const rows=p=>Math.ceil(p.textContent.length/grid.columns);
    const top=siblings.slice(0,siblings.indexOf(this)).reduce((n,p)=>n+rows(p),0)*h;
    stats.measured+=this.textContent.length;
    return {top,bottom:top+rows(this)*h};
   }
   if(this.tag!=='p')return {top:0,bottom:1};
   stats.measured+=this.textContent.length;
   return {top:0,bottom:Math.ceil(this.textContent.length/64)}
  }
 }
 const $=name=>nodes.get(name)||null;
 for(const name of ['#paper','#viewport','#turning','#drawer','#pageNum','#slider','#progressPercent','#zoomTools','#ocrBtn','#quietFoot','#readBar [data-act=toc]',
    ...['prev','next','mode','history'].map(act=>'[data-act="'+act+'"]')])nodes.set(name,new Element('div'));
 const paper=$('#paper'),viewport=$('#viewport');
 Object.assign(viewport,{clientWidth:600,clientHeight:320,scrollTop:0,scrollHeight:320});
 const startPos=page=>({page,para:0,ratio:0});
 const book={title:'测试',pages:2,pos:startPos(1),toc:[],mode:'pdf',ocr:{}};
 const doc={async getPage(n,options){
  stats.pages.push([n,options]);
  return {cleanup(){stats.cleaned++},async getTextContent(){return {items:[{
    str:'第'+n+'章 远方',height:10,width:100,transform:[10,0,0,10,20,400]
  }]}}}
 },async destroy(){stats.closed=true}};
 const reader=new Element('main');reader.append(paper);
 const r={doc,book,epoch:0,zoom:1,history:[],loading:false,view:'text',parts:[]};
 const noop=()=>{};
 const ctx=vm.createContext({
  $,reader,shelf:{},current:r,document:{createElement:tag=>new Element(tag),addEventListener:noop},
  prefs:{flow:'paged',size:18,leading:1.8},devicePixelRatio:2,
  setTimeout,clearTimeout,AbortController,DOMException,cancelAnimationFrame:noop,matchMedia:()=>({matches:true}),
  getComputedStyle:()=>({lineHeight:'32.4px'}),
  startPos,clamp:(n,min,max)=>Math.min(max,Math.max(min,n)),percent:()=>50,actions:{},icon:()=>'',esc:s=>s,
  closeDialog:noop,drawShelf:noop,addEventListener:noop,canOCR:()=>false,persist:async()=>{},
  books:[book],shelfWrite:null,readSource:async()=>({}),openPDF:async()=>doc,
  toast:msg=>stats.message=msg,errorText:e=>e.message,
  ShuAI:{supported:true,detach:noop,parts:async()=>[{text:'页'.repeat(4096)}]},
  renderCanvas:async()=>Object.assign(new Element('canvas'),{width:1000,height:1600})
 });
 ctx.window=ctx;
 for(const name of ['text.js','chapters.js','pager.js','reader.js'])vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../web',name),'utf8'),ctx,{filename:name});
 return {ctx,r,paper,stats};
}

test('explicit original view and zoom request only pixels, never a text extraction',async()=>{
 const {ctx,stats}=fixture();
 await ctx.displayPage(ctx.startPos(1));
 await ctx.actions.zoomIn();
 assert.deepEqual(stats.pages.map(([n,opt])=>[n,opt?.originalOnly]),[[1,true],[1,true]]);
});

test('memory pressure stops a manual scan before the next uncached page and keeps existing chapters',async()=>{
 const {ctx,r,stats}=fixture();
 ctx.ShuAI.parts=async()=>null;
 ctx.ShuFiles={async checkBatch(){if(stats.cleaned)throw Error('内存紧张')}};
 const entry={title:'原有目录',page:1,manual:true};
 r.book.toc.push(entry);
 await ctx.guessTOC();
 assert.deepEqual(stats.pages.map(([n])=>n),[1]);
 assert.deepEqual(r.book.toc,[entry]);
 assert.equal(stats.closed,true);
 assert.match(stats.message,/内存紧张/);
 await ctx.displayPage(ctx.startPos(2));
 assert.equal(r.book.pos.page,2);
});

test('legacy OCR releases its canvas before waiting for recognition',async()=>{
 const {ctx}=fixture();
 const img=await ctx.renderCanvas();
 img.toDataURL=()=>'data:image/jpeg;base64,AA==';
 ctx.renderCanvas=async()=>img;
 ctx.from64=()=>new Uint8Array(1);
 ctx.nativeCall=async()=>{assert.equal(img.width*img.height,0);return '识别内容'};
 assert.equal(await ctx.recognize({getViewport:()=>({width:500,height:800})}),'识别内容');
});

test('release replaced original canvases on zoom, reflow and return to shelf',async()=>{
 const {ctx,paper}=fixture();
 await ctx.displayPage(ctx.startPos(1));
 const first=paper.firstChild;
 await ctx.actions.zoomIn();
 const second=paper.firstChild;
 assert.equal(first.style['--pdf-zoom'],'1');
 assert.equal(second.style['--pdf-zoom'],'1.35');
 assert.equal(second.width,1000);
 assert.equal(first.width*first.height,0);
 await ctx.actions.mode();
 assert.equal(second.width*second.height,0);
 await ctx.actions.mode();
 const last=paper.firstChild;
 await ctx.back();
 assert.equal(last.width*last.height,0);
});

test('close during rendering releases late canvas and page without replacing the new book',async()=>{
 const {ctx,paper,stats}=fixture();
 const render=ctx.renderCanvas,started=Promise.withResolvers(),finish=Promise.withResolvers();
 const late=await render();
 ctx.renderCanvas=()=>{started.resolve();return finish.promise};
 const job=ctx.displayPage(ctx.startPos(1));
 await started.promise;
 await ctx.back();
 ctx.current={book:{id:'other'}};
 finish.resolve(late);
 await job;
 assert.equal(paper.firstChild,undefined);
 assert.equal(late.width*late.height,0);
 assert.equal(stats.cleaned,1);
});

for(const scan of [false,true])test((scan?'cancel manual scan':'close book')+' releases an unfinished legacy migration',async()=>{
 const {ctx,r,stats}=fixture();
 const started=Promise.withResolvers(),gate=Promise.withResolvers();
 r.doc=null;
 ctx.ShuAI.parts=async()=>null;
 ctx.readSource=(_id,signal)=>{started.resolve(signal);return gate.promise};
 const pending=scan?ctx.guessTOC():ctx.displayPage(ctx.startPos(1));
 const signal=await started.promise;
 if(scan)ctx.actions.stopGuess();else await ctx.back();
 gate.resolve({});
 await pending;
 assert.equal(signal?.aborted,true);
 assert.deepEqual(stats.pages,[]);
});

test('long paragraphs paginate without laying out the entire remaining text at every break',async()=>{
 const {ctx,stats,r}=fixture();
 await ctx.displayPage(ctx.startPos(1),false,'text');
 assert.equal(r.pagination.screens.length,64);
 const slices=r.pagination.screens.flat();
 for(let i=0;i<64;i++)assert.deepEqual([slices[i].offset,slices[i].end],[64*i,64*(i+1)]);
 assert.ok(stats.measured<4096*20,'UTF-16 units measured: '+stats.measured);
 assert.ok(stats.html<4096,'full text inserted before measuring: '+stats.html);
});

test('a single trailing Han character stays with preceding text and only the first screen is indented',async()=>{
 for(const tail of ['山','山。','𠀀','山！”']){
  const {ctx}=fixture();
  const text='海'.repeat(tail==='山'?64:63)+tail;
  ctx.ShuAI.parts=async()=>[{text}];
  await ctx.displayPage(ctx.startPos(1),false,'text');
  const body=ctx.$('#paper .screen-body');
  const first=body.firstChild;
  assert.ok(!first.classList.has('continued'));
  assert.ok(ctx.ShuPager.move(1));
  assert.ok(body.firstChild.classList.has('continued'));
  assert.equal(first.textContent+body.firstChild.textContent,text);
  assert.equal(body.firstChild.textContent,'海'+tail);
  assert.ok(ctx.ShuPager.move(-1));
  assert.equal(body.firstChild.textContent,first.textContent);
 }
});

test('a chapter cut in the middle of a paragraph does not add a second indent',async()=>{
 const {ctx,r}=fixture();
 r.book.toc=[{title:'段中',page:1,para:0,offset:2,manual:true}];
 ctx.ShuAI.parts=async()=>[{text:'开头接续的一句。'}];
 await ctx.displayPage({...ctx.startPos(1),offset:2},false,'text');
 const p=ctx.$('#paper .screen-body').firstChild;
 assert.equal(p.textContent,'接续的一句。');
 assert.ok(p.classList.has('continued'));
 assert.equal(ctx.capturePos().offset,2);
});

test('scroll progress near the end of a long page needs only logarithmic geometry reads',()=>{
 const {ctx,paper}=fixture();
 ctx.ShuAI.supported=false;
 let reads=0;
 const blocks=Array.from({length:1024},(_,i)=>({
  dataset:{p:String(i)},
  getBoundingClientRect(){reads++;const top=(i-1000)*20-5;return {top,bottom:top+20,height:20}}
 }));
 paper.querySelectorAll=()=>blocks;
 const pos=ctx.capturePos();
 assert.equal(pos.para,1000);
 assert.equal(pos.ratio,.25);
 assert.ok(reads<=12,'paragraph geometry reads: '+reads);
});

test('finishing an old page turn cannot keep a detached screen alive or cancel the new turn',async()=>{
 const {ctx,r}=fixture();
 await ctx.displayPage(ctx.startPos(1),false,'text');
 const body=ctx.$('#paper .screen-body'),stage=ctx.$('#paper .screen-stage');
 ctx.matchMedia=()=>({matches:false});
 stage.querySelectorAll=()=>[];
 body.animate=function(){return {effect:{target:this},cancel(){}}};
 const turn=()=>{
  const ghost={animate:body.animate,remove(){this.removed=true}};
  ctx.ShuPager.animate(1,ghost);
  return {ghost,animation:r.ghostAnimation,move:r.turnAnimation};
 };
 const first=turn(),second=turn();
 first.animation.oncancel();
 first.move.oncancel?.();
 assert.ok(first.ghost.removed);
 assert.equal(r.ghostAnimation,second.animation);
 assert.equal(r.turnAnimation,second.move);
 second.animation.onfinish();
 second.move.onfinish?.();
 assert.ok(second.ghost.removed);
 assert.equal(r.ghostAnimation?.effect.target,undefined);
 assert.equal(r.turnAnimation?.effect.target,undefined);
});

test('a bookmark whose original anchor now crosses a paragraph boundary still points to the same character',()=>{
 const {ctx}=fixture(),pager=ctx.ShuPager;
 const old=[{text:'风停了。门外传来敲门声。是谁？'}];
 const changed=[{text:'风停了。'},{text:'门外传来敲门声。'},{text:'是谁？'}];
 for(let i=0;i<old[0].text.length;i++){
   const mark=pager.mark({page:3,para:0,offset:i},old);
   const p=pager.locate(mark,changed);
   assert.equal(changed[p.para].text[p.offset],old[0].text[i]);
   assert.equal(p.page,3);
   assert.equal(mark.para,0);
 }
});
test('an interrupted original switch or zoom keeps the visible canvas, zoom and prior view setting',async()=>{
 const {ctx,r,paper}=fixture();
 await ctx.displayPage(ctx.startPos(1));
 const canvas=paper.querySelector('canvas');
 const zoom=r.zoom;
 ctx.renderCanvas=async()=>{throw Error('内存保护')};
 await assert.rejects(ctx.actions.zoomIn(),/内存保护/);
 assert.equal(r.zoom,zoom);
 assert.equal(paper.querySelector('canvas'),canvas);
 r.view='text';r.book.mode='auto';
 ctx.capturePos=()=>ctx.startPos(1);
 await assert.rejects(ctx.actions.mode(),/内存保护/);
 assert.equal(r.book.mode,'auto');
});

async function sentencePage(parts){
 const {ctx,r,stats}=fixture({columns:10,lines:10});
 ctx.ShuAI.parts=async()=>parts;
 await ctx.displayPage(ctx.startPos(1),false,'text');
 const shown=()=>ctx.$('#paper .screen-body').children.map(p=>p.textContent).join('');
 return {ctx,r,stats,shown};
}

test('a short sentence starts on the next screen, after the previous closing quotes, retaining bookmark offsets',async()=>{
 const first='“'+'风'.repeat(87)+'。”';
 const second='“门外的人是谁？”小舟悄悄地推开了门。';
 const {ctx,shown}=await sentencePage([{text:first+second}]);
 const expected=first+'“门外的人是谁？”';
 assert.equal(shown(),expected);
 assert.equal(ctx.ShuPager.end().offset,expected.length);
 assert.ok(ctx.ShuPager.move(1));
 assert.equal(shown(),'小舟悄悄地推开了门。');
 const saved=ctx.capturePos();
 assert.equal(saved.offset,expected.length);
 await ctx.displayPage(saved,false,'text');
 assert.equal(ctx.capturePos().offset,expected.length);
 assert.ok(ctx.ShuPager.move(-1));
 assert.equal(shown(),expected);
});

test('a complete short dialogue paragraph moves together when only the last line is free',async()=>{
 const before='旧'.repeat(89)+'。',quote='“这盏灯是给谁留的？”她问。';
 const {shown,ctx}=await sentencePage([{text:before},{text:quote}]);
 assert.equal(shown(),before);
 assert.ok(ctx.ShuPager.move(1));
 assert.equal(shown(),quote);
 assert.ok(!ctx.$('#paper .screen-body').firstChild.classList.has('continued'));
});

test('a distant full stop still ends the screen before a long clause, even if the clause will need further splits',async()=>{
 for(const text of ['甲'.repeat(88)+'。'+'乙'.repeat(230)+'。','甲'.repeat(58)+'。'+'乙'.repeat(60)+'。']){
  const {ctx,shown}=await sentencePage([{text}]);
  assert.equal(shown().length,text.indexOf('。')+1);
  let result=shown();
  while(ctx.ShuPager.move(1)){assert.ok(shown().length<=100);result+=shown()}
  assert.equal(result,text);
 }
});

test('do not separate a chapter heading from its subtitle and opening paragraph near a break',async()=>{
 const before='前'.repeat(69)+'。';
 const {shown,ctx}=await sentencePage([{text:before},{text:'第三章',heading:true},{text:'雾里的灯',heading:true},{text:'清早，江上起了雾。'}]);
 assert.equal(shown(),before);
 assert.ok(ctx.ShuPager.move(1));
 assert.equal(shown(),'第三章雾里的灯清早，江上起了雾。');
});

test('a closing quote stays with terminal punctuation even at an exact screen boundary',async()=>{
 for(const [open,close] of [['"','"'],['“','”'],['「','」'],['『','』']]){
  const text=open+'雨'.repeat(98)+'！'+close+'她说。';
  const {ctx,shown}=await sentencePage([{text}]);
  const first=shown();
  assert.ok(ctx.ShuPager.move(1));
  assert.ok(shown().startsWith('雨！'+close),shown());
  assert.equal(first+shown(),text);
 }
});

test('a short window leaves a quarter blank rather than cutting a clause',async()=>{
 const {ctx}=fixture({columns:8,lines:4});
 const text='旧'.repeat(23)+'。'+'新'.repeat(20)+'。';
 ctx.ShuAI.parts=async()=>[{text}];
 await ctx.displayPage(ctx.startPos(1),false,'text');
 assert.equal(ctx.ShuPager.end().offset,24);
});

test('repeated dialogue, emoji and combining marks keep exact grapheme boundaries with bounded measurement',async()=>{
 const text='“这艘船驶向哪儿？”她指向海面上的👨‍👩‍👦。小店叫 Café。“再走走吧。”'.repeat(100);
 const {ctx,shown,stats}=await sentencePage([{text}]);
 const allowed=new Set(Array.from(new Intl.Segmenter('zh').segment(text),s=>s.index+s.segment.length));
 let seen='';
 do{
  const page=shown();
  assert.ok(page.length>0&&page.length<=100);
  seen+=page;
  assert.equal(ctx.ShuPager.end().offset,seen.length);
  assert.ok(allowed.has(seen.length));
 }while(ctx.ShuPager.move(1));
 assert.equal(seen,text);
 assert.ok(stats.measured<text.length*20,'measured '+stats.measured);
});

test('an opening straight quote at the end of a line travels with the next word',async()=>{
 const lead='雨'.repeat(98)+'：';
 const {ctx,shown}=await sentencePage([{text:lead+'"'+'舟'.repeat(125)+'。"'}]);
 assert.equal(shown(),lead);
 assert.ok(ctx.ShuPager.move(1));
 assert.ok(shown().startsWith('"舟'));
});

test('Mac bridge passes resume page and slow mode to the native queue, including yielded work',async()=>{
 const book={id:'local',pages:827},requests=[],callbacks=new Map();
 let serial=0;
 const library={postMessage(r){
    requests.push(r);
    const answer=r.op==='locate'?{size:34017505}:r.op==='prepare'?{pages:827}:
      r.op==='extract'&&requests.filter(x=>x.op==='extract').length===1?{yielded:true}:{};
    callbacks.get(r.id).resolve(JSON.stringify(answer));callbacks.delete(r.id);
 }};
 const ctx=vm.createContext({books:[book],uid:()=>String(++serial),nativeCallbacks:callbacks,
   webkit:{messageHandlers:{library,bookWorker:{}}},setTimeout,clearTimeout,AbortController});
 ctx.window=ctx;
 for(const name of ['library.js','book-worker.js'])
   vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../web',name),'utf8'),ctx,{filename:name});
 const stream=await ctx.ShuWorker.open(book,new AbortController().signal,true,8);
 await stream.extract(8);await stream.close();
 assert.deepEqual(requests.map(r=>[r.op,r.page,r.slow]),[
   ['locate',undefined,undefined],['prepare',8,true],['extract',8,true],['extract',8,true],['end',undefined,undefined]]);
 assert.equal(callbacks.size,0);
});
