// Offline verification of immutable page editions. Nothing here uses a model,
// a network connection, or a full-book string. The evidence is private to IDB.
(()=>{
 'use strict';
 const sleep=ms=>new Promise(done=>setTimeout(done,ms));
 const compact=t=>t.replace(/\s/gu,'');
 const body=blocks=>compact(blocks.map(b=>b.text).join(''));
 const version=4;
 const keyFor=edition=>'proof-'+version+'-'+edition.key;
 const validBox=b=>Array.isArray(b)&&b.length===4&&b.every(Number.isFinite)&&b[2]>0&&b[3]>0;
 const near=(a,b)=>validBox(a)&&validBox(b)&&Math.abs(a[1]+a[3]/2-b[1]-b[3]/2)<Math.max(a[3],b[3])*.55;
 function consensus(change,regions){
   const {parts,scores,after,box}=change;
   if(!Array.isArray(parts)||parts.length<2||!Array.isArray(scores)||!after||!validBox(box))return false;
   const scales=new Set();
   for(const p of parts){
     const region=regions.find(r=>r.part===p);
     if(!(p>0&&region?.side>=2048))continue;
     const match=region.lines?.some(row=>near(row.box,box)&&compact(row.text)===compact(after)&&row.confidence>=.90);
     if(match)scales.add(region.side);
   }
   return scales.size>=2;
 }
 // Changes must reconstruct the exact entire proposed body. An accepted
 // change can never implicitly remove neighbouring text or a repeated line.
 function additive(before,after){
   // Two resolutions of the same OCR engine can share a substitution.
   // Never erase or replace an existing printed character on that evidence.
   const a=Array.from(compact(before)),b=Array.from(compact(after));
   if(b.length!==a.length+1)return false;
   let i=0;
   while(i<a.length&&a[i]===b[i])i++;
   if(!i||i===a.length||b[i]===b[i-1]||b[i]===b[i+1])return false;
   return a.slice(i).every((ch,j)=>ch===b[i+1+j]);
 }
 // Multiple separated columns on many rows can turn a correction table
 // into nonsense. Do not replace its stored OCR or switch an open session.
 function parallelRows(proof){
   const boxes=proof.baseline.layout;
   if(proof.image.kind!=='scan'||!Array.isArray(boxes)||boxes.length<12||
      boxes.length>1024||!boxes.every(validBox))return false;
   const ys=[];
   for(let i=1;i<boxes.length;i++){
     const a=boxes[i],mid=a[1]+a[3]/2;
     if(mid<.115||mid>.92||ys.some(t=>Math.abs(t-mid)<.014))continue;
     for(let j=i-1;j>=Math.max(0,i-12);j--){
       const b=boxes[j];
       if(Math.abs(mid-b[1]-b[3]/2)>.48*Math.min(a[3],b[3]))continue;
       if(a[0]+a[2]<b[0]+.015||b[0]+b[2]<a[0]+.015){ys.push(mid);break}
     }
     if(ys.length>=6)return true;
   }
   return false;
 }
 function corrected(source,data,book,format){
   const {proof}=data,n=source.number;
   if(book.ocr?.[n]?.trim())return {decision:'manual'};
   if(source.ocr&&source.lines&&!source.edits&&parallelRows(proof))return {decision:'original-page'};
   if(!proof.changes.length)return {decision:proof.issues.length?'preserved':'verified'};
   if(!source.ocr||!source.lines||!source.blocks.length||source.edits&&Object.keys(source.edits).length)
     return {decision:'protected'};
   const initial=proof.baseline.text.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
   const from=PageText.readingLines(proof.baseline.text,proof.baseline.layout);
   if(body(from)!==body(source.blocks))return {decision:'different-source'};
   const proposal=initial.slice();
   for(const change of [...proof.changes].sort((a,b)=>b.line-a.line)){
     const i=change.line-1;
     if(!Number.isInteger(i)||i<0||i>initial.length||!consensus(change,proof.regions))return {decision:'uncertain'};
     if(change.kind==='insert'){
       if([proposal[i],proposal[i-1]].includes(change.after))return {decision:'repeat-risk'};
       proposal.splice(i,0,change.after);
     }else if(change.kind==='replace'&&initial[i]===change.before&&proposal[i]===change.before){
       if(!additive(initial[i],change.after))return {decision:'needs-independent-evidence'};
       proposal[i]=change.after;
     }else return {decision:'unaligned'};
   }
   if(compact(proposal.join(''))!==compact(data.text))return {decision:'extra-delta'};
   const blocks=PageText.readingLines(data.text,data.layout);
   if(!blocks.length||body(blocks)===body(source.blocks))return {decision:'unchanged'};
   const update={...source,blocks};
   const a=format(source)||[],b=format(update)||[];
   // Keep the original paragraph IDs, chapter entries and protected passages.
   if(a.length!==b.length||a.some((v,i)=>!!v.heading!==!!b[i].heading||v.heading&&v.text!==b[i].text))
     return {decision:'structure'};
   if((book.marks||[]).some(m=>m.page===n&&m.offset&&a[m.para]?.text!==b[m.para]?.text)||
      book.pos?.page===n&&book.pos.offset&&a[book.pos.para]?.text!==b[book.pos.para]?.text)
     return {decision:'anchored'};
   return {decision:'applied',update};
 }
 function seam(left,right,book,page){
   if(page===1)return 'start';
   if(!left?.length||!right?.length)return 'original';
   if(book.toc?.some(t=>t.page===page&&!t.para&&!t.offset))return 'chapter';
   const a=left.at(-1),b=right[0];
   // Repeated speech and running titles can be intentional. Do not delete them.
   if(a.text.length>=6&&a.text===b.text)return 'retained-repeat';
   return PageText.connects(a,b,true)?'continued':'separate';
 }
 globalThis.ShuProofreader=function({record,fetchPage,format,write,committed,enqueue,checkPressure,pressureFailure,canYield,publish,forget}){
   const jobs=new Map(),sessions=new WeakMap();
   let library=[],enabled=true,until=0;
   const eligible=(b,r)=>globalThis.shuyuProofConfig&&globalThis.ShuWorker?.available&&globalThis.ShuFiles&&
     !b.shelfOnly&&r?.state==='done'&&r.active?.key&&r.completed===b.pages&&r.total===b.pages;
   function changed(b){
     try{publish(b)}catch(e){console.error(e)}
   }
   function cancel(id){
     const j=jobs.get(id);
     if(j){jobs.delete(id);clearTimeout(j.timer);j.control.abort()}
   }
   function check(job){
     const r=record(job.book.id);
     if(jobs.get(job.book.id)!==job||r?.active?.key!==job.edition||r.state!=='done')
       throw new DOMException('后台复核已暂停','AbortError');
     return r
   }
   async function save(j,patch,update){
     const r=check(j);
     const proofread={...j.progress,...patch};
     await write(r.id,{...r,proofread},update);
     check(j);j.progress=proofread;
     changed(j.book);
   }
   function schedule(j,ms){
     j.timer=setTimeout(()=>{if(jobs.get(j.book.id)===j)enqueue(j)},ms);
   }
   function start(b,manual=false,launch=false){
     const id=b.id,r=record(id);
     if(!eligible(b,r)||!enabled&&!manual||jobs.has(id))return;
     const key=keyFor(r.active);
     const old=r.proofread?.key===key?r.proofread:null;
     if(launch&&globalThis.shuyuProofConfig.only&&globalThis.shuyuProofConfig.only!==id)return;
     if(old&&(['done','reverted'].includes(old.state)||!manual&&
        (old.state==='error'||old.state==='paused'&&!old.pressure&&!old.disabled)))return;
     const progress={key,version,total:b.pages,completed:0,changed:0,originalFlags:0,manual:0,
       preserved:0,corrections:0,seams:0,pauseCount:0,autoResumes:0,...old,
       restarts:!manual&&launch&&old?.state==='working'?(old.restarts||0)+1:manual?0:old?.restarts||0};
     if(manual||old?.disabled)Object.assign(progress,{recovery:null,failedAt:null,pressure:false,disabled:false});
     if(!progress.pressure)Object.assign(progress,{state:'queued',detail:'等待本机复核'});
     const job={book:b,edition:r.active.key,progress,control:new AbortController()};
     jobs.set(id,job);
     schedule(job,manual?0:launch?1800:650);
     changed(b);
   }
   // The local reader can also accept a human/Agent transcription of a
   // *visible* line. Require an exact edition and page fingerprint, bounded
   // distance from that specific optical observation, and ordered coordinates.
   function nearText(a,b){
     a=Array.from(compact(a));b=Array.from(compact(b));
     if(!b.length||Math.max(a.length,b.length)>160)return false;
     let prev=Array.from({length:b.length+1},(_,i)=>i);
     for(const x of a){
       const next=[prev[0]+1];
       for(let j=0;j<b.length;j++)
         next.push(Math.min(prev[j]+(b[j]===x?0:1),next[j]+1,prev[j+1]+1));
       prev=next;
     }
     return prev[b.length]<=Math.min(10,Math.max(1,Math.floor(b.length*.34)));
   }
   async function reviewedPage(b,original,proof,c){
     const n=original.number;
     if(c.original!==await digest(original.blocks.map(t=>t.text).join('\n'))||
        !Array.isArray(c.rows)||!c.rows.length||c.rows.length>96||proof.image.kind!=='scan')return;
     const texts=[],boxes=[],insertions=new Set(),base=proof.baseline;
     const at=base.layout,src=base.text.split('\n');
     if(!at||at.length!==src.length||!at.every(validBox))return;
     if(body(PageText.readingLines(base.text,at))!==body(original.blocks))return;
     let i=0,y=-1,previousSource=-1;
     for(const line of c.rows){
       let text,box;
       if(typeof line==='number'){
         if(line!==i||i>=src.length)return;
         text=src[i];box=at[i++];
       }else{
         const r=proof.regions.find(r=>r.part===line?.part)?.lines?.[line?.observation];
         if(!r||!validBox(r.box)||await digest(r.text)!==line.observed)return;
         text=line.transcript??r.text;
         if(typeof text!=='string'||/[\u0000-\u001f\u007f\u2028\u2029]/u.test(text)||!nearText(r.text,text))return;
         if(line.insert===true){
           if(text.length<2||at.some(b=>near(b,r.box)))return;
           box=r.box;insertions.add(text);
         }else{
           if(line.line!==i||!near(at[i],r.box)||!nearText(src[i],text))return;
           box=at[i++];
         }
       }
       const mid=box[1]+box[3]/2;
       // A printed running title and its page number often share a band.
       // Only existing, disjoint pieces may share it. An insertion must
       // always be a distinct row, and every original index stays in order.
       const source=line?.insert===true?-1:i-1;
       const last=previousSource<0?boxes.at(-1):at[previousSource];
       const paired=source>0&&previousSource>=0&&near(last,box)&&
         (last[0]+last[2]<=box[0]||box[0]+box[2]<=last[0]);
       // OCR may emit an unchanged top folio after the title. It is not
       // a legal insertion anchor. Keep every original index in its slot.
       const lateFolio=typeof line==='number'&&mid<.115&&mid+.01<y&&
         /^\d{1,5}$/.test(text)&&box[2]<.12&&last&&last[1]>box[1]+box[3];
       if(mid<=y+.002&&!paired&&!lateFolio)return;
       if(lateFolio){texts.push(text);boxes.push(box);continue}
       previousSource=source;
       texts.push(text);boxes.push(box);y=mid;
     }
     if(i!==src.length)return;
     const blocks=PageText.readingLines(texts.join('\n'),boxes);
     if(body(blocks)===body(original.blocks))return;
     // Recover a missing, independently located heading without permitting
     // a change to any pre-existing title or a reclassification of its text.
     const titles=list=>list.filter(v=>v.heading).map(v=>v.text);
     const retained=titles(original.blocks);
     function changedTitle(list){
       let i=0;
       for(const title of list){
         if(title===retained[i])i++;
         else if(!insertions.has(title))return true;
       }
       return i!==retained.length;
     }
     if(changedTitle(titles(blocks)))return;
     return {...original,blocks};
   }
   // Local optical corrections can only affect observed, coordinate-matched text.
   // Both strings and the immutable edition must match the operator's evidence.
   const digest=async text=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text))),v=>v.toString(16).padStart(2,'0')).join('');
   // In some scans the chapter number and its title are separate, adjacent
   // observations. Keep the original prefix and paragraph. A suffix needs
   // both a matching right-hand image and an independent source outline.
   async function extendHeading(book,n,proof,updated,tail){
     const baseline=proof.baseline, index=tail?.line, suffix=tail?.transcript;
     if(!Number.isInteger(index)||typeof suffix!=='string'||suffix.length<2||
        suffix.length>64||/[\u0000-\u001f\u007f\u2028\u2029]/u.test(suffix))return;
     const left=baseline.layout?.[index],text=baseline.text.split('\n')[index];
     const row=proof.regions.find(r=>r.part===tail.part)?.lines?.[tail.observation];
     if(!row||!near(left,row.box)||row.box[0]<left[0]+left[2]||row.box[0]>left[0]+left[2]+.12||
        await digest(row.text)!==tail.observed||!nearText(row.text,suffix))return;
     const matches=updated.blocks.filter(b=>b.text===text&&(b.heading||(b.indent&&text.length<=16)));
     const full=text+(matches[0]?.heading?'　':'')+suffix;
     if(matches.length!==1||updated.blocks.some(b=>compact(b.text)===compact(suffix)))return;
     if(!book.toc?.some(t=>t.page===n&&!t.auto&&typeof t.title==='string'&&
         compact(t.title).replace(/\u0000/g,'').startsWith(compact(full))))return;
     if(!matches[0].heading&&!book.toc.some(t=>t.page===n&&!t.auto&&
         typeof t.title==='string'&&compact(t.title).replace(/\u0000/g,'')===compact(full)))return;
     matches[0].text=full;
     return {text,full};
   }
   async function adjudicate(b,manifest){
     const id=b.id,r=record(id),p=r?.proofread;
     if(!eligible(b,r)||p?.state!=='done'||!manifest||manifest.id!==id||
        manifest.edition!==r.active.key||manifest.version!==version||
        !Array.isArray(manifest.choices)||manifest.choices.length>2000)return;
     const grouped=new Map();
     for(const entry of manifest.choices){
       const n=entry?.page;
       if(!Number.isInteger(n)||n<1||n>r.total)return;
       if(!grouped.has(n))grouped.set(n,[]);
       grouped.get(n).push(entry);
     }
     for(const [n,choices]of grouped){
       if(record(id)?.active!==r.active||jobs.has(id)||record(id).proofread.state!=='done')break;
       const original=await fetchPage(id,r.active.key,n),item=await fetchPage(id,p.key,n);
       if(!original?.ocr||!original.lines||!item?.proof||item.judged||b.ocr?.[n]?.trim()||
         original.edits&&Object.keys(original.edits).length)continue;
       const prior=await fetchPage(id,'applied-'+p.key,n);
       const undo=choices.length===1&&choices[0].revert===true;
       if(undo&&!prior)continue;
       const visual=choices.length===1&&choices[0].visual===true;
       const updated=visual?await reviewedPage(b,original,item.proof,choices[0]):structuredClone(undo?original:prior||original);
       if(!updated)continue;
       const tail=visual&&choices[0].titleTail;
       const extended=tail&&await extendHeading(b,n,item.proof,updated,tail);
       if(tail&&!extended)continue;
       const lines=new Set();
       let valid=true;
       if(!undo&&!visual)for(const c of choices){
         const baseline=item.proof.baseline,region=item.proof.regions.find(a=>a.part===c.part&&a.part>0);
         const box=baseline.layout?.[c.line],before=baseline.text.split('\n')[c.line];
         const row=region?.lines?.[c.observation],after=row?.text;
         if(!before||!after||after===before||!near(box,row.box)||Math.abs(box[0]-row.box[0])>.05||
            await digest(before)!==c.from||await digest(after)!==c.to){valid=false;break}
         const candidates=updated.blocks.filter(v=>v.text===before);
         if(candidates.length!==1||candidates[0].heading||lines.has(c.line)){valid=false;break}
         const a=Array.from(before),z=Array.from(after);
         let prefix=0,suffix=0;
         while(prefix<Math.min(a.length,z.length)&&a[prefix]===z[prefix])prefix++;
         while(suffix<Math.min(a.length,z.length)-prefix&&a.at(-1-suffix)===z.at(-1-suffix))suffix++;
         if(a.length<5||a.length>200||Math.max(a.length,z.length)-prefix-suffix>1){valid=false;break}
         candidates[0].text=after;lines.add(c.line);
       }
       if(!valid)continue;
       const a=format(original,r.active)||[],z=format(updated,r.active)||[];
       if(!undo){
         const structure=a.length!==z.length||a.some((v,i)=>!!v.heading!==!!z[i].heading||v.heading&&v.text!==z[i].text);
         if(structure&&!visual)continue;
         const anchors=[b.pos,...b.marks||[],...b.toc||[]];
         const fixedHeading=m=>extended&&(b.toc||[]).includes(m)&&!m.offset&&
           a[m.para]?.heading&&z[m.para]?.heading&&a[m.para].text===extended.text&&
           z[m.para].text===extended.full;
         if(anchors.some(m=>m?.page===n&&(m.offset||Number.isInteger(m.para))&&a[m.para]?.text!==z[m.para]?.text&&!fixedHeading(m)))continue;
       }
       const current=record(id);
       if(current?.active!==r.active||current.proofread.state!=='done'||jobs.has(id)||b.ocr?.[n]?.trim())break;
       const old=current.proofread;
       const proofread={...old,changed:old.changed+(undo?-1:prior?0:1),
         adjudicated:(old.adjudicated||0)+choices.length};
       await write(id,{...current,proofread},pages=>{
         pages.put({...item,judged:choices,decision:undo?'restored':'confirmed'},[id,p.key,n]);
         pages.put(updated,[id,'applied-'+p.key,n]);
       });
       forget(id);
       await sleep(15);
     }
     changed(b);
   }
   async function init(books){
     library=books;enabled=typeof prefs==='undefined'||prefs.autoProofread!==false;
     const config=globalThis.shuyuProofConfig;
     if(config?.choices&&config.only){
       const book=books.find(b=>b.id===config.only);
       if(book)try{
         const data=Uint8Array.from(atob(config.choices),c=>c.charCodeAt(0));
         await adjudicate(book,JSON.parse(new TextDecoder().decode(data)));
       }catch(e){console.error('本机复核确认记录不可用，已保留原版',e.name)}
     }
     for(const b of books)start(b,false,true);
   }
   async function stop(b,disabled=false){
     const id=b.id,job=jobs.get(id);
     if(!job)return false;
     cancel(id);
     await committed(id)?.catch(()=>{});
     const r=record(id);
     if(r?.state==='done'&&r.active?.key===job.edition&&!jobs.has(id)&&r.proofread?.state!=='done'){
       const p=r.proofread?.key===job.progress.key?r.proofread:job.progress;
       await write(id,{...r,proofread:{...p,state:'paused',pressure:false,disabled,detail:'本机复核已暂停'}});
       changed(b)
     }
     return true
   }
   async function setEnabled(on){
     enabled=!!on;
     if(!on){for(const j of [...jobs.values()])await stop(j.book,true)}
     else for(const b of library)start(b)
   }
   async function resume(b){
     const j=jobs.get(b.id);
     if(j?.progress.pressure)cancel(b.id);
     if(!jobs.has(b.id)){await committed(b.id);start(b,true)}
   }
   async function rollback(b){
     const r=record(b.id);
     if(!eligible(b,r)||r.proofread?.state!=='done'||!(r.proofread.changed||r.proofread.originalPages?.length)||jobs.has(b.id))return;
     await write(b.id,{...r,proofread:{...r.proofread,state:'reverted',detail:'已还原初次识别'}});
     forget(b.id);changed(b)
   }
   // Pin an open reader to its current text, even if the last proof arrives
   // during a turn. Never force a reload, replace a selection or steal focus.
   function pin(book,r){
     if(!r?.active)return null;
     const p=r.proofread;
     const key=p?.state==='done'&&(p.changed||p.originalPages?.length)&&p.key===keyFor(r.active)?p.key:null;
     if(typeof current==='undefined'||!current||current.book!==book)return key;
     const old=sessions.get(current);
     if(old?.edition===r.active.key)return old.key;
     sessions.set(current,{edition:r.active.key,key});return key;
   }
   async function overlay(b,key,n,source){
     if(!key||b.ocr?.[n]?.trim())return source;
     return await fetchPage(b.id,'applied-'+key,n)||source;
   }
   async function run(j){
     const b=j.book,id=b.id;
     if(jobs.get(id)!==j)return;
     let worker;
     try{
       const r=check(j),ed=r.active;
       let p=j.progress;
       if(p.restarts>=3)throw Error('上次复核多次中断，进度已保留。');
       const remaining=Math.max(p.recovery?.deadline||0,until)-Date.now();
       if(remaining>0){schedule(j,remaining);return}
       const gate=()=>checkPressure({completed:j.progress.completed,total:b.pages});
       await gate();check(j);
       await save(j,{state:'working',pressure:false,autoResumes:p.autoResumes+Number(!!p.pressure),detail:'本机后台复核'});
       const view=row=>format(row,ed);
       let prev=null;
       if(p.completed){
         const before=await fetchPage(id,ed.key,p.completed);
         if(!before)throw Error('上页识别记录缺失，已暂停复核。');
         prev=view(await overlay(b,p.key,p.completed,before));
       }
       if(p.completed<b.pages)worker=await ShuWorker.open(b,j.control.signal,true,p.completed+1);
       for(let n=p.completed+1;n<=b.pages;n++){
         await gate();check(j);
         const source=await fetchPage(id,ed.key,n);
         if(source?.number!==n)throw Error('原页识别记录缺失，已保留原版。');
         check(j);
         const data=await worker.proofread(n);
         check(j);
         const proof=data.proof;
         if(data.page!==n||typeof data.text!=='string'||typeof proof?.baseline?.text!=='string'||
           !proof.image||!Array.isArray(proof.changes)||!Array.isArray(proof.issues)||!proof.regions?.length)
           throw Error('原图复核结果不完整，已保留进度。');
         const {decision,update}=corrected(source,data,b,view);
         const page=view(update||source);
         const boundary=seam(prev,page,b,n);
         const flagged=!!source.review||!source.blocks.length;
         const item={number:n,proof,decision,flagged,boundary,partPeaks:data.proofPeaks||[],peakFootprint:data.peakFootprint||0,
           different:body(source.blocks)!==body(PageText.readingLines(proof.baseline.text,proof.baseline.layout)),
           completedAt:Date.now()};
         prev=page;
         p=j.progress;
         const next={completed:n,restarts:0,recovery:null,failedAt:null,originalFlags:p.originalFlags+Number(flagged),
           manual:p.manual+Number(decision==='manual'),seams:p.seams+Number(n>1),
           preserved:p.preserved+Number(!update&&(proof.issues.length>0||proof.changes.length>0)),
           corrections:p.corrections+(update?proof.changes.length:0),changed:p.changed+Number(!!update)};
         if(decision==='original-page')next.originalPages=[...p.originalPages||[],n];
         if(n===b.pages)Object.assign(next,{state:'done',detail:'本机复核完成',finishedAt:Date.now()});
         await save(j,next,pages=>{
           pages.put(item,[id,p.key,n]);
           if(update)pages.put(update,[id,'applied-'+p.key,n]);
         });
         if(n===b.pages)break;
         if(canYield()){schedule(j,160);return}
         await sleep(50)
       }
       if(jobs.get(id)===j)jobs.delete(id);
     }catch(e){
       if(jobs.get(id)!==j)return;
       const reason=String(e.message||'本机复核中断').slice(0,512);
       const p=j.progress;
       const failure=reason.includes('内存保护')?
         pressureFailure({...p,draft:{key:p.key}},!!e.deferred,reason):
         {state:'error',pressure:false,detail:'后台复核中断，已保留进度。',failure:reason};
       try{await save(j,failure)}
       catch{
         if(jobs.get(id)===j){jobs.delete(id);changed(b)}
         return
       }
       if(failure.pressure){
         until=Math.max(until,failure.recovery?.deadline||0);
         schedule(j,Math.max(15000,until-Date.now()))
       }else jobs.delete(id);
     }finally{await worker?.close()}
   }
   return {init,start,stop,cancel,run,resume,rollback,setEnabled,pin,overlay,keyFor,
     status:id=>jobs.get(id)?.progress||record(id)?.proofread,waiting:()=>until>Date.now()};
 };
})();
