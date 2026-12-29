// Mac file bridge. Only opaque tickets, content IDs, bounded chunks and single
// page results cross WebKit. The original macOS pathname never enters JS.
(()=>{
 'use strict';
 const bridge=window.webkit?.messageHandlers?.library;
 if(!bridge)return;
 const step=192*1024,limit=256*1024*1024;
 const call=(op,body={})=>new Promise((resolve,reject)=>{
   const id=uid();
   let timer;
   if(!['select','zipStart'].includes(op))timer=setTimeout(()=>{
     nativeCallbacks.delete(id);reject(Error('本机文件服务超时，请重试。'))
   },120000);
   nativeCallbacks.set(id,{
     resolve:raw=>{clearTimeout(timer);try{resolve(JSON.parse(raw))}catch(e){reject(e)}},
     reject:e=>{clearTimeout(timer);reject(e)}
   });
   try{bridge.postMessage({id,op,...body})}
   catch(e){clearTimeout(timer);nativeCallbacks.delete(id);reject(e)}
 });
 const discard=token=>call('discard',{token}).catch(()=>{});
 // Cached page turns never ask the native PDF service for a page. Signal
 // those interactions too, without queuing a message per input event.
 let lastReading=-Infinity;
 function reading(){
   const now=performance.now();
   if(now-lastReading<100)return;
   lastReading=now;
   call('reading').catch(()=>{});
 }
 async function push(token,data,signal){
   for(let start=0;start<data.length;start+=step){
     signal?.throwIfAborted();
     await call('append',{token,data:as64(data.subarray(start,start+step))});
   }
 }
 // Reuse the staged file if the short-lived metadata reader is retired.
 // A failed retry propagates to stage(), which discards the private copy.
 async function metadata(token,key,signal){
   try{return await call('finish',{token,key})}
   catch(error){
     if(!error.message?.includes('内存保护'))throw error;
     globalThis.toast?.('内存保护中，已保留导入文件。稳定后将重试一次。');
     for(let i=0;i<75;i++){
       signal?.throwIfAborted();
       const {busy}=await call('pressure');
       signal?.throwIfAborted();
       if(!busy)return call('finish',{token,key});
       await new Promise(done=>setTimeout(done,1000));
     }
     throw error
   }
 }
 async function stage(input,key='',signal){
   const token=uid(),size=input.size??input.length;
   if(!size||size>limit)throw Error('文件为空或超过 256 MiB。');
   try{
     await call('start',input.ticket?{token,ticket:input.ticket}:{token});
     if(!input.ticket){
       if(input instanceof Uint8Array)await push(token,input,signal);
       else for(let start=0;start<size;start+=step)
         await push(token,new Uint8Array(await input.slice(start,start+step).arrayBuffer()));
     }
     signal?.throwIfAborted();
     const info=await metadata(token,key,signal);
     signal?.throwIfAborted();
     if(info.size!==size||!info.pages||!Number.isSafeInteger(info.pages)||info.pages>1000000||
       !/^[a-f0-9]{64}$/.test(info.id)||key&&key!==info.id)throw Error('原书校验失败，请检查文件。');
     return {token,info,ref:{shuyuFile:1,id:info.id,pages:info.pages,size,crc:info.crc}};
   }catch(e){await discard(token);throw e}
 }
 async function commit({token,ref}){
   try{await call('commit',{token,key:ref.id})}catch(e){await discard(token);throw e}
 }
 const legacy=new Map(),pending=new Map();
 let copying=Promise.resolve();
 async function locateOrMigrate(id,signal){
   const known=books.find(b=>b.id===id);
   if(known){
     const saved=await call('locate',{key:id});
     if(saved.size)return {shuyuFile:1,id,pages:known.pages,size:saved.size,crc:saved.crc};
   }
   // Only the old IDB fallback must hold a full book in WebContent. Serialize
   // those transfers without delaying an already migrated book.
   const task=copying.then(async()=>{
     signal.throwIfAborted();
     const bytes=await readStore('pdf',id);
     signal.throwIfAborted();
     if(!bytes)throw Error('原书不可用，请从备份恢复。');
     if(bytes.shuyuFile===1)throw Error('原书不完整，请从备份恢复。');
     const item=await stage(bytes instanceof Uint8Array?bytes:new Uint8Array(bytes),id,signal);
     if(signal.aborted){await discard(item.token);signal.throwIfAborted()}
     await commit(item);
     return item.ref;
   });
   copying=task.then(()=>{},()=>{});
   return task
 }
 async function resolve(id,signal){
   signal?.throwIfAborted();
   if(legacy.has(id))return legacy.get(id);
   let job=pending.get(id);
   if(!job||job.control.signal.aborted){
     job={control:new AbortController(),users:0};
     pending.set(id,job);
     job.promise=locateOrMigrate(id,job.control.signal).then(ref=>{
       if(pending.get(id)===job&&!job.control.signal.aborted)legacy.set(id,ref);
       return ref
     }).finally(()=>{if(pending.get(id)===job)pending.delete(id)});
   }
   job.users++;
   let active=true;
   const release=()=>{
     if(!active)return;
     active=false;
     if(--job.users===0&&pending.get(id)===job)job.control.abort()
   };
   signal?.addEventListener('abort',release,{once:true});
   try{const ref=await job.promise;signal?.throwIfAborted();return ref}
   finally{signal?.removeEventListener('abort',release);release()}
 }
 async function checkBatch(){
   if((await call('pressure')).busy)throw Error('内存保护已暂停原文检索，请稍后重试。')
 }
 async function original(ref){
   const out=new Uint8Array(ref.size);
   for(let i=0;i<out.length;i+=step){
     const chunk=from64((await call('read',{key:ref.id,offset:i})).data);
     if(chunk.length!==Math.min(step,out.length-i))throw Error('原书文件不完整。');
     out.set(chunk,i)
   }
   return out
 }
 async function add(file,shelfOnly=false){
   const item=await stage(file),{info,ref}=item;
   const found=books.find(b=>b.id===ref.id);
   if(found){await discard(item.token);return {book:found,duplicate:true}}
   let title=info.title.trim();
   if(!title||/^(untitled|unknown|无标题)/i.test(title))title=file.name.replace(/\.pdf$/i,'')||'未命名';
   const book={id:ref.id,pages:ref.pages,title:title.slice(0,500),author:info.author.trim().replace(/^(anonymous|unknown)$/i,''),
    cover:info.cover?'data:image/jpeg;base64,'+info.cover:'',added:Date.now(),opened:0,favorite:false,mode:'auto',
    pos:startPos(1),marks:[],toc:info.toc.map(t=>({...t,title:t.title.trim()||'第 '+t.page+' 页'})),ocr:{}};
   // Persist the choice in the same transaction as the original. Do not
   // change the settings or position of a duplicate already on the shelf.
   if(shelfOnly)book.shelfOnly=true;
   await commit(item);
   await updateDB([{book,bytes:ref}]);
   legacy.set(ref.id,ref);books.push(book);
   return {book}
 }
 function documentFor(ref){
   let ended=false;
   // A system warning may retire the foreground subprocess even after
   // extraction completed. Preserve the mounted page, never spin on a
   // corrupt file, and give only the interrupted request one smaller retry.
   async function preview(op,args){
     try{return await call(op,args)}
     catch(error){
       if(ended||!error.message?.includes('内存保护'))throw error;
       globalThis.toast?.('内存保护中，保留当前页。稳定后将重试一次。');
       const until=Date.now()+75000;
       while(!ended&&Date.now()<until){
         const {busy}=await call('pressure');
         if(ended)break;
         if(!busy){
           const retry=op==='render'?{...args,width:Math.min(args.width,1000),maxPixels:Math.min(args.maxPixels,1000000)}:args;
           return call(op,retry)
         }
         await new Promise(done=>setTimeout(done,1000));
       }
       if(ended)throw new DOMException('阅读已结束','AbortError');
       throw Error('内存压力仍高，已保留原位置，请稍后重试。')
     }
   }
   return {numPages:ref.pages,async destroy(){ended=true},async getPage(page,options={}){
     if(ended||!Number.isInteger(page)||page<1||page>ref.pages)throw Error('页码无效。');
     const args={key:ref.id,page};
     const drawOriginal=async(width,maxPixels)=>{
       const {image}=await preview('render',{...args,width,maxPixels});
       if(ended)throw new DOMException('阅读已结束','AbortError');
       // Blob-backed ImageBitmap never enters the URL image cache. Release
       // the decoded JPEG immediately after transferring its pixels.
       const bitmap=await createImageBitmap(new Blob([from64(image)],{type:'image/jpeg'}));
       try{
         if(ended)throw new DOMException('阅读已结束','AbortError');
         const canvas=document.createElement('canvas');
         canvas.width=bitmap.width;canvas.height=bitmap.height;
         canvas.getContext('2d').drawImage(bitmap,0,0);
         return canvas;
       }finally{bitmap.close()}
     };
     if(options.originalOnly)return {drawOriginal,cleanup(){}};
     const {w,h,text,mixed,layout}=await preview('text',args);
     const width=Math.max(1,w||1),height=Math.max(1,h||1);
     return {
       mixed,async offlineOCR(){return (await call('manual',args)).text.trim()},
       view:[0,0,width,height],cleanup(){},getViewport:({scale})=>({width:width*scale,height:height*scale}),
       async getTextContent(){
         const lines=text.split(/\r?\n/);
         const unit=height/(lines.length+2);
         return {parts:globalThis.ShuLayout?.preview?.(text,layout,page),items:lines.map((str,i)=>({str,width:width*.88,height:unit*.48,transform:[unit*.48,0,0,unit*.48,width*.06,height-(i+1)*unit]}))};
       },
       drawOriginal
     }
   }}
 }
 async function open(book,signal,slow=false,nextPage){
   const token=uid(),key=book.id;
   const source=await resolve(key,signal);
   signal.throwIfAborted();
   let closing;
   const close=()=>{
     signal.removeEventListener('abort',close);
     return closing??=call('end',{token}).catch(()=>{});
   };
   signal.addEventListener('abort',close,{once:true});
   const check=async(op,page,retryOCR)=>{
     for(;;){
       signal.throwIfAborted();
       const request=page?{token,key,page,retryOCR}:{token,key};
       if(slow)request.slow=true;
       if(op==='prepare'&&Number.isInteger(nextPage)&&nextPage>0)request.page=nextPage;
       const result=await call(op,request)
         .catch(error=>{signal.throwIfAborted();throw error});
       signal.throwIfAborted();
       if(!result.yielded)return result;
       // Renew a long wait after continuous reading before the bridge times
       // out. A yielded request never started, so the page stays unchanged.
     }
   };
   try{
     const info=await check('prepare');
     if(info.pages!==book.pages||source.pages!==info.pages)throw Error('原书页数不符。');
     return {extract:(page,retryOCR=false)=>check('extract',page,retryOCR),proofread:page=>check('proofread',page,false),close};
   }catch(e){await close();throw e}
 }
 async function pick(mode=false){
   const {files}=await call('select');
   if(files?.length)await addFiles(files,mode===true,mode==='shelf');
 }
 async function remove(id){
   const job=pending.get(id);
   if(job){job.control.abort();await job.promise.catch(()=>{})}
   legacy.delete(id);await call('remove',{key:id})
 }
 globalThis.ShuFiles=Object.freeze({add,open,pick,remove,resolve,original,documentFor,stage,commit,discard,call,push,checkBatch,reading});
})();
