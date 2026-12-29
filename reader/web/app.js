'use strict';
// WKWebView can expose ReadableStream without the async iterator used by PDF.js.
if(globalThis.ReadableStream&&!ReadableStream.prototype[Symbol.asyncIterator]){
 Object.defineProperty(ReadableStream.prototype,Symbol.asyncIterator,{
  configurable:true,writable:true,
  value:async function*(){
   const input=this.getReader();
   let ended=false;
   try{
    for(;;){
     const chunk=await input.read();
     if(chunk.done){ended=true;return}
     yield chunk.value
    }
   }finally{
    try{if(!ended)await input.cancel()}finally{input.releaseLock()}
   }
  }
 });
}
const $=selector=>document.querySelector(selector);
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon=name=>`<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round">${assets.icons[name]||''}</svg>`;
const action=(name,image,label,cls='',extra='')=>`<button ${/\btype=/.test(extra)?'':'type="button" '}class="${cls}" data-act="${name}" ${extra}>${image?icon(image):''}${esc(label)}</button>`;
const tool=(name,image,label,extra='')=>action(name,image,'','square',`title="${esc(label)}" aria-label="${esc(label)}" ${extra}`);
const clamp=(n,min,max)=>Math.max(min,Math.min(max,n));
function from64(s){
 if(typeof Uint8Array.fromBase64==='function')return Uint8Array.fromBase64(s);
 const raw=atob(s),result=new Uint8Array(raw.length);
 for(let i=0;i<raw.length;i++)result[i]=raw.charCodeAt(i);
 return result;
}
function as64(bytes) {
 let chunks=[];
 for(let i=0;i<bytes.length;i+=24576)chunks.push(btoa(String.fromCharCode(...bytes.subarray(i,i+24576))));
 return chunks.join('');
}
const uid=()=>crypto.randomUUID();
const startPos=page=>({page,para:0,ratio:0});
const errorText=err=>err?.name==='QuotaExceededError'?'本机储存空间不足，请先备份。':err?.message||'操作未完成，请重试。';
const dialog=$('#dialog'),shelf=$('#library'),reader=$('#reader');
let db,books=[],tab='all',current=null,noticeId,selectedId,restoreData,shelfWrite;
let prefs={size:21,leading:1.95,font:'serif',theme:'paper',view:'grid',sort:'opened',...loadPrefs()};
function loadPrefs(){try{return JSON.parse(localStorage.getItem('bookland-prefs'))}catch{return {}}}
function savePrefs(){try{localStorage.setItem('bookland-prefs',JSON.stringify(prefs))}catch{toast('阅读设置未能保存')}}
function toast(message,delay=3000){
 clearTimeout(noticeId);const el=$('#notice');el.textContent=message;el.hidden=false;
 noticeId=setTimeout(()=>el.hidden=true,delay);
}
function progress(job,detail=''){
 $('#wait').hidden=!job;$('#job').textContent=job||'';$('#jobDetail').textContent=detail;
}
function modal(title,contents){
 closeNav(false);
 dialog.innerHTML=`<div class="dialog-head"><h2>${esc(title)}</h2>${tool('close','X','关闭')}</div>${contents}`;
 if(!dialog.open)dialog.showModal();
}
function discardRestore(){
 const list=restoreData;restoreData=null;
 for(const row of list||[])if(row.staged)void ShuFiles.discard(row.staged.token);
}
function closeDialog(){dialog.close();discardRestore()}
function bindFormSubmit(form,onSubmit){
 if(!form)return;
 let composing=false,composedAt=-Infinity,busy=false;
 form.addEventListener('compositionstart',()=>{composing=true});
 form.addEventListener('compositionend',()=>{composing=false;composedAt=performance.now()});
 form.addEventListener('keydown',e=>{
  if(e.key==='Enter'&&e.repeat&&!composing&&!e.isComposing&&e.keyCode!==229){e.preventDefault();return}
  if(e.key==='Enter'&&(composing||e.isComposing||e.keyCode===229||performance.now()-composedAt<120)){
   if(e.target.matches('input,textarea'))e.stopPropagation();
   if(!composing&&!e.isComposing&&e.keyCode!==229)e.preventDefault();
  }
 });
 form.onsubmit=e=>{
  e.preventDefault();
  if(busy||composing||performance.now()-composedAt<120)return;
  busy=true;
  Promise.resolve(guarded(onSubmit)).finally(()=>{busy=false});
 };
}
function option(act,img,label,hint='',extra=''){
 return `<button class="option" data-act="${act}" ${extra}>${icon(img)}<span>${esc(label)}${hint?`<small>${esc(hint)}</small>`:''}</span></button>`;
}
function confirmAction(label,act,danger=false){
 return `<div class="actions">${action('close','','取消')}${action(act,'',label,danger?'secondary danger':'primary')}</div>`;
}
function openDB(){
 return new Promise((resolve,reject)=>{
   const req=indexedDB.open('bookland-local-v1',1);
   req.onupgradeneeded=()=>{for(const key of ['books','pdf'])req.result.createObjectStore(key)};
   req.onerror=()=>reject(req.error);req.onsuccess=()=>resolve(req.result);
 });
}
function readStore(name,key){
 return new Promise((resolve,reject)=>{
  const s=db.transaction(name).objectStore(name);
  const request=key?s.get(key):s.getAll();
  request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
 });
}
async function readSource(id,signal){
 return globalThis.ShuFiles?ShuFiles.resolve(id,signal):readPDF(id)
}
async function readPDF(id){
 const data=await readStore('pdf',id);
 if(!data)throw Error('原书不可用，请从备份恢复。');
 if(data.shuyuFile===1&&globalThis.ShuFiles)return ShuFiles.original(data);
 return data instanceof Uint8Array?data:new Uint8Array(data);
}
function updateDB(entries){
 return new Promise((resolve,reject)=>{
   const tx=db.transaction(['books','pdf'],'readwrite');
   let failure;
   tx.oncomplete=()=>resolve();tx.onabort=()=>reject(failure||tx.error||Error('写入书架中断'));
   try{
     for(const {book,bytes,remove,reading} of entries){
       const id=book.id;
       if(remove){tx.objectStore('books').delete(id);tx.objectStore('pdf').delete(id);continue}
       if(reading?.positionOnly){
         // Another window may have changed or removed the book. Never recreate
         // it, or replace newer bookmarks with the reader's stale snapshot.
         const store=tx.objectStore('books'),request=store.get(id);
         const {mode,opened}=book,pos={...book.pos};
         const page=reading.recognizedPage,text=page&&book.ocr[page];
         request.onsuccess=()=>{
           const latest=request.result;
           if(!latest){
             failure=Error('本书已被移除，请刷新书架。');
             tx.abort();return
           }
           if(text)latest.ocr[page]=text;
           Object.assign(latest,{mode,opened,pos});
           try{store.put(latest,id)}catch(e){failure=e;tx.abort()}
         };
         continue
       }
       tx.objectStore('books').put(book,id);
       if(bytes)tx.objectStore('pdf').put(bytes,id);
     }
   }catch(e){tx.abort();reject(e)}
 });
}
// A background directory write must never replace a newer bookmark or position.
async function publishChapters(book,candidates,active){
 if(shelfWrite)await shelfWrite.catch(()=>{});
 active();
 if(!books.includes(book))return;
 await new Promise((resolve,reject)=>{
   const tx=db.transaction('books','readwrite'),store=tx.objectStore('books'),req=store.get(book.id);
   let changed=false;
   req.onsuccess=()=>{
     const latest=req.result;
     if(!latest)return;
     const merged=ShuChapters.merge(latest.toc,candidates);
     if(merged.length===latest.toc.length&&merged.every((t,i)=>t===latest.toc[i]))return;
     changed=true;latest.toc=merged;store.put(latest,book.id);
   };
   tx.oncomplete=()=>{
     if(changed&&books.includes(book)){
       book.toc=ShuChapters.merge(book.toc,candidates);
       if(current?.book===book)globalThis.ShuAI?.chaptersChanged?.(current);
       if(current?.book===book&&current.panel==='toc'&&!$('#drawer')?.hidden)drawDrawer('toc');
     }
     resolve()
   };
   tx.onabort=()=>reject(tx.error||Error('章节目录写入失败'));
 });
}
const persist=(book,reading)=>updateDB([{book,reading}]);
class EmbeddedFiles {
 async fetch({filename}){
  if(!Object.hasOwn(assets.binary,filename))throw Error('缺少本地字体或解码器');
  return from64(assets.binary[filename]);
 }
}
function openPDF(bytes,owned=false){
 if(bytes.shuyuFile===1&&globalThis.ShuFiles)return Promise.resolve(ShuFiles.documentFor(bytes));
 const task=pdfjsLib.getDocument({data:owned?bytes:bytes.slice(),isEvalSupported:false,useWorkerFetch:false,BinaryDataFactory:EmbeddedFiles,verbosity:0});
 return task.promise.catch(async err=>{
   await task.destroy().catch(()=>{});
   if(err.name==='PasswordException')throw Error('暂不支持加密 PDF，请导入无密码版本。');
   throw Error('无法解析 PDF，请检查文件是否完整。');
 });
}
async function renderCanvas(page,width,maxPixels=6800000){
 if(page.drawOriginal)return page.drawOriginal(width,maxPixels);
 const base=page.getViewport({scale:1});
 const scale=Math.min(width/base.width,Math.sqrt(maxPixels/(base.width*base.height)));
 const viewport=page.getViewport({scale});
 const canvas=document.createElement('canvas');
 canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
 await page.render({canvasContext:canvas.getContext('2d'),viewport}).promise;
 return canvas;
}
async function outline(doc){
 const toc=[];
 async function walk(nodes,depth){
  for(const node of nodes||[]){
    if(toc.length>=5000||depth>30)return;
    try{
      const dest=typeof node.dest==='string'?await doc.getDestination(node.dest):node.dest;
      if(dest?.length){
       const page=(typeof dest[0]==='number'?dest[0]:await doc.getPageIndex(dest[0]))+1;
       if(page>=1&&page<=doc.numPages)toc.push({page,title:node.title.trim().slice(0,500)||'第 '+page+' 页',depth});
      }
    }catch{}
    await walk(node.items,depth+1);
  }
 }
 try{await walk(await doc.getOutline(),0)}catch{}
 return toc;
}
async function importBook(bytes,name){
 const hash=await crypto.subtle.digest('SHA-256',bytes);
 const id=Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('');
 const found=books.find(b=>b.id===id);
 if(found)return {book:found,duplicate:true};
 const doc=await openPDF(bytes);
 try{
  if(!doc.numPages)throw Error('文件没有可读页面');
  const {info}=await doc.getMetadata().catch(()=>({info:{}}));
  let title=(info.Title||'').trim();
  if(!title||/^(untitled|unknown|无标题|Microsoft Word)/i.test(title))title=name.replace(/\.pdf$/i,'')||'未命名';
  const first=await doc.getPage(1);
  const cover=await renderCanvas(first,420,640000).then(c=>{
    try{return c.toDataURL('image/jpeg',.86)}finally{c.width=c.height=0}
  }).catch(()=>'');
  first.cleanup();
  const book={id,title:title.slice(0,500),author:(info.Author||'').trim().replace(/^(anonymous|unknown)$/i,'').slice(0,240),pages:doc.numPages,cover,added:Date.now(),opened:0,favorite:false,mode:'auto',pos:startPos(1),marks:[],toc:await outline(doc),ocr:{}};
  await updateDB([{book,bytes}]);books.push(book);return {book};
 }finally{await doc.destroy()}
}
async function addFiles(files,localOnly=false,shelfOnly=false){
 if(!files.length)return;
 let added=0,dupes=0,errors=[];
 try{
   for(const [i,file] of files.entries()){
    progress(`正在导入  ${i+1} / ${files.length}`,file.name);
    try{
      if(file.size>256*1024**2)throw Error('单本超过 256 MiB');
      const result=globalThis.ShuFiles?await ShuFiles.add(file,shelfOnly):await importBook(new Uint8Array(await file.arrayBuffer()),file.name);
      if(result.duplicate)dupes++;
      else {added++;if(!shelfOnly)globalThis.ShuAI?.imported(result.book,localOnly)}
    }catch(e){errors.push(file.name+' · '+errorText(e))}
   }
   changeTab('all');
   const msg=[added?'已添加 '+added+' 本':'',dupes?dupes+' 本已在书架':''].filter(Boolean).join('，');
   if(errors.length)modal(msg||'导入未完成',errors.map(v=>'<p>'+esc(v)+'</p>').join(''));
   else toast(msg+(added&&shelfOnly?' · 可在「整书任务」手动识别':''));
 }finally{progress()}
}
const narrowNav=matchMedia('(max-width:760px)');
function syncRail(restoreFocus=false){
 const rail=$('#rail'),trigger=$('#bar [data-act="nav"]');
 if(!rail)return;
 if(!narrowNav.matches){
  shelf.classList.remove('showNav');
  rail.inert=false;rail.removeAttribute('aria-hidden');
  if(trigger)trigger.setAttribute('aria-expanded','false');
  return;
 }
 const open=shelf.classList.contains('showNav');
 rail.inert=!open;
 if(open)rail.removeAttribute('aria-hidden');else rail.setAttribute('aria-hidden','true');
 if(trigger)trigger.setAttribute('aria-expanded',String(open));
 if(open){
  const target=rail.querySelector('button.active:not([hidden]),button:not([hidden])');
  target?.focus({preventScroll:true});
 }else if(restoreFocus&&!shelf.hidden&&trigger){
  trigger.focus({preventScroll:true});
 }
}
function closeNav(restoreFocus=false){
 const wasOpen=shelf.classList.contains('showNav');
 shelf.classList.remove('showNav');
 syncRail(restoreFocus&&wasOpen);
}
narrowNav.addEventListener('change',()=>syncRail(false));
const tabs=[['all','LibraryBig','我的书架'],['recent','BookOpen','最近阅读'],['favorite','Heart','我的收藏'],['marks','Bookmark','全部书签']];
function changeTab(next){
 tab=next;closeNav(true);$('#query').value='';$('#home').scrollTop=0;drawShelf()
}
function percent(book){return Math.round(100*book.pos.page/book.pages)}
function bookHTML(book){
 return `<div class="book" data-id="${book.id}">
 <button type="button" data-act="read" class="open-book" aria-label="打开 ${esc(book.title)}">
 <span class="jacket">${book.cover?`<img src="${book.cover}" alt="">`:esc(book.title)}${book.favorite?`<span class="loved">${icon('Heart')}</span>`:''}${book.opened?`<span class="meter" style="width:${percent(book)}%"></span>`:''}${globalThis.ShuAI?.glow?.(book)||''}</span>
 <span class="title">${esc(book.title)}</span>
 <span class="sub ellipsis">${book.opened?'已读 '+percent(book)+'% · ':''}${book.pages} 页${book.author?' · '+esc(book.author):''}</span>${globalThis.ShuAI?.badge(book)||''}</button>
 ${tool('more','Ellipsis','管理图书').replace('class="square"','class="square more"')}</div>`
}
function drawShelf(){
 const keyword=$('#query').value.trim().toLowerCase();
 let shown=books.filter(b=>(tab==='all'||tab==='marks'||(tab==='favorite'?b.favorite:b.opened))&&(!keyword||[b.title,b.author,...(tab==='marks'?b.marks.map(m=>m.title):[])].join(' ').toLowerCase().includes(keyword)));
 const recent=books.filter(b=>b.opened).sort((a,b)=>b.opened-a.opened);
 const counts=[books.length,recent.length,books.filter(b=>b.favorite).length,books.reduce((n,b)=>n+b.marks.length,0)];
 $('#navigation').innerHTML=tabs.map(([key,img,title],i)=>`<button data-act="tab" data-tab="${key}" class="${tab===key?'active':''}">${icon(img)}${title}<span>${counts[i]}</span></button>`).join('');
 $('#space').textContent='本机存储 · '+books.length+' 本';
 shown.sort((a,b)=>tab==='recent'||prefs.sort==='opened'?b.opened-a.opened||b.added-a.added:prefs.sort==='title'?a.title.localeCompare(b.title,'zh-CN'):b.added-a.added);
 const last=recent[0],welcome=!books.length;
 let hero='';
 if(tab==='all'&&!keyword){
   const b=last||shown[0];
   hero=welcome?`<section class="hero"><div class="hero-body"><h1>翻开你的第一本书</h1><p>把喜欢的 PDF 放进书架，随时离线阅读。</p>${action('pdf','FilePlus2','添加图书','primary')}</div></section>`:
   `<section class="hero" data-id="${b.id}">${b.cover?`<img class="thumb" src="${b.cover}" alt="">`:''}<div class="hero-body"><div class="eyebrow">${icon(last?'Clock3':'LibraryBig')}${last?'上次读到':'最近添加'}</div><h1 class="ellipsis">${esc(b.title)}</h1><p>${last?`第 ${b.pos.page} 页 · 已读 ${percent(b)}%`:`共 ${b.pages} 页`}${b.marks.length?' · '+b.marks.length+' 个书签':''}</p>${last?`<div class="hero-meter" aria-hidden="true"><i style="width:${percent(b)}%"></i></div>`:''}${action('read','BookOpen',last?'继续阅读':'开始阅读','primary')}</div></section>`;
 }
 const showSamples=welcome&&!keyword&&tab==='all';
 const head=keyword?'搜索结果':showSamples?'试读书单':tabs.find(t=>t[0]===tab)[2];
 const marks=tab==='marks';
 let cards;
 if(showSamples)cards=`<div class="grid samples">${assets.samples.map((s,i)=>`<div class="sample"><button class="open-book" data-act="sample" data-i="${i}"><span class="jacket"><img src="${s.cover}" alt=""></span><span class="title">${esc(s.title)}</span><span class="sub">${esc(s.author)} · ${s.pages} 页</span></button></div>`).join('')}</div>`;
 else if(marks)cards=shown.map(b=>b.marks.map((m,i)=>`<div data-id="${b.id}">${option('markOpen','Bookmark',m.title,b.title+' · 第 '+m.page+' 页','data-i="'+i+'"')}</div>`).join('')).join('');
 else if(shown.length)cards=`<div class="${prefs.view}">${shown.map(bookHTML).join('')}</div>`;
 const tools=marks||showSamples?'':`<div class="sort">${tab==='recent'?'':`<select id="sorting" aria-label="排序">${[['opened','最近阅读'],['added','最近添加'],['title','书名排序']].map(([key,t])=>`<option value="${key}" ${key===prefs.sort?'selected':''}>${t}</option>`).join('')}</select>`}${['grid','list'].map((v,i)=>action(v,i?'List':'LayoutGrid','','square '+(prefs.view===v?'active':''),'aria-label="'+(i?'列表':'网格')+'"')).join('')}</div>`;
 $('#content').innerHTML=hero+`<div class="section-title"><h2>${head}</h2><span class="count">${showSamples?'点开即可加入书架':marks?shown.reduce((n,b)=>n+b.marks.length,0)+' 个':shown.length+' 本'}</span>${tools}</div>`+(cards||`<div class="empty">${icon(keyword?'Search':'BookOpen')}<p>${keyword?'没有找到相关图书':({favorite:'在图书菜单中添加收藏',recent:'读过的书会出现在这里',marks:'阅读时点书签图标，留住喜欢的段落'})[tab]||'从上方导入 PDF 开始阅读'}</p></div>`);
 $('#content').querySelectorAll('.jacket img').forEach(img=>{
   const check=()=>{if(img.naturalWidth&&img.naturalHeight&&img.naturalWidth/img.naturalHeight>.88)img.classList.add('framed')};
   if(img.complete)check();else img.addEventListener('load',check,{once:true});
 });
}
const actions={
 pdf(){closeDialog();if(globalThis.ShuFiles)return ShuFiles.pick(false);delete $('#pdfInput').dataset.local;$('#pdfInput').click()},
 tab(btn){changeTab(btn.dataset.tab)},
 nav(){const open=shelf.classList.toggle('showNav');syncRail(!open)},
 close:closeDialog,grid(){prefs.view='grid';savePrefs();drawShelf()},list(){prefs.view='list';savePrefs();drawShelf()}
};
async function guarded(fn){
 try{await fn()}catch(err){console.error(err);progress();if(dialog.open)closeDialog();toast(errorText(err),5500)}
}
document.addEventListener('click',event=>{
 if(event.target===dialog){const r=dialog.getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)closeDialog()}
 const btn=event.target.closest('[data-act]');
 if(!btn||btn.disabled||!$('#wait').hidden)return;
 if(btn.type==='submit'&&btn.form)return;
 const id=btn.closest('[data-id]')?.dataset.id;
 if(id)selectedId=id;
 const run=actions[btn.dataset.act];
 if(run)guarded(()=>run(btn,books.find(b=>b.id===selectedId)));
});
$('#pdfInput').onchange=e=>{const files=[...e.target.files];const local=e.target.dataset.local==='true';e.target.value='';delete e.target.dataset.local;guarded(()=>addFiles(files,local))};
$('#query').oninput=drawShelf;
$('#content').onchange=e=>{if(e.target.id==='sorting'){prefs.sort=e.target.value;savePrefs();drawShelf()}};
window.addEventListener('DOMContentLoaded',async()=>{
 try{
   applyTheme();syncRail(false);
   document.querySelectorAll('[data-icon]').forEach(el=>el.outerHTML=icon(el.dataset.icon));
   if(!globalThis.pdfjsLib||!globalThis.pdfjsWorker||!globalThis.JSZip)throw Error('请更新系统浏览器后重试。');
   db=await openDB();books=await readStore('books');
   try{await globalThis.ShuAI?.init(books)}catch{toast('排版缓存暂不可用，仍可阅读原书。')}
   drawShelf();window.shuyuReady=true;
 }catch(e){window.shuyuError=errorText(e);modal('无法打开本地书架','<p>'+esc(errorText(e))+'</p>')}
});

