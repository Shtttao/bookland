// Shared desktop and mobile pagination. Positions use original paragraph numbers and UTF-16 offsets.
(() => {
 'use strict';
 const segments=new Intl.Segmenter('zh',{granularity:'grapheme'});
 const at=(block,offset)=>({para:block,offset});
 const earlier=(a,b)=>a.para<b.para||a.para===b.para&&a.offset<b.offset;
 // Positions always use raw UTF-16 offsets. Only matching ignores whitespace
 // inserted by extractors. Never search outside this one original PDF page.
 const compact=s=>s.replace(/[\s\u200B]+/gu,'');
 function sourceText(parts){
   if(!parts?.length||parts.length>240)return null;
   let size=0;
   for(const part of parts)if((size+=part.text.length)>8000)return null;
   const starts=[];
   let text='';
   for(const part of parts){
     starts.push(text.length);
     text+=compact(part.text);
   }
   function indexOf(pos){
     const line=parts[pos.para]?.text;
     return line==null||pos.offset>line.length?null:
       starts[pos.para]+compact(line.slice(0,pos.offset)).length;
   }
   function raw(index){
     const para=starts.findLastIndex(n=>n<=index),line=parts[para].text;
     let remaining=index-starts[para],offset=0;
     for(;offset<line.length;offset++){
       if(!/[\s\u200B]/u.test(line[offset])&&remaining--===0)break;
     }
     return {para,offset};
   }
   return {text,indexOf,raw};
 }
 function mark(pos,parts){
   const text=parts?.[pos.para]?.text;
   if(!text||!Number.isInteger(pos.offset)||pos.offset<0||pos.offset>text.length)return pos;
   const left=Math.max(0,pos.offset-14);
   const fragment=text.slice(left,pos.offset+26);
   if(fragment.length>=3)pos.anchor={fragment,at:pos.offset-left};
   // Add page context alongside the original v1 excerpt, including for
   // one-character dialogue. No native line or window IDs leave this page.
   const page=sourceText(parts);
   if(page&&page.text.length>=3){
     const index=page.indexOf(pos);
     pos.context={index,before:page.text.slice(Math.max(0,index-18),index),after:page.text.slice(index,index+22)};
   }
   return pos
 }
 function locate(pos,parts,strict=false){
   const fallback=strict?null:pos;
   if(!parts.length||(!pos.anchor&&!pos.context)||!Number.isInteger(pos.offset))return fallback;
   const {fragment,at}=pos.anchor||{};
   const valid=typeof fragment==='string'&&fragment.length>=3&&fragment.length<=40&&
     Number.isInteger(at)&&at>=0&&at<=fragment.length&&at<=pos.offset;
   const same=valid&&parts[pos.para]?.text.startsWith(fragment,pos.offset-at);
   const ctx=pos.context;
   if(!ctx&&same)return pos;
   // Rebuild the excerpt when moving across paragraphs. Otherwise its old
   // "at" may exceed the new offset and the next v1 ZIP export will fail.
   function moved({para,offset}){
     const point={...pos,para,offset,ratio:offset/Math.max(1,parts[para].text.length)};
     delete point.anchor;delete point.context;
     return mark(point,parts)
   }
   const page=sourceText(parts);
   if(page){
     const here=page.indexOf(pos);
     const preferred=ctx?.index??here??0;
     function find(needle,left,unique=false){
       if(needle.length<3)return null;
       let best=null,score=Infinity;
       for(let n=page.text.indexOf(needle);n>=0;n=page.text.indexOf(needle,n+1)){
         if(unique&&best!==null)return null;
         const distance=Math.abs(n+left-preferred);
         if(distance<score){best=n+left;score=distance}
       }
       if(best===null)return null;
       if(best===here&&same)return pos;
       return moved(page.raw(best))
     }
     // Two identical paragraphs may occupy the exact old coordinates after
     // reflow. Prefer the neighbours of the original over that local match.
     if(ctx){
       const hit=find(ctx.before+ctx.after,ctx.before.length);
       if(hit)return hit;
     }
     if(valid){
       const hit=find(compact(fragment),compact(fragment.slice(0,at)).length,strict&&!!ctx);
       if(hit)return hit;
     }
     // Header removal may change the left side of both excerpts. A unique,
     // long forward match may restore a bookmark but never trigger an
     // automatic mid-read change of edition on partial evidence.
     if(!strict&&ctx?.after.length>=12){
       const hit=find(ctx.after,0,true);
       if(hit)return hit;
     }
     return fallback
   }
   // For exceptional pages, keep the original low-allocation lookup.
   if(!valid)return fallback;
   if(same)return pos;
   let best=null,score=Infinity;
   for(const [para,{text}] of parts.entries()){
     for(let i=text.indexOf(fragment);i>=0;i=text.indexOf(fragment,i+1)){
       const offset=i+at;
       const distance=Math.abs(para-pos.para)*100+Math.abs(offset-pos.offset);
       if(distance>=score)continue;
       best={para,offset};score=distance;
     }
   }
   return best?moved(best):fallback
 }
 // Resolve each line and gap once in CSS pixels. WebKit can truncate a
 // fractional line on every row while Chromium accumulates fractions.
 // The mounted paragraph still decides whether the actual glyphs fit.
 function metrics(size,leading){
   return {line:Math.round(size*leading),gap:Math.round(size*.85),
     titleSize:Math.round(size*1.28),titleLine:Math.round(size*1.28*1.55)}
 }
 function dimensions(){
   const v=$('#viewport'),body=current?.measureStage?.getBoundingClientRect();
   return [v.clientWidth,v.clientHeight,prefs.size,prefs.font,prefs.leading,prefs.flow,
     body?.width,body?.height,current?.fontRevision||0].join('/')
 }
 function paragraph(r,start,end){
  const p=document.createElement('p'),part=r.parts[start.para];
  p.dataset.p=start.para;
  p.dataset.offset=start.offset;
  if(part.heading)p.classList.add('heading');
  if(start.offset||part.continued)p.classList.add('continued');
  p.textContent=part.text.slice(start.offset,end);
  return p;
 }
 // UTF-16 offsets match the reader's source map. A run of marks and its
 // immediate closing brackets belongs to the same clause. Do not cut inside
 // a decimal, thousands group or dotted identifier.
 function sentenceEnds(text){
  const ends=[];
  const stops=/[，,。．.!！?？;；…⋯]/gu;
  const tail=/[，,。．.!！?？;；…⋯”’」』》】）〉〕〗〙〛"')\]}\p{M}]*\s*/uy;
  const digit=/[0-9０-９]/u,word=/[a-zA-Z0-9０-９]/u;
  let m;
  while((m=stops.exec(text))){
    const i=m.index,mark=m[0];
    if(i&&i+1<text.length){
      if((mark==='.'||mark==='．')&&word.test(text[i-1])&&word.test(text[i+1]))continue;
      if((mark===','||mark==='，')&&digit.test(text[i-1])&&
         digit.test(text[i+1])&&digit.test(text[i+2])&&digit.test(text[i+3])&&!digit.test(text[i+4]))continue;
    }
    tail.lastIndex=i+1;
    tail.exec(text);
    stops.lastIndex=tail.lastIndex;
    ends.push(stops.lastIndex);
  }
  return ends
 }
 // Only visible slices reach the final DOM, so selection never spans hidden columns.
 function split(r,body){
  const {bottom,width,height}=body.getBoundingClientRect();
  // Probe about one screen first. Laying out a whole long paragraph after
  // every break used to make the total amount of measured text quadratic.
  const box=metrics(prefs.size,prefs.leading);
  const capacity=width*height/(prefs.size*box.line)||0;
  const probe=Math.max(64,Math.ceil(capacity*1.2)||128);
  const screens=[];
  let screen=[];
  function finish(){
   if(screen.length)screens.push(screen);
   screen=[];body.replaceChildren()
  }
  for(const [i,part] of r.parts.entries()){
   const text=part.text;
   let offset=0,first=0,breaks,stops,sentence=0;
   const boundaries=()=>breaks??=Array.from(segments.segment(text),s=>s.index+s.segment.length);
   do{
    if(text.length-offset>probe)boundaries();
    while(breaks&&breaks[first]<=offset)first++;
    let lo=first-1,hi=breaks?Math.min(lo+probe,breaks.length-1):null;
    const start=at(i,offset),p=paragraph(r,start,breaks?.[hi]);
    body.append(p);
    const fits=()=>p.getBoundingClientRect().bottom<=bottom+.1;
    while(breaks&&hi<breaks.length-1&&fits()){
      lo=hi;
      hi=Math.min(first+2*(hi-first+1)-1,breaks.length-1);
      p.textContent=text.slice(offset,breaks[hi]);
    }
    let end=text.length,forced=false;
    const leavesOrphan=()=>{
      if(!part.heading||i+1===r.parts.length)return false;
      // A title immediately followed by a subtitle needs another line.
      const next=r.parts[i+1];
      const reserved=box.gap+(next.heading?box.titleLine:box.line)
        +(next.heading&&i+2<r.parts.length?box.gap+box.line:0);
      return bottom-p.getBoundingClientRect().bottom+.1<reserved;
    };
    if(fits()){
      if(screen.length&&leavesOrphan()){finish();continue}
    }else{
      if(screen.length&&(part.heading||bottom-p.getBoundingClientRect().top<parseFloat(getComputedStyle(p).lineHeight))){
        finish();continue
      }
      // Let WebKit measure the actual font including fallback glyphs, line height and indentation.
      // The binary search only visits grapheme boundaries (including emoji and combining marks).
      hi??=boundaries().length-1;
      while(lo+1<hi){
        const mid=(lo+hi)>>1;
        p.textContent=text.slice(offset,breaks[mid]);
        if(fits())lo=mid;else hi=mid
      }
      end=breaks[lo]||0;
      if(end<=offset){
        if(!screen.length)return null;
        finish();continue
      }
      // Pick the last complete clause in the measured prefix. Even a
      // one-character overflow moves an entire clause to the next screen.
      // A partial screen never forces a split. On an empty screen with
      // no fitting stop, the measurement itself proves the clause is too long.
      stops??=sentenceEnds(text);
      while(stops[sentence]<=end)sentence++;
      let cut=stops[sentence-1]??0;
      if(cut>offset){
        let index=lo;
        while(index>=first&&breaks[index]>cut)index--;
        if(breaks[index]!==cut)cut=0;
      }
      if(cut>offset){
        end=cut;
      }else if(screen.length){
        finish();continue
      }else{
        forced=true;
        // Avoid stranded opening marks, split English words, and leading closing punctuation (kinsoku).
        const retreat=pos=>{
         if(pos>offset+1&&/["']/.test(text[pos-1])&&/[\s：:，,（(]/u.test(text[pos-2]))return pos-1;
         const tail=text.slice(offset,pos).match(/[A-Za-z]+$|[（《【“‘「『(]+$/u)?.[0];
         return tail&&tail.length<pos-offset&&tail.length<24&&(!/^[A-Za-z]/.test(tail)||/[A-Za-z]/.test(text[pos]))?pos-tail.length:pos;
        };
        end=retreat(end);
        // Keep a lone final Han character (possibly followed by closing
        // punctuation) with its neighbour when there is room to back up.
        const avoidBreak=pos=>/^[。，、；：？！…—·》】”’」』）,.!?;:)\]]/u.test(text[pos])||
          /["']/.test(text[pos])&&/[。！？!?….”’」』]/u.test(text[pos-1])||
          text.length-pos<=12&&/^\p{Script=Han}\p{Mark}*[。！？…》】”’」』）.!?]*$/u.test(text.slice(pos));
        if(end<text.length&&avoidBreak(end)){
         let candidate=end,steps=0,prevIdx=lo;
         while(steps++<12&&candidate>offset&&avoidBreak(candidate)){
          while(prevIdx>=first&&breaks[prevIdx]>=candidate)prevIdx--;
          if(prevIdx<0||breaks[prevIdx]<=offset){candidate=offset;break}
          candidate=retreat(breaks[prevIdx]);
         }
         if(candidate>offset)end=candidate;
        }
      }
    }
    screen.push(forced?{...start,end,forced:true}:{...start,end});
    offset=end;
    if(end<text.length)finish();
   }while(offset<text.length);
  }
  finish();return screens
 }
 function position(){
  const {book,parts,pagination:{focus}}=current;
  const local={page:book.pos.page,...focus,ratio:focus.offset/Math.max(1,parts[focus.para].text.length)};
  if(!current.chapterWindow)return mark(local,parts);
  const original=ShuChapters.source(current,local);
  return mark(original,ShuChapters.pageParts(current,original.page))
 }
 function end(){
  if(!current?.pagination||current.loading)return null;
  const {screens,index}=current.pagination,last=screens[index].at(-1);
  const local={page:current.book.pos.page,para:last.para,offset:last.end};
  return current.chapterWindow?ShuChapters.source(current,local,true):local
 }
 function show(r,index,focus){
  const {screens}=r.pagination,slices=screens[index],page=r.book.pos.page;
  const body=$('#paper .screen-body');
  r.pagination.index=index;
  r.pagination.focus=focus||at(slices[0].para,slices[0].offset);
  body.replaceChildren(...slices.map(s=>paragraph(r,s,s.end)));
  $('#screenCount').textContent='第 '+(index+1)+' / '+screens.length+' 屏';
  $('[data-act="prev"]').disabled=index===0&&(r.chapterWindow?!r.chapterWindow.before:page===1);
  $('[data-act="next"]').disabled=index===screens.length-1&&(r.chapterWindow?!r.chapterWindow.after:page===r.book.pages);
  globalThis.updateQuietFoot?.();
 }
 function move(step){
  const r=current,{index,screens}=r.pagination;
  const next=index+step;
  if(next<0||next>=screens.length)return false;
  const body=$('#paper .screen-body'),stage=$('#paper .screen-stage');
  let ghost=null;
  if(body&&stage&&!matchMedia('(prefers-reduced-motion: reduce)').matches&&prefs.motion!==false){
   ghost=body.cloneNode(true);ghost.className='screen-ghost';ghost.setAttribute('aria-hidden','true');
  }
  show(r,next);animate(step,ghost);
  r.book.pos=position();
  globalThis.ShuAI.rendered?.(r);
  return true
 }
 function stopMotion(r){
  r.turnAnimation?.cancel();r.ghostAnimation?.cancel();
  r.turnAnimation=r.ghostAnimation=null;
 }
 function animate(direction,ghost){
  const r=current;
  stopMotion(r);
  if(matchMedia('(prefers-reduced-motion: reduce)').matches||prefs.motion===false)return;
  const page=$('#paper .screen-body')||$('#paper');
  const stage=$('#paper .screen-stage');
  stage?.querySelectorAll('.screen-ghost').forEach(el=>el.remove());
  if(ghost&&stage){
   stage.append(ghost);
   const leaving=r.ghostAnimation=ghost.animate(
    [{transform:'translateX(0)',opacity:1},{transform:'translateX('+(-direction*5)+'%)',opacity:0}],
    {duration:210,easing:'cubic-bezier(.22,1,.36,1)',fill:'forwards'});
   leaving.onfinish=leaving.oncancel=()=>{
    ghost.remove();
    if(r.ghostAnimation===leaving)r.ghostAnimation=null;
   };
  }
  const entering=r.turnAnimation=page.animate(
   [{transform:'translateX('+direction*7+'%)',opacity:.28},{transform:'translateX(0)',opacity:1}],
   {duration:210,easing:'cubic-bezier(.22,1,.36,1)'});
  entering.onfinish=entering.oncancel=()=>{
   if(r.turnAnimation===entering)r.turnAnimation=null;
  };
 }
 function canPaginate(r){
  return r.view==='text'&&prefs.flow!=='scroll'&&r.parts.length>0&&
    r.parts.length<2000&&r.parts.reduce((sum,p)=>sum+p.text.length,0)<60000;
 }
 function restore(pos){
  const r=current,v=$('#viewport'),paper=$('#paper'),previous=r.pagination;
  const enabled=canPaginate(r);
  r.pageDims=dimensions();
  if(enabled&&previous?.dims===r.pageDims&&previous.parts===r.parts&&previous.revision===r.revision)return true;
  if(r.measureStage){r.resizeObserver?.unobserve?.(r.measureStage);r.measureStage=null}
  stopMotion(r);
  r.pagination=null;
  v.classList.toggle('paged',!!enabled);
  $('#screenCount')?.remove();
  if(r.view!=='text')return false;
  const label=$('#paper .paper-label');
  if(enabled){
   const stage=document.createElement('div'),body=document.createElement('div'),count=document.createElement('span');
   stage.className='screen-stage';body.className='screen-body';
   stage.append(body);
   count.id='screenCount';count.setAttribute('aria-live','polite');
   label.append(count);
   paper.replaceChildren(label,stage);
   v.scrollTop=0;
   const screens=split(r,body);
   if(screens?.length){
    r.measureStage=stage;
    r.resizeObserver?.observe(stage);
    r.pageDims=dimensions();
    r.pagination={screens,dims:r.pageDims,parts:r.parts,revision:r.revision};
    const para=clamp(pos.para,0,r.parts.length-1),n=r.parts[para].text.length;
    const anchor=at(para,clamp(Number.isInteger(pos.offset)?pos.offset:Math.round(n*pos.ratio),0,Math.max(0,n-1)));
    const index=pos.lastScreen?screens.length-1:screens.findLastIndex(s=>!earlier(anchor,s[0]));
    show(r,Math.max(0,index),pos.lastScreen?undefined:anchor);
    return true
   }
   // Very short windows can fit no line in the chosen font. Keep all text accessible by scrolling.
   v.classList.remove('paged');count.remove();
  }
  if(previous||enabled){
   paper.replaceChildren(label,...r.parts.map((_,i)=>paragraph(r,at(i,0))));
   $('[data-act="prev"]').disabled=r.chapterWindow?!r.chapterWindow.before:r.book.pos.page===1;
   $('[data-act="next"]').disabled=r.chapterWindow?!r.chapterWindow.after:r.book.pos.page===r.book.pages;
  }
  return false
 }
 function refresh(){
  if(!current||current.loading||current.view!=='text'||!(globalThis.ShuDesktop?.reading??globalThis.ShuAI?.supported))return;
  const pos=capturePos();
  restorePos(pos);
  (ShuAI.reflowed||ShuAI.rendered)?.(current)
 }
 function flow(mode){
  if(!['scroll','paged'].includes(mode))return;
  prefs.flow=mode;savePrefs();refresh();
  if(current&&!current.loading)return savePosition()
 }
 function scrollRect(p,offset){
  const range=document.createRange();
  range.setStart(p.firstChild,offset);
  range.setEnd(p.firstChild,offset+1);
  return range.getBoundingClientRect()
 }
 function scrollOffset(p,y){
  let lo=0,hi=p.textContent.length;
  if(p.getBoundingClientRect().top>y)return 0;
  while(lo<hi){
    const mid=(lo+hi)>>1;
    if(scrollRect(p,mid).bottom>y)hi=mid;else lo=mid+1;
  }
  return lo
 }
 function scrollTop(p,offset){
  const n=p.textContent.length;
  return offset&&n?scrollRect(p,Math.min(offset,n-1)).top:p.getBoundingClientRect().top
 }
 function attach(r){
  const v=$('#viewport');
  const busy=e=>r!==current||r.loading||r.pagerPaused||dialog.open||!$('#wait').hidden||
    !$('#drawer').hidden||e.target.closest('button,a,input,textarea,select,[data-no-turn]')||
    e.ctrlKey||e.metaKey||e.altKey;
  const selected=()=>!getSelection()?.isCollapsed;
  const go=delta=>guarded(()=>turn(delta));
  let wheelSum=0,wheelDone=false,lastWheel=0,down,suppressUntil=0;
  v.addEventListener('wheel',e=>{
   if(busy(e)||selected())return;
   const horizontal=Math.abs(e.deltaX)>Math.abs(e.deltaY);
   if(!horizontal&&!r.pagination)return;
   if(r.view==='pdf'&&v.scrollWidth>v.clientWidth+2)return;
   e.preventDefault();
   const now=performance.now();
   if(now-lastWheel>175){wheelSum=0;wheelDone=false}
   lastWheel=now;
   if(wheelDone)return;
   wheelSum+=(horizontal?e.deltaX:e.deltaY)*(e.deltaMode?22:1);
   if(Math.abs(wheelSum)>=42){wheelDone=true;go(Math.sign(wheelSum))}
  },{passive:false});
  v.addEventListener('pointerdown',e=>{
   down=null;clearTimeout(r.pendingClick);
   if(busy(e)||!e.isPrimary||e.button)return;
   down={x:e.clientX,y:e.clientY,selected:selected(),touch:e.pointerType==='touch'};
  });
  v.addEventListener('pointercancel',()=>{down=null});
  v.addEventListener('pointerup',e=>{
   if(!down||busy(e))return;
   const {x,y,touch,selected:wasSelected}=down;down=null;
   const dx=e.clientX-x,dy=e.clientY-y;
   if(wasSelected||selected()||Math.hypot(dx,dy)>6)suppressUntil=performance.now()+250;
   if(touch&&r.pagination&&!wasSelected&&!selected()&&Math.abs(dx)>Math.max(52,Math.abs(dy)*1.6))go(-Math.sign(dx))
  });
  // Chrome may count a tap on the shelf cover as the first click of
  // a double tap. Only suppress repeats within this mobile viewport.
  let firstMobileClick=!!globalThis.ShuDesktop?.mobile;
  v.addEventListener('click',e=>{
    clearTimeout(r.pendingClick);
    const repeat=e.detail>1&&!firstMobileClick;
    firstMobileClick=false;
    if(repeat||busy(e)||selected()||performance.now()<suppressUntil)return;
    const x=(e.clientX-v.getBoundingClientRect().left)/v.clientWidth;
    if(x<0||x>1)return;
    const run=()=>{
     if(busy(e)||selected())return;
     if((x<.23||x>.77)&&!(r.view==='pdf'&&r.zoom>1))go(x<.23?-1:1);
     else{
      const wasVisible=reader.classList.contains('chrome-show')||$('#askMenu')?.hidden===false;
      ShuAI.toggleMenu?.();
      globalThis.setChrome?.(!wasVisible);
     }
    };
    // A double-click or text drag should select a word instead of changing the screen.
    if(e.target.closest('p'))r.pendingClick=setTimeout(run,185);
    else run()
  });
  // A covered WKWebView may postpone ResizeObserver or animation frames.
  // Coalesce the signals and re-measure once using the latest viewport.
  const needsLayout=()=>r===current&&!r.loading&&r.view==='text'&&prefs.flow!=='scroll'&&
    v.clientWidth>0&&v.clientHeight>0&&r.pageDims!==dimensions();
  const settle=()=>{
   if(r.onResize!==resize||r.resizeTimeout==null)return;
   cancelAnimationFrame(r.resizeFrame);
   clearTimeout(r.resizeTimeout);
   r.resizeFrame=r.resizeTimeout=null;
   if(needsLayout())refresh()
  };
  const resize=()=>{
   if(r.onResize!==resize||r.resizeTimeout!=null||!needsLayout())return;
   r.resizeTimeout=setTimeout(settle,180);
   r.resizeFrame=requestAnimationFrame(settle)
  };
  r.onResize=resize;
  window.addEventListener('resize',resize);
  window.addEventListener('pageshow',resize);
  document.addEventListener('visibilitychange',resize);
  r.resizeObserver=new ResizeObserver(resize);
  r.resizeObserver.observe(v);
  r.fontChanged=()=>{r.fontRevision=(r.fontRevision||0)+1;resize()};
  document.fonts?.addEventListener('loadingdone',r.fontChanged);
  document.fonts?.addEventListener('loadingerror',r.fontChanged);
  document.addEventListener('fullscreenchange',r.fontChanged);
  document.addEventListener('webkitfullscreenchange',r.fontChanged)
 }
 function detach(r){
  r.resizeObserver?.disconnect();
  r.measureStage=null;
  if(r.onResize){
   window.removeEventListener('resize',r.onResize);
   window.removeEventListener('pageshow',r.onResize);
   document.removeEventListener('visibilitychange',r.onResize);
   r.onResize=null
  }
  clearTimeout(r.resizeTimeout);
  r.resizeTimeout=null;
  if(r.fontChanged){
   document.fonts?.removeEventListener('loadingdone',r.fontChanged);
   document.fonts?.removeEventListener('loadingerror',r.fontChanged);
   document.removeEventListener('fullscreenchange',r.fontChanged);
   document.removeEventListener('webkitfullscreenchange',r.fontChanged);
   r.fontChanged=null
  }
  cancelAnimationFrame(r.resizeFrame);
  clearTimeout(r.pendingClick);
  stopMotion(r)
 }
 globalThis.ShuPager=Object.freeze({metrics,attach,detach,refresh,flow,canPaginate,restore,position,move,end,animate,scrollOffset,scrollTop,mark,locate,sentenceEnds,split})
})();
