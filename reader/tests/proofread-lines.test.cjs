// Pure Node. All pages, optical observations and book state are synthetic.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash, webcrypto} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const hash = text => createHash('sha256').update(text).digest('hex');
const scripts = ['text', 'chapters', 'conversion', 'proofread'].map(name =>
  new vm.Script(fs.readFileSync(path.join(__dirname, '../web', name + '.js'), 'utf8'),
    {filename:name + '.js'}));
const page = 31, id = 'a'.repeat(64), active = {key:'fixture'};
const key = 'proof-4-fixture', applied = 'applied-' + key;
const before = '岛上的木屋亮着等。', after = '岛上的木屋亮着灯。';
const title = '第一章 海风', recovered = '第二章 晨曦';
const lines = ['山海札记', '31', title, before, '渔船已经靠岸。'];

async function check({edit = () => {}, expected, headerY = .05, numberX = .84} = {}) {
  const errors = [];
  let format;
  const ctx = vm.createContext({
    crypto:webcrypto, TextEncoder, TextDecoder, structuredClone, atob,
    console:{error:(...args) => errors.push(args)},
    ShuWorker:{available:true}, ShuFiles:{}, prefs:{autoProofread:true},
    // Capture conversion.js's real paragraph formatter before loading proofread.js.
    ShuProofreader:deps => { format = deps.format; },
    setTimeout(fn, ms) {
      assert.equal(ms, 15, 'a completed edition must not start an OCR job');
      return setTimeout(fn, ms);
    }
  });
  for (const script of scripts) script.runInContext(ctx);
  const book = {id, pages:page, marks:[], toc:[], ocr:{}};
  let record = {id, active, total:page, completed:page, state:'done',
    proofread:{key, version:4, state:'done', total:page, completed:page, changed:0}};
  // The running header and folio are separate regions with the same baseline.
  const layout = [[.10,.05,.27,.03], [numberX,headerY,.05,.03], [.31,.15,.38,.04],
    [.12,.25,.68,.03], [.12,.52,.62,.03]];
  const baseline = {text:lines.join('\n'), layout};
  const original = {number:page, ocr:true, lines:true,
    blocks:ctx.PageText.readingLines(baseline.text, layout)};
  assert.equal(original.blocks.find(b => b.text === title)?.heading, true);
  const para = format(original, active).findIndex(p => p.text.includes(before));
  assert.ok(para >= 0);
  const observations = [];
  function observe(text, box, line) {
    const observation = observations.push({text, box}) - 1;
    return {part:1, observation, observed:hash(text), ...(line == null ? {insert:true} : {line})};
  }
  const item = {number:page, decision:'preserved', proof:{
    image:{kind:'scan'}, baseline, regions:[{part:1, lines:observations}]}};
  const rows = [0, 1, 2, observe(after, layout[3], 3), 4];
  const choice = {visual:true, page, original:hash(original.blocks.map(b => b.text).join('\n')), rows};
  const manifest = {id, edition:active.key, version:4, choices:[choice]};
  edit({book, original, rows, choice, manifest, layout, observe, para});
  ctx.shuyuProofConfig = {only:id, choices:Buffer.from(JSON.stringify(manifest)).toString('base64')};
  const store = new Map([[active.key, original], [key, item]]);
  const snapshot = JSON.stringify({record, book, original, item});
  let writes = 0;
  const reader = ctx.ShuProofreader({
    format, record:who => who === id ? record : undefined,
    async fetchPage(who, edition, n) {
      assert.equal(who, id);
      assert.equal(n, page);
      return structuredClone(store.get(edition));
    },
    async write(who, next, transaction) {
      assert.equal(who, id);
      writes++;
      transaction({put(value, [owner, edition, n]) {
        assert.equal(owner, id);
        assert.equal(n, page);
        assert.ok(edition === key || edition === applied);
        store.set(edition, structuredClone(value));
      }});
      record = next;
    },
    publish(){}, forget(){}
  });
  assert.equal(reader.keyFor(active), key);
  await reader.init([book]);
  assert.deepEqual(errors, [], 'a caught exception must never count as a protected page');
  assert.equal(writes, expected ? 1 : 0);
  if (!expected) {
    assert.equal(store.has(applied), false);
    assert.equal(store.get(key).judged, undefined);
    assert.equal(JSON.stringify({record, book, original, item}), snapshot);
    return;
  }
  assert.equal(record.proofread.changed, 1);
  assert.equal(record.proofread.adjudicated, 1);
  assert.equal(store.get(key).decision, 'confirmed');
  assert.deepEqual(store.get(key).judged, manifest.choices);
  const blocks = store.get(applied).blocks;
  assert.deepEqual(blocks.map(b => b.text), expected);
  assert.deepEqual(blocks.filter(b => b.heading).map(b => b.text),
    expected.includes(recovered) ? [title, recovered] : [expected[2]]);
  assert.equal(store.get(active.key).blocks.find(b => b.text === before)?.text, before);
}