const nativeCallbacks=new Map();
window.nativeResult=(id,result,error)=>{
 const cb=nativeCallbacks.get(id);
 if(!cb)return;
 nativeCallbacks.delete(id);
 if(error)cb.reject(Error(error));else cb.resolve(result)
};
globalThis.shuyuReply?.(window.nativeResult);
function nativeCall(type,bytes,name=''){
 if(type==='saveZip'&&typeof window.shuyuSaveZip==='function')return window.shuyuSaveZip(bytes,name);
 return new Promise((resolve,reject)=>{
   const id=uid();nativeCallbacks.set(id,{resolve,reject});
   try{
    const bridge=window.ShuyuAndroid;
    if(bridge){
      if(type==='ocr')bridge.ocr(id,as64(bytes));
      else if(bridge.beginZip){
        try{
          if(!bridge.beginZip(id,name))throw Error('无法创建备份');
          const size=384*1024;
          for(let i=0;i<bytes.length;i+=size)if(!bridge.appendZip(id,as64(bytes.subarray(i,i+size))))throw Error('保存失败，请检查存储空间。');
          bridge.finishZip(id)
        }catch(e){bridge.abortZip(id);throw e}
      }else bridge.saveZip(id,name,as64(bytes));
    }else window.webkit.messageHandlers[type].postMessage({id,name,data:as64(bytes)});
   }catch(e){nativeCallbacks.delete(id);reject(e)}
 });
}
const canOCR=()=>!!(globalThis.ShuFiles||window.webkit?.messageHandlers?.ocr||window.ShuyuAndroid?.ocr);
function syncThemeSwatches(){
 dialog.querySelectorAll('[data-theme-pick]').forEach(btn=>{
  const on=btn.dataset.themePick===prefs.theme;
  btn.classList.toggle('active',on);btn.setAttribute('aria-pressed',String(on));
 });
}
function preferences(){
 const select=(label,id,values)=>`<div><label for="${id}">${label}</label><select id="${id}">${values.map(([val,name])=>`<option value="${val}" ${val==prefs[id]?'selected':''}>${name}</option>`).join('')}</select></div>`;
 const swatches=[['paper','暖纸','#fbf8f1'],['sepia','羊皮','#f3ebd9'],['mist','青岚','#eaf1ec'],['dark','暮夜','#1e1d1b']];
 modal('阅读设置',`<div class="prefs-grid">
 ${(globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported)?select('文字阅读方式','flow',[['paged','横向翻页'],['scroll','上下滚动']]):''}
 ${select('字体','font',[['serif','宋体 · 衬线'],['sans','黑体 · 无衬线']])}
 <div><label>正文字号</label><div class="adjust">${tool('smaller','Minus','减小字号')}<span class="fill" id="sizeLabel">${prefs.size} px</span>${tool('bigger','Plus','增大字号')}</div></div>
 ${select('行距','leading',[[1.55,'紧凑'],[1.95,'适中'],[2.35,'宽松']])}
 </div>
 <div class="prefs-theme-head"><label for="theme">阅读背景</label><select id="theme">${swatches.map(([val,name])=>`<option value="${val}" ${val==prefs.theme?'selected':''}>${name}</option>`).join('')}</select></div>
 <div class="theme-swatches" role="radiogroup" aria-label="选择阅读背景">${swatches.map(([val,name,color])=>`<button type="button" class="theme-swatch ${val===prefs.theme?'active':''}" data-theme-pick="${val}" aria-pressed="${val===prefs.theme}"><i style="background:${color}"></i>${name}</button>`).join('')}</div>
 <div id="previewText">风翻过山岭，吹动了书页。</div>
 <div class="actions">${action('close','Check','完成','primary','style="width:100%"')}</div>`);
 if($('#flow'))$('#flow').onchange=e=>{if(current)guarded(()=>ShuPager.flow(e.target.value));else{prefs.flow=e.target.value;savePrefs()}};
 for(const key of ['font','leading','theme'])$('#'+key).onchange=e=>{prefs[key]=e.target.value;syncThemeSwatches();applySettings()};
 dialog.querySelectorAll('[data-theme-pick]').forEach(btn=>btn.onclick=()=>{
  prefs.theme=btn.dataset.themePick;
  if($('#theme'))$('#theme').value=prefs.theme;
  syncThemeSwatches();applySettings();
 });
 applySettings();
}
function applyTheme(){
 document.documentElement.dataset.theme=prefs.theme;
 if((globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported)&&globalThis.ShuPager?.metrics){
   const m=ShuPager.metrics(prefs.size,prefs.leading);
   reader.dataset.desktopType='true';
   reader.style.setProperty('--page-line',m.line+'px');
   reader.style.setProperty('--page-gap',m.gap+'px');
   reader.style.setProperty('--title-size',m.titleSize+'px');
   reader.style.setProperty('--title-line',m.titleLine+'px');
 }
 for(const el of [reader,$('#previewText')].filter(Boolean)){
  el.dataset.theme=prefs.theme;
  el.style.setProperty('--textsize',prefs.size+'px');
  el.style.setProperty('--leading',prefs.leading);
  el.style.setProperty('--face','var(--'+prefs.font+')')
 }
}
function applySettings(){
 const oldPos=current&&capturePos();
 applyTheme();
 if($('#sizeLabel'))$('#sizeLabel').textContent=prefs.size+' px';
 if(oldPos){
   restorePos(oldPos);
   (globalThis.ShuAI?.reflowed||globalThis.ShuAI?.rendered)?.(current)
 }
 savePrefs()
}
Object.assign(actions,{preferences,
 bigger(){prefs.size=Math.min(prefs.size+2,43);applySettings()},
 smaller(){prefs.size=Math.max(prefs.size-2,13);applySettings()},
 samples(){modal('试读书单',assets.samples.map((s,i)=>option('sample','BookOpen',s.title,'','data-i="'+i+'"')).join(''))},
 async sample(btn){
  closeDialog();
  const sample=assets.samples[+btn.dataset.i];progress('正在添加',sample.title);
  const {book}=await importBook(from64(sample.pdf),sample.title);
  drawShelf();progress();await openBook(book)
 },
 more(btn,b){modal(b.title,
  option('read','BookOpen','打开图书',b.author||b.pages+' 页')+
  (globalThis.ShuAI?.bookOption(b)||'')+
  option('favorite','Heart',b.favorite?'取消收藏':'加入收藏')+
  option('edit','Pencil','编辑书名和作者')+
  option('remove','Trash2','从书架移除'))},
 async favorite(btn,b){b.favorite=!b.favorite;await persist(b);closeDialog();drawShelf()},
 edit(btn,b){modal('编辑图书',`<form id="renameForm"><label for="rename">书名</label><input id="rename" maxlength="300" value="${esc(b.title)}"><label for="author">作者</label><input id="author" maxlength="200" value="${esc(b.author)}"><div class="actions">${action('close','','取消')}${action('rename','','保存','primary','type="submit"')}</div></form>`);bindFormSubmit($('#renameForm'),()=>actions.rename(null,b));$('#rename').focus();$('#rename').select()},
 async rename(btn,b){const title=$('#rename').value.trim();if(!title)return $('#rename').focus();
   b.title=title;b.author=$('#author').value.trim();await persist(b);closeDialog();drawShelf()},
 remove(btn,b){modal('移除图书',`<p>从本机书架移除《${esc(b.title)}》及其进度、书签、排版缓存和本地对话？原始 PDF 文件不会被修改。</p>${confirmAction('确认移除','deleteBook',true)}`)},
 async deleteBook(btn,book){cancelTOC(book);await globalThis.ShuAI?.remove(book);await updateDB([{book,remove:true}]);books=books.filter(b=>b!==book);closeDialog();drawShelf();await globalThis.ShuFiles?.remove(book.id)},
 help(){
  closeNav(false);
  const mobile=globalThis.ShuDesktop?.mobile;
  const controls=mobile?'轻点屏幕中央可显示或收起工具栏。轻点左右两侧可翻页，文字分页模式也可左右滑动。':'左右键翻页，空格向下阅读，Esc 返回。按 ⌘ / Ctrl + O 导入，按 ⌘ / Ctrl + K 搜索书架。';
  const connection=mobile?'手机版在本机按页识别，不连接外部 AI。':'AI 可在插件设置中按需连接。';
  modal('书屿 · 使用帮助',`<p>导入 PDF 后，点封面打开。文件会复制到本机书库，删除原文件不影响阅读。请定期将书架备份到应用以外的目录。</p><p>阅读时可在「文字」和「原版」间切换。公式和图表请查看原版。${canOCR()?'切到文字模式后，无文字的页面会尝试离线识别。':'离线扫描识别需使用原生应用。'}</p><p>${controls}</p><p>Bookland ${assets.version} · 书架保存在本机。${connection}导出 ZIP 不加密，多个设备之间需要手动迁移。</p>${option('samples','BookOpen','试读书单')+option('notices','Info','开源许可')}`)},
 notices(){modal('开源许可','<pre style="font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere">'+esc(assets.licenses.join('\n\n'))+'</pre>')}
});


