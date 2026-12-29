(() => {
  'use strict';

  // An immutable group of source pages plus a small set of validated typesetting
  // decisions form one edition. Only the pointer to the active edition is public.
  const records = new Map(), jobs = new Map();
  const localLane={queue:[],busy:false}, agentLane={queue:[],busy:false};
  const emptyRules={headers:[],headings:[],joins:[],pages:{}};
  let db, opening, canResume=()=>false;
  function open() {
    if (!opening) opening = new Promise((resolve, reject) => {
      const request = indexedDB.open('bookland-layout-v1', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('records');
        request.result.createObjectStore('pages');
      };
      request.onerror = () => { opening = null; reject(request.error); };
      request.onsuccess = () => { db = request.result; resolve(db); };
    });
    return opening;
  }
  const result = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const range = (prefix, from = 0, to = []) =>
    IDBKeyRange.bound([...prefix, from], [...prefix, to]);
  // Publish progress only after the same IndexedDB transaction has committed
  // both the source/edits and their cursor. A concurrent pause waits for it.
  const committing=new Map();
  function write(id,record,update){
    const task=new Promise((resolve,reject)=>{
      const tx=db.transaction(['records','pages'],'readwrite');
      tx.oncomplete=()=>{
        if(record)records.set(id,record);else records.delete(id);
        if(!record)forget(id);
        resolve();
      };
      tx.onabort=()=>reject(tx.error||Error('本机排版缓存写入失败'));
      try{
        const pages=tx.objectStore('pages'),meta=tx.objectStore('records');
        if(record){update?.(pages);meta.put(record,id)}
        else{pages.delete(range([id]));meta.delete(id)}
      }catch(error){tx.abort();reject(error)}
    });
    committing.set(id,task);
    const cleanup=()=>{if(committing.get(id)===task)committing.delete(id)};
    task.then(cleanup,cleanup);
    return task;
  }
  function status(book) {
    const r=jobs.get(book.id)?.starting||records.get(book.id);
    if(!r)return {state:'idle',total:book.pages,completed:0,reviewed:0,ai:false,available:false};
    const {state,completed,total,ai,detail,active,draft,version,phase}=r;
    const stats=draft||active||{};
    const whole=version===3;
    return {state,completed,total,ai,detail,phase,whole,proofread:proof?.status(book.id),reviewed:stats.reviewed||0,batches:stats.batchesDone||0,
      skipped:stats.skipped||0,unread:stats.unread||[],suspect:stats.suspect||0,
      blankCount:stats.blankCount||0,covers:stats.covers||[],
      issues:stats.issues||[],engine:stats.engine||0,available:!!active||!!(whole&&draft&&completed>draft.skipped),
      automatic:!!r.automatic,pressure:!!r.pressure,
      recovery:r.recovery?{...r.recovery}:null,lastPause:r.lastPause?{...r.lastPause}:null,
      pauseCount:r.pauseCount||0,autoResumes:r.autoResumes||0,pausesByKind:{...r.pausesByKind},
      pauseLog:(r.pauseLog||[]).map(item=>({...item}))};
  }
  function notify(book) {
    try { globalThis.ShuAI?.layoutChanged?.(book,status(book)); }
    catch(error){console.error(error)}
  }
  async function init(books,allowResume=()=>false){
    canResume=allowResume;
    await open();
    const saved=await result(db.transaction('records').objectStore('records').getAll());
    const library=new Map(books.map(b=>[b.id,b]));
    const restart=[];
    for(const record of saved){
      const b=library.get(record.id);
      if(!b||record.total!==b.pages||jobs.has(record.id))continue;
      if(record.state==='paused'&&record.pressure){
        if(record.version===3&&record.draft&&!record.draft.restart&&(!record.ai||allowResume(record))&&globalThis.ShuFiles?.call){
          records.set(record.id,record);
          hold(b,record);
        }else await write(record.id,{...record,pressure:false,detail:'自动恢复不可用，请检查授权后手动继续。'});
        continue;
      }
      if(['working','queued'].includes(record.state)){
        // Never upgrade sample-only permission, explicitly paused work or a failed run.
        const eligible=record.version===3&&record.draft&&(!record.ai||allowResume(record));
        // Only an interrupted working task may have crashed on this page.
        // A job waiting its turn has never opened a worker.
        if(eligible&&record.state==='working')record.restartsWithoutProgress=(record.restartsWithoutProgress||0)+1;
        record.state='paused';record.detail='上次任务已暂停，可继续处理';
        if(eligible&&(record.restartsWithoutProgress||0)<3)restart.push([b,record]);
        else{
          if(eligible)record.detail='同一进度已连续三次异常退出。请检查原页后手动继续。';
          // Persist the decision. Re-enabling automatic processing for new books
          // on a later launch must not silently resume this older book.
          await write(record.id,record);
          continue;
        }
      }
      records.set(record.id,record);
    }
    await proof?.init(books);
    for(const [book,r] of restart){
      try{await start(book,r.ai,false,r.automatic,true)}
      catch{
        const original=records.get(book.id);
        if(original){original.state='error';original.detail='恢复失败，请检查可用空间后继续。'}
        notify(book);
      }
    }
  }
  async function start(book,useAI=true,fresh=false,automatic=false,recovering=false){
    if(!db)await open();
    const {id,pages:total}=book;
    if(jobs.has(id))return;
    proof?.cancel(id);
    if(committing.has(id))await committing.get(id);
    if(jobs.has(id))return;
    waiting.delete(id);resuming.delete(id);
    const old=records.get(id);
    const reuse=old?.version===3&&old.total===total&&!fresh;
    const agentSession=useAI?globalThis.ShuAI?.session?.()||'':'';
    const sameAgent=!old?.ai||!agentSession||old.agentSession===agentSession;
    const resume=reuse&&sameAgent&&old.draft&&!old.draft.restart&&(old.ai===useAI||!old.ai);
    const draft=resume?old.draft:{engine:7,key:crypto.randomUUID(),skipped:0,unread:[],reviewed:0,batchesDone:0};
    if(reuse&&useAI&&!resume&&old.active?.engine===7&&!old.active.skipped)draft.copy=old.active.key;
    const slow=!!(resume&&(old.pressure||old.slow||old.recovery||old.detail?.includes('内存保护')));
    // 0.4.5 recorded any system warning as a page failure. Keep the draft,
    // but never turn an old swap warning into a forced OCR attempt.
    const oldWarning=resume&&!old.recovery&&isSystemReason(old.detail);
    const record={
      id,total,version:3,ai:useAI,agentSession,automatic,slow,state:'queued',phase:'extract',detail:'等待本机识别',
      failedAt:recovering&&resume&&!oldWarning?old.failedAt||null:null,
      recovery:recovering&&resume?old.recovery||null:null,
      restartsWithoutProgress:recovering&&resume?old.restartsWithoutProgress||0:0,
      pauseCount:resume?old.pauseCount||0:0,pausesByKind:resume?old.pausesByKind||{}:{},
      autoResumes:resume?(old.autoResumes||0)+Number(!!(recovering&&old.pressure)):0,
      lastPause:resume?old.lastPause||null:null,pauseLog:resume?old.pauseLog||[]:[],
      completed:resume?old.completed:0,draft,active:old?.active||null
    };
    const job={book,slow,starting:record,controller:new AbortController()};
    jobs.set(id,job);
    try{
      await write(id,record,pages=>{
        const stale=old?.draft?.key;
        if(!resume&&stale&&stale!==old.active?.key)pages.delete(range([id,stale]));
      });
      check(job);job.starting=null;notify(book);
      enqueue(localLane,job);
    }catch(error){
      if(jobs.get(id)===job)jobs.delete(id);
      if(error.name!=='AbortError')throw error;
    }
  }
  function cancel(id) {
    proof?.cancel(id);
    waiting.delete(id);resuming.delete(id);
    const job = jobs.get(id);
    if (job) { jobs.delete(id); job.controller.abort(); }
  }
  async function stop(book) {
    const id=book.id;
    if(proof?.status(id)&&await proof.stop(book))return;
    cancel(id);
    await committing.get(id)?.catch(()=>{});
    const record=records.get(id);
    if(record?.pressure||record&&['queued','working'].includes(record.state)){
      await write(id,{...record,pressure:false,state:'paused',detail:'已暂停，可继续整理'});
    }
    notify(book);
  }
  async function remove(book) {
    cancel(book.id);
    await committing.get(book.id)?.catch(()=>{});
    if(!db)await open();
    await write(book.id,undefined);
  }
  function check(job) {
    if (jobs.get(job.book.id) !== job) throw new DOMException('已停止排版', 'AbortError');
    return records.get(job.book.id);
  }
  async function save(job, patch, update) {
    const record = check(job);
    // Reset the retry budget in the transaction that advances the cursor.
    const progressed=patch.completed>record.completed||patch.draft?.batchesDone>record.draft?.batchesDone||patch.state==='done';
    const reset=progressed?{failedAt:null,recovery:null,restartsWithoutProgress:0}:null;
    await write(record.id, {...record, ...patch,...reset}, update);
    check(job);
    if (patch.state && ['done','error','paused'].includes(patch.state)) jobs.delete(record.id);
    notify(job.book);
  }
  // A single pressure gate covers both lanes, even while the worker that
  // raised the warning is closing. A blocked book never opens a new worker.
  const waiting=new Map(),resuming=new Map();
  const nextPage=r=>r.completed<r.total?r.completed+1:null;
  const backoff=[15,30,60,120,240,300];
  const pauseReasons={
    swapGrowth:'系统交换空间用量上升',systemWarning:'系统内存压力转黄',warningEvent:'系统发出内存预警',
    critical:'系统内存压力严重',telemetry:'暂时无法读取内存数据',admission:'正在等待系统内存稳定',
    footprint:'解析进程达到内存上限',rasterBudget:'原清晰度识别需要更多内存',legacy:'识别因内存不足中止'
  };
  const isSystemReason=reason=>/交换空间|系统内存|内存预警|无法读取内存/.test(reason||'');
  async function gate(record){
    try{
      const value=await ShuFiles.call('pressure',{page:nextPage(record)});
      if(typeof value?.busy==='boolean')return value.mode==='waiting'?{...value,busy:true}:value;
    }catch{/* A failed reading cannot safely authorize another worker. */}
    return {busy:true,detail:'内存保护已暂停队列，[shuyu:telemetry] 无法读取内存监测数据。'};
  }
  let polling=false;
  function hold(book,record){
    if(!globalThis.ShuFiles?.call||!record?.pressure||jobs.has(book.id))return;
    waiting.set(book.id,{book,record});
    if(!polling){polling=true;setTimeout(pollPressure,15000)}
  }
  async function pollPressure(){
    try{
      if(!waiting.size)return;
      const delayed=()=>Array.from(waiting.values()).some(({record})=>record.recovery?.deadline>Date.now());
      if(delayed()||(await gate(waiting.values().next().value.record)).busy||delayed())return;
      for(const [id,item] of waiting)resuming.set(id,item);
      waiting.clear();
      for(const [id,{book,record}] of resuming){
        resuming.delete(id);
        if(jobs.has(id)||records.get(id)!==record||!record.pressure||record.state!=='paused')continue;
        if(record.ai&&!canResume(record)){
          await write(id,{...record,pressure:false,detail:'授权已改变，请手动继续'});
          notify(book);continue;
        }
        try{await start(book,record.ai,false,record.automatic,true)}
        catch{
          // Never start a worker without a committed cursor. Keep the gate
          // closed if IndexedDB was unavailable during automatic recovery.
          if(records.get(id)===record&&record.pressure)hold(book,record);
          notify(book);break;
        }
      }
    }catch{/* If the bridge is unavailable keep the committed checkpoint. */}
    finally{
      for(const [id,item] of resuming)waiting.set(id,item);
      resuming.clear();
      polling=waiting.size>0;
      if(polling)setTimeout(pollPressure,15000);
    }
  }
  async function checkPressure(job){
    const record=check(job);
    if(!globalThis.ShuFiles?.call)return;
    const state=waiting.size||proof?.waiting()?{busy:true}:await gate(record);
    check(job);
    if(state.busy||waiting.size){
      const reason=state.detail?.startsWith('内存保护')?state.detail:'内存保护已暂停队列，[shuyu:admission] '+(state.detail||'待系统稳定。');
      throw Object.assign(Error(reason),{deferred:true});
    }
  }
  function pressureFailure(job,deferred,diagnostic){
    return stopped(check(job),deferred,diagnostic);
  }
  function stopped(record,deferred,diagnostic){
    const draft=record.draft;
    const key=[draft?.key,record.completed,draft?.batchesDone||0].join('/');
    const previous=record.recovery?.key===key?record.recovery:null;
    const marker=/\[shuyu:([a-zA-Z]+)\]/.exec(diagnostic)?.[1];
    const admission=deferred||diagnostic.startsWith('内存保护已暂停队列');
    const kind=Object.hasOwn(pauseReasons,marker)?marker:admission?'admission':isSystemReason(diagnostic)?'systemWarning':'legacy';
    // Keep the earlier unmarked worker protocol's one page retry. System
    // interruptions never force OCR or spend the oversized-page allowance.
    const pageFailure=!deferred&&(kind==='footprint'||kind==='rasterBudget'||(!marker&&kind==='legacy'));
    const systemAttempts=(previous?.systemAttempts||0)+Number(!deferred&&!pageFailure);
    const attempt=deferred?previous?.attempt||0:pageFailure?(record.failedAt===key?2:1):systemAttempts;
    const pressure=pageFailure?attempt<2:systemAttempts<=backoff.length;
    const delay=pressure&&!deferred&&!pageFailure?backoff[attempt-1]:0;
    const at=Date.now(),page=nextPage(record);
    const recovery={key,kind,attempt,systemAttempts,deadline:delay?at+delay*1000:0};
    const lastPause={at,kind,attempt,page,completed:record.completed,diagnostic};
    const where=page?'第 '+page+' 页':'整理断点';
    const action=pressure?(delay?'至少等待 '+delay+' 秒，':'')+'系统稳定后将从'+where+'自动慢速继续。':
      (pageFailure?'同一进度已两次超限':'系统连续中止识别')+'，请释放内存后手动继续。';
    return {state:'paused',pressure,recovery,failedAt:pageFailure?key:record.failedAt,
      lastPause,pauseLog:[...(record.pauseLog||[]).slice(-7),lastPause],
      pauseCount:(record.pauseCount||0)+1,
      pausesByKind:{...record.pausesByKind,[kind]:(record.pausesByKind?.[kind]||0)+1},
      detail:'内存保护 · '+pauseReasons[kind]+'。'+action};
  }
  function enqueue(lane,job){
    lane.queue.push(job);
    if(!lane.busy)drain(lane);
  }
  // OCR and the remote agent each run one task. A long model call never stalls
  // the next book's offline extraction or occupies the interactive chat slot.
  async function drain(lane){
    lane.busy=true;
    try{
      while(lane.queue.length){
        const job=lane.queue.shift(),id=job.book.id;
        if(job.proofJob){await proof.run(job.proofJob);continue}
        if(jobs.get(id)!==job)continue;
        try{
          await checkPressure(job);
          if(lane===localLane)await local(job);
          else await review(job);
        }catch(e){
          if(jobs.get(id)!==job)continue;
          const reason=e.name==='QuotaExceededError'?'本机储存空间不足':e.message||'任务中断';
          const pressure=reason.includes('内存保护');
          // A local gate wait is free. If native admission is denied after
          // dispatch, back off as for other system events to avoid flapping.
          const failure=pressure?pressureFailure(job,!!e.deferred,reason.slice(0,512)):
            {state:'error',detail:reason.slice(0,200)};
          try{await save(job,failure);if(failure.pressure)hold(job.book,records.get(id))}
          catch{
            if(jobs.get(id)===job){
              Object.assign(check(job),failure);jobs.delete(id);notify(job.book);
            }
          }
        }
      }
    }finally{lane.busy=false}
  }
  const folio = (text, n) => {
    const match = /^[-—·\s]*([0-9]{1,6})(?:\s*\/\s*\d+)?[-—·\s]*$/.exec(text);
    return !!match && Number(match[1]) === n;
  };
  const fromOCR = text => text.split(/\n+/).map(t => t.trim()).filter(Boolean)
    .map(text => ({text, heading:PageText.chapter(text)}));
  function lineSource(text,layout,number){
    return {number,lines:true,blocks:PageText.readingLines(text,layout)};
  }
  function pdfSource(items,page,number,probe=false){
    const rows=PageText.pdfLayer(items,page?.getViewport?.({scale:1}));
    if(!rows)return {number,blocks:PageText.blocks(items)};
    const source=lineSource(rows.map(r=>r.text).join('\n'),rows.map(r=>r.box),number);
    if(probe)source.margin=mobileMargin(rows,source.blocks);
    return source;
  }
  async function extract(job, doc, number) {
    const saved = job.book.ocr?.[number];
    if (saved?.trim()) return {number, ocr:true, blocks:fromOCR(saved)};
    const page = await doc.getPage(number);
    try {
      check(job);
      const content = await page.getTextContent().catch(() => ({items:[]}));
      const source=pdfSource(content.items,page,number);
      const body = source.blocks.map(b => b.text).join('');
      const unreadable = !body || folio(body, number) ||
        (body.match(/[\uFFFD\uE000-\uF8FF]/g) || []).length > body.length * .12;
      if (unreadable && canOCR()) {
        check(job);
        const text = await recognize(page).catch(() => '');
        if (text.trim()) return {number, ocr:true, blocks:fromOCR(text)};
      }
      return unreadable?{number,blocks:[],ocr:false}:{...source,ocr:false};
    } finally { page.cleanup(); }
  }

  const loaded = new Map();
  function fetchPage(id,key,n){
    const name=id+'/'+key+'/'+n;
    if(loaded.has(name))return loaded.get(name);
    const task=result(db.transaction('pages').objectStore('pages').get([id,key,n]));
    loaded.set(name,task);
    if(loaded.size>6)loaded.delete(loaded.keys().next().value);
    task.then(row=>{if(!row)loaded.delete(name)},()=>loaded.delete(name));
    return task;
  }
  function forget(id){
    for(const key of loaded.keys())if(key.startsWith(id+'/'))loaded.delete(key);
  }
  async function extractPages(job){
    const {id,total,completed,draft}=check(job);
    if(completed===total)return;
    const native=globalThis.ShuWorker?.available;
    const signal=job.controller.signal;
    let worker,doc;
    try{
      if(!draft.copy){
        if(native)worker=await ShuWorker.open(job.book,signal,job.slow,completed+1);
        else{
          const bytes=await readPDF(id);
          check(job);
          doc=await openPDF(bytes);
          if(doc.numPages!==total)throw Error('原书页数不符');
        }
      }
      let skipped=draft.skipped,unread=[...draft.unread],buffer=[];
      let suspect=draft.suspect||0,issues=[...(draft.issues||[])];
      for(let n=completed+1;n<=total;n++){
        await checkPressure(job);
        const manual=job.book.ocr?.[n];
        let row;
        if(manual?.trim())row={number:n,ocr:true,blocks:fromOCR(manual)};
        else if(draft.copy){
          const old=await fetchPage(id,draft.copy,n);
          if(!old)throw Error('缺少上次识别缓存，请重新识别。');
          row={...old,edits:{}};
        }else if(worker){
          const retryOCR=check(job).failedAt===[draft.key,n-1,draft.batchesDone||0].join('/');
          const data=await worker.extract(n,retryOCR);
          if(typeof data.text!=='string')throw Error('本机后台识别中断。');
          row={...lineSource(data.text,data.layout,n),ocr:!!data.ocr,
            review:!!data.review,reason:String(data.reason||'').slice(0,120),confidence:data.confidence};
          if(data.kind==='blank'||data.kind==='artwork')row.kind=data.kind;
        }else{
          try{row=await extract(job,doc,n)}
          catch{check(job);row={number:n,ocr:false,blocks:[]}}
        }
        if(!row.blocks.length){
          skipped++;
          if(unread.length<12)unread.push(n);
        }
        if(row.review&&row.blocks.length)suspect++;
        if((row.review||!row.blocks.length)&&issues.length<40)
          issues.push({page:n,reason:row.reason||'无可读正文，已保留原版'});
        buffer.push(row);
        if(native||n<=3||n===total||row.ocr||buffer.length>=6){
          await save(job,{completed:n,draft:{...draft,skipped,unread:[...unread],suspect,issues:[...issues]},
            detail:'本机识别 · '+n+' / '+total+' 页'},
            pages=>{for(const item of buffer)pages.put(item,[id,draft.key,item.number])});
          buffer=[];
        }
      }
    }finally{
      await worker?.close();
      if(doc)await doc.destroy().catch(()=>{});
    }
  }
  // The worker's artwork flag only identifies a candidate. Require a copyright
  // page or an independently typeset volume title matching the PDF outline.
  // Keep only three summaries across batches, never surrounding page contents.
  function classifyOriginals(book){
    const pending=[],outline=new Map();
    const stats={covers:[],blankCount:0,skipped:0,unread:[],suspect:0,issues:[]};
    const compact=s=>s.normalize('NFKC').replace(/\s/gu,'');
    const volume=/(?:第[\d一二三四五六七八九十百零壹贰叁肆伍陆柒捌玖拾]+[部卷册冊集輯辑]|[上中下][卷册冊]|[卷册冊][\d一二三四五六七八九十百零]+|\b(?:part|book|vol(?:ume)?\.?)\s*[\divxlcdm]+)/iu;
    // PDFKit can split the separate glyphs of a heading into their own runs.
    function copyright(blocks){
      const lead=blocks.slice(0,5);
      for(let i=0;i<lead.length;i++){
        let text='';
        for(const b of lead.slice(i)){
          if(b.text.length>45)break;
          text+=compact(b.text);
          if(/^(?:版权信息|版权页|版權資訊|版權頁|copyright)$/iu.test(text))return true;
          if(text.length>=9)break;
        }
      }
      return false;
    }
    for(const t of book.toc||[]){
      if(!t.manual&&!t.auto&&t.title?.trim()&&t.title.length<=85&&!outline.has(t.page))outline.set(t.page,t.title.trim());
    }
    function count({page,cover,blank,empty,review,reason}){
      if(cover||empty)stats.skipped++;
      if(cover)stats.covers.push({page,title:cover});
      else if(blank)stats.blankCount++;
      else if(empty||review){
        stats.suspect++;
        if(empty&&stats.unread.length<12)stats.unread.push(page);
        if(stats.issues.length<40)stats.issues.push({page,reason:reason||'无可读正文，已保留原版'});
      }
    }
    function add(row){
      const {number:page,blocks,review,reason}=row;
      const empty=!blocks.length;
      const manual=!!book.ocr?.[page]?.trim();
      if(!manual&&!row.ocr&&!review&&!empty&&pending.length){
        const gap=pending.at(-1).blank?1:0;
        const prev=pending.at(-1-gap);
        if(prev?.art){
          const title=outline.get(prev.page);
          const front=page-1-gap;
          if((front===1||front===2)&&pending.slice(0,front).every(p=>p.art)&&copyright(blocks)){
            for(const item of pending.slice(0,front))item.cover=outline.get(item.page)||'封面';
          }else if(title&&volume.test(compact(title))&&blocks.length<=85&&blocks.every(b=>b.text.length<=120)&&
                   compact(title)===compact(blocks.map(b=>b.text).join(''))){
            prev.cover=title;
          }
        }
      }
      const blank=!manual&&row.kind==='blank'&&empty;
      const art=!manual&&row.kind==='artwork'&&blocks.length<=8&&blocks.reduce((n,b)=>n+b.text.length,0)<=48;
      pending.push({page,art,blank,empty,review,reason});
      if(pending.length>3)count(pending.shift());
    }
    return {add,finish(){pending.forEach(count);return stats}};
  }
  const coverCache=new WeakMap();
  function isCover(edition,page){
    if(!edition.covers?.length)return false;
    if(!coverCache.has(edition))coverCache.set(edition,new Set(edition.covers.map(c=>c.page)));
    return coverCache.get(edition).has(page)
  }
  async function inspect(job){
    const {id,total,draft}=check(job);
    const frequency=new Map();
    const originals=classifyOriginals(job.book);
    job.printed=new Set();
    for(let start=1;start<=total;start+=6){
      await checkPressure(job);
      const store=db.transaction('pages').objectStore('pages');
      const batch=await result(store.getAll(range([id,draft.key],start,Math.min(start+5,total))));
      if(batch.length!==Math.min(6,total-start+1))throw Error('识别缓存不完整，请重新识别。');
      for(const row of batch){
        originals.add(row);
        const {blocks}=row;
        if(globalThis.ShuChapters&&job.printed.size<5000){
          for(const name of ShuChapters.printed(blocks))if(name&&job.printed.size<5000)job.printed.add(name);
        }
        if(blocks.length<2)continue;
        for(const i of [0,blocks.length-1]){
          const key=PageText.headerKey(blocks[i],i,blocks.length);
          if(key&&(frequency.size<16000||frequency.has(key)))frequency.set(key,(frequency.get(key)||0)+1);
        }
      }
    }
    return {frequency,stats:originals.finish()};
  }
  function headingStyle(text) {
    if (text.length > 45) return '';
    if (/^【[^】]+】$/.test(text)) return 'brackets';
    if (/^[一二三四五六七八九十百]+、[^。，！？；]+$/.test(text)) return 'chinese-number';
    if (/^\d+(?:\.\d+){1,3}\s+[^。，！？；]+$/.test(text)) return 'section-number';
    return '';
  }
  function joinStyle(left, right) {
    if (left.length < 8 || right.length < 2 || PageText.chapter(right) || headingStyle(right)) return '';
    if (/[\u3400-\u9fff，、]$/.test(left) && /^[\u3400-\u9fff]/.test(right)) return 'zh';
    if (/[a-z,]$/i.test(left) && /^[a-z]/.test(right)) return 'en';
    return '';
  }
  // Page labels restart after covers, prefaces or contents. Never learn an
  // offset for an entire book. Only examine a detached final line, then
  // require two nearby pages of the same edition to corroborate its value.
  function footerCandidate(row,total) {
    const blocks=row?.blocks, last=blocks?.at(-1);
    if(!last||blocks.length<2||last.heading||last.flow===1||last.text.length>24||
       row.edits?.[blocks.length-1]==='headings')return null;
    const text=last.text.replace(/[０-９]/gu,d=>String(d.charCodeAt(0)-0xff10)).trim();
    const plain=/^[-—·\s]*(\d{1,6})[-—·\s]*$/u.exec(text);
    const fuzzy=!plain&&row.ocr&&last.indent&&/^\d{2,4}[iIl]$/u.test(text);
    if(!plain&&!fuzzy)return null;
    const value=Number(plain?plain[1]:text.slice(0,-1)+'1');
    if(!value||value>total||/(?:编号为?|数量为?|端口|日期|序号|电话|总计)[：:]?$/u.test(blocks.at(-2).text))return null;
    if(!blocks.some(b=>b.text.length>=8&&/\p{L}/u.test(b.text)))return null;
    return {value,fuzzy};
  }
  async function printedFooter(book,edition,row,limit) {
    const n=row.number;
    if(book.ocr?.[n]?.trim())return false;
    const candidate=footerCandidate(row,book.pages);
    if(!candidate)return false;
    async function agrees(delta) {
      const next=n+delta;
      if(next<1||next>limit||book.ocr?.[next]?.trim()||isCover(edition,next))return false;
      try{
        const other=await fetchPage(book.id,edition.key,next);
        const label=footerCandidate(other,book.pages);
        return other?.number===next&&!!label&&!label.fuzzy&&label.value===candidate.value+delta;
      }catch{return false} // Missing evidence should never make the body unreadable.
    }
    const [left,right]=await Promise.all([agrees(-1),agrees(1)]);
    if(left&&right)return true;
    if(candidate.fuzzy||!left&&!right)return false;
    return agrees(left?-2:2);
  }
  // A clipped digit from the facing page can be sorted between two full
  // lines. New scans carry physical margin evidence. For old Vision rows,
  // require the asymmetric wrap and a run of aligned, full-width prose.
  function strayMarginDigit(blocks,i) {
    const digit=blocks[i];
    if(!/^[0-9]$/u.test(digit.text)||digit.heading||digit.marginDigit===false)return false;
    const before=blocks[i-1],after=blocks[i+1],next=blocks[i+2];
    if(!before?.full||!after?.full||after.indent||before.heading||after.heading||
       !/\p{Script=Han}$/u.test(before.text)||!/^\p{Script=Han}/u.test(after.text))return false;
    if(digit.marginDigit)return true;
    if(digit.full||!before.flush||!after.flush||!digit.flush||digit.flow!==1||after.flow!==-1||
       !next?.full||!next.flush||next.flow!==1)return false;
    // Without coordinates, a number could instead be e.g. a port or count.
    // Only reunite known split words, never arbitrary pairs of Han characters.
    const boundary=before.text.slice(-1)+after.text[0];
    if(!/^(?:其[类類他它中实實]|年[轻輕]|如[果何]|因[为為]|所以|已经|已經|但是|然而|什么|什麼)$/u.test(boundary))return false;
    return Math.abs(before.text.length-after.text.length)<=3&&
      [before,after,next].every(b=>(b.text.match(/\p{Script=Han}/gu)||[]).length>=16);
  }
  function format({blocks, number, ocr, lines, edits:decisions}, rules,known,hideFooter=false) {
    if (!blocks.length) return null;
    const edits = decisions || rules.pages[number] || {};
    const result = [];
    let continuation=-1;
    for (let i = 0; i < blocks.length; i++) {
      const {text, heading} = blocks[i], op = edits[i];
      const title = !!(heading || (text.length<=85&&known?.has(ShuChapters.key(text))) || op === 'headings' || rules.headings.includes(headingStyle(text)));
      if(hideFooter&&!title&&i===blocks.length-1)continue;
      if(hideFooter&&ocr&&lines&&!title&&i>0&&i<blocks.length-2&&!op&&strayMarginDigit(blocks,i)){
        continuation=i+1;
        continue;
      }
      // Recheck stale hide decisions against the original block on every read.
      const key = !title && PageText.headerKey(blocks[i], i, blocks.length);
      if (key && (op === 'hide' || rules.headers.includes(key) || folio(text, number))) continue;
      const prev = result.at(-1);
      if (!title && prev && !prev.heading && prev.text.length < 1200) {
        const flow=blocks[i].flow;
        const style=flow?null:joinStyle(blocks[i-1].text,text);
        if(flow===1||(!flow&&(op==='joins'||(style&&(ocr||(lines&&text.length>3)||rules.joins.includes(style)))))){
          prev.text+=(blocks[i].labelGap?' ':PageText.spaceBetween(prev.text,text))+text;
          if(lines)prev.full=!!blocks[i].full;
          continue;
        }
      }
      const part={text,heading:title};
      if(lines&&result.length===0)part.reflow=true;
      // Keep paragraph IDs for anchors. Chapter windows reconnect the spans.
      if(i===continuation&&!title)part.continued=true;
      if(lines&&!title&&prev&&!prev.heading&&prev.text.length>=1200&&blocks[i].flow===1)part.continued=true;
      if(lines)for(const k of ['indent','flush','full'])if(blocks[i][k])part[k]=true;
      result.push(part);
    }
    return result.length ? result : blocks;
  }

  const titleCache=new WeakMap();
  function titleSet(rules){
    if(!rules?.titles?.length||!globalThis.ShuChapters)return;
    if(!titleCache.has(rules))titleCache.set(rules,new Set(rules.titles));
    return titleCache.get(rules)
  }
  function originalView(book,n){
    if(book.mode!=='auto'||book.ocr?.[n]?.trim())return false;
    const r=records.get(book.id);
    return !!(r?.proofread?.originalPages?.includes(n)&&proof?.pin(book,r));
  }
  async function parts(book,n,prefetch=false){
    const r=records.get(book.id);
    if(!r||!db)return null;
    const edition=r.active||(r.version===3&&r.completed>=n?r.draft:null);
    if(!edition||isCover(edition,n)||originalView(book,n))return null;
    const layer=proof?.pin(book,r);
    try{
      let source=await fetchPage(book.id,edition.key,n);
      if(!source)return null;
      if(prefetch){
        const last=r.active?r.total:r.completed;
        for(const i of [n+1,n-1,n+2])if(i>=1&&i<=last)
          fetchPage(book.id,edition.key,i).catch(()=>{});
      }
      if(book.ocr?.[n]){
        const corrected=fromOCR(book.ocr[n]);
        if(!source.ocr||source.blocks.length!==corrected.length||
           corrected.some((b,i)=>source.blocks[i].text!==b.text))return null;
      }
      if(layer)source=await proof.overlay(book,layer,n,source);
      const known=titleSet(edition.rules);
      const hideFooter=await printedFooter(book,edition,source,r.active?r.total:r.completed);
      return format(source,edition.rules||emptyRules,known,hideFooter);
    }catch{return null}
  }
  async function local(job){
    await save(job,{state:'working',phase:'extract',detail:'准备原书与本机识别服务'});
    await extractPages(job);
    const {draft,total,ai}=check(job);
    if(draft.skipped===total){
      await save(job,{state:'error',draft:{...draft,restart:true},detail:'未能识别出正文，已保留原书。'});
      return;
    }
    let frequency,stats;
    try{({frequency,stats}=await inspect(job))}
    catch(e){if(!e.deferred)await save(job,{draft:{...draft,restart:true}});throw e}
    const headers=[];
    for(const [key,count] of frequency)if(count>=4&&count>=total*.8)headers.push(key);
    const rules={...emptyRules,headers};
    if(globalThis.ShuChapters){
      for(const item of job.book.toc||[])if(!item.auto&&!item.manual&&item.title?.length<=85&&job.printed.size<5000)
        job.printed.add(ShuChapters.key(item.title));
      if(job.printed.size)rules.titles=Array.from(job.printed);
    }
    const prepared={...draft,...stats,rules};
    if(ai){
      await save(job,{phase:'agent',state:'queued',draft:prepared,detail:'本机已完成，等待 AI'});
      job.frequency=frequency;
      enqueue(agentLane,job);
    }else await finish(job,prepared);
  }
  async function review(job){
    const {book,controller}=job;
    const {id,total}=check(job);
    let draft=check(job).draft;
    const read=n=>isCover(draft,n)?{number:n,blocks:[]}:fetchPage(id,draft.key,n);
    for await(const batch of ShuBatches.stream(read,total,draft.cursor,controller.signal)){
      const number=draft.batchesDone+1;
      await save(job,{state:'working',phase:'agent',detail:'AI 第 '+number+' 批 · 原书 '+batch.first+'–'+batch.last+' 页'});
      await checkPressure(job);
      const answer=await ShuAI.call('layout',{blocks:batch.blocks},controller.signal);
      check(job);
      const edits=ShuBatches.validate(answer,batch,job.frequency);
      // Re-read only the affected pages. Keep proposals out of the book record
      // so a thousand-page book does not rewrite thousands of edits every batch.
      const updates=new Map();
      for(const {number:n,i,op} of edits){
        if(!updates.has(n)){
          const source=await read(n);
          if(!source)throw Error('缺少排版原文。');
          updates.set(n,{...source,edits:{...source.edits}});
        }
        updates.get(n).edits[i]=op;
      }
      draft={...draft,cursor:batch.cursor,reviewed:batch.completed,batchesDone:number};
      await save(job,{draft},pages=>{
        for(const [n,source] of updates)pages.put(source,[id,draft.key,n]);
      });
      if(updates.size)forget(id);
    }
    if(draft.reviewed!==total)throw Error('尚未覆盖所有正文，请继续整理。');
    await finish(job,draft);
  }
  // Scanned contents often lose the dotted leaders and page numbers. Only
  // filter new auto entries. Never drop a page, chapter text or saved item.
  function indexHeadings(book,entries){
    const outline=(book.toc||[]).filter(t=>!t.auto&&!t.manual&&t.title);
    if(!outline.length||!entries.length)return entries;
    // Some PDFKit outline labels include the UTF-16 string terminator.
    // Ignore it only in comparisons. Keep the saved title byte-for-byte.
    const key=title=>ShuChapters.key(title).replace(/\u0000+$/u,'');
    const number=t=>key(t.title).match(/^第[零一二三四五六七八九十百千万两兩\d〇壹贰叁肆伍陆柒捌玖拾]+[章回]/u)?.[0];
    const bySlot=new Map(),distant=new Map(),counts=new Map(),pages=new Map();
    const slot=(p,id)=>p+'/'+id;
    const titles=new Set(),marked=new Set(),matches=new Map();
    for(const item of outline){
      if(/^(?:目录|目錄|contents)$/iu.test(key(item.title)))marked.add(item.page);
      titles.add(key(item.title));
      const id=number(item);
      if(!id)continue;
      const k=slot(item.page,id);
      bySlot.set(k,bySlot.has(k)?null:item);
      const range=distant.get(id)||[Infinity,0];
      range[0]=Math.min(range[0],item.page);range[1]=Math.max(range[1],item.page);
      distant.set(id,range);
    }
    if(!bySlot.size)return entries;
    for(const t of entries){
      if(t.manual||!t.auto)continue;
      const id=number(t);
      if(!id)continue;
      const k=slot(t.page,id);
      counts.set(k,(counts.get(k)||0)+1);
      if(t.page>book.pages*.1&&t.page<=book.pages*.9)continue;
      const range=distant.get(id);
      if(!range||bySlot.has(k)||Math.max(t.page-range[0],range[1]-t.page)<5)continue;
      if(!pages.has(t.page))pages.set(t.page,new Set());
      pages.get(t.page).add(id);
      if(key(t.title)!==id&&titles.has(key(t.title))){
        if(!matches.has(t.page))matches.set(t.page,new Set());
        matches.get(t.page).add(id);
      }
    }
    const dense=p=>pages.get(p)?.size>=5;
    // Only treat a dense cluster as an index if it has independent
    // evidence. A volume can legitimately restart numbering at chapter 1.
    const printed=new Set();
    for(const page of pages.keys()){
      if(!dense(page))continue;
      if(matches.get(page)?.size>=5||((marked.has(page)||marked.has(page-1))&&dense(page+1)))printed.add(page);
    }
    // A set iterator visits new neighbours once, even across batch boundaries.
    for(const p of printed){
      for(const n of [p-1,p+1])if(dense(n))printed.add(n);
    }
    const result=[];
    for(const t of entries){
      const id=t.auto&&!t.manual&&number(t);
      if(t.auto&&!t.manual&&printed.has(t.page)&&/^第[零一二三四五六七八九十百千万两兩\d〇]+[部卷]/u.test(key(t.title)))continue;
      if(!id){
        if(t.auto&&!t.manual&&matches.get(t.page)?.size>=5&&titles.has(key(t.title)))continue;
        result.push(t);continue
      }
      const k=slot(t.page,id),original=bySlot.get(k);
      if(!bySlot.has(k)&&printed.has(t.page))continue;
      if(original&&counts.get(k)===1&&key(original.title).startsWith(key(t.title))){
        // Hand the existing merge routine the long title to resolve a
        // split heading to its correct paragraph. Respect saved anchors.
        if(!Number.isInteger(original.para)&&!original.offset)
          result.push({...t,title:original.title});
        continue;
      }
      result.push(t);
    }
    return result;
  }
  // Index the same formatted blocks the reader will use. No chapter-sized strings.
  async function chapterIndex(job,draft){
    if(!globalThis.ShuChapters||!Array.isArray(job.book.toc))return [];
    const {id,total}=check(job),found=[];
    const known=titleSet(draft.rules);
    for(let n=1;n<=total&&found.length<5000;n+=6){
      await checkPressure(job);
      const store=db.transaction('pages').objectStore('pages');
      const batch=await result(store.getAll(range([id,draft.key],n,Math.min(n+5,total))));
      check(job);
      if(batch.length!==Math.min(6,total-n+1))throw Error('目录索引缺少原页。');
      for(const row of batch){
        if(isCover(draft,row.number))continue;
        const parts=format(row,draft.rules||emptyRules,known);
        if(parts)found.push(...ShuChapters.discover(row.number,parts,known).slice(0,5000-found.length));
      }
    }
    check(job);return indexHeadings(job.book,found)
  }
  async function finish(job,draft){
    const found=await chapterIndex(job,draft);
    const {active,ai,id}=check(job);
    const note=(draft.covers.length?' · '+draft.covers.length+' 页封面':'')+
      (draft.blankCount?' · '+draft.blankCount+' 页空白':'');
    const edition={key:draft.key,rules:draft.rules,engine:draft.engine||3,suspect:draft.suspect,issues:draft.issues,ai,skipped:draft.skipped,unread:draft.unread,
      covers:draft.covers,blankCount:draft.blankCount,
      reviewed:draft.reviewed,batchesDone:draft.batchesDone};
    if(found.length&&globalThis.publishChapters)await publishChapters(job.book,found,()=>check(job));
    check(job);
    await save(job,{state:'done',phase:'done',active:edition,draft:null,
      detail:(ai?'AI 已完成 '+draft.batchesDone+' 批':'本机已处理全书')+note},pages=>{
      forget(id);
      if(active&&active.key!==draft.key){
        pages.delete(range([id,active.key]));
        if(proof){
          const k=proof.keyFor(active);
          pages.delete(range([id,k]));pages.delete(range([id,'applied-'+k]));
        }
      }
    });
    proof?.start(job.book);
  }
  // Same geometry and paragraph policy before the background queue reaches
  // the selected page. This path never opens a second PDF or starts OCR.
  function preview(text,layout,number){
    return format(lineSource(text,layout,number),emptyRules)||[];
  }
  // Evidence belongs to this document's in-memory key list. A string alone
  // cannot hide text after a reload, when reflowing a different edition, or
  // on a page where the same words appear at the start of the body.
  const mobileMargins=new WeakMap();
  function mobileMargin(rows,blocks){
    if(rows.length<4||rows.length>1024||blocks.length<2||blocks[1].flow===1)return;
    const first=rows[0],key=PageText.headerKey(blocks[0],0,blocks.length);
    if(!key||first.text!==blocks[0].text||first.text.length>32||
       !/^\p{L}[\p{L} ·/–—-]*\p{L}$/u.test(first.text)||
       /^(?:注释?|註|译注|編者|作者按|目录|目錄|contents\b|notes?\b|chapter\b|part\b)/iu.test(first.text))return;
    const [x,y,w,h]=first.box;
    if(!(x>=.015&&x+w<=.985&&w>0&&w<=.5&&y>=.004&&y+h<=.083&&h>0&&h<=.026))return;
    let side=false,wide=false;
    const heights=[];
    for(let i=1;i<rows.length;i++){
      const [left,top,width,height]=rows[i].box;
      if(!(height>0&&width>0&&Number.isFinite(top)))return;
      // Tolerate a single short right-hand label or folio on the same
      // baseline. Do not combine it with the candidate or hide that label.
      if(!side&&Math.abs(top-y)<h*.3&&Math.abs(height-h)<h*.18&&left>x+w+.08&&
         width<.4&&rows[i].text.length<=24){
        side=true;continue;
      }
      if(top-y-h<Math.max(.016,1.25*h))return;
      if(top>.88)continue;
      heights.push(height);
      if(width>.40)wide=true;
    }
    if(!wide||heights.length<3)return;
    heights.sort((a,b)=>a-b);
    if(h>heights[Math.floor(heights.length/2)]*.92)return;
    return {key,x,y,w,h};
  }
  function sameMargin(a,b){
    return a&&b&&a.key===b.key&&Math.abs(a.x-b.x)<=.012&&Math.abs(a.y-b.y)<=.006&&
      Math.abs(a.w-b.w)<=.015&&Math.abs(a.h-b.h)<=a.h*.1;
  }
  async function mobileHeaders(doc,book,valid=()=>true){
    const total=book?.pages;
    if(!Number.isSafeInteger(total)||total<6||doc?.numPages!==total)return [];
    // Skip the cover. Read a bounded spread, retaining only a short text
    // key and its four normalized coordinates after each page is released.
    const count=Math.min(6,total-1),hits=[];
    try{
      for(let i=0;i<count;i++){
        if(!valid())return [];
        const n=2+Math.round((total-2)*i/(count-1));
        if(book.ocr?.[n])continue;
        const page=await doc.getPage(n);
        try{
          if(!valid())return [];
          const {items}=await page.getTextContent();
          if(!valid())return [];
          if(!Array.isArray(items)||items.length>4096)continue;
          const {margin}=pdfSource(items,page,n,true);
          if(margin)hits.push(margin);
        }finally{page.cleanup?.()}
      }
      if(!valid())return [];
      const hit=hits.find(a=>hits.filter(b=>sameMargin(a,b)).length>=5);
      if(!hit)return [];
      const normalize=s=>globalThis.ShuChapters?.key?.(s)??s.trim();
      const text=normalize(hit.key.slice(4));
      if(book.toc?.some(t=>t.title&&normalize(t.title)===text))return [];
      const keys=Object.freeze([hit.key]);
      mobileMargins.set(keys,hit);
      return keys;
    }catch{return []}
  }
  function pdfPreview(items,page,number,headings,headers){
    const prior=mobileMargins.get(headers);
    const source=pdfSource(items,page,number,!!prior);
    const rules=sameMargin(prior,source.margin)?{...emptyRules,headers}:emptyRules;
    return source.lines?format(source,rules,headings)||[]:source.blocks;
  }
  const proof=globalThis.ShuProofreader?.({
    record:id=>records.get(id),fetchPage,write,forget,committed:id=>committing.get(id),
    format:(source,ed)=>format(source,ed.rules||emptyRules,titleSet(ed.rules)),
    enqueue:j=>enqueue(localLane,{book:j.book,proofJob:j}),
    canYield:()=>localLane.queue.some(j=>!j.proofJob&&jobs.get(j.book.id)===j),
    publish:b=>globalThis.ShuAI?.proofChanged?.(b,status(b)),
    pressureFailure:stopped,
    async checkPressure(cursor){
      if(waiting.size||proof.waiting()||(await gate(cursor)).busy)
        throw Object.assign(Error('内存保护 · 暂缓后台复核 [shuyu:admission]'),{deferred:true});
    }
  });
  globalThis.ShuLayout=Object.freeze({indexHeadings,preview,pdfPreview,mobileHeaders,init,start,stop,remove,parts,status,originalView,
    resumeProofread:b=>proof?.resume(b),rollbackProofread:b=>proof?.rollback(b),
    setProofreadEnabled:enabled=>proof?.setEnabled(enabled)});

})();
