// The UI never sees CLI paths, credentials or provider-specific flags.
(()=>{
 'use strict';
 if(!ShuAI.supported)return;
 const shortcut=globalThis.shuyuProofConfig?.platform==='windows'?'Ctrl+J':'⌘J';
 let chatDB;
 const inflight=new Map();
 function store(id,entry){
   if(!chatDB)chatDB=new Promise((resolve,reject)=>{
     const req=indexedDB.open('bookland-chat-v1',1);
     req.onupgradeneeded=()=>req.result.createObjectStore('history');
     req.onsuccess=()=>resolve(req.result);req.onerror=()=>{chatDB=null;reject(req.error)};
   });
   return chatDB.then(db=>new Promise((resolve,reject)=>{
     const tx=db.transaction('history',entry===undefined?'readonly':'readwrite'),s=tx.objectStore('history');
     const request=entry===null?s.delete(id):s.get(id);
     // Append atomically, including when another reader has added a turn
     // since this panel opened. Keep the original v1 array format.
     if(entry)request.onsuccess=()=>{
       if(request.result!==undefined&&!Array.isArray(request.result))return tx.abort();
       s.put([...(request.result||[]).slice(-99),entry],id);
     };
     tx.oncomplete=()=>resolve(request.result);tx.onabort=()=>reject(tx.error);
   }));
 }
 function forget(id){
   inflight.get(id)?.pending?.controller.abort();
   inflight.delete(id);
   return store(id,null);
 }
 function sourcePos(r,pos){
   return globalThis.ShuChapters?.source(r,pos,true)??pos;
 }
 function windowPage(r,n){
   if(r.view!=='text')return null;
   return globalThis.ShuChapters?ShuChapters.pageParts(r,n):n===r.book.pos.page?r.parts:null;
 }
 function readingEnd(r){
   const page=r.book.pos.page;
   if(r.view==='pdf')return {page};
   if(r.pagination)return ShuPager.end()||{page,para:0,offset:0};
   const y=$('#viewport').getBoundingClientRect().bottom;
   const p=[...document.querySelectorAll('#paper [data-p]')].filter(node=>node.getBoundingClientRect().top<y).at(-1);
   return p?sourcePos(r,{page,para:+p.dataset.p,offset:ShuPager.scrollOffset(p,y)}):{page,para:0,offset:0};
 }
 function selection(r){
   const s=getSelection();
   if(s.isCollapsed||!s.rangeCount)return;
   const range=s.getRangeAt(0);
   const start=range.startContainer.parentElement?.closest('#paper p[data-p]');
   const end=range.endContainer.parentElement?.closest('#paper p[data-p]');
   if(!start||!end)return;
   const text=s.toString().trim();if(!text)return;
   return {text,end:sourcePos(r,{page:r.book.pos.page,para:+end.dataset.p,offset:Number(end.dataset.offset||0)+range.endOffset})};
 }
 function showSelection(){
   if(!current||current.loading||!ShuAI.chat()||!$('#askPanel')?.hidden)return;
   const button=$('#askSelected'),sel=selection(current);
   button.hidden=!sel;
   if(!sel)return;
   const rect=getSelection().getRangeAt(0).getBoundingClientRect(),stage=$('#stage').getBoundingClientRect();
   const barH=$('#readBar')?.offsetHeight||0;
   button.style.left=clamp((rect.left+rect.right)/2-stage.left-button.offsetWidth/2,5,stage.width-button.offsetWidth-5)+'px';
   button.style.top=clamp(rect.top-stage.top>barH+46?rect.top-stage.top-44:rect.bottom-stage.top+6,barH+4,stage.height-46)+'px';
 }
 function attach(r){
   r.chat=inflight.get(r.book.id)||{scope:'progress',entries:[],selected:null};
   $('#readBar .fill').insertAdjacentHTML('afterend',action('applyLayout','BookText','查看新版','secondary','hidden'));
   $('#readBar [data-act="bookmark"]')?.insertAdjacentHTML('afterend',tool('toggleAsk','MessageCircle','问书  '+shortcut));
   $('#stage').insertAdjacentHTML('beforeend',`
    <div id="askMenu" hidden>
      ${action('openAsk','MessageCircle','问书','', 'title="问书  '+shortcut+'"')}
      ${action('layoutInfo','Paintbrush','整书识别')}
      ${action('aiSettings','Settings2','AI 插件')}
    </div>
    ${action('askSelected','Sparkles','问这段','primary','id="askSelected" hidden')}
    <aside id="askPanel" aria-label="问书" hidden>
      <header class="askHeader">${icon('MessageCircle')}<b>问书</b><span id="askProvider">${esc(ShuAI.label())}</span><i class="fill"></i>
       ${tool('askClear','Trash2','清空本书对话')}${tool('askClose','X','收起问书')}</header>
      <div class="askOptions">
       <select id="askScope" aria-label="讨论范围">
        <option value="progress">读到这里</option>
        ${r.book.toc.length?'<option value="chapter">当前章节</option>':''}
        <option value="all">全书讨论</option>
       </select>
       <small id="askBound"></small>
      </div>
      <div id="askThread" role="log"></div>
      <div class="askBottom">
        <div id="askStatus" role="status"></div>
        <div class="askCompose">
          <div id="askQuote" hidden><span></span>${tool('unquote','X','取消引用')}</div>
          <textarea id="askInput" rows="3" placeholder="聊聊这本书…" aria-label="向 AI 提问" maxlength="3000"></textarea>
          <div class="askSendRow"><small>回车发送 · ⇧ 回车换行</small><span class="fill"></span>
            ${tool('askStop','Square','停止回答','hidden')}
            ${tool('askSend','ArrowUp','发送问题')}</div>
        </div>
        <small>提问将发送相关摘录和本次连接的近期对话，可能产生费用。</small>
      </div>
    </aside>`);
   $('#askScope').value=r.chat.scope;
   if(!$('#askScope').value)$('#askScope').value=r.chat.scope='progress';
   $('#askScope').onchange=e=>{
     r.chat.scope=e.target.value;
     $('#askStatus').textContent='';
     render(r,{scrollBottom:true});
   };
   $('#askInput').onkeydown=e=>{
     if(e.key==='Enter'&&!e.isComposing&&!e.shiftKey&&e.keyCode!==229){
       e.preventDefault();guarded(send);
     }
   };
   $('#askSelected').onmousedown=e=>e.preventDefault();
   $('#viewport').addEventListener('pointerup',()=>requestAnimationFrame(showSelection));
   $('#viewport').addEventListener('pointerdown',()=>$('#askSelected').hidden=true);
   $('#viewport').addEventListener('scroll',()=>{
     if(!current||current!==r)return;
     $('#askSelected').hidden=true;
     clearTimeout(r.askScroll);
     if(!$('#askPanel').hidden)r.askScroll=setTimeout(()=>{if(r===current)render(r)},150);
   });
   r.chat.loaded??=store(r.book.id).then(items=>{r.chat.entries=Array.isArray(items)?items:[]}).catch(()=>{
     if(current===r)toast('无法访问本机对话记录');
   }).finally(()=>{if(current===r)render(r)});
   syncChat();
 }
 function rangeOf(r,origin){
   const end=r.chat.scope==='chapter'&&r.book.toc.length?origin:r.chat.selected?.end||readingEnd(r);
   const book=r.chat.scope==='chapter'&&globalThis.ShuChapters?.locatedToc?
     {pages:r.book.pages,toc:ShuChapters.locatedToc(r)}:r.book;
   return ShuContext.bounds(book,end,r.chat.scope);
 }
 function describe(r,range){
   if(range.scope!=='progress')return '原书 '+range.first+' – '+range.last+' 页 · 含后文';
   const until=r.chat.selected?'选句':r.view==='pdf'?'本页末':'当前屏';
   return '第 '+range.last+' 页 · 截至'+until;
 }
 function render(r,{scrollBottom=false}={}){
   if(r!==current||r.loading||$('#askPanel').hidden)return;
   const a=r.chat,origin=capturePos()||r.book.pos,range=rangeOf(r,origin);
   const thread=$('#askThread');
   // Toggling the composer buttons can briefly resize the log in a short window.
   const top=thread.scrollTop,prev=a.shown;
   const follow=!prev||(!prev.entries.length&&!prev.pending)||thread.scrollHeight-thread.clientHeight-top<=3;
   $('#askBound').textContent=describe(r,range);
   $('#askScope').disabled=!!a.pending;
   $('#askQuote').hidden=!a.selected;
   $('#askQuote span').textContent=a.selected?.text||'';
   $('[data-act="unquote"]').disabled=!!a.pending;
   $('[data-act="askSend"]').hidden=!!a.pending;
   $('[data-act="askStop"]').hidden=!a.pending;
   $('[data-act="askClear"]').disabled=!!a.pending||!a.entries.length;
   // Never equate two different messages just because their text lengths match.
   const visible=a.entries.filter(v=>ShuContext.visible(v,range,origin.page));
   const pending=a.pending&&ShuContext.visible(a.pending,range,origin.page)?a.pending:null;
   if(prev&&prev.pending===pending&&prev.quoted===!!a.selected&&
      prev.entries.length===visible.length&&visible.every((v,i)=>prev.entries[i]===v)){
     if(scrollBottom)thread.scrollTop=thread.scrollHeight;
     return;
   }
   let anchor=null;
   if(!scrollBottom&&!follow&&prev){
     const topEdge=thread.getBoundingClientRect().top;
     const hit=[...thread.querySelectorAll('.qaTurn')].find(el=>el.getBoundingClientRect().bottom>topEdge+2);
     if(hit)anchor={idx:visible.indexOf(prev.entries[+hit.dataset.idx]),offset:hit.getBoundingClientRect().top-topEdge};
   }
   let html=visible.map((v,i)=>`<div class="qaTurn" data-idx="${i}"><div class="myQuestion">${v.selection?'<q>'+esc(v.selection.slice(0,180))+'</q>':''}${esc(v.question)}</div>
      <div class="aiReply">${esc(v.answer)}</div>
      <div class="refs">${v.pages.map(n=>action('askCite','BookOpen','第 '+n+' 页','','data-page="'+n+'"')).join('')}</div></div>`).join('');
   if(pending)html+=`<div class="qaPending"><div class="myQuestion">${esc(pending.question)}</div><div class="waiting">${icon('Sparkles')}<span id="askBusy">正在整理相关原文…</span></div></div>`;
   if(!html)html=`<div class="askWelcome">${icon('BookOpenText')}
     <h3>${a.selected?'一起读这段话':'想聊聊哪一段？'}</h3>
     <p>${esc(r.book.title)}</p></div>
     <div class="starters">${(a.selected?['这句话该怎么理解？','从这段话能读出哪些暗示？']:['概括一下我读到的内容','这段话有哪些容易忽略的细节？','帮我理清前后文的联系']).map(text=>action('askPrompt','ArrowUpRight',text)).join('')}</div>`;
   thread.innerHTML=html;
   a.shown={entries:visible,pending,quoted:!!a.selected};
   if((scrollBottom||follow)&&(visible.length||pending)){
     thread.scrollTop=thread.scrollHeight;
   }else{
     const keep=anchor&&thread.querySelector('.qaTurn[data-idx="'+anchor.idx+'"]');
     if(keep)thread.scrollTop+=keep.getBoundingClientRect().top-thread.getBoundingClientRect().top-anchor.offset;
     else thread.scrollTop=visible.length?top:0;
   }
 }
 async function revision(view,parts){
   if(view==='pdf')return 'pdf';
   const bytes=new TextEncoder().encode(JSON.stringify(parts.map(p=>p.text)));
   return as64(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)));
 }
 function resizePanel(hidden){
   const panel=$('#askPanel');
   if(panel.hidden===hidden)return;
   const pos=capturePos();
   panel.hidden=hidden;
   $('#readBar [data-act="toggleAsk"]')?.classList.toggle('active',!hidden);
   if(pos&&current.view==='text')restorePos(pos);
 }
 function close(){
   if(!current)return;
   $('#askMenu').hidden=$('#askSelected').hidden=true;
   current.chat.selected=null;
   resizePanel(true);
   $('#viewport').focus({preventScroll:true});
 }
 function syncChat(){
   const can=ShuAI.chat();
   if($('#askProvider'))$('#askProvider').textContent=ShuAI.label();
   if(!can)for(const a of inflight.values())a.pending?.controller.abort();
   if(!current?.chat)return;
   $('[data-act="openAsk"]').hidden=!can;
   const topBtn=$('#readBar [data-act="toggleAsk"]');
   if(topBtn)topBtn.hidden=!can;
   if(!can){current.chat.pending?.controller.abort();close()}
 }
 function open(sel){
   const r=current;if(!r||r.loading)return;
   if(!ShuAI.chat())return actions.aiSettings();
   globalThis.ShuFiles?.reading?.();
   if(sel?.text.length>6000)return toast('请选取不超过 6000 字的一段。');
   if(!r.chat.pending&&sel){r.chat.selected=sel;r.chat.scope='progress';$('#askScope').value='progress'}
   $('#askMenu').hidden=$('#askSelected').hidden=true;
   drawerClose();
   resizePanel(false);
   getSelection().removeAllRanges();
   render(r);$('#askInput').focus({preventScroll:true});
 }
 function escape(){
   if(!current||['#askSelected','#askMenu','#askPanel'].every(s=>$(s).hidden))return false;
   close();return true;
 }
 function toggleMenu(){
   if(!current||escape())return;
   $('#askMenu').hidden=false;
 }
 function reflowed(r){
   $('#askMenu').hidden=$('#askSelected').hidden=true;
   render(r);
 }
 function rendered(r){
   r.chat.selected=null;
   reflowed(r);
 }
 function detach(r){
   clearTimeout(r.askScroll);
   // Gathering passages requires a live reader. Once sent, let the reply
   // finish saving even if the user opens the shelf or another book.
   const a=r.chat;
   if(!a.pending?.sent)a.pending?.controller.abort();
   a.selected=null;a.shown=null;
 }
 async function readSource(r,n,signal){
   const shown=windowPage(r,n);
   if(shown)return shown;
   const prepared=await ShuAI.parts(r.book,n);
   if(prepared?.length)return prepared;
   const ocr=r.book.ocr[n];
   if(ocr)return ocr.split(/\n+/).filter(Boolean).map(text=>({text}));
   signal.throwIfAborted();
   await globalThis.ShuFiles?.checkBatch?.();
   signal.throwIfAborted();
   const page=await (await readerDocument(r)).getPage(n);
   try{
     const text=await page.getTextContent();
     return text.parts||globalThis.ShuLayout?.pdfPreview?.(text.items,page,n)||PageText.blocks(text.items);
   }finally{if(n!==r.book.pos.page)page.cleanup()}
 }
 async function send(){
   const r=current,a=r?.chat,input=$('#askInput'),question=input?.value.trim();
   if(!r||!question||!ShuAI.chat()||r.loading||a.pending||$('#askPanel').hidden)return;
   globalThis.ShuFiles?.reading?.();
   const origin={...(capturePos()||r.book.pos),mode:r.book.mode,view:r.view};
   const range=rangeOf(r,origin),scope=describe(r,range),selection=a.selected?.text||'';
   const controller=new AbortController(),{signal}=controller;
   const agentSession=ShuAI.session();
   a.pending={question,controller,origin,range};
   const status=$('#askStatus');
   status.textContent='';input.value='';
   // Freeze the actual source page at the cutoff before the first await.
   // A chapter window can span several physical pages.
   const id=r.book.id,parts=windowPage(r,range.page),view=r.view;
   render(r,{scrollBottom:true});
   try{
     await a.loaded;
     signal.throwIfAborted();
     if(range.scope==='progress'){
       if(view==='text'&&!parts)throw Error('当前阅读位置已变化，请重新选择原文。');
       range.revision=await revision(view,parts);
     }
     const sources=await ShuContext.collect(range,n=>n===range.page&&parts?parts:readSource(r,n,signal),
       question+' '+selection,signal,(count,total)=>{
         if(total>10&&(count===1||count%10===0)&&$('#askBusy'))$('#askBusy').textContent='正在检索原文 · '+count+' / '+total;
       });
     if(!sources.length)throw Error('未找到可读原文。请先切到文字模式或识别扫描页。');
     if($('#askBusy'))$('#askBusy').textContent='AI 正在阅读…';
     const history=a.entries.filter(v=>(!agentSession||v.agentSession===agentSession)&&ShuContext.permitted(v,range)).slice(-6)
       .map(v=>({question:v.question.slice(0,600),answer:v.answer.slice(0,1200)}));
     signal.throwIfAborted();
     if(ShuAI.session()!==agentSession)throw Error('连接已切换，请重新提问。');
     a.pending.sent=true;
     inflight.set(id,a);
     const reply=await ShuAI.call('ask',{question,selection,history,sources,scope},signal);
     signal.throwIfAborted();
     if(typeof reply?.answer!=='string'||!reply.answer.trim()||!Array.isArray(reply.pages)||
        !reply.pages.every(n=>sources.some(s=>s.page===n)))throw Error('原文出处无法核对，请重试。');
     const entry={question,agentSession,answer:reply.answer,selection,range,origin,pages:[...new Set(reply.pages)]};
     a.entries=[...a.entries.slice(-99),entry];
     if(a.selected?.text===selection)a.selected=null;
     try{await store(id,entry)}catch{
       const error='保存对话失败，请检查可用空间。';
       if(current?.chat===a)$('#askStatus').textContent=error;else toast(error);
     }
   }catch(e){
     if(current?.chat===a){
       if(!$('#askInput').value&&ShuContext.visible(a.pending,rangeOf(current,current.book.pos),current.book.pos.page)){
         $('#askInput').value=question;
       }
       $('#askStatus').textContent=signal.aborted?'已停止回答。':errorText(e);
     }
   }finally{
     a.pending=null;
     if(inflight.get(id)===a)inflight.delete(id);
     if(current?.chat===a)render(current);
   }
 }
 function chaptersChanged(r){
   const select=$('#askScope');
   if(r!==current||!select)return;
   if(r.book.toc.length&&!select.querySelector('[value=chapter]')){
     select.add(new Option('当前章节','chapter'),select.querySelector('[value=all]'));
   }
   render(r)
 }
 Object.assign(ShuAI,{revision,attach,detach,rendered,reflowed,escape,toggleMenu,syncChat,chaptersChanged,forget,reopen:()=>open()});
 Object.assign(actions,{
   openAsk:()=>open(),toggleAsk:()=>{if($('#askPanel').hidden)open(selection(current));else close()},askSelected:()=>open(selection(current)),askClose:close,
   askSend:send,askStop:()=>current.chat.pending?.controller.abort(),
   askPrompt(btn){$('#askInput').value=btn.textContent;$('#askInput').focus()},
   unquote(){current.chat.selected=null;render(current)},
   askCite(btn){
     const r=current;
     if(!r||r.loading)return;
     const page=+btn.dataset.page;
     const origin={...capturePos(),mode:r.book.mode,view:r.view,askOpen:true};
     close();
     if(page!==origin.page||origin.para||origin.offset||origin.ratio)return jump(startPos(page),true,0,origin);
   },
   askClear(){modal('清空本书对话','<p>将删除这本书在本机保存的所有问答，包含其他讨论范围。无法撤销。</p>'+confirmAction('确认清空','askForget',true))},
   async askForget(){
     const r=current;if(r.chat.pending)return;
     await store(r.book.id,null);r.chat.entries=[];closeDialog();render(r);
   }
 });
 window.shuyuPlugins=()=>{if(!dialog.open&&$('#wait').hidden)actions.aiSettings()};
 window.shuyuAsk=()=>{
   if(dialog.open||!$('#wait').hidden)return;
   if(!current)return toast('请先打开一本书。');
   if($('#askPanel').hidden)open(selection(current));else close();
 };
 document.addEventListener('keydown',e=>{
   if(e.isComposing||dialog.open||!current||!$('#wait').hidden)return;
   if(e.key==='Escape'&&e.target.closest('#askPanel')){e.preventDefault();e.stopPropagation();close()}
   if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='j'){
     e.preventDefault();
     window.shuyuAsk()
   }
 },true);
})();
