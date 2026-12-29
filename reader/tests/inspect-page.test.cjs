'use strict';
// Exercise the queue action and actual reader navigation without a WebView.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
function fixture(mode='auto'){
 const noop=()=>{},writes=[],requests=[],nodes=new Map();
 const $=sel=>{
   if(!nodes.has(sel))nodes.set(sel,{
     style:{},hidden:true,clientWidth:600,scrollTop:0,scrollHeight:900,clientHeight:300,
     classList:{toggle:noop},querySelector:()=>null,replaceChildren:noop,remove:noop
   });
   return nodes.get(sel)
 };
 const book={id:'fixture',pages:8,title:'渡口',mode,opened:110,toc:[],marks:[],ocr:{},
   pos:{page:5,para:1,offset:3,ratio:.3,mode:mode==='pdf'?'pdf':'text',anchor:{fragment:'渡口的灯',at:3}}};
 const doc={numPages:8,destroy:async()=>{},getPage:async(n,options)=>{
   requests.push([n,options.originalOnly]);
   return {cleanup:noop,getTextContent(){throw Error('inspecting should not request text')}};
 }};
 const ctx=vm.createContext({
   $,actions:{},document:{addEventListener:noop},addEventListener:noop,books:[book],current:null,
   webkit:{messageHandlers:{ai:{}}},prefs:{},reader:$('#reader'),shelf:{},selectedId:null,
   AbortController,setTimeout,clearTimeout,devicePixelRatio:1,applySettings:noop,progress:noop,
   closeDialog:noop,action:noop,tool:noop,icon:noop,canOCR:()=>true,drawShelf:noop,
   startPos:page=>({page,para:0,ratio:0}),clamp:(n,a,b)=>Math.min(b,Math.max(a,n)),percent:()=>5,
   readSource:async()=>({}),openPDF:async()=>doc,renderCanvas:async()=>({style:{setProperty(k,v){this[k]=v}}}),esc:s=>s,
   persist:async b=>writes.push(structuredClone(b.pos)),
   ShuPager:{attach:noop,detach:noop,locate:p=>p,canPaginate:()=>true,restore:()=>true,animate:noop}
 });
 ctx.window=ctx;
 for(const name of ['reader','plugins'])vm.runInContext(fs.readFileSync(path.join(__dirname,'../web',name+'.js'),'utf8'),ctx);
 Object.assign(ctx.ShuAI,{attach:noop,detach:noop,parts:async()=>[{text:'第一段。'},{text:'渡口的灯还亮着。'}]});
 const inspect=()=>ctx.actions.inspectPage({dataset:{n:'2'}},book);
 return {ctx,book,inspect,writes,requests}
}
test('书架对照原页使用原版，回到原处保留文字锚点和长期阅读模式',async()=>{
 const {ctx,book,inspect,requests}=fixture();
 const original=structuredClone(book.pos);
 await inspect();
 assert.deepEqual(requests,[[2,true]]);
 assert.equal(ctx.current.view,'pdf');
 assert.equal(book.mode,'auto');
 assert.equal(ctx.$('[data-act="history"]').disabled,false);
 await ctx.actions.history();
 assert.equal(ctx.current.view,'text');
 assert.deepEqual({...book.pos},original);
 assert.equal(book.mode,'auto');
});
test('整书详情的查看原页按钮不指定页号时，打开当前阅读位置并可原样返回',async()=>{
 const {ctx,book,requests,writes}=fixture('text');
 const anchor=structuredClone(book.pos);
 await ctx.actions.inspectPage({dataset:{}},book);
 assert.deepEqual(requests,[[5,true]]);
 assert.equal(ctx.current.view,'pdf');
 assert.equal(writes.length,0);
 await ctx.actions.history();
 assert.equal(ctx.current.view,'text');
 assert.deepEqual({...book.pos},anchor);
});
test('对照原页缩放和直接退出不覆盖上次进度，下一页仍用原阅读偏好',async()=>{
 for(const mode of ['auto','text','pdf']){
   const {ctx,book,inspect,writes}=fixture(mode);
   const original=structuredClone(book.pos);
   await inspect();await ctx.actions.zoomIn();await ctx.savePosition();await ctx.actions.back();
   assert.deepEqual({...book.pos},original);
   assert.equal(book.opened,110);
   assert.equal(writes.length,0);
   await inspect();await ctx.actions.next();
   assert.equal(book.pos.page,3);
   assert.equal(ctx.current.view,mode==='pdf'?'pdf':'text');
   assert.equal(book.mode,mode);
   assert.equal(writes.at(-1).page,3)
 }
});
test('从阅读器对照原页后精确返回，滚动中的当前位置优先于上次保存',async()=>{
 const {ctx,book,inspect}=fixture('text');
 await ctx.openBook(book);
 ctx.capturePos=()=>({page:6,para:1,offset:4,ratio:.4});
 await inspect();
 assert.equal(ctx.current.view,'pdf');
 assert.equal(book.mode,'text');
 await ctx.actions.history();
 assert.equal(ctx.current.view,'text');
 assert.deepEqual([book.pos.page,book.pos.para,book.pos.offset],[6,1,4]);
});
test('对照页上保存的书签指向该页，写入书架的阅读进度保持原处',async()=>{
 const {ctx,book,inspect,writes}=fixture('text');
 await inspect();
 ctx.uid=()=>'mark';ctx.toast=()=>{};
 ctx.current.edit={type:'marks',pos:ctx.capturePos(),mode:'pdf'};
 ctx.$('#entryTitle').value='插图';
 await ctx.saveEntry();
 assert.equal(book.marks[0].page,2);
 assert.equal(writes.at(-1).page,5);
 await ctx.actions.back();
 assert.equal(book.pos.page,5);
});
test('连续对照多张原页，逐步返回后仍能关闭预览保留进度',async()=>{
 const {ctx,book,inspect,writes}=fixture('auto');
 await inspect();
 await ctx.actions.inspectPage({dataset:{n:'4'}},book);
 assert.equal(book.pos.page,4);
 await ctx.actions.history();
 assert.equal(book.pos.page,2);
 assert.equal(ctx.current.view,'pdf');
 await ctx.actions.back();
 assert.equal(book.pos.page,5);
 assert.equal(writes.length,0)
});
