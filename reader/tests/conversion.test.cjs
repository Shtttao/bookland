const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');

test('layout jobs use independent, resumable local editions and bounded Codex directives', async t => {
  const browser = await chromium.launch({channel:'chrome', headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage({offline:true});
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.route('**/*', route => route.fulfill({contentType:'text/html', body:'<title>排版测试</title>'}));
  await page.goto('https://book.test/');
  const install = async (allowResume = false) => {
    for (const script of ['text', 'fullbook', 'conversion']) {
      await page.addScriptTag({path:path.resolve(__dirname, '../web/'+script+'.js')});
    }
    await page.evaluate(async allowResume => {
      const make = (name, pages) => ({id:name.repeat(64), pages, ocr:{}});
      window.demo = make('a', 59); window.scan = make('b', 1); window.waiting = make('c', 2);
      window.calls = []; window.opens = []; window.changes = [];
      window.readPDF = async id => id;
      window.canOCR = () => true;
      window.recognize = async () => '第二章 溪水\n我沿着山间的石头小路\n慢慢向前走。';
      window.openPDF = async id => {
        opens.push(id);
        return {
          numPages:[demo,scan,waiting].find(b => b.id === id).pages,
          destroy:async () => {},
          getPage:async n => ({
            cleanup(){},
            getTextContent:async () => {
              const parts = id === scan.id ? [] : [
                '山海之间', '【渡口'+n+'】', '山坡上的风吹乱了那株', '芦苇的叶子。', '问题'+n,
                '走到小屋门外', '他突然停下', '轻声问了一句话。', String(n)
              ];
              return {items:parts.map((str,i) => ({
                str, transform:[10,0,0,10,30,800-i*32], width:150, height:10
              }))};
            }
          })
        };
      };
      window.ShuAI = {
        layoutChanged(book, state) { changes.push([book.id, state.state]); },
        async call(op, payload, signal) {
          if (op !== 'layout' || signal.aborted || new TextEncoder().encode(JSON.stringify(payload)).length > 56*1024) {
            throw Error('invalid request');
          }
          calls.push(payload.blocks.map(b => b.page));
          if (window.intercept) return intercept(payload, signal);
          const ids=i=>payload.blocks.filter(v=>(v.id-1)%9===i).map(v=>v.id);
          return {hide:ids(0),headings:ids(1),joins:ids(3)};
        }
      };
      await ShuLayout.init([demo, scan, waiting], () => allowResume);
      window.until = async (book, state) => {
        for (let i = 0; i < 300; i++) {
          if (ShuLayout.status(book).state === state) return;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        throw Error('没有等到 '+state+'，当前 '+JSON.stringify(ShuLayout.status(book)));
      };
    }, allowResume);
  };
  await install();
  await t.test('59 页都进入 Agent，包含旧版未采样的正文', async () => {
    const result = await page.evaluate(async () => {
      await ShuLayout.start(demo);
      await until(demo, 'done');
      return {calls, status:ShuLayout.status(demo), text:await ShuLayout.parts(demo, 11)};
    });
    assert.ok(result.calls.length>=4);
    assert.deepEqual([...new Set(result.calls.flat())],Array.from({length:59},(_,i)=>i+1));
    assert.equal(result.calls.flat().length,59*9);
    assert.equal(result.calls.flat().includes(11), true);
    assert.deepEqual(result.text.slice(0, 2), [
      {text:'【渡口11】', heading:true},
      {text:'山坡上的风吹乱了那株芦苇的叶子。', heading:false}
    ]);
    assert.equal(result.text.at(-1).text, '轻声问了一句话。');
    assert.equal(result.status.completed, 59);
    assert.equal(result.status.available, true);assert.equal(result.status.reviewed,59);
  });
  await t.test('rejects unknown IDs, preserves previous edition, and resumes from the last valid batch', async () => {
    const result = await page.evaluate(async () => {
      const old = await ShuLayout.parts(demo, 1);
      calls.length = 0;
      window.intercept = () => ({headings:[], hide:[], joins:calls.length === 2 ? [70000] : []});
      await ShuLayout.start(demo);
      await until(demo, 'error');
      const after = await ShuLayout.parts(demo, 1), failure = ShuLayout.status(demo);
      window.intercept = () => ({headings:[], hide:[3], joins:[]}); // cannot hide prose
      await ShuLayout.start(demo);
      await until(demo, 'done');
      return {old, after, failure, calls, opens, next:await ShuLayout.parts(demo, 2)};
    });
    assert.deepEqual(result.old, result.after);
    assert.match(result.failure.detail, /校验/);
    assert.equal(result.opens.length, 1);
    assert.equal(result.calls.length, 5);
    assert.deepEqual(result.calls[1], result.calls[2]);
    assert.equal(result.next[0].heading, false);
    assert.equal(result.next[1].text, '山坡上的风吹乱了那株');
  });
  await t.test('cancel pauses an in-flight job, removes queued work and never reopens a book on restart', async () => {
    await page.evaluate(async () => {
      calls.length = 0;
      window.intercept = (payload, signal) => new Promise((_,reject) => {
        signal.addEventListener('abort', () => reject(Error('cancelled')));
      });
      await ShuLayout.start(demo);
      await ShuLayout.start(waiting);
    });
    await page.waitForFunction(() => calls.length === 1);
    const values = await page.evaluate(async () => {
      await ShuLayout.remove(waiting);
      await ShuLayout.stop(demo);
      return [ShuLayout.status(demo).state, ShuLayout.status(waiting).state, calls.length];
    });
    assert.deepEqual(values, ['paused', 'idle', 1]);
    await page.reload(); await install();
    const resumed = await page.evaluate(async () => {
      const before = [ShuLayout.status(demo).state, !!await ShuLayout.parts(demo, 1), calls.length];
      await ShuLayout.start(demo); await until(demo, 'done');
      await ShuLayout.remove(demo);
      return [before, opens, await ShuLayout.parts(demo, 1), ShuLayout.status(demo).state];
    });
    assert.deepEqual(resumed, [['paused', true, 0], [], null, 'idle']);
  });
  await t.test('OCR and offline processing work without AI; a first-use failure keeps a local reading edition', async () => {
    const result = await page.evaluate(async () => {
      calls.length = 0;
      await ShuLayout.start(scan, false);
      await until(scan,'done');
      const offlineCalls = calls.length;
      window.intercept = () => { throw Error('网络暂不可用'); };
      await ShuLayout.start(waiting);
      await until(waiting, 'error');
      return {offlineCalls, scan:await ShuLayout.parts(scan, 1),
        error:ShuLayout.status(waiting), fallback:await ShuLayout.parts(waiting, 1)};
    });
    assert.equal(result.offlineCalls, 0);
    assert.deepEqual(result.scan, [{text:'第二章 溪水', heading:true}, {text:'我沿着山间的石头小路慢慢向前走。', heading:false}]);
    assert.equal(result.error.available, true);
    assert.match(result.error.detail, /网络暂不可用/);
    assert.ok(result.fallback.length);
  });
  await t.test('a later OCR correction wins, and an unreadable page does not block later pages', async () => {
    const result = await page.evaluate(async () => {
      scan.ocr[1] = '这是识别后的新版本';
      const stale = await ShuLayout.parts(scan, 1);
      const original = openPDF;
      window.openPDF = async id => {
        const doc = await original(id), get = doc.getPage;
        doc.getPage = async n => {
          if (n === 1) throw Error('损坏的页面');
          return get(n);
        };
        return doc;
      };
      await ShuLayout.start(waiting, false); await until(waiting,'done');
      return {stale, first:await ShuLayout.parts(waiting,1), second:await ShuLayout.parts(waiting,2),
        detail:ShuLayout.status(waiting).detail, unread:ShuLayout.status(waiting).unread};
    });
    assert.equal(result.stale, null);
    assert.equal(result.first, null);
    assert.ok(result.second.length);
    assert.deepEqual(result.unread,[1]);
    assert.doesNotMatch(result.detail, /页无正文|待核对/);
  });
  await t.test('full coverage preserves non-BMP characters without truncating the local edition', async () => {
    const result = await page.evaluate(async () => {
      const block = '文'.repeat(349) + '𠮷' + '文'.repeat(350) + '。';
      for (let n = 1; n <= demo.pages; n++) demo.ocr[n] = Array(16).fill(block).join('\n');
      const payloads = [];
      window.intercept = payload => {
        payloads.push(payload.blocks.map(b => b.text));
        return {joins:[], hide:[], headings:[]};
      };
      await ShuLayout.start(demo,true);
      await until(demo,'done');
      return [payloads.flat().every(text => text === block),
        payloads.flat().length, (await ShuLayout.parts(demo, 1))[0].text === block];
    });
    assert.deepEqual(result, [true, 59*16, true]);
  });
  await t.test('Codex 待回复时首书已可读，第二本同时在本机完成，取消后保留断点',async()=>{
    const result=await page.evaluate(async()=>{
      await ShuLayout.remove(demo);await ShuLayout.remove(waiting);
      calls.length=0;
      window.intercept=(data,signal)=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('stop'))));
      await ShuLayout.start(demo,true);
      for(let i=0;i<300&&!calls.length;i++)await new Promise(r=>setTimeout(r,10));
      const canRead=!!(await ShuLayout.parts(demo,58))?.length;
      await ShuLayout.start(waiting,false);await until(waiting,'done');
      await ShuLayout.stop(demo);
      return [canRead,ShuLayout.status(demo).state,ShuLayout.status(waiting).state,calls.length];
    });
    assert.deepEqual(result,[true,'paused','done',1]);
  });
  await t.test('退出时只保存已确认批次，重启后从第 17 页接续，不重复整书识别',async()=>{
    await page.reload();await install();
    await page.evaluate(async()=>{
      await ShuLayout.remove(demo);
      window.intercept=()=>calls.length===1?{headings:[],hide:[],joins:[]}:new Promise(()=>{});
      await ShuLayout.start(demo,true);
    });
    await page.waitForFunction(()=>calls.length===2);
    assert.equal(await page.evaluate(()=>ShuLayout.status(demo).reviewed),16);
    await page.reload();await install(true);
    const after=await page.evaluate(async()=>{
      await until(demo,'done');
      return [calls.length,calls.flat()[0],calls.flat().at(-1),opens,ShuLayout.status(demo).reviewed];
    });
    assert.deepEqual(after,[3,17,59,[],59]);
  });
  await t.test('未允许续跑时暂停旧任务，以后启用新书自动整理也不重发旧书',async()=>{
    await page.reload();await install();
    await page.evaluate(async()=>{
      window.intercept=()=>new Promise(()=>{});
      await ShuLayout.start(demo,true,false,true);
    });
    await page.waitForFunction(()=>calls.length===1);
    await page.reload();await install(false);
    assert.equal(await page.evaluate(()=>ShuLayout.status(demo).state),'paused');
    await page.reload();await install(true);
    const previous=await page.evaluate(async()=>{
      await ShuLayout.start(scan,true,false,true);await until(scan,'done');
      return [ShuLayout.status(demo).state,calls.length];
    });
    assert.deepEqual(previous,['paused',1]);
    await page.evaluate(async()=>{await ShuLayout.start(demo,true);await until(demo,'done')});
    assert.equal(await page.evaluate(()=>ShuLayout.status(demo).reviewed),59);
  });
  await t.test('本机排版保留七页的重复对白和嵌套引语，重开后仍可读',async()=>{
    await page.reload();await install();
    await page.evaluate(async()=>{
      const story={id:'d'.repeat(64),pages:7};
      window.ShuWorker={available:true,open:async()=>({
        extract:async n=>({text:'“他回来了。”\n第'+n+'户。\n（「真的？」）'}),
        close:async()=>{}
      })};
      await ShuLayout.start(story,false);
      await until(story,'done');
    });
    await page.reload();await install();
    const pages=await page.evaluate(async()=>{
      const story={id:'d'.repeat(64),pages:7};
      await ShuLayout.init([story]);
      return Promise.all(Array.from({length:7},async(_,i)=>
        (await ShuLayout.parts(story,i+1)).map(b=>b.text)));
    });
    for(const [i,lines] of pages.entries()){
      assert.deepEqual(lines,['“他回来了。”','第'+(i+1)+'户。','（「真的？」）']);
    }
  });
  await t.test('旧缓存中误判的页眉和隐藏指令不再遮住原句、标题，仍去除书名和页码',async()=>{
    await page.reload();await install();
    const result=await page.evaluate(async()=>{
      const book={id:'e'.repeat(64),pages:3}, key='old';
      const db=await new Promise((resolve,reject)=>{
        const req=indexedDB.open('bookland-layout-v1');
        req.onsuccess=()=>resolve(req.result);
        req.onerror=()=>reject(req.error);
      });
      const tx=db.transaction(['records','pages'],'readwrite');
      const rules={headers:['top:“他回来了。”','bottom:山海之间','top:【海风】','top:【小岛】'],
                   headings:['brackets'],joins:[],pages:{}};
      tx.objectStore('records').put({id:book.id,total:3,version:3,state:'done',
        active:{key,rules}},book.id);
      const pages=tx.objectStore('pages');
      pages.put({number:1,blocks:[{text:'“他回来了。”'},{text:'甲。'},{text:'山海之间'}]},[book.id,key,1]);
      pages.put({number:2,blocks:[{text:'【海风】',heading:true},{text:'乙。'},{text:'"Stop!"'}],
        edits:{0:'hide',2:'hide'}},[book.id,key,2]);
      pages.put({number:3,blocks:[{text:'【小岛】'},{text:'丙。'},{text:'3 / 3'}]},[book.id,key,3]);
      await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error)});
      db.close();
      await ShuLayout.init([book]);
      return {pages:await Promise.all([1,2,3].map(n=>ShuLayout.parts(book,n))),calls,opens};
    });
    assert.deepEqual(result,{pages:[
      [{text:'“他回来了。”',heading:false},{text:'甲。',heading:false}],
      [{text:'【海风】',heading:true},{text:'乙。',heading:false},{text:'"Stop!"',heading:false}],
      [{text:'【小岛】',heading:true},{text:'丙。',heading:false}]
    ],calls:[],opens:[]});
  });
  assert.deepEqual(errors, []);
});
