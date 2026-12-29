// The PDF's only transfer to the Mac worker is over the local WK script bridge.
// File paths and the temporary file lifetime belong exclusively to the native host.
(()=>{
 'use strict';
 function send(token,op,body={},signal){
   return new Promise((resolve,reject)=>{
     const id=uid();
     const finish=(err,text)=>{
       nativeCallbacks.delete(id);clearTimeout(timer);
       signal?.removeEventListener('abort',cancel);
       if(err)return reject(err);
       try{resolve(JSON.parse(text))}catch{reject(Error('本机识别服务未返回有效结果。'))}
     };
     const cancel=()=>finish(new DOMException('后台识别已暂停','AbortError'));
     const timer=setTimeout(()=>finish(Error('本机识别超时，可继续处理。')),op==='extract'?120000:60000);
     if(signal?.aborted)return cancel();
     signal?.addEventListener('abort',cancel,{once:true});
     nativeCallbacks.set(id,{resolve:v=>finish(null,v),reject:e=>finish(e)});
     try{window.webkit.messageHandlers.bookWorker.postMessage({id,op,token,...body})}
     catch(e){finish(e)}
   });
 }
 async function open(book,signal,slow=false,nextPage){
   if(globalThis.ShuFiles)return ShuFiles.open(book,signal,slow,nextPage);
   const token=uid();
   const close=()=>send(token,'close').catch(()=>{});
   const call=(op,body)=>send(token,op,body,signal);
   try{
     await call('open');
     await transfer(book,call,signal);
     const info=await call('ready');
     if(info.pages!==book.pages)throw Error('原书页数与书架记录不符。');
     return {extract:page=>call('extract',{page}),close};
   }catch(e){await close();throw e}
 }
 // Separate frame so a large PDF buffer can be collected as soon as staging finishes.
 async function transfer(book,call,signal){
   const data=await readPDF(book.id);
   const step=192*1024;
   for(let i=0;i<data.length;i+=step){
     signal.throwIfAborted();
     await call('append',{data:as64(data.subarray(i,i+step))});
   }
 }
 globalThis.ShuWorker=Object.freeze({open,available:!!window.webkit?.messageHandlers?.bookWorker});
})();
