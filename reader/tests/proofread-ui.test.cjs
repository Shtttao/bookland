'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');

const script=fs.readFileSync(__dirname+'/../web/plugins.js','utf8');
const old={state:'done',whole:true,available:true,completed:827,total:827,suspect:5,skipped:2,
  issues:[{page:37,reason:'低置信度'}],unread:[37],detail:'本机已处理全书 · 2 页无正文 · 5 页待核对'};
const privateInfo=/核对|低置信度|未读出|页无正文|留原版|data-review|5 页|1 \/ 5|第 37 页/;
async function setup(state,options={}){
  const b={id:'book',title:'样书',pages:827,pos:{page:8}},calls=[],el={};
  const $=key=>key==='#aiStatus'?null:el[key]??={dataset:{},querySelector:()=>null};
  const ctx=vm.createContext({
    window:{webkit:{messageHandlers:{ai:{}}}},books:[b],actions:{},current:null,prefs:options,
    dialog:{open:true},shelf:{classList:{remove(){}}},$,
    ShuLayout:{init(){},status:()=>state,stop:book=>calls.push(['pause',book.id]),start:()=>calls.push('start'),
      resumeProofread:book=>calls.push(['resume',book.id]),rollbackProofread:book=>calls.push(['rollback',book.id]),
      setProofreadEnabled:value=>calls.push(['set',value])},
    savePrefs(){calls.push(['prefs',options.autoProofread])},closeNav(){},closeDialog(){},
    toast:()=>calls.push('toast'),refreshPublishedText:async()=>{calls.push('refresh');return false},
    modal(title,html){el.dialog=html;$('#layoutProgress').dataset.id=b.id},confirmAction:(label,id)=>id+label,
    action:(id,icon,label,css,extra)=>'<button data-act="'+id+'" '+(extra||'')+'>'+label+'</button>',
    option:(id,icon,label)=>id+label,icon:()=>'',esc:s=>String(s).replaceAll('<','&lt;')
  });
  vm.runInContext(script,ctx);
  await ctx.ShuAI.init([b]);
  const all=()=>{
    ctx.actions.bookQueue();
    const queue=el.dialog;
    ctx.actions.layoutInfo(null,b);
    return [queue,ctx.ShuAI.badge(b),el.dialog,$('#layoutProgress').innerHTML,$('#layoutActions').innerHTML].join('\n');
  };
  return {b,ctx,calls,el,$,all};
}
test('旧记录不显示内部核对标记或数量，保留原页和封面入口',async()=>{
  const state={...old,covers:[{page:1,title:'封面'}]},before=structuredClone(state);
  const env=await setup(state);
  const html=env.all();
  assert.doesNotMatch(html,privateInfo);assert.match(html,/查看原页/);assert.match(html,/查看封面原图/);
  assert.deepEqual(state,before);
});
test('本机复核各状态独立展示，关闭 Codex 不妨碍暂停、取消恢复和继续',async()=>{
  for(const [state,pressure,pattern,action] of [
    ['queued',false,/等待.*复核|复核.*等待/,'queuePause'],['working',false,/后台复核/,'queuePause'],
    ['paused',true,/等待内存恢复/,'queuePause'],['paused',false,/复核已暂停/,'queueResume'],
    ['error',false,/复核异常/,'queueResume'],['done',false,/复核完成/,null],
    ['reverted',false,/已还原初次识别/,null]
  ]){
    const env=await setup({...old,ai:true,reviewed:827,
      proofread:{state,pressure,total:5,completed:1,detail:'低置信度 5 页待核对'}},{codex:false});
    const html=env.all();
    assert.match(html,pattern);assert.doesNotMatch(html,privateInfo);
    if(!action)continue;
    assert.match(env.$('#layoutActions').innerHTML,new RegExp('data-act="'+action+'"'));
    await env.ctx.actions[action](null,env.b);
    assert.deepEqual(env.calls,[[action==='queuePause'?'pause':'resume','book']]);
  }
});
test('复核事件只更新书架与任务，不刷新阅读正文、不提示弹窗',async()=>{
  const state={...old,proofread:{state:'working',total:5,completed:0}};
  const {ctx,calls,b,$}=await setup(state);
  ctx.current={book:b,view:'text'};
  $('[data-act="applyLayout"]').hidden=true;
  const badge=$('.book[data-id="book"] .layoutBadge');
  ctx.ShuAI.proofChanged(b,state);
  assert.match(badge.textContent,/后台复核/);
  const active=$('#bookQueue .jobRow[data-id="book"]');
  active.outerHTML='kept';
  state.proofread.completed=2;
  ctx.ShuAI.proofChanged(b,state);
  assert.equal(active.outerHTML,'kept');
  state.proofread={state:'done',completed:5,total:5,changed:2};
  ctx.ShuAI.proofChanged(b,state);
  ctx.ShuAI.layoutChanged(b,state);
  assert.match(badge.textContent,/复核完成/);
  assert.equal($('[data-act="applyLayout"]').hidden,true);
  assert.deepEqual(calls,[]);
});
test('首次识别和 Codex 整理的错误优先于旧复核记录，旧文案不带出原页数量',async()=>{
  const env=await setup({...old,state:'error',phase:'agent',ai:true,proofread:{state:'done',changed:1}});
  assert.match(env.all(),/整理异常/);assert.doesNotMatch(env.all(),privateInfo);
  assert.doesNotMatch(env.all(),/还原初次识别|复核完成/);
});
test('需要确认才还原，已回退或无改动时不可重复执行',async()=>{
  const state={...old,proofread:{state:'done',changed:2}};
  const {ctx,calls,b,all,el}=await setup(state);
  assert.match(all(),/还原初次识别/);
  ctx.actions.rollbackProofread(null,b);
  assert.match(el.dialog,/确认还原/);assert.deepEqual(calls,[]);
  await ctx.actions.confirmProofreadRollback(null,b);
  assert.deepEqual(calls,[['rollback','book']]);
  state.proofread.changed=0;
  assert.doesNotMatch(all(),/还原初次识别/);
  await ctx.actions.confirmProofreadRollback(null,b);
  assert.equal(calls.length,1);
});
test('本机自动复核默认勾选，切换保存偏好并通知队列，不受 Codex 设置影响',async()=>{
  const {ctx,calls,el,$}=await setup(old,{codex:false});
  ctx.actions.aiSettings();
  assert.match(el.dialog,/本机自动复核/);assert.match(el.dialog,/id="useProofread"[^>]*checked/);
  const toggle=$('#useProofread');
  toggle.checked=false;await toggle.onchange({target:toggle});
  assert.equal(ctx.prefs.autoProofread,false);assert.ok(calls.some(([key,v])=>key==='set'&&v===false));
  assert.ok(calls.some(([key,v])=>key==='prefs'&&v===false));
  ctx.actions.aiSettings();
  assert.doesNotMatch(el.dialog,/id="useProofread"[^>]*checked/);
});