const zipLimit=256*1024*1024;
function backupDialog(){
 closeNav(false);
 modal('书架备份',
  `<p>书架中有 ${books.length} 本书。打包原始 PDF、目录、收藏、已识别文字、书签和阅读位置。${globalThis.ShuAI?.supported?'本地对话、插件设置与排版缓存不随 ZIP 迁移。':''}</p>`+
  option('export','FileDown','导出全部书架','保存到本机或外接存储',''+(books.length?'':'disabled'))+
  option('zip','FileUp','导入书架 ZIP','合并到当前书架，自动去重')+
  `<p>只接受书屿导出的原始 ZIP。备份未加密，最大 256 MiB，请妥善保管。更换设备后需手动导入。</p>`)
}
async function exportShelf(){
 if(!books.length)return;
 closeDialog();
 const show=n=>progress('正在打包书架',Math.round(n)+'%');
 show(0);
 try{
  const name='书屿备份-'+new Date().toISOString().slice(0,16).replace('T','-').replace(':','')+'.zip';
  if(globalThis.ShuFiles){
    const result=await ShuStream.save(books,name,show);
    toast(result==='cancel'?'已取消保存':'书架已导出');return;
  }
  const data=await ShelfArchive.pack(books,readPDF,show);
  if(window.ShuyuAndroid||window.shuyuSaveZip||window.webkit?.messageHandlers?.saveZip){
   progress('正在保存',name);
   const result=await nativeCall('saveZip',data,name);
   toast(result==='cancel'?'已取消保存':'书架已导出');
  }else{
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob([data],{type:'application/zip'}));
    link.download=name;document.body.append(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(link.href),60000);
    toast('已生成备份，请在下载目录中查看。')
  }
 }finally{progress()}
}
async function stageZip(file){
 if(!file)return;
 if(file.size>zipLimit)throw Error('备份包超过 256 MiB。');
 discardRestore();
 const show=n=>progress('正在校验书架',Math.round(n)+'%');show(0);
 try{
   const incoming=globalThis.ShuFiles?await ShuStream.unpack(file,show):await ShelfArchive.unpack(new Uint8Array(await file.arrayBuffer()),show);
   restoreData=incoming;
   const pending=[];let merged=0,conflicts=0;
   for(const [index,{book,bytes,staged}] of incoming.entries()){
     const previous=books.find(b=>b.id===book.id);
     if(previous){
       merged++;
       if(previous.opened&&book.opened&&!ShelfArchive.samePlace(
         {mode:previous.mode,...previous.pos},{mode:book.mode,...book.pos}))conflicts++;
       if(previous.pages!==book.pages)throw Error('备份与原书的页数不一致。');
       pending.push({book,previous,staged});
     }else{
       progress('正在检查原书',`${index+1} / ${incoming.length}`);
       const doc=await openPDF(bytes);
       const count=doc.numPages;await doc.destroy();
       if(count!==book.pages)throw Error('备份与原书的页数不符。');
       pending.push({book,bytes,staged});
     }
   }
   if(!pending.length)throw Error('备份书架是空的');
   restoreData=pending;
   modal('导入书架',`<p>新增 ${incoming.length-merged} 本，合并 ${merged} 本。${conflicts?'有 '+conflicts+' 本阅读位置不同，保留本机进度，另一处存为书签。':''}</p><p>${pending.slice(0,4).map(e=>'《'+esc(e.book.title)+'》').join('<br>')}${pending.length>4?'<br>…':''}</p>${confirmAction('确认导入','restore')}`);
 }catch(e){discardRestore();throw e}finally{progress()}
}
async function restore(){
 const pending=restoreData;if(!pending)return;
 restoreData=null;closeDialog();progress('正在合并书架');
 try{
  for(const row of pending)if(row.staged)await ShuFiles.commit(row.staged);
  // The indexer can finish while the confirmation dialog is open. Merge
  // against current data and retain object identity for running book jobs.
  const updates=pending.map(({previous,book,bytes})=>previous?
    {previous,book:ShelfArchive.merge(previous,book)}:{book,bytes});
  shelfWrite=updateDB(updates);
  await shelfWrite;
  for(const {book,previous} of updates){
    if(previous)Object.assign(previous,book);
    else {
      books.push(book);
      if(globalThis.ShuFiles)globalThis.ShuAI?.imported(book,true)
    }
  }
  changeTab('all');
  toast('导入完成，书架共有 '+books.length+' 本书。');
 }finally{shelfWrite=null;progress();for(const row of pending)if(row.staged)void ShuFiles.discard(row.staged.token)}
}
Object.assign(actions,{backup:backupDialog,export:exportShelf,restore,zip(){closeDialog();closeNav(false);$('#zipInput').click()}});
$('#zipInput').onchange=e=>{const file=e.target.files[0];e.target.value='';guarded(()=>stageZip(file))};
dialog.addEventListener('cancel',discardRestore);
document.addEventListener('dragover',e=>e.preventDefault());
document.addEventListener('drop',e=>{
 e.preventDefault();
 if(current||dialog.open||!$('#wait').hidden)return;
 const files=[...e.dataTransfer.files];
 if(files.length===1&&/\.zip$/i.test(files[0].name))guarded(()=>stageZip(files[0]));
 else if(files.length&&files.every(f=>/\.pdf$/i.test(f.name)))guarded(()=>addFiles(files));
 else toast('请拖入 PDF 文件或一个书屿备份 ZIP。')
});

