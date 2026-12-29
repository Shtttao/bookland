'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');

// Exercise actual source mapping, text anchors, publication and stale-result
// guards in isolation. Real WebKit geometry is checked in Endurance/Rounds.js.
const phrase='这一段文字需要在重新排版后仍然可以找到。';
function fixture(read){
 const container={};
 const book={id:'synthetic',pages:1,toc:[],pos:{page:1,para:0,offset:8},marks:[{title:'旧书签'}]};
 const r={book,view:'text',source:'文字重排',epoch:1,parts:[{text:phrase}],
   pagination:{focus:{para:0,offset:8}},history:[{page:1}],chat:{entries:[{}]}};
 let saved;
 const env=vm.createContext({current:r,actions:{},prefs:{},$:()=>container,dialog:{open:false},
   window:{addEventListener(){}},document:{addEventListener(){}},esc:x=>x,clearTimeout,
   getSelection:()=>({isCollapsed:true}),ShuLayout:{status:()=>({state:'done'})},
   ShuAI:{supported:true,parts:read,source:()=>'本机排版',revision:async()=>'new'},
   persist:async b=>{saved={...b.pos}}});
 for(const file of ['text','chapters','pager','reader'])
   vm.runInContext(fs.readFileSync(path.join(__dirname,'../web',file+'.js'),'utf8'),env);
 env.updateSourcePage=()=>{};
 env.restorePos=point=>{
   const {para,offset}=env.ShuChapters.local(r,point);
   r.pagination={focus:{para,offset}};
 };
 return {env,r,refresh:()=>env.refreshPublishedText(r),saved:()=>saved}
}
test('后台完成时标题插入、段落重新拆分，仍定位原文，并保留书签和问书历史',async()=>{
 const {r,refresh,saved}=fixture(async()=>[
   {text:'第一章',heading:true},{text:phrase.slice(0,5)},{text:phrase.slice(5)}]);
 const {marks}=r.book,{chat,history}=r;
 assert.equal(await refresh(),true);
 assert.equal(saved().para,2);
 assert.equal(saved().offset,3);
 assert.equal(r.source,'本机排版');
 assert.equal(r.revision,'new');
 assert.equal(r.book.marks,marks);
 assert.equal(r.chat,chat);
 assert.equal(r.history,history);
});
test('原文锚点缺失或用户正在选句、阅读原版、查看手动识别时，保留原屏',async()=>{
 for(const change of [{},{view:'pdf'},{inspection:{}},{source:'本机识别'},{chat:{selected:{text:'选句'}}}]){
   let read=0;
   const {r,refresh,saved}=fixture(async()=>{read++;return [{text:'此处没有原文锚点。'}]});
   Object.assign(r,change);
   assert.equal(await refresh(),false);
   assert.equal(read,Object.keys(change).length?0:1);
   assert.equal(r.parts[0].text,phrase);
   assert.equal(saved(),undefined);
 }
});
test('读取新正文时快速翻页、另开原页或关闭书本，不覆盖新的阅读位置',async()=>{
 for(const change of [({r})=>r.pagination.focus.offset++,({r})=>r.epoch++,({env})=>env.current=null]){
   let release;
   const f=fixture(()=>new Promise(resolve=>release=resolve));
   const pending=f.refresh();
   assert.ok(!f.r.loading);
   change(f);release([{text:phrase}]);
   assert.equal(await pending,false);
   assert.equal(f.saved(),undefined);
 }
});

test('动画帧暂停或未收到观察器事件时按最新窗口重排，关闭后取消补排',()=>{
 const listeners=new Map(),timers=new Map(), frames=new Map();
 const r={view:'text',pageDims:'old'};
 const v={clientWidth:680,clientHeight:640,addEventListener(){}};
 let ids=0,observed,restores=0;
 const host={addEventListener:(k,f)=>listeners.set(k,f),removeEventListener:k=>listeners.delete(k)};
 const env=vm.createContext({
  current:r,prefs:{flow:'paged'},window:host,document:host,$:()=>v,ShuAI:{supported:true},
  ResizeObserver:class {constructor(cb){observed=cb}observe(){} disconnect(){}},
  setTimeout:f=>{timers.set(++ids,f);return ids},clearTimeout:id=>timers.delete(id),
  requestAnimationFrame:f=>{frames.set(++ids,f);return ids},cancelAnimationFrame:id=>frames.delete(id),
  capturePos:()=>({offset:8}),restorePos:pos=>{assert.equal(pos.offset,8);restores++}
 });
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../web/pager.js'),'utf8'),env);
 env.ShuPager.attach(r);
 observed();observed();
 assert.equal(timers.size,1);
 for(const f of [...timers.values()])f();
 assert.equal(restores,1);assert.equal(frames.size,0);
 listeners.get('resize')();
 for(const f of [...frames.values()])f();
 assert.equal(restores,2);assert.equal(timers.size,0);
 listeners.get('visibilitychange')();
 env.ShuPager.detach(r);
 assert.equal(timers.size+frames.size,0);
 assert.equal(listeners.size,0);
});