const corrected = lines.slice();
corrected[3] = after;
test('v4 preserves the existing same-row header and folio while correcting body text',
  () => check({expected:corrected}));
test('a high folio emitted after the unmodified running title stays at its original index',
  () => check({headerY:.012,expected:corrected}));
test('a folio slightly above its paired header also preserves reading order',
  () => check({headerY:.048, expected:corrected}));
test('an independent omitted title is restored without changing the existing title',
  () => check({expected:[...lines.slice(0, 4), recovered, lines[4]], edit({rows, observe}) {
    rows[3] = 3;
    rows.splice(4, 0, observe(recovered, [.3,.38,.4,.04]));
  }}));
test('overlapping original regions cannot claim the shared-row exception',
  () => check({numberX:.22}));

const blocked = {
  'insert overlaps body':({rows, observe, layout}) => rows.splice(4, 0, observe('重复文字。', layout[3])),
  'insert shares header band even if horizontally separate':({rows, observe}) =>
    rows.splice(1, 0, observe('附加文字', [.45,.05,.18,.03])),
  'insertion breaks vertical order':({rows, observe}) =>
    rows.splice(3, 0, observe('次序错误。', [.1,.38,.6,.03])),
  'source rows swapped':({rows}) => rows.splice(0, 2, 1, 0),
  'source row repeated':({rows}) => rows.splice(2, 0, 1),
  'source row omitted':({rows}) => rows.pop(),
  'existing heading altered':({rows, observe, layout}) => { rows[2] = observe('第一章 海云', layout[2], 2); },
  'old manifest version':({manifest}) => { manifest.version = 1; },
  'stale edition':({manifest}) => { manifest.edition = 'older'; },
  'stale source fingerprint':({choice}) => { choice.original = hash('older original'); },
  'stale observation fingerprint':({rows}) => { rows[3].observed = hash('older observation'); },
  'reading position':({book, para}) => { book.pos = {page, para, offset:2}; },
  'bookmark at paragraph start':({book, para}) => book.marks.push({page, para, offset:0}),
  'chapter anchor':({book, para}) => book.toc.push({page, para}),
  'manual OCR':({book}) => { book.ocr[page] = '人工校订正文。'; },
  'manual layout edits':({original}) => { original.edits = {1:'hide'}; }
};
for (const [name, edit] of Object.entries(blocked)) test('protects ' + name, () => check({edit}));

function tail({book,choice,observe},auto=false,x=.70) {
  book.toc=[{page,para:1,offset:0,title:title+'　序曲',auto}];
  choice.titleTail={...observe('序曲',[x,.15,.13,.04],2),transcript:'序曲'};
}
const extended=corrected.slice();
extended[2]=title+'　序曲';
test('same-row optical continuation also requires the original outline',
  () => check({expected:extended,edit:ctx=>tail(ctx)}));
test('a generated title is not independent evidence',() => check({edit:ctx=>tail(ctx,true)}));
test('overlapping heading fragments cannot be appended',() => check({edit:ctx=>tail(ctx,false,.40)}));
test('a mismatched outline cannot expand a heading',()=>check({edit:ctx=>{
  tail(ctx);ctx.book.toc[0].title='另一个标题';
}}));
