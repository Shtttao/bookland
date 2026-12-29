// Chapter boundaries and all stored positions use the PDF's own page, paragraph
// and UTF-16 offset. Window paragraph indices never leave the rendering layer.
(() => {
 'use strict';
 const compare=(a,b)=>a.page-b.page||(a.para||0)-(b.para||0)||(a.offset||0)-(b.offset||0);
 const key=s=>s.normalize('NFKC').replace(/[\s·•.、:：()（）「」《》]/gu,'').toLowerCase();
 const start=page=>({page,para:0,offset:0,ratio:0});
 const limit=5000;
 // Use printed contents only as evidence. A printed number often excludes
 // the cover and front matter. Anchor to the actual matching body block.
 function printed(parts){
   const names=[];
   for(const part of parts){
     const m=part.text.trim().normalize('NFKC').match(/^(.{2,72}?)\s*(?:[.·…⋯•]{2,}|\s{3,})\s*\d{1,6}$/u);
     if(m)names.push(key(m[1]));
   }
   if(names.length>=2||parts.some(p=>/^(?:目\s*录|目\s*錄|contents)$/iu.test(p.text.trim())))return names;
   return [];
 }
 function discover(page,parts,known){
   const candidates=[];
   if(printed(parts).length>=2)return candidates;
   for(let para=0;para<parts.length&&candidates.length<limit;para++){
     const part=parts[para],title=part.text.trim();
     if(!title||title.length>85||/[.…·]{2,}\s*\d+\s*$|[。？！；!?;]$/u.test(title))continue;
     const numbered=part.heading&&/^(?:\d{1,2}(?:\.\d{1,3}){1,3}\s+|[一二三四五六七八九十百]+、)\S/.test(title);
     if(!PageText.chapter(title)&&!numbered&&!known?.has(key(title)))continue;
     // A short running label like "书名 | 02 | 小节" above the title belongs
     // to the new chapter too. Preserve it, never append it to the previous one.
     const lead=para===1&&!candidates.length&&parts[0].text.trim();
     const prefix=lead&&lead.length<=64&&!/[。！？；]/u.test(lead)&&
       (/(?:^|\s)[|/／｜·]\s*[^|/／｜·]*\d+[^|/／｜·]*[|/／｜·](?:\s|$)/u.test(lead)||
        /^\d{1,4}\s*[|/／｜·]\s*\p{L}/u.test(lead));
     candidates.push({page,para:prefix?0:para,offset:0,title,auto:true,depth:/^第.*?节/.test(title)||numbered?1:0});
   }
   return candidates
 }
 // A physical position, not the displayed title, identifies a chapter.
 // Repeated subheadings such as 第一节 may occur in multiple chapters.
 function merge(existing,candidates){
   const slot=t=>[t.page,t.para||0,t.offset||0].join('/');
   const label=t=>t.page+'/'+key(t.title);
   const locations=new Map(),duplicate=new Set();
   for(const item of existing){
     if(locations.has(label(item)))duplicate.add(label(item));
     locations.set(label(item),item);
   }
   locations.clear();
   for(const item of candidates){
     const name=label(item);
     if(locations.has(name))duplicate.add(name);else locations.set(name,item);
   }
   const merged=existing.map(item=>{
     if(item.manual)return item;
     const found=locations.get(label(item));
     if(Number.isInteger(item.para)){
       if(!found||duplicate.has(label(item))||(!item.auto&&(item.offset||found.para!==0))||slot(item)===slot(found))return item;
       return {...item,para:found.para||0,offset:found.offset||0};
     }
     return found&&(found.para||found.offset)?{...item,para:found.para||0,offset:found.offset||0}:item;
   });
   const occupied=new Set(merged.map(slot));
   const manual=new Set(existing.filter(t=>t.manual&&!Number.isInteger(t.para)).map(label));
   for(const candidate of candidates){
     if(merged.length>=limit)break;
     const id=slot(candidate);
     if(!key(candidate.title)||occupied.has(id)||manual.has(label(candidate)))continue;
     occupied.add(id);merged.push(candidate);
   }
   return merged.sort(compare)
 }
 function current(toc,pos){
   let best=null;
   for(const t of toc)if(compare(t,pos)<=0&&(!best||compare(t,best)>=0))best=t;
   return best
 }
 function pageParts(r,n){
   return r.chapterWindow?r.chapterWindow.pages.get(n)||null:n===r.book.pos.page?r.parts:null
 }
 function source(r,pos,end=false){
   const w=r.chapterWindow,spans=w?.map[pos.para];
   if(!spans)return pos;
   const offset=pos.offset??Math.round((pos.ratio||0)*r.parts[pos.para].text.length);
   const span=spans.findLast(s=>end?s.at<offset:s.at<=offset)||spans[0];
   const absolute=span.from+Math.max(0,Math.min(span.length,offset-span.at));
   const size=w.pages.get(span.page)[span.para].text.length;
   const mapped={...pos,page:span.page,para:span.para,offset:absolute};
   if('ratio' in pos)mapped.ratio=absolute/Math.max(1,size);
   return mapped
 }
 function local(r,pos){
   const w=r.chapterWindow;
   if(!w)return pos;
   const text=w.pages.get(pos.page)?.[pos.para]?.text;
   const offset=pos.offset??Math.round((pos.ratio||0)*(text?.length||0));
   for(const [i,spans] of w.map.entries()){
     for(const span of spans)if(span.para===pos.para&&span.page===pos.page){
       const rel=span.at+Math.min(span.length,Math.max(0,offset-span.from));
       return {...pos,para:i,offset:rel,ratio:rel/Math.max(1,r.parts[i].text.length)}
     }
   }
   return {...pos,para:0,offset:0,ratio:0}
 }
 // Fixed nominal cuts keep forward, reverse and bookmark navigation in
 // agreement. The nominal cut can move forward by less than one stride.
 // Even a direct jump into a borrowed tail then needs only one look back.
 const fits=parts=>parts?.length>0&&parts.length<=240&&parts.reduce((n,p)=>n+p.text.length,0)<=8000;
 const connects=(a,b)=>PageText.connects(a,b,true);
 function chapterPoint(t,parts){
   if(!t.manual||(!t.anchor&&!t.context)||!fits(parts))return t;
   return globalThis.ShuPager?.locate?.(t,parts,true)||t
 }
 // Use the already loaded source pages in the drawer and in question bounds.
 // Do not mutate saved entries or load extra pages just to show a label.
 function locatedToc(r){
   return r.book.toc.map(t=>t.manual?chapterPoint(t,pageParts(r,t.page)):t)
 }
 async function windowFor(book,target,original,read){
   if(!original?.length)return null;
   // Resolve manual boundaries on the source page before choosing a chapter.
   // Stored offsets belong to the edition in which the chapter was saved.
   const toc=book.toc.map(t=>t.page===target.page?chapterPoint(t,original):t);
   const chapter=current(toc,target)||start(1);
   let next=start(book.pages+1);
   for(const t of toc)if(compare(t,target)>0&&compare(t,next)<0)next=t;
   const reflow=!!original[0].reflow, stride=reflow?3:4;
   const cache=new Map([[target.page,original]]);
   async function get(p){
     if(!cache.has(p))cache.set(p,await read(p));
     const page=cache.get(p);
     return fits(page)&&!!page[0].reflow===reflow?page:null
   }
   async function cut(p){
     if(p===chapter.page)return chapter;
     if(p>next.page||p===next.page&&!next.para&&!next.offset)return next;
     if(!fits(original))return start(p);
     const head=await get(p);
     if(!head||head[0].heading||head[0].indent)return start(p);
     const tail=await get(p-1);
     if(!tail||!connects(tail.at(-1),head[0]))return start(p);
     // Ordinarily borrow the first paragraph. A page with only one
     // paragraph may itself end mid-clause. Carry its suffix forward at a
     // real stop, or look one page farther if even the first clause wraps.
     let prefix=tail.at(-1).text;
     for(let n=p;n<=p+1;n++){
       const raw=await get(n);
       let i=0;
       while(i+1<raw.length&&raw[i+1].continued&&!raw[i+1].heading)i++;
       if(i+1<raw.length){
         const end={...start(n),para:i+1};
         return compare(end,next)>0?next:end
       }
       const nextPage=start(n+1);
       if(compare(nextPage,next)>=0)return next;
       const following=await get(n+1);
       if(!following||!connects(raw[i],following[0]))return nextPage;
       for(let j=i;j>=0;j--){
         const text=raw[j].text;
         const left=(j?raw[j-1].text:prefix).slice(-8);
         const right=(raw[j+1]||following[0]).text.slice(0,8);
         const stops=globalThis.ShuPager?.sentenceEnds?.(left+text+right)||[];
         const point=stops.findLast(x=>x>=left.length&&x<=left.length+text.length);
         if(point===undefined)continue;
         const offset=point-left.length;
         if(offset===text.length)return j===i?nextPage:{...start(n),para:j+1};
         return {...start(n),para:j,offset};
       }
       prefix=raw[i].text;
     }
     return start(p+2)
   }
   let begin=chapter.page+Math.floor((target.page-chapter.page)/stride)*stride;
   let boundary=await cut(begin),stop;
   if(compare(target,boundary)<0){
     // Direct jump into the first paragraph borrowed by the preceding window.
     stop=boundary;begin-=stride;boundary=await cut(begin);
   }else stop=await cut(begin+stride);
   const pages=new Map([[target.page,original]]);
   const last=stop.page-(stop.para||stop.offset?0:1);
   if(fits(original)){
     for(const direction of [-1,1]){
       for(let p=target.page+direction;p>=boundary.page&&p<=last;p+=direction){
         const found=await get(p);
         if(!found)break;
         pages.set(p,found);
       }
     }
   }
   const first=Math.min(...pages.keys()),final=Math.max(...pages.keys());
   if(first>boundary.page)boundary=start(first);
   if(final<last)stop=start(final+1);
   // Adjacent chapters may start midway through an already loaded page.
   // Keep the original page window, never fetch a page just for a bookmark.
   if(boundary.page!==target.page)boundary=chapterPoint(boundary,pages.get(boundary.page));
   if(stop.page!==target.page)stop=chapterPoint(stop,pages.get(stop.page));
   // A stale chapter mark at or past the end of a page must not reopen it.
   if(stop.page===final){
     const raw=pages.get(final),i=stop.para||0;
     if(i>=raw.length||i===raw.length-1&&stop.offset>=raw[i].text.length)stop=start(final+1);
   }
   const map=[],parts=[];
   let previous=null;
   for(let page=first;page<=final;page++){
     const raw=pages.get(page);
     for(let para=0;para<raw.length;para++){
       const part=raw[para],item={page,para};
       if(compare({...item,offset:part.text.length},boundary)<=0||compare(item,stop)>=0)continue;
       const from=page===boundary.page&&para===(boundary.para||0)?boundary.offset||0:0;
       const to=page===stop.page&&para===(stop.para||0)?stop.offset||0:part.text.length;
       const text=part.text.slice(from,to);
       if(!text)continue;
       const span={page,para,from,length:text.length,at:0};
       const prev=parts.at(-1);
       // Keep source offsets unchanged. The next page can begin with a
       // one-character tail or closing quote, even after a very short line.
       const join=previous&&prev&&(previous.page===page?
         part.continued&&!prev.heading&&!part.heading:connects(pages.get(previous.page)[previous.para],part));
       const pad=join?PageText.spaceBetween(prev.text,text):'';
       if(join){
         span.at=prev.text.length+pad.length;
         prev.text+=pad+text;prev.full=part.full;map.at(-1).push(span);
       }else{
         const item={...part,text};
         if(from)item.continued=true;
         parts.push(item);map.push([span]);
       }
       previous=span;
     }
   }
   if(!parts.length||!map.some(row=>row.some(s=>s.page===target.page)))return null;
   if(first>chapter.page&&first>=begin&&!boundary.para&&!boundary.offset){
     const prior=await get(first-1);
     if(prior&&connects(prior.at(-1),parts[0]))parts[0].continued=true;
   }
   let before=null,after=null;
   if(boundary.offset>0)before={...start(first),para:boundary.para||0,offset:boundary.offset-1};
   else if(boundary.para>0)before={...start(first),para:boundary.para-1,offset:Math.max(0,(pages.get(first)[boundary.para-1]?.text.length||1)-1)};
   else if(first>1)before={...start(first-1),previousTail:true};
   if(stop.page<=book.pages)after={...start(stop.page),para:stop.para||0,offset:stop.offset||0};
   if(before)before.lastScreen=true;
   return {pages,parts,map,before,after,chapter}
 }
 function destination(r,delta){
   return delta<0?r.chapterWindow.before:r.chapterWindow.after
 }
 globalThis.ShuChapters=Object.freeze({compare,current,discover,printed,key,merge,source,local,pageParts,locatedToc,windowFor,destination});
})();
