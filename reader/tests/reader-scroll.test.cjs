'use strict';
// The first source page ends three characters into a displayed line. Use a
// fixed 10-character grid to exercise the real position maps and scroll code.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');

async function fixture(){
 const noop=()=>{},nodes=new Map(),jumps=[],saved=[],events={};
 const $=key=>{if(!nodes.has(key))nodes.set(key,{hidden:true,classList:{toggle:noop},remove:noop});return nodes.get(key)};
 const v=$('#viewport'),paper=$('#paper');
 let scroll=0;
 Object.assign(v,{clientWidth:200,clientHeight:100,scrollHeight:500,getBoundingClientRect:()=>({top:0})});
 Object.defineProperty(v,'scrollTop',{get:()=>scroll,set:y=>{scroll=Math.max(0,Math.min(v.scrollHeight-v.clientHeight,y))}});
 const paragraph=$('#paper [data-p="0"]');
 Object.assign(paragraph,{firstChild:{},dataset:{p:'0'},getBoundingClientRect:()=>({top:-scroll,bottom:500-scroll,height:500})});
 paper.querySelectorAll=()=>[paragraph];
 const document={addEventListener:noop,createRange(){
   let offset=0;
   return {setStart:(_,n)=>{offset=n},setEnd:noop,getBoundingClientRect(){
     const top=Math.floor(offset/10)*20-scroll;
     return {top,bottom:top+20};
   }};
 }};
 const startPos=page=>({page,para:0,ratio:0});
 const book={id:'local',title:'渡口',mode:'text',pages:3,pos:startPos(1),toc:[],marks:[]};
 const ctx=vm.createContext({$,reader:$('reader'),shelf:{},current:null,document,actions:{},selectedId:null,
   prefs:{flow:'scroll'},ShuAI:{supported:true,attach:noop},startPos,percent:()=>10,
   action:noop,tool:noop,esc:x=>x,applySettings:noop,progress:noop,closeDialog:noop,
   clamp:(n,a,b)=>Math.min(b,Math.max(a,n)),persist:async b=>saved.push({...b.pos}),
   addEventListener:(type,listener)=>{events[type]=listener},setTimeout:noop,clearTimeout:noop});
 ctx.window=ctx;
 for(const file of ['text','chapters','pager','reader']){
   vm.runInContext(fs.readFileSync(path.join(__dirname,'../web',file+'.js'),'utf8'),ctx);
 }
 ctx.ShuPager={...ctx.ShuPager,attach:noop};
 ctx.displayPage=async p=>{jumps.push(p);ctx.current.loading=false};
 await ctx.openBook(book);
 jumps.length=0;
 const r=ctx.current;
 const pages=[null,[{text:'甲'.repeat(13)}],[{text:'乙'.repeat(237)}]];
 r.chapterWindow=await ctx.ShuChapters.windowFor(book,book.pos,pages[1],async n=>pages[n]||null);
 r.parts=r.chapterWindow.parts;
 assert.equal(r.parts.length,1);
 paragraph.textContent=r.parts[0].text;
 const position=()=>{const p=ctx.capturePos();return [p.page,p.para,p.offset]};
 return {ctx,r,v,events,jumps,saved,position,prev:$('[data-act="prev"]'),next:$('[data-act="next"]')};
}

test('scroll arrows advance within a window before crossing in either direction',async()=>{
 const {ctx,r,v,jumps,prev,saved}=await fixture();
 ctx.updateSourcePage(r);
 assert.equal(prev.disabled,true);
 await ctx.actions.next();
 assert.equal(jumps.length,0);
 assert.ok(v.scrollTop>0&&v.scrollTop<=v.clientHeight);
 assert.equal(prev.disabled,false);
 assert.equal(saved.at(-1).page,2);
 for(let i=0;i<10&&v.scrollTop+v.clientHeight<v.scrollHeight;i++)await ctx.actions.next();
 assert.equal(jumps.length,0);
 await ctx.actions.next();
 assert.equal(jumps[0].page,3);
 r.chapterWindow.before={page:1,previousTail:true,lastScreen:true};
 await ctx.actions.prev();
 assert.equal(jumps.length,1);
 assert.ok(v.scrollTop>0&&v.scrollTop<400);
 v.scrollTop=0;
 await ctx.actions.prev();
 assert.equal(jumps[1].lastScreen,true);
});

test('the last window still allows scrolling, and manual scrolling updates both buttons',async()=>{
 const {ctx,r,v,prev,next}=await fixture();
 r.chapterWindow.after=null;
 ctx.updateSourcePage(r);
 assert.equal(next.disabled,false);
 v.scrollTop=400;
 v.onscroll();
 assert.equal(next.disabled,true);
 assert.equal(prev.disabled,false);
 v.scrollTop=0;
 v.onscroll();
 assert.equal(prev.disabled,true);
 assert.equal(next.disabled,false);
});

test('a restored position halfway along a line survives saving until the user scrolls',async()=>{
 const {ctx,v,position,saved}=await fixture();
 ctx.restorePos({page:2,para:0,offset:0,ratio:0});
 assert.equal(v.scrollTop,20);
 v.onscroll();
 assert.deepEqual(position(),[2,0,0]);
 await ctx.savePosition();
 assert.equal(saved.at(-1).anchor.fragment,'乙'.repeat(26));
 v.scrollTop=40;
 v.onscroll();
 assert.deepEqual(position(),[2,0,7]);
 v.scrollTop=20;
 assert.deepEqual(position(),[1,0,10]);
});

test('a manual scroll away and back before autosave releases the precise bookmark',async()=>{
 const {ctx,v,position}=await fixture();
 ctx.restorePos({page:2,para:0,offset:0,ratio:0});
 v.scrollTop=100;v.onscroll();
 v.scrollTop=20;v.onscroll();
 assert.deepEqual(position(),[1,0,10]);
});

test('a one-window chapter becomes scrollable again when the viewport shrinks',async()=>{
 const {ctx,r,v,events,next}=await fixture();
 r.chapterWindow.after=null;
 v.clientHeight=v.scrollHeight;
 ctx.updateSourcePage(r);
 assert.equal(next.disabled,true);
 v.clientHeight=100;
 events.resize?.();
 assert.equal(next.disabled,false);
});

test('clamped bookmarks, old ratio positions and previous-window landing stay source-relative',async()=>{
 const {ctx,v,position}=await fixture();
 ctx.restorePos({page:2,para:0,offset:234,ratio:0});
 assert.equal(v.scrollTop,400);
 assert.deepEqual(position(),[2,0,234]);
 ctx.restorePos({page:2,para:0,ratio:.5});
 assert.deepEqual(position(),[2,0,119]);
 ctx.restorePos({page:2,para:0,offset:236,lastScreen:true});
 assert.deepEqual(position(),[2,0,187]);
});

test('original PDF, standalone OCR and paginated windows keep their original turn paths',async()=>{
 const {ctx,r,v,jumps}=await fixture();
 const window=r.chapterWindow;
 r.chapterWindow=null;
 for(const view of ['pdf','text']){
   r.view=view;
   await ctx.actions.next();
   assert.equal(jumps.at(-1).page,2);
 }
 r.chapterWindow=window;r.pagination={};
 ctx.ShuPager.move=()=>false;
 await ctx.actions.next();
 assert.equal(jumps.at(-1).page,3);
 assert.equal(v.scrollTop,0);
});
