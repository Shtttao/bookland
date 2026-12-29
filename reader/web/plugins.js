(()=>{
 'use strict';
 const config=globalThis.shuyuProofConfig||{};
 const bridge=window.webkit?.messageHandlers;
 // Paginated reading does not require a desktop process bridge. A phone
 // opens the current chapter window on demand, including while offline.
 const mobile=window.ShuyuAndroid?'android':config.mobile===true&&config.platform==='ios'?'ios':null;
 if(mobile)document.documentElement.dataset.mobileReader=mobile;
 const supported=!mobile&&!!(config.desktop||bridge?.library||bridge?.bookWorker||bridge?.ai);
 const localOnly=!!mobile||!bridge?.ai||config.externalAI===false;
 const setup=config.agentSetup===true;
 globalThis.ShuDesktop=Object.freeze({reading:supported||!!mobile,agent:!localOnly,mobile});
 const providers={codex:'Codex CLI',claude:'Claude Code',kimi:'Kimi CLI',antigravity:'Antigravity',deepseek:'DeepSeek CLI','deepseek-api':'DeepSeek API',custom:'自定义 CLI'};
 let cacheReady=false,provider='codex',session='',connecting=false;
 const label=()=>setup?(session?providers[provider]:'未连接'):'Codex';
 const enabled=()=>!localOnly&&(!setup||!!session)&&!connecting&&prefs.codex!==false;
 const auto=()=>enabled()&&prefs.agentWholeBooks===true;
 const chat=()=>enabled()&&prefs.chat!==false;
 const active=s=>s.state==='working'||s.state==='queued';
 function status(b,s=cacheReady?ShuLayout.status(b):{state:'idle',available:false}){
   return b.shelfOnly&&s.state==='idle'?{...s,shelfOnly:true,detail:'本书仅入库。可在下方手动启动整书识别。'}:s;
 }
 const unfinished=b=>active(status(b));
 const remoteNote='所选工具可能联网并产生费用。仅向可信服务发送你有权分享的内容。';
 const layoutNote='整书整理会分批发送全书可识别的文字，长书可能产生大量调用。原 PDF 和图片留在本机。';
 const abortError=()=>new DOMException('已停止','AbortError');

 // Only the desktop host owns executable paths, launch options, prompts and schemas.
 function call(op,payload={},signal,target=provider){
   if(localOnly)return Promise.reject(Error('独立开发版未接入外部 AI。'));
   if(!supported)return Promise.reject(Error('请在桌面版中使用。'));
   if(!enabled()&&['layout','ask'].includes(op))return Promise.reject(Error('AI 已关闭。'));
   if(signal?.aborted)return Promise.reject(abortError());
   return new Promise((resolve,reject)=>{
     const id=uid();
     const finish=(error,result)=>{
       nativeCallbacks.delete(id);
       signal?.removeEventListener('abort',cancel);
       clearTimeout(timer);
       if(error)return reject(error);
       try{resolve(JSON.parse(result))}catch{reject(Error('AI 返回了无法读取的结果。'))}
     };
     const cancel=()=>{
       finish(abortError());
       call('cancel',{id}).catch(()=>{});
     };
     const timer=setTimeout(()=>{
       finish(Error('连接超时，请检查 AI 登录与网络。'));
       if(op==='ask'||op==='layout')call('cancel',{id}).catch(()=>{});
     },op==='status'||op==='cancel'?15000:200000);
     nativeCallbacks.set(id,{resolve:v=>finish(null,v),reject:e=>finish(e)});
     signal?.addEventListener('abort',cancel,{once:true});
     try{window.webkit.messageHandlers.ai.postMessage({id,provider:target,session,op,payload:JSON.stringify(payload)})}
     catch(e){finish(e)}
   });
 }
 // A published edition remains available while local proofreading runs.
 // It is independent of the Codex preference and the primary job's progress.
 const proof=s=>s.state==='done'?s.proofread:null;
 const canRollback=p=>p?.state==='done'&&(p.changed>0||p.originalPages?.length>0);
 const proofPending=p=>p&&(active(p)||p.state==='paused'||p.state==='error');
 const publicDetail=(text,fallback)=>!text||/核对|置信度|未读出|页无正文|页留原版/.test(text)?fallback:text;
 function proofMeta(p){
   switch(p?.state){
     case 'queued':return {tone:'proofreading',tag:'已排队',text:'等待后台复核',hint:'本机将在空闲时自动处理。'};
     case 'working':return {tone:'proofreading',tag:'仅本机',text:'后台复核中',hint:'可继续阅读，更新会在下次打开时生效。'};
     case 'paused':return p.pressure?
       {tone:'recovering',tag:'等待自动恢复',text:'后台复核 · 等待内存恢复',hint:'系统内存稳定后将自动继续。'}:
       {tone:'manual-paused',tag:'已暂停',text:'后台复核已暂停',hint:'已保留进度，可稍后继续。'};
     case 'error':return {tone:'error',tag:'可重试',text:'后台复核异常',hint:'当前阅读版仍可使用，可稍后重试。'};
     case 'done':return {tone:'done',tag:'仅本机',text:'后台复核完成',hint:'已在本机完成复核。'};
     case 'reverted':return {tone:'done',tag:'已还原',text:'已还原初次识别',hint:'下次打开将使用初次识别的文字。'};
   }
 }
 function stateMeta(s){
   const local=proofMeta(proof(s));
   if(local)return local;
   const meta=(tone,tag,text=tag)=>({tone,tag,text});
   const agent=s.phase==='agent',progress=(agent?s.reviewed:s.completed)+' / '+s.total;
   if(s.state==='idle')return s.shelfOnly?meta('shelf-only','仅入库'):meta('queued','等待识别');
   if(s.state==='error')return agent?meta('error','整理异常','整理异常 · 可重试'):meta('error','识别异常','识别异常 · 可继续');
   if(s.state==='paused'){
     const paused=(tone,tag,text=tag)=>meta(tone,tag,text+(s.total?' · '+progress:''));
     if(s.pressure)return paused('recovering','等待自动恢复','等待内存恢复');
     // Cancellation and permission changes retain recovery and lastPause.
     // Only the current stop message describes why a non-recovering job stopped.
     const reason=s.detail||'';
     if(reason.includes('异常退出'))return paused('error','异常退出');
     if(reason.startsWith('内存保护'))return paused('memory-paused','内存保护暂停');
     if(s.ai&&!enabled())return paused('manual-paused','AI 已关闭');
     if(reason.includes('授权'))return paused('manual-paused','需确认授权');
     if(reason.startsWith('上次任务'))return paused('manual-paused','上次任务已暂停');
     return paused('manual-paused','手动暂停');
   }
   if(s.state==='queued')return agent?meta('queued','等待 AI'):meta('queued','等待识别','识别排队中');
   if(s.state==='working')return meta('working',agent?'正在整理':'正在识别',(agent?'AI · ':'识别 · ')+progress);
   if(!s.whole)return meta('done','旧版排版',s.ai?'旧版抽样排版':'旧版本机排版');
   if(s.state==='done')return meta('done','识别完成',s.ai?'AI 已整理全书':'本机已识别全书');
   return meta('error','任务中断');
 }
 function countJobs(){
   const running=books.filter(b=>{
     const s=status(b),p=proof(s);
     return active(s)||p&&active(p);
   }).length;
   $('#agentCount').textContent=running?running+' 进行中':'';
 }
 function queueRow(b,s,m){
   const p=proof(s);
   let quick='';
   if(m.tone==='recovering')quick=action('queuePause','CircleStop','取消自动恢复','secondary cancelRecovery');
   else if(proofPending(p))quick=active(p)
     ?action('queuePause','CircleStop','','square jobQuick','title="暂停复核" aria-label="暂停复核"')
     :action('queueResume','RotateCw','','square jobQuick','title="继续复核" aria-label="继续复核"');
   else if(active(s))quick=action('queuePause','CircleStop','','square jobQuick','title="暂停任务" aria-label="暂停任务"');
   else if(s.whole&&['paused','error'].includes(s.state)){
     // Switching an existing Codex draft to local mode starts a new draft.
     // Show the explicit choice instead of silently switching providers.
     quick=s.ai&&!enabled()
       ?action('layoutInfo','HardDrive','','square jobQuick','data-from-queue="1" title="AI 已关闭，查看本机识别选项" aria-label="查看本机识别选项"')
       :action('queueResume','RotateCw','','square jobQuick','title="继续任务" aria-label="继续任务"');
   }
   return `<div class="jobRow" data-id="${b.id}" data-tone="${m.tone}"><button type="button" class="jobEntry" data-act="layoutInfo" data-id="${b.id}" data-from-queue="1">
      ${icon('BookOpen')}<span class="jobMeta"><span class="ellipsis">${esc(b.title)}</span><small class="jobState">${esc(m.text)}</small></span>${icon('ChevronRight')}</button>${quick}</div>`;
 }
 function showQueue(){
   closeNav?.(false);
   const rank={working:0,recovering:1,'memory-paused':2,error:3,queued:4,'manual-paused':5,proofreading:6,'shelf-only':7,done:8};
   const list=books.map(b=>{
     const s=status(b),m=stateMeta(s);
     return {rank:rank[m.tone]??9,html:queueRow(b,s,m)};
   }).sort((a,b)=>a.rank-b.rank);
   modal('整书任务',`<div id="bookQueue">
     <p>任务在后台安静运行，关闭此面板即可继续阅读。可直接暂停/继续，或点书名查看明细。</p>
     ${list.map(row=>row.html).join('')||'<p>导入 PDF 后，新书会在这里显示。</p>'}
     </div><div class="actions">${action('aiSettings','Settings2','自动识别设置','secondary')}${action('close','','完成','primary')}</div>`);
 }
 function displayShelf(){
   $('#aiProvider').textContent=enabled()?label():'已关闭';
   $('#localImport').hidden=!auto();
   $('#shelfImport').hidden=!globalThis.ShuFiles;
   $('#bar [data-act="pdf"]').title=auto()?'导入后自动使用 AI 整理':'导入后自动在本机排版';
 }
 const api=globalThis.ShuAI={supported,call,enabled,chat,remoteNote,label,session:()=>session,
   async init(list){
     if(!supported)return;
     $('#rail [data-act="aiSettings"]').hidden=false;
     displayShelf();
     $('#rail [data-act=bookQueue]').hidden=false;
     await ShuLayout.init(list,r=>enabled()&&(!setup||r.agentSession===session)&&(!r.automatic||auto()));
     cacheReady=true;countJobs();
   },
   imported(book,localOnly){
     if(!supported||!cacheReady)return;
     Promise.resolve(ShuLayout.start(book,!localOnly&&auto(),false,true)).catch(e=>toast('已导入，排版未启动 · '+errorText(e)));
   },
   glow(b){
     if(!supported)return '';
     const s=status(b);
     const pct=s.total?Math.round(100*(s.phase==='agent'?s.reviewed:s.completed)/s.total):0;
     return '<span class="jobGlow" '+(active(s)?'':'hidden')+'><i style="width:'+Math.max(8,pct)+'%"></i></span>';
   },
   badge(b){
     if(!supported)return '';
     const s=status(b),m=stateMeta(s);
     return '<span class="layoutBadge" data-state="'+s.state+'" data-tone="'+m.tone+'" '+(s.state==='idle'&&!s.shelfOnly?'hidden':'')+'>'+esc(m.text)+'</span>';
   },
   bookOption(b){
     return supported?option('layoutInfo','Paintbrush','后台识别整本书',stateMeta(status(b)).text):'';
   },
   async remove(b){
     if(!supported)return;
     await ShuLayout.remove(b);
     countJobs();
     await api.forget(b.id);
   },
   prepare(b){
     if(b.shelfOnly)return;
     const state=status(b);
     if(cacheReady&&(state.state==='idle'||(globalThis.ShuFiles&&state.state==='done'&&!proof(state)&&!state.ai&&state.engine<7)))
       return ShuLayout.start(b,false,false,true);
   },
   background(b,n){
     const s=status(b);
     return !!(cacheReady&&(active(s)||s.completed>=n||s.state==='paused'));
   },
   source(b,n){
     const s=status(b);
     if(!s.whole)return s.ai?'旧版抽样排版':'本机排版';
     return s.ai&&s.reviewed>=n&&s.state==='done'?'AI 排版':s.state==='done'?'本机排版':'阅读版';
   },
   async parts(b,n){
     if(!cacheReady)return null;
     try{return await ShuLayout.parts(b,n,current?.book===b&&!!current.loading)}catch{return null}
   },
   async readingReady(r,s=status(r.book)){
     if(r!==current||!s.available)return;
     const done=s.state==='done';
     // Ignore unrelated page commits. A fresh draft can replace the initial
     // preview once, then the final chapter edition gets its own refresh.
     const caughtUp=s.state==='working'&&s.phase==='extract'&&s.completed===r.book.pos.page;
     if(r.loading){
       if(done||caughtUp)r.layoutPending=true;
       return
     }
     const update=$('[data-act="applyLayout"]');
     if(!update)return;
     const draft=caughtUp&&r.source==='文字重排'&&r.view==='text';
     const preview=r.view==='pdf'&&r.book.mode!=='pdf'&&s.completed>=r.book.pos.page;
     if(!done&&!draft&&!preview)return;
     if(done||draft){
       const epoch=r.epoch,request=r.layoutRequest=(r.layoutRequest||0)+1;
       const applied=await refreshPublishedText(r).catch(()=>false);
       if(current!==r||epoch!==r.epoch||request!==r.layoutRequest)return;
       if(applied){update.hidden=true;return}
     }
     update.hidden=false;
     update.title='切换为整书精排版本，保持当前阅读位置';
   },
   layoutChanged(b,s){
     s=status(b,s);
     proofWorking.delete(b);
     renderTask(b,s);
     if(!proof(s)&&current?.book.id===b.id)api.readingReady(current,s);
   },
   proofChanged(b,state){
     const s=state?.proofread?status(b,state):status(b);
     // Page commits do not change the visible label. Keep the task button's
     // keyboard focus and the current reading window intact during the run.
     if(proof(s)?.state==='working'){
       if(proofWorking.has(b))return;
       proofWorking.add(b);
     }else proofWorking.delete(b);
     renderTask(b,s);
   }
 };
 const proofWorking=new WeakSet();
 function renderTask(b,s){
     const badge=$('.book[data-id="'+b.id+'"] .layoutBadge'),m=stateMeta(s);
     if(badge){
       badge.textContent=m.text;badge.hidden=s.state==='idle'&&!s.shelfOnly;
       badge.dataset.state=s.state;badge.dataset.tone=m.tone;
     }
     const glow=$('.book[data-id="'+b.id+'"] .jobGlow');
     if(glow){
       glow.hidden=!active(s);
       const pct=s.total?Math.round(100*(s.phase==='agent'?s.reviewed:s.completed)/s.total):0;
       if(glow.firstChild)glow.firstChild.style.width=Math.max(8,pct)+'%';
     }
     countJobs();
     if(dialog.open){
       const row=$('#bookQueue .jobRow[data-id="'+b.id+'"]');
       if(row)row.outerHTML=queueRow(b,s,m);
       if($('#layoutProgress')?.dataset.id===b.id)updateProgress(b,s);
     }
 }
 if(!supported)return;
 function toggle(id,title,hint,on,disabled=false){
   return '<label class="aiSwitch"><span>'+title+'<small>'+hint+'</small></span><input role="switch" id="'+id+'" type="checkbox" '+(on?'checked ':'')+(disabled?'disabled':'')+'></label>';
 }
 async function testConnection(){
   const out=$('#aiStatus'),button=$('[data-act="checkAI"]');
   if(!out||button.disabled)return;
   button.disabled=true;out.classList.remove('ok');out.textContent='正在检测本机登录…';
   try{
     const s=await call('status');
     const text=setup?(s.installed&&s.loggedIn?'可用':'未就绪，请检查登录和配置'):s.installed?(s.loggedIn?'已登录':'未登录，请先在 Codex 中登录'):'未找到 Codex，请安装 ChatGPT 或 Codex CLI';
     out.textContent=[text,s.version].filter(Boolean).join(' · ');
     out.classList.toggle('ok',!!s.loggedIn);
   }catch(e){out.textContent=errorText(e)}
   finally{button.disabled=false}
 }
 async function connectAgent(disconnect=false){
   if(connecting||!setup||localOnly)return;
   const next=$('#agentSelect')?.value;
   if(!disconnect&&!Object.hasOwn(providers,next))return;
   const out=$('#aiStatus');
   connecting=true;
   try{
     if(out)out.textContent='请在系统窗口中确认…';
     const result=await call(disconnect?'disconnect':'configure',{},undefined,disconnect?provider:next);
     if(!disconnect&&(!result?.configured||!result.session))throw Error('连接已取消');
     prefs.agentWholeBooks=false;
     prefs.codex=!disconnect;
     prefs.chat=true;
     provider=disconnect?'codex':next;
     session=disconnect?'':result.session;
     savePrefs();
     api.syncChat?.();
     await stopAuto(true);
   }catch(e){if(out)out.textContent=errorText(e);return}
   finally{connecting=false;api.syncChat?.();displayShelf()}
   if(out?.isConnected)settings();
 }
 function connectionPanel(){
   if(!setup)return `<div class="pluginRow">${icon('PlugZap')}<div class="fill"><b>Codex</b><small id="aiStatus" role="status">正在检测…</small></div>${action('checkAI','RefreshCcw','检测','secondary')}</div>`;
   return `<div class="pluginRow"><label for="agentSelect">连接方式</label>
     <select id="agentSelect" class="fill">${Object.entries(providers).map(([id,name])=>'<option value="'+id+'" '+(id===provider?'selected':'')+'>'+name+'</option>').join('')}</select>
     ${action('agentConnect','PlugZap',session?'切换':'连接','secondary')}</div>
     <small class="aiNote" id="agentTip"></small>
     <div class="pluginRow"><div class="fill"><b>${label()}</b><small id="aiStatus" role="status">本机阅读 · 未调用外部服务</small></div>
     ${session?action('checkAI','RefreshCcw','检测','secondary')+action('agentDisconnect','','断开','secondary'):''}</div>`;
 }
 function settings(){
   shelf.classList.remove('showNav');
   modal('AI 插件',`
     ${connectionPanel()}
     ${setup?'':toggle('useCodex','启用 Codex','关闭后，保留本机排版、翻页和原书。',enabled())}
     ${toggle('useAuto','每次导入后用 AI 整理整本书','会联网分批发送新书全文。关闭后仍自动本机识别。',auto(),!enabled()||!cacheReady)}
     ${toggle('useChat','阅读时允许问书','发送问题、相关摘录和最近几轮对话。',chat(),!enabled())}
     ${toggle('useProofread','本机自动复核','在后台处理书架和新导入的图书，无需联网。',prefs.autoProofread!==false,!cacheReady)}
     <p class="aiNote">${remoteNote}${layoutNote}</p>
     <div class="actions">${action('close','','完成','primary')}</div>`);
   if(setup){
     const select=$('#agentSelect');
     select.onchange=()=>{
        const type=select.value;
        $('#agentTip').textContent=(type==='codex'?'选择你安装的 Codex 可执行文件。':type==='deepseek-api'?'在系统窗口中输入 API Key 和模型。':'选择可信的书屿 JSON 适配器程序，普通 CLI 需要先适配。')+'仅本次运行有效。';
     };
     select.onchange();
     if(session)testConnection();
   }else if(localOnly){
     $('#useCodex').disabled=true;
     $('[data-act="checkAI"]').disabled=true;
     $('#aiStatus').textContent='开发环境仅使用本机识别';
   }else testConnection();
   if(!setup)$('#useCodex').onchange=async e=>{
     prefs.codex=e.target.checked;
     if(!enabled())prefs.agentWholeBooks=false;
     savePrefs();displayShelf();
     api.syncChat?.();
     $('#useChat').disabled=!enabled();$('#useChat').checked=chat();
     $('#useAuto').disabled=!enabled()||!cacheReady;$('#useAuto').checked=auto();
     if(!enabled())await stopAuto(true);
   };
   $('#useAuto').onchange=async e=>{
     prefs.agentWholeBooks=e.target.checked;savePrefs();displayShelf();
     if(!auto())await stopAuto();
   };
   $('#useChat').onchange=e=>{prefs.chat=e.target.checked;savePrefs();api.syncChat?.()};
   $('#useProofread').onchange=async e=>{
     const input=e.target,previous=prefs.autoProofread!==false;
     input.disabled=true;
     prefs.autoProofread=input.checked;
     savePrefs();
     try{await ShuLayout.setProofreadEnabled(input.checked)}
     catch{
       prefs.autoProofread=input.checked=previous;
       savePrefs();toast('本机复核设置未能更新，请重试。');
     }finally{input.disabled=!cacheReady}
   };
 }
 async function stopAuto(all=false){
   const running=books.filter(b=>{
     const s=status(b);
     return (active(s)||s.pressure)&&s.ai&&(all||s.automatic);
   });
   await Promise.allSettled(running.map(b=>ShuLayout.stop(b)));
 }
 function pauseHistory(s,open){
   if(!s.pauseLog?.length)return '';
   const rows=s.pauseLog.slice().reverse().map(p=>{
     const when=new Date(p.at).toLocaleString();
     const where=p.page?'第 '+p.page+' 页':'整理断点';
     return '<small>'+esc(when+' · '+where)+'<br>'+esc(publicDetail(p.diagnostic,'内存保护已生效。'))+'</small>';
   });
   return '<details data-memory-log'+(open?' open':'')+'><summary>内存保护 '+Number(s.pauseCount)+
     ' 次 · 自动恢复 '+Number(s.autoResumes)+' 次</summary>'+rows.join('<br>')+'</details>';
 }
 function meter(title,value,total,tag=''){
   return `<div class="jobMeter"><span>${title}${tag?`<span class="scopeTag">${tag}</span>`:''}</span><small>${value} / ${total} 页</small>
     <progress aria-label="${title}" value="${value}" max="${total}"></progress></div>`;
 }
 function updateProgress(b,s){
   const el=$('#layoutProgress'),m=stateMeta(s),p=proof(s);
   el.dataset.tone=m.tone;
   const legacy=!s.whole&&s.state!=='idle';
   // Old completed records contain page counts and diagnostic messages in
   // free text. Show an edition summary without exposing those internals.
   const detail=m.hint||(legacy?'这本书使用旧版缓存，可重新执行整书任务。':
      s.state==='done'?'阅读版已保存，可随时查看原版 PDF。':
      publicDetail(s.detail,s.state==='idle'?'本机识别会检查全部原页，扫描页使用系统文字识别。':m.text));
   const retry=s.whole&&['paused','error'].includes(s.state);
   const modeNote=retry&&s.ai&&!enabled()?'AI 已关闭。改用本机识别会重新处理原书。':'';
   const covers=s.covers||[];
   const history=pauseHistory(s,el.querySelector('[data-memory-log]')?.open);
   el.innerHTML=`<div class="stateHead"><b>${esc(m.text)}</b><span class="stateTag">${esc(m.tag)}</span></div>
      ${legacy?'':meter('本机识别',s.completed,s.total,'仅本机')}
      ${s.ai&&!legacy?meter('AI 整书整理',s.reviewed,s.total,'联网 · 仅文字'):''}
      <small>${esc(detail)}${modeNote?'<br>'+esc(modeNote):''}</small>
      ${history}
      ${action('inspectPage','BookOpen','查看原页','option','data-id="'+b.id+'"')}
      ${covers.length?'<details><summary>查看封面原图（'+covers.length+' 页）</summary>'+
        covers.map(it=>action('inspectPage','BookOpen','第 '+it.page+' 页 · '+it.title,'option','data-n="'+it.page+'"')).join('')+'</details>':''}
      ${canRollback(p)?action('rollbackProofread','RotateCw','还原初次识别','option','data-id="'+b.id+'"'):''}`;
   const buttons=$('#layoutActions');
   const canAI=cacheReady&&enabled()?'':'disabled';
   const agent=action('smartLayout','Sparkles',s.ai&&retry?'继续整书整理':'AI 整书整理','primary',canAI);
   const restart=()=>action('localLayout','HardDrive',retry&&!s.ai?'继续本机识别':s.available?'重新本机识别':'本机识别',
     'secondary',cacheReady?'':'disabled')+agent;
   let controls;
   if(proofPending(p)){
     controls=active(p)||p.pressure?action('queuePause','CircleStop',p.pressure?'取消自动恢复':'暂停复核','secondary'):
       action('queueResume','RotateCw',p.state==='error'?'重试复核':'继续复核','secondary')+restart();
   }else controls=m.tone==='recovering'?action('pauseLayout','CircleStop','取消自动恢复','secondary'):active(s)?
     action('pauseLayout','CircleStop','暂停','secondary')+(s.ai?'':agent):
     restart();
   if(buttons.dataset.markup!==controls){buttons.innerHTML=controls;buttons.dataset.markup=controls}
 }
 function layoutInfo(btn,b){
   if(!b)return;
   const fromQueue=btn?.dataset?.fromQueue==='1';
   modal('后台识别整本书',`${fromQueue?action('bookQueue','ArrowLeft','返回任务列表','jobBack'):''}<h3 class="ellipsis aiBookTitle">${esc(b.title)}</h3>
     <div id="layoutProgress" data-id="${b.id}"></div>
     <p>可以关闭面板继续阅读。尚未识别的扫描页先显示原版，完成后不会打断当前阅读。</p>
     <p class="aiNote">${esc(remoteNote+layoutNote)}</p>
     ${!enabled()?option('aiSettings','Settings','前往启用 AI'):''}
     <div id="layoutActions" class="actions" data-id="${b.id}"></div>`);
   updateProgress(b,status(b));
 }
 async function start(b,ai){
   if(!b||!cacheReady||(ai&&!enabled()))return;
   if(unfinished(b)){
     if(!ai||status(b).ai)return;
     await ShuLayout.stop(b);
     if(!enabled())return;
   }
   await ShuLayout.start(b,ai);
   if($('#layoutProgress')?.dataset.id===b.id)updateProgress(b,status(b));
 }
 Object.assign(actions,{
   agentConnect:()=>connectAgent(),agentDisconnect:()=>connectAgent(true),
   aiSettings:settings,checkAI:testConnection,layoutInfo,bookQueue:showQueue,
   async inspectPage(btn,b){
     if(!b||current?.book===b&&current.loading)return;
     const page=+btn.dataset.n||(current?.book===b?capturePos().page:b.pos?.page)||1;
     const pos={...startPos(page),view:'pdf',mode:'pdf',origin:'inspect'};
     closeDialog();
     if(current?.book===b){
       savePosition();
       return jump(pos)
     }
     if(!current)return openBook(b,pos)
   },
   rollbackProofread(_,b){
     if(!b||!canRollback(proof(status(b))))return;
     modal('还原初次识别',`<p>将《${esc(b.title)}》恢复为初次识别的文字。原版 PDF 保持不变，重新打开本书后生效。</p>
       <div data-id="${b.id}">${confirmAction('确认还原','confirmProofreadRollback',true)}</div>`);
   },
   async confirmProofreadRollback(btn,b){
     if(!b||!canRollback(proof(status(b))))return;
     if(btn)btn.disabled=true;
     await ShuLayout.rollbackProofread(b);
     if(btn?.isConnected)closeDialog();
   },
   localLayout:(_,b)=>start(b,false),smartLayout:(_,b)=>start(b,true),
   pauseLayout:(_,b)=>ShuLayout.stop(b),
   queuePause:(_,b)=>b&&ShuLayout.stop(b),
   queueResume(btn,b){
     if(!b)return;
     const s=status(b),p=proof(s);
     if(p&&!p.pressure&&['paused','error'].includes(p.state))return ShuLayout.resumeProofread(b);
     if(!s.whole||s.pressure||!['paused','error'].includes(s.state))return;
     if(s.ai&&!enabled())return layoutInfo(btn,b);
     return start(b,!!s.ai);
   },
   localPDF(){closeDialog();if(globalThis.ShuFiles)return ShuFiles.pick(true);$('#pdfInput').dataset.local='true';$('#pdfInput').click()},
   shelfPDF(){closeDialog();return ShuFiles.pick('shelf')},
   applyLayout(){
     if(!current||current.loading)return;
     const pos=capturePos();current.book.mode='text';
     $('[data-act="applyLayout"]').hidden=true;
     return displayPage(pos);
   }
 });
})();
