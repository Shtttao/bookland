'use strict';
let saveTimer;
function capturePos(){
 const r=current,v=$('#viewport'),paper=$('#paper');
 if(!r||!v||!paper||r.loading)return null;
 if(r.pagination)return ShuPager.position();
 if(r.scrollAnchor){
   if(Math.abs(v.scrollTop-r.scrollAnchor.top)<.5)return {...r.scrollAnchor.pos};
   r.scrollAnchor=null;
 }
 const pos=startPos(r.book.pos.page);
 if(r.view==='pdf'){
   pos.ratio=v.scrollTop/Math.max(v.scrollHeight-v.clientHeight,1);
 }else{
   const top=v.getBoundingClientRect().top;
   // Scrolling paragraphs are in vertical order. Find the first visible
   // block without querying every preceding paragraph's geometry.
   const children=paper.querySelectorAll('[data-p]');
   let lo=0,hi=children.length-1;
   while(lo<hi){
     const mid=(lo+hi)>>1;
     if(children[mid].getBoundingClientRect().bottom>top+1)hi=mid;else lo=mid+1;
   }
   const block=children[lo];
   if(block){
    const rect=block.getBoundingClientRect();
    pos.para=+block.dataset.p;
    pos.ratio=(top-rect.top)/Math.max(1,rect.height);
    if((globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported))pos.offset=ShuPager.scrollOffset(block,top);
   }
 }
 pos.ratio=clamp(pos.ratio,0,1);
 if(r.view!=='text'||!(globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported))return pos;
 if(!r.chapterWindow)return ShuPager.mark(pos,r.parts);
 const source=ShuChapters.source(r,pos);
 return ShuPager.mark(source,ShuChapters.pageParts(r,source.page))
}
function restorePos(pos){
 const v=$('#viewport');
 if(!v||!current)return;
 current.scrollAnchor=null;
 const original=pos;
 if(current.chapterWindow)pos=ShuChapters.local(current,pos);
 if((globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported)&&ShuPager.restore(pos))return;
 if((globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported)&&pos.lastScreen&&current.view==='text'){
   v.scrollTop=v.scrollHeight-v.clientHeight;
   updateScrollButtons(current,v);
   return
 }
 if(current.view==='pdf')v.scrollTop=(v.scrollHeight-v.clientHeight)*pos.ratio;
 else{
   const el=$('#paper [data-p="'+pos.para+'"]');
   v.scrollTop=0;
   if(el&&(pos.para||pos.ratio>0||pos.offset)){
     const rect=el.getBoundingClientRect();
     const y=(globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported)&&Number.isInteger(pos.offset)?ShuPager.scrollTop(el,pos.offset):rect.top+rect.height*pos.ratio;
     v.scrollTop=y-v.getBoundingClientRect().top;
     // A rendered line can start on the previous PDF page. Keep the exact
     // source character, even when the requested line fits at the top.
     if(current.chapterWindow){
       const source=ShuChapters.pageParts(current,original.page);
       const length=source?.[original.para]?.text.length;
       const offset=original.offset??Math.round((original.ratio||0)*length);
       if(length&&Number.isInteger(offset)&&offset>=0&&offset<=length){
         const anchor={page:original.page,para:original.para,ratio:offset/length,offset};
         current.scrollAnchor={top:v.scrollTop,pos:ShuPager.mark(anchor,source)};
       }
     }
   }
   updateScrollButtons(current,v);
 }
}
function savePosition(){
 clearTimeout(saveTimer);
 if(current?.inspection)return;
 const pos=capturePos();
 if(!pos)return;
 const b=current.book;b.pos=pos;b.pos.mode=current.view;b.opened=Date.now();
 if(current.chapterWindow)updateSourcePage(current);
 return persist(b,{positionOnly:true}).catch(e=>toast('进度保存失败 · '+errorText(e)));
}
// An inspection shows a different page in the reader only. A bookmark or
// directory edit made there must still keep the book's reading position.
function bookForSave(book){
 return current?.book===book&&current.inspection?{...book,pos:current.inspection}:book;
}
function canScrollWithin(v,delta){
 return delta<0?v.scrollTop>1:v.scrollHeight-v.clientHeight-v.scrollTop>1;
}
function updateScrollButtons(r,v){
 if(r.pagination||!r.chapterWindow||r.view!=='text')return;
 $('[data-act="prev"]').disabled=!r.chapterWindow.before&&!canScrollWithin(v,-1);
 $('[data-act="next"]').disabled=!r.chapterWindow.after&&!canScrollWithin(v,1);
}
function updateSourcePage(r){
 const b=r.book;
 if(document.activeElement!==$('#pageNum'))$('#pageNum').value=b.pos.page;
 $('#slider').value=b.pos.page;$('#progressPercent').textContent=percent(b)+'%';
 updateScrollButtons(r,$('#viewport'));
 updateQuietFoot();
}
function setChrome(show){
 reader.classList.toggle('chrome-show',!!show);
}
function updateQuietFoot(){
 const el=$('#quietFoot');
 if(!el||!current)return;
 const b=current.book,p=current.pagination;
 el.textContent=(p?`第 ${p.index+1} / ${p.screens.length} 屏 · `:`第 ${b.pos.page} / ${b.pages} 页 · `)+percent(b)+'%';
}
function setModeLabel(){
 const btn=$('[data-act="mode"]');
 btn.innerHTML=current.view==='pdf'?icon('Type')+'文字':icon('FileText')+'原版';
 btn.title=current.view==='pdf'?'切换到文字模式':'切换到原版 PDF';
 $('#zoomTools').hidden=current.view!=='pdf';
 if($('#zoomReset'))$('#zoomReset').textContent=Math.round(current.zoom*100)+'%';
 $('#ocrBtn').hidden=!canOCR();
}
// Cached text, the original view and background recognition have separate lifetimes.
// Concurrent requests from the reader and 问书 share a single, lazy foreground PDF.
async function readerDocument(r){
 if(r!==current||!r)throw new DOMException('阅读已结束','AbortError');
 if(r.doc)return r.doc;
 if(!r.openingPDF)r.openingPDF=(async()=>{
   r.openControl=new AbortController();
   const bytes=await (globalThis.readSource||readPDF)(r.book.id,r.openControl.signal);
   if(r!==current)throw new DOMException('阅读已结束','AbortError');
   // The mobile reader owns this fresh IndexedDB value. Do not keep
   // another full PDF alive after the parser takes its buffer.
   const doc=await openPDF(bytes,!!globalThis.ShuDesktop?.mobile);
   if(r!==current||doc.numPages!==r.book.pages){
     await doc.destroy().catch(()=>{});
     if(r!==current)throw new DOMException('阅读已结束','AbortError');
     throw Error('原书的页数与记录不一致。')
   }
   r.doc=doc;return doc
 })().finally(()=>{r.openingPDF=r.openControl=null});
 return r.openingPDF
}
async function openBook(book,pos){
 if(current)return;
 closeDialog();globalThis.closeNav?.(false);
 const mac=(globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported);
 const r={doc:null,book,epoch:0,loading:true,history:[],view:'text',zoom:1,panel:'toc'};
 if(pos&&(pos.origin==='inspect'||book.marks.includes(pos))&&book.pos){
   r.history.push({...book.pos,mode:book.mode,view:book.pos.mode||book.mode});
 }
 selectedId=book.id;current=r;
 if(!mac){
   progress('正在打开',book.title);
   try{await readerDocument(r)}
   catch(e){if(current===r)current=null;progress();throw e}
 }
 reader.innerHTML=`<header id="readBar">
 ${tool('back','ArrowLeft','返回书架')}<b class="ellipsis" title="${esc(book.title)}">${esc(book.title)}</b>
 <span class="fill"></span>${action('toc','ListTree','目录')}${action('mode','Type','文字')}
 ${tool('bookmark','Bookmark','添加书签')}${tool('preferences','Settings2','阅读设置')}</header>
 <div id="stage"><div id="curtain" data-act="drawerClose" hidden></div><aside hidden id="drawer"></aside>
 <div id="viewport" tabindex="0"><article id="paper"></article></div><div id="turning" hidden>正在排版…</div></div>
 <footer id="readFoot">${action('history','CornerUpLeft','回到原处','return-place','disabled aria-label="回到原处" title="回到跳转前的位置"')}
 <span id="zoomTools" hidden>${tool('zoomOut','ZoomOut','缩小')}<button type="button" id="zoomReset" data-act="zoomReset" title="重置为 100%">100%</button>${tool('zoomIn','ZoomIn','放大')}</span>
 ${tool('ocr','ScanText','识别当前页','id="ocrBtn" hidden')}<span class="fill"></span>
 ${tool('prev','ChevronLeft','上一页')}<form id="jump"><input id="pageNum" autocomplete="off" inputmode="numeric" aria-label="原书页码" maxlength="7"><span> / ${book.pages}</span></form>${tool('next','ChevronRight','下一页')}
 <span class="fill"></span><input type="range" id="slider" aria-label="阅读进度" min="1" max="${book.pages}"><small id="progressPercent"></small></footer><div id="quietFoot" aria-hidden="true"></div>`;
 setChrome(false);
 shelf.hidden=true;reader.hidden=false;applySettings();progress();
 if(tocScans.has(book))showScanProgress(book);
 $('#jump').onsubmit=e=>{e.preventDefault();const input=$('#pageNum');input.blur();const p=+input.value;if(Number.isInteger(p)&&p>=1&&p<=book.pages)guarded(()=>jump(startPos(p)));else{input.value=book.pos.page;toast('请输入 1 到 '+book.pages+' 的页码')}};
 $('#slider').oninput=e=>$('#pageNum').value=e.target.value;
 $('#slider').onchange=e=>guarded(()=>jump(startPos(+e.target.value)));
 const viewport=$('#viewport');
 viewport.onscroll=()=>{
   if(r!==current||r.loading)return;
   if(r.scrollAnchor&&Math.abs(viewport.scrollTop-r.scrollAnchor.top)>=.5)r.scrollAnchor=null;
   if(viewport.scrollTop>16)setChrome(false);
   updateScrollButtons(r,viewport);
   clearTimeout(saveTimer);saveTimer=setTimeout(savePosition,230);
 };
 if(!mac){
   $('#viewport').addEventListener('click',e=>{
     if(!current||current.loading||dialog.open||!$('#drawer').hidden||!getSelection()?.isCollapsed||e.target.closest('button,a,input,textarea,select'))return;
     setChrome(!reader.classList.contains('chrome-show'));
   });
 }
 if(mac){
   ShuPager.attach(r);ShuAI.attach?.(r);
   // The job is owned by the shelf. Never wait for it when opening or closing a book.
   Promise.resolve().then(()=>ShuAI.prepare?.(book)).catch(()=>{});
 }
 try{await displayPage(pos||book.pos)}
 catch(e){
   if(current===r&&!$('#paper').firstChild){r.loading=true;await back()}
   throw e
 }
}
// A detached canvas may keep its backing store until WebKit collects it.
function releaseCanvas(canvas){
 if(canvas)canvas.width=canvas.height=0;
}
async function recognize(page){
 if(page.offlineOCR)return page.offlineOCR();
 const v=page.getViewport({scale:1});
 const img=await renderCanvas(page,2048*v.width/Math.max(v.width,v.height),4400000);
 let bytes;
 try{bytes=from64(img.toDataURL('image/jpeg',.93).split(',')[1])}
 finally{releaseCanvas(img)}
 const result=await nativeCall('ocr',bytes);
 return result.trim()
}
// Mobile devices use one lazy PDF.js document. Never trigger recognition
// while looking ahead, or merge through a scan that needs original view.
function mobileText(r,n,page,data){
 const b=r.book;
 const headings=new Set(b.toc.filter(t=>t.page===n).map(t=>ShuChapters.key(t.title)));
 const parts=ShuLayout.pdfPreview(data.items,page,n,headings,r.mobileHeaders);
 return PageText.missing(parts,data.items,page.view)?[]:parts;
}
async function mobileNeighbour(r,n,valid){
 if(!valid()||!r||n<1||n>r.book.pages)return null;
 const text=r.book.ocr[n]?.trim();
 if(text)return text.split(/\n+/).map(s=>s.trim()).filter(Boolean).map(text=>({text,heading:PageText.chapter(text)}));
 if(!r.doc)return null;
 const page=await r.doc.getPage(n);
 try{
   if(!valid())return null;
   const data=await page.getTextContent();
   return valid()?mobileText(r,n,page,data):null
 }finally{page.cleanup()}
}
async function readingWindow(b,target,parts,valid){
 if(!globalThis.ShuChapters||(!globalThis.ShuDesktop?.mobile&&!b.toc.length&&globalThis.ShuLayout?.status?.(b)?.state!=='done'))return null;
 const w=await ShuChapters.windowFor(b,target,parts,async n=>{
   if(!valid())return null;
   try{return globalThis.ShuDesktop?.mobile?await mobileNeighbour(current,n,valid):await ShuAI.parts(b,n)}catch{return null}
 });
 if(w?.map[0][0].from)w.parts[0].continued=true;
 return w
}
function mountText(r,target,paper){
 const {book:b,parts}=r;
 const chapter=r.chapterWindow?.chapter||(globalThis.ShuChapters?ShuChapters.current(b.toc,target):b.toc.filter(t=>t.page<=target.page).at(-1));
 const caption=chapter?.title||b.title;
 // The paginator mounts only visible slices, and handles scroll fallback.
 paper.innerHTML=`<div class="paper-label"><span class="ellipsis">${esc(caption)}</span></div>`+
   ((globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported)&&ShuPager.canPaginate(r)?'':parts.map(({text,heading,continued},i)=>`<p data-p="${i}" class="${heading?'heading':continued?'continued':''}">${esc(text)}</p>`).join(''));
}
// Read only committed text in the current window. Never lock navigation, open
// the PDF, run OCR or change views to apply an asynchronous publication.
async function refreshPublishedText(r){
 const {epoch,book:b,parts:previous,layoutRequest}=r;
 const valid=()=>current===r&&r.epoch===epoch&&r.layoutRequest===layoutRequest&&r.parts===previous&&!r.loading&&
   r.view==='text'&&r.pagination&&!r.inspection&&r.source!=='本机识别'&&
   !r.chat?.selected&&!r.chat?.pending&&!dialog.open&&getSelection()?.isCollapsed!==false;
 if(!valid())return false;
 const pos=capturePos();
 const raw=await ShuAI.parts(b,pos.page);
 if(!raw?.length||!valid())return false;
 const old=ShuChapters.pageParts(r,pos.page)?.[pos.para];
 // Legacy positions without either excerpt must still match the original line.
 const target=pos.anchor||pos.context?ShuPager.locate(pos,raw,true):old?.text===raw[pos.para]?.text?pos:null;
 if(!target)return false;
 const revision=await ShuAI.revision('text',raw);
 if(!valid())return false;
 const chapterWindow=await readingWindow(b,target,raw,valid);
 if(!valid()||ShuChapters.compare(pos,capturePos())!==0)return false;
 const next={...r,chapterWindow,parts:chapterWindow?.parts||raw};
 if(!ShuPager.canPaginate(next)||ShuChapters.compare(target,
   ShuChapters.source(next,ShuChapters.local(next,target)))!==0)return false;
 r.chapterWindow=chapterWindow;r.parts=next.parts;r.revision=revision;
 r.source=ShuAI.source(b,target.page);r.pagination=null;
 mountText(r,target,$('#paper'));
 restorePos(target);
 const saving=savePosition();
 ShuAI.reflowed?.(r);
 await saving;
 return true
}
async function displayPage(target,forceOCR=false,overrideMode,direction=0){
 globalThis.ShuFiles?.reading?.();
 const r=current,b=r.book,num=clamp(target.page,1,b.pages);
 const token=++r.epoch,valid=()=>r===current&&token===r.epoch;
 clearTimeout(saveTimer);
 r.loading=true;
 const loading=$('#turning'),paper=$('#paper'),viewport=$('#viewport');
 const mac=(globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported);
 // Keep the previous page visible while the next one is being drawn.
 loading.hidden=false;loading.style.visibility=mac?'hidden':'';
 loading.textContent=mac?'正在打开原书…':'正在排版…';
 const feedback=mac&&!paper.firstChild?setTimeout(()=>{if(valid()&&r.loading)loading.style.visibility=''},350):null;
 // Resume the actual view for this page without turning automatic mode into a fixed preference.
 const requested=overrideMode||target.mode||b.mode;
 const autoOriginal=mac&&!forceOCR&&requested==='auto'&&globalThis.ShuLayout?.originalView?.(b,num);
 const mode=autoOriginal?'pdf':requested;
 const inspecting=target.origin==='inspect';
 const keepPreference=autoOriginal||inspecting||target===b.pos||(b.mode==='auto'&&target.origin==='manual');
 let page,recognizedPage,canvas;
 try{
  let parts=[],view='text',source='文字重排',cached=false;
  const mobile=!!globalThis.ShuDesktop?.mobile;
  if(mac&&!mobile&&!forceOCR&&mode!=='pdf'){
    const prepared=await ShuAI.parts(b,num);
    if(!valid())return;
    if(prepared?.length){parts=prepared;cached=true;source=ShuAI.source?.(b,num)||'阅读版'}
  }
  const savedOCR=b.ocr[num]?.trim();
  if(mode==='pdf'||forceOCR||(!parts.length&&!savedOCR)){
    const doc=await readerDocument(r);if(!valid())return;
    page=await doc.getPage(num,{originalOnly:mode==='pdf'&&!forceOCR});if(!valid())return;
  }
  const background=mac&&ShuAI.background?.(b,num);
  if(mode!=='pdf'||forceOCR){
    if(!parts.length&&!forceOCR&&!savedOCR){
      const text=await page.getTextContent().catch(()=>({items:[]}));
      if(!valid())return;
      if(mobile&&!r.mobileHeaders&&text.items?.length){
        const headers=await ShuLayout.mobileHeaders(r.doc,b,valid);
        if(!valid())return;
        r.mobileHeaders=headers;
      }
      parts=mobile?mobileText(r,num,page,text):
        text.parts||(mac&&globalThis.ShuLayout?.pdfPreview?.(text.items,page,num))||PageText.blocks(text.items);
      if(mac&&((background&&page.mixed)||PageText.missing(parts,text.items,background?page.view:null)))parts=[];
      if(mode==='auto'&&num===1&&parts.length&&parts.reduce((n,p)=>n+p.text.length,0)<95)view='pdf';
    }
    if(forceOCR||(!background&&!parts.length&&!savedOCR&&canOCR())){
      loading.style.visibility='';loading.textContent='正在本机识别文字…';
      try{
        const text=await recognize(page);if(!valid())return;
        if(text){b.ocr[num]=text;recognizedPage=num}else toast('没有识别出可读文字');
      }catch(err){if(valid())toast('本页识别失败，已保留原版。'+errorText(err))}
    }
    if((!parts.length||forceOCR)&&b.ocr[num]?.trim()){
      parts=b.ocr[num].split(/\n+/).map(s=>s.trim()).filter(Boolean).map(text=>({text,heading:PageText.chapter(text)}));
      source='本机识别';
    }
  }
  if(!parts.length||view==='pdf'){
    view='pdf';const width=Math.min(viewport.clientWidth-24,1000)*r.zoom;
    const pixels=page.drawOriginal?(r.zoom>1?3400000:1950000):undefined;
    canvas=await renderCanvas(page,Math.max(500,width*Math.min(2.5,devicePixelRatio||1)),pixels);
    if(!valid())return;
    // Fit the mounted content box, including padding and any new scrollbar.
    // Keep the original raster budget independent from CSS display width.
    canvas.style.setProperty('--pdf-zoom',String(r.zoom));
    if(mode==='text'&&!parts.length&&!forceOCR&&!background)toast('这页没有可提取的正文，已显示原版。');
  }
  if(!valid())return;
  const revision=await globalThis.ShuAI?.revision?.(view,parts);
  if(!valid())return;
  if(view==='text'&&mac)target=ShuPager.locate(target,parts);
  let chapterWindow=null;
  if((cached||mobile)&&view==='text'){
    if(target.previousTail){
      target={...target,para:parts.length-1,offset:Math.max(0,parts.at(-1).text.length-1)};
    }else if(!Number.isInteger(target.offset)&&target.ratio&&parts[target.para]){
      target={...target,offset:Math.round(target.ratio*parts[target.para].text.length)};
    }
    chapterWindow=await readingWindow(b,target,parts,valid);
    if(!valid())return;
    if(chapterWindow)parts=chapterWindow.parts;
  }
  r.chapterWindow=chapterWindow;
  r.revision=revision;r.view=view;r.parts=parts;r.source=source;r.pagination=null;
  const previous=paper.querySelector('canvas');
  paper.className=view==='pdf'?'facsimile':'reflow';
  if(canvas){paper.replaceChildren(canvas);canvas=null}
  else mountText(r,target,paper);
  releaseCanvas(previous);
  viewport.scrollLeft=0;
  r.inspection=inspecting?(r.inspection||b.pos):null;
  if(!keepPreference&&target.mode)b.mode=target.mode;
  b.pos={page:num,para:target.para,ratio:target.ratio};
  if(view==='text'&&Number.isInteger(target.offset)){
    b.pos.offset=target.offset;
    if(target.anchor)b.pos.anchor=target.anchor;
    if(target.context)b.pos.context=target.context;
  }
  if(!inspecting)b.opened=Date.now();
  $('#pageNum').value=num;$('#slider').value=num;$('#progressPercent').textContent=percent(b)+'%';
  $('[data-act="prev"]').disabled=num===1;$('[data-act="next"]').disabled=num===b.pages;
  $('[data-act="history"]').disabled=!r.history.length;
  setModeLabel();
  restorePos(target);
  updateQuietFoot();
  if(!$('#drawer').hidden)drawDrawer();
  r.loading=false;
  if((globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported)){
    if(r.pagination||target.lastScreen&&view==='text')b.pos=capturePos();
    if(chapterWindow)updateSourcePage(r);
    if(direction){ShuPager.animate(direction);guardTurnMotion(r)}
    ShuAI.rendered?.(r);
  }
  b.pos.mode=view;
  if(!inspecting)await persist(b,{positionOnly:true,recognizedPage});
 }catch(e){
  if(!valid())return;
  r.loading=false;throw e;
 }finally{
   clearTimeout(feedback);
   if(valid())loading.hidden=true;
   releaseCanvas(canvas);
   page?.cleanup();
   if(valid()&&r.layoutPending){r.layoutPending=false;ShuAI.readingReady?.(r)}
 }
}
async function back(){
 if(!current)return;
 const r=current;closeDialog();
 await savePosition();
 if(current!==r)return;
 if(r.inspection)r.book.pos=r.inspection;
 r.openControl?.abort();
 if((globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported)){clearTimeout(r.motionTimer);ShuPager.detach(r);ShuAI.detach?.(r)}
 releaseCanvas($('#paper')?.querySelector('canvas'));
 current=null;setChrome(false);reader.hidden=true;reader.innerHTML='';shelf.hidden=false;
 drawShelf();if(r.doc)await r.doc.destroy().catch(()=>{});
}
async function jump(pos,remember=true,direction=0,origin){
 const r=current;
 if(!r||r.loading)return;
 let previous=remember&&(origin||{...capturePos(),mode:r.book.mode,view:r.view});
 if(previous&&r.inspection)previous={...previous,origin:'inspect'};
 if(previous)r.history.push(previous);
 drawerClose();
 try{
   await displayPage(pos,false,pos.view,direction);
   if(r.history.length>30)r.history.shift();
 }catch(e){
   if(previous&&r.history.at(-1)===previous)r.history.pop();
   throw e
 }
}
async function returnToOrigin(){
 const r=current;
 if(!r||r.loading||!r.history.length)return;
 const pos=r.history.pop();
 try{await jump(pos,false)}
 catch(e){
   r.history.push(pos);
   if(current===r)$('[data-act="history"]').disabled=false;
   throw e
 }
 if(current===r&&pos.askOpen)globalThis.ShuAI?.reopen?.()
}
// WebKit can defer animation events when the window is covered. Leave
// normal 210 ms transitions alone and never cancel a more recent turn.
function guardTurnMotion(r){
 clearTimeout(r.motionTimer);
 const enter=r.turnAnimation,leave=r.ghostAnimation;
 if(!enter&&!leave)return;
 r.motionTimer=setTimeout(()=>{
   if(enter&&r.turnAnimation===enter){
     r.turnAnimation=null;
     enter.cancel();
   }
   if(leave&&r.ghostAnimation===leave){
     r.ghostAnimation=null;
     leave.effect?.target?.remove();
     leave.cancel();
   }
 },800);
}
function turn(delta){
 if(!current||current.loading)return;
 globalThis.ShuFiles?.reading?.();
 setChrome(false);
 if(current.pagination&&ShuPager.move(delta)){
   guardTurnMotion(current);
   drawerClose();return savePosition()
 }
 if(current.chapterWindow){
   const v=$('#viewport');
   if(!current.pagination&&current.view==='text'&&canScrollWithin(v,delta)){
     drawerClose();
     v.scrollTop+=delta*Math.max(1,Math.round(v.clientHeight*.84));
     return savePosition()
   }
   const target=ShuChapters.destination(current,delta);
   if(target)return jump(target,false,delta);
   return
 }
 const {pos,pages}=current.book;
 if(pos.page+delta<1||pos.page+delta>pages)return;
 const next=startPos(pos.page+delta);
 if(delta<0){next.lastScreen=true;next.previousTail=true}
 return jump(next,false,delta)
}
function drawerClose(restoreFocus=false){
 if(!$('#drawer'))return;
 const wasOpen=!$('#drawer').hidden;
 $('#drawer').hidden=true;$('#curtain').hidden=true;
 if($('#viewport'))$('#viewport').inert=false;
 if(restoreFocus&&wasOpen)$('#readBar [data-act="toc"]')?.focus({preventScroll:true});
}
function drawerFooterHTML(r,toc){
 const job=toc&&tocScans.get(r.book);
 if(job&&!job.committing){
  return `<div class="toc-scan"><span id="tocScanText">识别目录 ${job.page} / ${r.book.pages}</span><progress id="tocScanBar" value="${job.page}" max="${r.book.pages}"></progress>${action('stopGuess','Square','停止','secondary')}</div>`;
 }
 return `${toc?action('guess','ScanText','识别目录'):''}${action(toc?'chapter':'bookmark','Plus',toc?'添加章节':'添加书签','secondary')}`;
}
function chapterLinks(list,active){
 const at=list.indexOf(active);
 const link=(index,image,text)=>action('chapterJump',image,text,'','data-index="'+index+'"'+(list[index]?'':' disabled'));
 return '<nav class="chapter-links" aria-label="章节导航">'+link(at-1,'ChevronLeft','上一章')+
   '<small>'+(at<0?'卷首':(at+1)+' / '+list.length)+'</small>'+link(at+1,'ChevronRight','下一章')+'</nav>'
}
function drawDrawer(panel=current.panel){
 const r=current,b=r.book;r.panel=panel;
 const opening=$('#drawer').hidden;
 $('#drawer').hidden=false;$('#curtain').hidden=false;
 if($('#viewport'))$('#viewport').inert=true;
 const toc=panel==='toc',list=toc?(globalThis.ShuChapters?.locatedToc?.(r)||b.toc):b.marks;
 const active=toc?(globalThis.ShuChapters?ShuChapters.current(list,b.pos):list.filter(t=>t.page<=b.pos.page).at(-1)):null;
 $('#drawer').innerHTML=`<div class="drawer-tabs">${action('tocTab','','目录',toc?'selected':'')}${action('marksTab','','书签 '+b.marks.length,toc?'':'selected')}<span class="fill"></span>${tool('drawerClose','X','关闭侧栏')}</div>
 ${toc&&list.length>1&&(globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported)?chapterLinks(list,active):''}
 <div id="entries">${list.map((t,i)=>`<div class="entry ${t===active?'here':''}" data-i="${i}"><button type="button" data-act="entry" style="padding-left:${9+Math.min(4,t.depth||0)*12}px"><span>${esc(t.title)}</span><small>${t.page}</small></button>${tool('editEntry','Ellipsis','编辑条目')}</div>`).join('')||`<p class="muted">${toc?'PDF 没有内置目录。可自动识别章节标题，或手动添加当前页。':'点击上方的书签图标，保存当前阅读位置。'}</p>`}</div>
 <div class="drawer-bottom" id="drawerBottom">${drawerFooterHTML(r,toc)}</div>`;
 $('#entries .here')?.scrollIntoView({block:'nearest'});
 if(opening)$('#drawer .drawer-tabs .selected')?.focus({preventScroll:true});
}
function editEntry(type,index=-1){
 const r=current,b=r.book;
 if(r.loading)return;
 const chapter=type==='toc';
 const pos=capturePos();
 const existing=index!==-1?b[type][index]:null;
 const local=r.chapterWindow?ShuChapters.local(r,pos):pos;
 const suggested=$('#paper [data-p="'+local.para+'"]')?.textContent?.slice(0,32)||'第 '+pos.page+' 页';
 r.edit={type,existing,pos,mode:r.view};
 modal((existing?'编辑':'添加')+(chapter?'章节':'书签'),`<form id="entryForm"><label for="entryTitle">${chapter?'章节标题':'书签名称'}</label>
 <input id="entryTitle" maxlength="180" value="${esc(existing?.title||suggested)}">
 ${chapter?`<label for="entryPage">跳转页码</label><input id="entryPage" type="number" min="1" max="${b.pages}" value="${existing?.page||pos.page}">`:`<p>原书第 ${existing?.page||pos.page} 页</p>`}
 <div class="actions">${existing?action('dropEntry','Trash2','删除','danger'):''}<span class="fill"></span>${action('close','','取消')}${action('saveMark','Check','保存','primary','type="submit"')}</div></form>`);
 bindFormSubmit($('#entryForm'),()=>saveEntry());
 $('#entryTitle').focus();$('#entryTitle').select()
}
async function saveEntry(remove=false){
 const {edit,book:b}=current,{type,existing,pos,mode}=edit;
 if(edit.saving)return;
 const title=$('#entryTitle').value.trim();
 if(!remove&&!title)return $('#entryTitle').focus();
 // Background discovery may have inserted chapters while the dialog was open.
 const list=b[type];
 let index=existing?list.indexOf(existing):-1;
 // A concurrent scan may have refined a PDF outline entry with its exact
 // paragraph. Never apply the edit to an unrelated row at the old index.
 if(type==='toc'&&existing&&index<0&&!existing.manual&&existing.para==null){
   index=list.findIndex(t=>!t.manual&&t.para!=null&&t.page===existing.page&&t.title===existing.title&&t.depth===existing.depth);
 }
 if(index===-1&&(existing||remove)){closeDialog();return toast('条目已变更，请重新编辑。')}
 if(remove)list.splice(index,1);
 else{
   let entry;
   if(type==='toc'){
    const p=+$('#entryPage').value;
    if(!Number.isInteger(p)||p<1||p>b.pages)return $('#entryPage').focus();
    entry={title,page:p,depth:existing?.depth||0,manual:true};
    const point=list[index]||pos;
    if(p===point.page&&Number.isInteger(point.para)){
      entry.para=point.para;entry.offset=point.offset||0;
      if(point.anchor)entry.anchor=point.anchor;
      if(point.context)entry.context=point.context;
    }
   }else entry=existing?{...existing,title}:{id:uid(),title,origin:'manual',mode,...pos};
   if(existing)list[index]=entry;else list.push(entry);
   if(type==='toc')list.sort(globalThis.ShuChapters?.compare||((x,y)=>x.page-y.page));
 }
 edit.saving=true;
 await persist(bookForSave(b));
 if(current?.edit!==edit)return;
 closeDialog();if(!$('#drawer').hidden)drawDrawer(type==='marks'?'marks':'toc');
 toast(remove?'已删除':(type==='marks'?'书签':'章节')+'已保存');
}
// A scan belongs to a shelf entry. It must outlive the current reader but never
// write a removed book back to storage or reopen a drawer in a different book.
const tocScans=new Map();
function cancelTOC(book){
 const job=tocScans.get(book);
 tocScans.delete(book);
 job?.openControl?.abort();
}
function showScanProgress(book){
 if(current?.book!==book)return;
 const job=tocScans.get(book),button=$('#readBar [data-act=toc]');
 button.setAttribute('aria-busy',String(!!job));
 button.title=job?'正在识别目录 · '+job.page+' / '+book.pages:'目录';
 if(!job||job.committing||$('#drawer').hidden||current.panel!=='toc')return;
 const bar=$('#tocScanBar');
 if(bar){
   bar.value=job.page;
   $('#tocScanText').textContent='识别目录 '+job.page+' / '+book.pages;
 }else{
   $('#drawerBottom').innerHTML=drawerFooterHTML(current,true);
   $('#drawerBottom [data-act=stopGuess]')?.focus({preventScroll:true});
 }
}
function guessTOC(){
 const book=current.book;
 const active=tocScans.get(book);
 if(active)return active.done;
 const job={page:0};
 tocScans.set(book,job);
 showScanProgress(book);
 toast('正在后台识别目录，可继续阅读。',1800);
 job.done=scanChapters(book,job).then(added=>{
   if(current?.book!==book||added===undefined)return;
   toast(added?'已添加 '+added+' 个章节':'未找到新章节，可以手动添加。');
   if(added)globalThis.ShuAI?.chaptersChanged?.(current);
 }).catch(err=>{
   if(tocScans.get(book)===job&&current?.book===book)toast('目录识别失败 · '+errorText(err),5000);
 }).finally(()=>{
   if(tocScans.get(book)!==job)return;
   tocScans.delete(book);
   if(current?.book!==book)return;
   showScanProgress(book);
   if(!$('#drawer').hidden&&current.panel==='toc')drawDrawer('toc');
 });
 return job.done
}
async function scanChapters(book,job){
 const active=()=>tocScans.get(book)===job;
 const found=[];
 // Keep a lazy, separate PDF handle so leaving the reader cannot destroy it.
 let doc;
 try{
   for(let page=1;page<=book.pages;page++){
     if(!active())return;
     if(page%4===1){
       job.page=page-1;showScanProgress(book);
       await new Promise(done=>setTimeout(done,0));
     }
     if(!active())return;
     let titles=book.ocr[page]?.trim()?book.ocr[page].split(/\n+/).filter(s=>s.trim()).map(text=>({text:text.trim()})):null;
     if(!titles&&(globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported)){
       const cached=await ShuAI.parts(book,page);
       if(cached?.length)titles=cached;
     }
     if(!active())return;
     if(!titles){
       await globalThis.ShuFiles?.checkBatch?.();
       if(!active())return;
       if(!doc){
         job.openControl=new AbortController();
         const bytes=await (globalThis.readSource||readPDF)(book.id,job.openControl.signal);
         if(!active())return;
         doc=await openPDF(bytes);
         if(!active())return;
       }
       const p=await doc.getPage(page);
       try{
         if(!active())return;
         const data=await p.getTextContent().catch(()=>({items:[]}));
         const desktop=globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported;
         titles=data.parts||(desktop&&globalThis.ShuLayout?.pdfPreview?.(data.items,p,page))||PageText.blocks(data.items);
       }finally{p.cleanup()}
     }
     found.push(...ShuChapters.discover(page,titles));
     if(found.length>=5000)break;
   }
 }finally{if(doc)await doc.destroy().catch(()=>{})}
 if(!active())return;
 job.page=book.pages;showScanProgress(book);
 // An import in its commit phase may replace this book's table of contents.
 if(shelfWrite)await shelfWrite.catch(()=>{});
 if(!active()||!books.includes(book))return;
 // Merge once against the live entries, including manual edits during the scan.
 const candidates=globalThis.ShuLayout?.indexHeadings?.(book,found)??found;
 const merged=ShuChapters.merge(book.toc,candidates);
 const added=merged.length-book.toc.length;
 if(added||merged.some((item,i)=>item!==book.toc[i])){
   job.committing=true;
   book.toc=merged;
   if(current?.book===book&&current.panel==='toc'&&!$('#drawer').hidden)drawDrawer('toc');
   await persist(bookForSave(book));
 }
 return added
}
async function zoom(change){
 if(current.loading)return;
 const r=current,pos=capturePos(),previous=r.zoom;
 if(r.inspection)pos.origin='inspect';
 r.zoom=clamp(previous+change,1,3);
 try{await displayPage(pos,false,'pdf')}
 catch(error){if(current===r)r.zoom=previous;throw error}
}
Object.assign(actions,{
 read:(el,b)=>openBook(b),markOpen:(el,b)=>openBook(b,b.marks[+el.dataset.i]),back,
 next:()=>turn(1),prev:()=>turn(-1),history:returnToOrigin,
 toc(){if($('#drawer').hidden)drawDrawer();else drawerClose(true)},drawerClose:()=>drawerClose(true),
 marksTab:()=>drawDrawer('marks'),tocTab:()=>drawDrawer('toc'),
 chapterJump(btn){const t=current.book.toc[+btn.dataset.index];if(t)return jump({...startPos(t.page),...t})},
 entry(btn){const item=current.book[current.panel][+btn.closest('[data-i]').dataset.i];return jump({ ...startPos(item.page),...item })},
 editEntry(btn){editEntry(current.panel,+btn.closest('[data-i]').dataset.i)},
 bookmark:()=>editEntry('marks'),chapter:()=>editEntry('toc'),dropEntry:()=>saveEntry(true),saveMark:()=>saveEntry(),guess:guessTOC,
 stopGuess(){
   const book=current?.book,job=tocScans.get(book);
   if(!job||job.committing)return;
   cancelTOC(book);
   showScanProgress(book);
   if(!$('#drawer').hidden&&current.panel==='toc')drawDrawer('toc');
   toast('已停止识别目录')
 },
 zoomIn:()=>zoom(.35),zoomOut:()=>zoom(-.35),zoomReset(){if(!current.loading&&current.zoom!==1)return zoom(1-current.zoom)},
 async mode(){
  if(current.loading)return;
  const r=current;
  if(r.view==='text')r.beforePDF=capturePos();
  const page=r.view==='text'?r.beforePDF.page:r.book.pos.page;
  const previous=r.book.mode;
  r.book.mode=r.view==='pdf'?'text':'pdf';
  try{await displayPage(r.book.mode==='text'&&r.beforePDF?.page===page?r.beforePDF:startPos(page))}
  catch(error){if(current===r)r.book.mode=previous;throw error}
 },
 ocr(){if(!current.loading){current.book.mode='text';return displayPage(startPos(current.book.pos.page),true)}}
});
function handleBack(){
 if(!$('#wait').hidden)return true;
 if(dialog.open)closeDialog();
 else if(shelf.classList.contains('showNav'))closeNav(true);
 else if(current&&!$('#drawer').hidden)drawerClose(true);
 else if(current&&(globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported)&&ShuAI.escape?.()){setChrome(false);return true}
 else if(current&&reader.classList.contains('chrome-show')){setChrome(false);return true}
 else if(current)guarded(back);
 else return false;
 return true
}
window.shuyuBack=handleBack;
document.addEventListener('keydown',e=>{
 if(dialog.open||e.isComposing||e.keyCode===229)return;
 if(!$('#wait').hidden)return;
 if(e.key==='Escape'){
  if(e.target.id==='query'){e.preventDefault();if(e.target.value){e.target.value='';drawShelf()}else e.target.blur();return}
  if(e.target.id==='pageNum'&&current){e.preventDefault();e.target.value=current.book.pos.page;e.target.blur();$('#viewport')?.focus({preventScroll:true});return}
 }
 if(e.metaKey||e.ctrlKey){
  const key=e.key.toLowerCase();
  if(key===','){e.preventDefault();actions.preferences();return}
  if(current&&key==='b'){e.preventDefault();actions.bookmark();return}
  if(!current&&['k','f','o'].includes(key)){e.preventDefault();if(key==='o')actions.pdf();else $('#query').focus();return}
 }
 if(['INPUT','SELECT','TEXTAREA'].includes(e.target.tagName))return;
 if(e.key==='Escape'){handleBack();return}
 if(!current||current.pagerPaused||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return;
 if(current.pagination&&['PageUp','PageDown',' '].includes(e.key)&&!(e.key===' '&&e.target.tagName==='BUTTON')){
   e.preventDefault();guarded(()=>turn(e.key==='PageUp'?-1:1));return
 }
 if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();guarded(()=>turn(e.key==='ArrowRight'?1:-1))}
 if(e.key===' '&&e.target.tagName!=='BUTTON'){e.preventDefault();const v=$('#viewport');if(v.scrollTop+v.clientHeight>=v.scrollHeight-3)guarded(()=>turn(1));else v.scrollBy({top:v.clientHeight*.84,behavior:'smooth'})}
});
window.addEventListener('resize',()=>{
 if(current?.chapterWindow&&!current.loading)updateScrollButtons(current,$('#viewport'));
});
window.addEventListener('pagehide',savePosition);
document.addEventListener('visibilitychange',()=>{if(document.hidden)savePosition()});

