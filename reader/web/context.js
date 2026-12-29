// Local retrieval. Apply the upper bound before scoring passages or building a prompt.
(()=>{
 'use strict';
 const order=(a,b)=>a.page-b.page||(a.para??0)-(b.para??0)||(a.offset??0)-(b.offset??0);
 function bounds(book,end,scope){
   const page=end.page;
   if(scope==='all')return {scope,first:1,last:book.pages,page};
   if(scope==='chapter'&&book.toc.length){
     // The next heading can be halfway through the same PDF page.
     let start={page:1},stop;
     for(const heading of book.toc){
       if(order(heading,end)<=0){
         if(order(heading,start)>0)start=heading;
       }else if(!stop||order(heading,stop)<0)stop=heading;
     }
     const clipped=!!(stop?.para||stop?.offset);
     const last=stop?stop.page-(clipped?0:1):book.pages;
     return {scope,first:start.page,last,page,startPara:start.para??0,startOffset:start.offset??0,
       ...(clipped?{endPara:stop.para??0,endOffset:stop.offset??0}:{})};
   }
   return {scope:'progress',first:1,last:page,page,para:end.para??Number.MAX_SAFE_INTEGER,offset:end.offset??0};
 }
 function permitted(entry,current){
   const r=entry.range;
   if(!r||r.scope!==current.scope||r.first!==current.first)return false;
   if(r.scope==='chapter')return r.last===current.last&&(r.startPara??0)===current.startPara&&
     (r.startOffset??0)===current.startOffset&&r.endPara===current.endPara&&r.endOffset===current.endOffset;
   if(r.last!==current.last)return r.last<current.last;
   if(r.scope!=='progress')return true;
   if(r.revision!==current.revision)return false;
   return r.para===current.para?r.offset<=current.offset:r.para<current.para;
 }
 // A saved conversation belongs to the page the reader asked from. Reflow,
 // OCR and the panel width can change the last character of the screen.
 // Only permitted(), never this local display rule, authorizes model input.
 function visible(entry,current,readerPage){
   if(current.scope!=='progress')return permitted(entry,current);
   return entry.range?.scope==='progress'&&(entry.origin?.page??entry.range.last)<=readerPage;
 }
 function passage(parts,n,range){
   const chapter=range.scope==='chapter',begin=chapter&&n===range.first;
   const first=begin?range.startPara??0:0;
   const stop=n===range.last?(chapter?range.endPara:range.para):undefined;
   const endOffset=chapter?range.endOffset:range.offset;
   return (parts||[]).slice(first,stop===undefined?undefined:stop+1).map((part,i)=>{
     const left=i===0&&begin?range.startOffset??0:0;
     const right=first+i===stop?endOffset:undefined;
     return part.text.slice(left,right).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g,'');
   }).join('\n').trim();
 }
 const maxFragment=1500,maxTerms=50;
 // One hit at a higher priority outweighs every possible lower-priority hit.
 const priority=maxTerms+1;
 function terms(query){
   const tokens=new Map();
   function add(word,weight){
     if(word&&word.length<=maxFragment&&tokens.size<maxTerms)tokens.set(word,Math.max(weight,tokens.get(word)||0));
   }
   const lower=query.toLowerCase();
   for(const quote of lower.match(/「[^「」]+」|『[^『』]+』|“[^“”]+”|‘[^‘’]+’|《[^《》]+》|"[^"]+"|'[^']+'/gu)||[]){
     add(quote.slice(1,-1).trim(),priority**3);
   }
   for(const word of lower.match(/[\p{Script=Han}]+|[a-z0-9]{2,}/gu)||[]){
     add(word,priority**2);
     if(/\p{Script=Han}/u.test(word)){
       // Keep short runs within unspaced questions such as “白鹭洲后面是什么”.
       const chars=Array.from(word);
       for(let i=1;i<chars.length&&tokens.size<maxTerms;i++){
         add(chars[i-1]+chars[i],1);
         if(i>=2)add(chars[i-2]+chars[i-1]+chars[i],priority);
       }
     }
     if(tokens.size>=maxTerms)break;
   }
   return [...tokens];
 }
 // Keep a matching word on one side of the cut. Otherwise both halves
 // score zero and an older page can fall out of the 12 passages entirely.
 function fragmentEnd(text,start,keywords,span){
   let end=Math.min(start+maxFragment,text.length);
   if(end===text.length)return end;
   // A term straddling this edge starts at most (length - 1) units earlier.
   // Fold ASCII only to preserve offsets in the original UTF-16 text.
   const from=end-span;
   const edge=text.slice(from,end+span).replace(/[A-Z]/g,c=>c.toLowerCase());
   for(const [word] of keywords){
     const i=edge.lastIndexOf(word,span-1);
     if(i>=0&&i+word.length>span)end=Math.min(end,from+i);
   }
   if(/[\uD800-\uDBFF]/.test(text[end-1]))end--;
   return end;
 }
 async function collect(range,read,query,signal,progress=()=>{}){
   const keywords=terms(query);
   const span=Math.max(0,...keywords.map(([word])=>word.length-1));
   const candidates=[];
   const {page,first,last}=range;
   let count=0;
   // Walk from the current page toward earlier text first. Keep memory bounded even on long books.
   for(let i=0;i<=last-first;i++){
     signal?.throwIfAborted();
     const n=i<=page-first?page-i:first+i;
     const parts=await read(n);
     signal?.throwIfAborted();
     progress(++count,last-first+1);
     const text=passage(parts,n,range);
     if(!text)continue;
     const chunks=[];
     // Cap each fragment, prefer the end of the visible page and matching passages.
     for(let start=0;start<text.length;){
       const end=fragmentEnd(text,start,keywords,span);
       const fragment=text.slice(start,end),lower=fragment.toLowerCase();
       const matches=keywords.reduce((sum,[term,weight])=>sum+(lower.includes(term)?weight:0),0);
       const proximity=1/(1+Math.abs(n-page));
       const score=n===page&&end===text.length?Infinity:matches+proximity;
       chunks.push({page:n,text:fragment,score,start});
       if(chunks.length>4){chunks.sort((a,b)=>b.score-a.score);chunks.pop()}
       start=end;
     }
     candidates.push(...chunks.sort((a,b)=>b.score-a.score).slice(0,4));
     candidates.sort((a,b)=>b.score-a.score);candidates.splice(12);
     if(i%16===15)await new Promise(done=>setTimeout(done,0));
   }
   let left=13000;
   return candidates.filter(c=>{if(c.text.length>left)return false;left-=c.text.length;return true})
     .sort((a,b)=>a.page-b.page||a.start-b.start).map(({page,text})=>({page,text}));
 }
 globalThis.ShuContext=Object.freeze({bounds,collect,permitted,visible});
})();
