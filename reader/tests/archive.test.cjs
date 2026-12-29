const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {readFileSync} = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
globalThis.JSZip = require('jszip');
require('../web/archive.js');

const pdf = new TextEncoder().encode('%PDF-1.7\n%一次往返\n%%EOF\n');
const book = {
  id: createHash('sha256').update(pdf).digest('hex'),
  title: '风与海', author: '苏雨', pages: 12, cover: '',
  added: 1711151100000, opened: 1711151199000, favorite: true, mode: 'text',
  pos: {page: 4, para: 3, ratio: 0.25},
  marks: [{id: 'a', title: '引子', page: 1, para: 0, ratio: 0}],
  toc: [{title: '第一章', page: 3, depth: 0, manual: true}],
  ocr: {'3': '远处的灯塔\n照亮岩石。'}
};
const path = 'books/' + book.id + '.pdf';

async function roundTrip(item) {
  const [{book: restored}] = await ShelfArchive.unpack(await ShelfArchive.pack([item], async () => pdf));
  return restored;
}

test('v1 retains the actual view separately from auto mode, and distinguishes manual and progress bookmarks', async () => {
  const item = {...book, mode: 'auto', pos: {...book.pos, mode: 'text'}, marks: [
    ...book.marks,
    {...book.pos, mode: 'text', id: 'manual', title: '导入的阅读进度', origin: 'manual'},
    {page: 2, para: 0, ratio: 0.75, mode: 'pdf', id: 'progress', title: '另一台设备', origin: 'progress'}
  ]};
  assert.deepEqual(await roundTrip(item), item);
});

test('ZIP contains the original PDF and a readable manifest and restores all reading data', async () => {
  assert.equal(typeof globalThis.ShelfArchive?.pack, 'function');
  const writes = [], reads = [];
  const files = new Map([[book.id, pdf]]);
  const bytes = await ShelfArchive.pack([structuredClone(book)], async id => files.get(id), p => writes.push(p));
  assert.ok(bytes instanceof Uint8Array);
  const zip = await JSZip.loadAsync(bytes, {checkCRC32: true});
  assert.deepEqual(await zip.file(path).async('uint8array'), pdf);
  const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
  assert.deepEqual(manifest, {format: 'shuyu', version: 1, books: [book]});
  assert.deepEqual(await ShelfArchive.unpack(bytes, p => reads.push(p)), [{book, bytes: pdf}]);
  for (const progress of [writes, reads]) {
    assert.equal(progress[0], 0);
    assert.equal(progress.at(-1), 100);
    assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
  }
});

test('reimport keeps the local reading place, stores the other place once, and combines unique annotations', () => {
  assert.equal(typeof ShelfArchive.merge, 'function');
  const local = {...book, favorite: false};
  const mark = {id: 'b', title: '灯塔', page: 7, para: 0, ratio: 0};
  const chapter = {title: '尾声', page: 11, depth: 0};
  const incoming = {
    ...book, title: '另一书名', opened: book.opened + 100, pos: {page: 4, para: 5, ratio: 0.8},
    marks: [...book.marks, mark], toc: [...book.toc, chapter], ocr: {'3': '旧文本', '9': '海浪'}
  };
  const merged = ShelfArchive.merge(structuredClone(local), structuredClone(incoming));
  assert.equal(merged.title, local.title);
  assert.equal(merged.favorite, true);
  assert.deepEqual(merged.pos, local.pos);
  assert.deepEqual(merged.marks.slice(0, 2), [...book.marks, mark]);
  assert.equal(merged.marks.length, 3);
  const {id, title, ...saved} = merged.marks[2];
  assert.ok(id && title);
  assert.deepEqual(saved, {...incoming.pos, mode: 'text', origin: 'progress'});
  assert.deepEqual(merged.toc, [...book.toc, chapter]);
  assert.deepEqual(merged.ocr, {...book.ocr, '9': '海浪'});
  assert.deepEqual(ShelfArchive.merge(structuredClone(merged), incoming), merged);
});

test('independent shelves collapse only automatic progress at the same position, even after renaming', async () => {
  const pos = {page: 3, para: 0, ratio: 0.75};
  const source = {...book, marks: [], mode: 'pdf', pos};
  const manual = {id: 'one', title: '导入的阅读进度', ...pos, mode: 'pdf', origin: 'manual'};
  const legacy = {id: 'two', title: '导入的阅读进度', ...pos};
  const a = await roundTrip(ShelfArchive.merge({...book, marks: [manual]}, source));
  const b = await roundTrip(ShelfArchive.merge({
    ...book, marks: [legacy], pos: {page: 2, para: 0, ratio: 0}
  }, source));
  assert.equal(a.marks.length, 2);
  assert.equal(b.marks.length, 2);
  a.marks[1].title = '保留此名称';
  const merged = await roundTrip(ShelfArchive.merge(a, b));
  assert.deepEqual(merged.marks.filter(m => m.origin !== 'progress'), [manual, legacy]);
  assert.deepEqual(merged.marks.filter(m => m.origin === 'progress').map(m => [m.page, m.mode, m.title]),
    [[3, 'pdf', '保留此名称'], [2, 'text', '导入的阅读进度']]);
  assert.deepEqual(ShelfArchive.merge(merged, b), merged);
});

test('equal coordinates in different views represent distinct progress, including a PDF shown in auto mode', async () => {
  const pos = {page: 4, para: 0, ratio: 0.75};
  const local = {...book, pos, marks: []};
  const remote = {...book, mode: 'auto', pos: {...pos, mode: 'pdf'}, marks: []};
  assert.equal(ShelfArchive.samePlace({...pos, mode: 'text'}, remote.pos), false);
  const merged = await roundTrip(ShelfArchive.merge(local, remote));
  assert.deepEqual(merged.pos, pos);
  assert.equal(merged.mode, 'text');
  assert.deepEqual(merged.marks.map(m => [m.origin, m.mode, m.ratio]), [['progress', 'pdf', 0.75]]);
  assert.deepEqual(ShelfArchive.merge(merged, {...remote, mode: 'pdf', pos}), merged);
  const other = {...book, pos: {page: 6, para: 0, ratio: 0}, marks: []};
  const both = ShelfArchive.merge(other, merged);
  assert.deepEqual(both.marks.map(m => m.mode), ['pdf', 'text']);
});

// Exercise the reader's actions and persistence with fixed page and paragraph geometry.
function readerSession() {
  const noop = () => {};
  const viewport = {clientWidth: 600, clientHeight: 400, scrollHeight: 1000,
    scrollTop: 0, addEventListener: noop, getBoundingClientRect: () => ({top: 0})};
  const blocks = [0, 1, 2, 3].map(p => ({
    dataset: {p}, textContent: '正文第' + p + '段',
    getBoundingClientRect: () => ({top: p * 100 - viewport.scrollTop,
      bottom: (p + 1) * 100 - viewport.scrollTop, height: 100})
  }));
  const nodes = {'#viewport': viewport, '#paper': {querySelectorAll: () => blocks, querySelector: () => null, replaceChildren: noop}};
  const $ = selector => blocks[selector.match(/data-p="(\d+)"/)?.[1]] ||
    (nodes[selector] ??= {style: {}, hidden: true, focus: noop, select: noop, classList: {remove: noop, toggle: noop}});
  const ctx = vm.createContext({
    $, AbortController, DOMException, document: {addEventListener: noop}, addEventListener: noop, setTimeout, clearTimeout,
    reader: $('#reader'), shelf: $('#library'), actions: {}, selectedId: '', current: null,
    startPos: page => ({page, para: 0, ratio: 0}), clamp: (n, min, max) => Math.max(min, Math.min(n, max)),
    closeDialog: noop, bindFormSubmit: noop, modal: noop, toast: noop, tool: noop, action: noop, icon: noop, applySettings: noop,
    progress: noop, canOCR: () => false, percent: noop, esc: String, uid: () => crypto.randomUUID(),
    persist: async item => {ctx.saved = structuredClone(item)}, readPDF: async () => pdf,
    devicePixelRatio: 1, renderCanvas: async () => ({style: {setProperty(k,v){this[k]=v}}}),
    openPDF: async () => ({numPages: book.pages, getPage: async () => ({
      cleanup: noop, getTextContent: async () => ({items: blocks.map(b => ({text: b.textContent}))})
    })}), PageText: {blocks: items => items, chapter: () => false}
  });
  ctx.window = ctx;
  vm.runInContext(readFileSync(require.resolve('../web/reader.js'), 'utf8'), ctx, {filename: 'reader.js'});
  return ctx;
}

test('shelf, drawer, resume and jump history each restore the view associated with the position', async () => {
  const local = {...book, marks: [], pos: {page: 4, para: 2, ratio: 0.25}};
  const remote = {...book, marks: [], mode: 'pdf', pos: {page: 5, para: 0, ratio: 0.75}};
  for (const [from, to, y, previousY] of [[local, remote, 450, 225], [remote, local, 225, 450]]) {
    const merged = await roundTrip(ShelfArchive.merge(from, to));
    const state = ctx => [ctx.current.view, ctx.saved.pos.page, ctx.$('#viewport').scrollTop];
    const expected = [to.mode, to.pos.page, y];
    const shelf = readerSession();
    await shelf.actions.markOpen({dataset: {i: 0}}, structuredClone(merged));
    assert.deepEqual(state(shelf), expected);
    const resumed = readerSession();
    await resumed.actions.read(null, await roundTrip(shelf.saved));
    assert.deepEqual(state(resumed), expected);
    const drawer = readerSession();
    await drawer.actions.read(null, merged);
    drawer.current.panel = 'marks';
    await drawer.actions.entry({closest: () => ({dataset: {i: 0}})});
    assert.deepEqual(state(drawer), expected);
    await drawer.actions.history();
    assert.deepEqual(state(drawer), [from.mode, from.pos.page, previousY]);
  }
});

test('history restores the previous PDF scroll even after text becomes available and keeps auto mode', async () => {
  const ctx = readerSession();
  const pos = {page: 4, para: 0, ratio: 0.75, mode: 'pdf'};
  const mark = {id: 'text', title: '重排书签', page: 8, para: 2, ratio: 0, mode: 'text'};
  await ctx.actions.read(null, {...book, mode: 'auto', pos, marks: [mark]});
  const state = () => [ctx.current.view, ctx.saved.mode, ctx.saved.pos.page, ctx.$('#viewport').scrollTop];
  assert.deepEqual(state(), ['pdf', 'auto', 4, 450]);
  ctx.current.panel = 'marks';
  await ctx.actions.entry({closest: () => ({dataset: {i: 0}})});
  assert.deepEqual(state(), ['text', 'text', 8, 200]);
  await ctx.actions.history();
  assert.deepEqual(state(), ['pdf', 'auto', 4, 450]);
  assert.deepEqual(ctx.saved.pos, pos);
  await ctx.actions.next();
  assert.deepEqual(state(), ['text', 'auto', 5, 0]);
});

test('opening a text progress bookmark persists its sentence anchor before the first scroll', async () => {
  const pos = {page: 4, para: 2, ratio: 0, offset: 0, anchor: {fragment: '正文第2段', at: 0}};
  const local = {...book, mode: 'pdf', marks: [], pos: {page: 1, para: 0, ratio: 0.4}};
  const remote = {...book, marks: [], pos};
  const ctx = readerSession();
  await ctx.actions.markOpen({dataset: {i: 0}}, ShelfArchive.merge(local, remote));
  assert.deepEqual((await roundTrip(ctx.saved)).pos, {...pos, mode: 'text'});
});

test('auto mode records the actual view for progress and new manual bookmarks without forcing future pages', async () => {
  const ctx = readerSession();
  await ctx.actions.read(null, {...book, mode: 'auto', pos: {page: 1, para: 0, ratio: 0}, marks: []});
  assert.equal(ctx.current.view, 'pdf');
  ctx.$('#viewport').scrollTop = 450;
  await ctx.savePosition();
  ctx.actions.bookmark();
  ctx.$('#entryTitle').value = '导入的阅读进度';
  await ctx.actions.saveMark();
  const saved = await roundTrip(ctx.saved);
  assert.equal(saved.mode, 'auto');
  assert.deepEqual(saved.pos, {page: 1, para: 0, ratio: 0.75, mode: 'pdf'});
  assert.deepEqual(saved.marks.map(m => [m.origin, m.mode, m.ratio]), [['manual', 'pdf', 0.75]]);
  const resumed = readerSession();
  await resumed.actions.read(null, saved);
  await resumed.actions.next();
  assert.equal(resumed.current.view, 'text');
  const reopened = readerSession();
  await reopened.actions.markOpen({dataset: {i: 0}}, await roundTrip(resumed.saved));
  assert.deepEqual([reopened.current.view, reopened.saved.pos.page, reopened.$('#viewport').scrollTop],
    ['pdf', 1, 450]);
  await reopened.actions.next();
  assert.deepEqual([reopened.current.view, reopened.saved.mode, reopened.saved.pos.page], ['text', 'auto', 2]);
});

test('background chapter sorting cannot redirect an edit or deletion to another chapter', async () => {
  for (const remove of [false, true]) {
    const ctx = readerSession();
    await ctx.actions.read(null, structuredClone(book));
    ctx.actions.editEntry({closest: () => ({dataset: {i: 0}})});
    ctx.current.book.toc.unshift({page: 1, title: '序', depth: 0});
    ctx.$('#entryTitle').value = '新章名';
    ctx.$('#entryPage').value = 3;
    await (remove ? ctx.actions.dropEntry() : ctx.actions.saveMark());
    assert.deepEqual(ctx.saved.toc.map(t => t.title), remove ? ['序'] : ['序', '新章名']);
  }
});

test('only an opened copy contributes reading progress', () => {
  const unread = {...book, opened: 0, pos: {page: 1, para: 0, ratio: 0}, marks: []};
  const read = {...book, marks: []};
  for (const [a, b] of [[unread, read], [read, unread]]) {
    const merged = ShelfArchive.merge(a, b);
    assert.deepEqual(merged.pos, read.pos);
    assert.equal(merged.opened, read.opened);
    assert.deepEqual(merged.marks, []);
  }
});

test('an unread local copy resumes a restored PDF at the original scroll ratio in PDF mode', async () => {
  const unread = {...book, mode: 'auto', opened: 0, pos: {page: 1, para: 0, ratio: 0}};
  const read = {...book, mode: 'pdf', pos: {page: 4, para: 0, ratio: 0.75}};
  const [{book: imported}] = await ShelfArchive.unpack(await ShelfArchive.pack([read], async () => pdf));
  const restored = ShelfArchive.merge(unread, imported);
  assert.deepEqual(restored.pos, read.pos);
  assert.equal(restored.mode, 'pdf');
  assert.equal(ShelfArchive.merge(book, imported).mode, 'text');
  assert.deepEqual(ShelfArchive.merge(restored, imported), restored);
});

test('equal paragraph numbers after reflow do not discard the other device’s distinct sentence', async () => {
  const pos = {page: 4, para: 2, ratio: 0, offset: 0};
  const local = {...book, pos: {...pos, anchor: {fragment: '风声渐远。', at: 0}}};
  const remote = {...book, pos: {...pos, anchor: {fragment: '灯塔亮了。', at: 0}}};
  const [{book: restored}] = await ShelfArchive.unpack(await ShelfArchive.pack([remote], async () => pdf));
  const merged = ShelfArchive.merge(local, restored);
  assert.equal(ShelfArchive.samePlace(local.pos, restored.pos), false);
  assert.deepEqual(merged.pos, local.pos);
  assert.equal(merged.marks.length, book.marks.length + 1);
  assert.deepEqual(merged.marks.at(-1).anchor, remote.pos.anchor);
  assert.deepEqual(ShelfArchive.merge(merged, restored), merged);
  const legacy = {...book, pos: {page: 4, para: 2, ratio: 0}};
  assert.deepEqual(ShelfArchive.merge(legacy, restored).marks, legacy.marks);
});

test('a font-dependent scroll ratio does not duplicate a matching character position', () => {
  const local = {...book, pos: {...book.pos, offset: 2, anchor: {fragment: '灯塔亮了。', at: 2}}};
  const remote = {...book, pos: {...local.pos, ratio: 0.4, anchor: {fragment: '灯塔亮了。门外很静。', at: 2}}};
  assert.deepEqual(ShelfArchive.merge(local, remote).marks, local.marks);
  assert.equal(ShelfArchive.samePlace(local.pos, remote.pos), true);
  // In the original PDF view the page ratio is the only precision we have.
  const pdfPos = {page: 4, para: 0, ratio: 0.25};
  assert.equal(ShelfArchive.samePlace(pdfPos, {...pdfPos, ratio: 0.4}), false);
  const tagged = {...pdfPos, mode: 'pdf', offset: 0};
  assert.equal(ShelfArchive.samePlace(tagged, {...tagged, ratio: 0.4}), false);
});

function backup(manifest = {format: 'shuyu', version: 1, books: [book]}, data = pdf) {
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify(manifest));
  zip.file(path, data, {createFolders: false});
  return zip;
}
const serialize = zip => zip.generateAsync({type: 'uint8array'});

test('a replaced PDF fails SHA-256 checks on restore and export even with a new ZIP checksum', async () => {
  const replaced = new TextEncoder().encode('%PDF-1.7\n%other\n%%EOF\n');
  await assert.rejects(ShelfArchive.unpack(await serialize(backup(undefined, replaced))), /SHA-256/);
  await assert.rejects(ShelfArchive.pack([book], async () => replaced), /SHA-256/);
});

test('a bit flip in otherwise readable JSON is caught before restore', async () => {
  const bytes = await serialize(backup());
  const offset = Buffer.from(bytes).indexOf('1711151199000');
  assert.notEqual(offset, -1);
  bytes[offset + 12] ^= 1;
  await assert.rejects(ShelfArchive.unpack(bytes), /CRC|校验/);
});

test('only complete v1 STORE archives with unique, safe files reach the reader', async () => {
  const alias = backup().file('manifest.jsox', await backup().file('manifest.json').async('string'));
  const raw = Buffer.from(await serialize(alias)).toString('latin1');
  const duplicate = Buffer.from(raw.replaceAll('manifest.jsox', 'manifest.json'), 'latin1');
  const wrongName = Buffer.from(raw.replace('manifest.jsox', 'manifest.json'), 'latin1');
  const huge = Buffer.from(await serialize(backup()));
  huge.writeUInt32LE(257 * 1024 * 1024, huge.indexOf('PK\x01\x02') + 24);
  const foreign = backup().file('books/' + 'a'.repeat(64) + '.pdf', pdf, {createFolders: false});
  const invalid = {
    duplicate, wrongName, huge,
    truncated: (await serialize(backup())).subarray(0, 80),
    unsafe: await serialize(backup().file('../' + path, pdf, {createFolders: false})),
    foreign: await serialize(foreign),
    compressed: await backup().generateAsync({type: 'uint8array', compression: 'DEFLATE'}),
    link: await backup().file(path, pdf, {createFolders: false, unixPermissions: 0o120777})
      .generateAsync({type: 'uint8array', platform: 'UNIX'})
  };
  const results = await Promise.allSettled(Object.values(invalid).map(bytes => ShelfArchive.unpack(bytes)));
  assert.deepEqual(Object.keys(invalid).filter((_, i) => results[i].status === 'fulfilled'), []);
});

test('manifest must be UTF-8 JSON, have a supported version and unique book IDs', async () => {
  const v1 = {format: 'shuyu', version: 1, books: [book]};
  const duplicate = backup({...v1, books: [book, book]}).file(
    'books/' + 'f'.repeat(64) + '.pdf', pdf, {createFolders: false});
  const badUTF8 = new TextEncoder().encode(JSON.stringify(v1));
  badUTF8[Buffer.from(badUTF8).indexOf('风')] = 255;
  const invalid = [backup({...v1, version: 2}), backup({...v1, format: 'other'}), duplicate,
    backup().file('manifest.json', badUTF8), backup().file('manifest.json', '{')];
  for (const zip of invalid) {
    await assert.rejects(ShelfArchive.unpack(await serialize(zip)), /清单/);
  }
  await assert.rejects(ShelfArchive.pack([book, book], async () => pdf), /重复/);
});

test('invalid book metadata stops both restore and export', async () => {
  const malformed = [
    {title: ' '}, {author: 42}, {pages: 0}, {cover: 'https://example.org/tracker.jpg'},
    {cover: 'data:image/svg+xml,<svg/>'}, {mode: 'script'}, {favorite: 1}, {opened: -1}, {added: null},
    {pos: {...book.pos, page: 13}}, {pos: {...book.pos, para: -1}}, {pos: {...book.pos, ratio: 1.1}},
    {pos: {...book.pos, mode: 'other'}}, {marks: [{...book.marks[0], mode: 'other'}]},
    {marks: [{...book.marks[0], origin: 'unknown'}]}, {marks: [{...book.marks[0], origin: true}]},
    {marks: [{...book.marks[0], page: 0}]}, {marks: [...book.marks, ...book.marks]},
    {marks: [{...book.marks[0], id: '"onclick="x'}]}, {toc: [{...book.toc[0], depth: -1}]},
    {toc: [{...book.toc[0], manual: []}]}, {ocr: {'2': null}}, {ocr: {'13': '越界'}},
    {ocr: {['__proto__']: '非法页码'}}
  ];
  for (const fields of malformed) {
    const books = [{...book, ...fields}];
    const bytes = await serialize(backup({format: 'shuyu', version: 1, books}));
    await assert.rejects(ShelfArchive.unpack(bytes), /清单/, JSON.stringify(fields));
    await assert.rejects(ShelfArchive.pack(books, async () => pdf), /清单/, JSON.stringify(fields));
  }
});

test('oversize exports fail before generating an archive that cannot be restored', async () => {
  await assert.rejects(ShelfArchive.pack(Array(1001).fill(book), async () => pdf), /1000/);
  const largeBook = {...book, ocr: {'1': '海'.repeat(11 * 1024 * 1024)}};
  await assert.rejects(ShelfArchive.pack([largeBook], async () => pdf), /32 MiB/);
  const huge = new Uint8Array(256 * 1024 * 1024);
  huge.set(pdf);
  await assert.rejects(ShelfArchive.pack([book], async () => huge), /256 MiB/);
  await assert.rejects(ShelfArchive.unpack(new Uint8Array(huge.length + 1)), /256 MiB/);
});

test('a file with a matching hash still needs a PDF header', async () => {
  const text = new TextEncoder().encode('<!DOCTYPE html>');
  const fake = {...book, id: createHash('sha256').update(text).digest('hex')};
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify({format: 'shuyu', version: 1, books: [fake]}));
  zip.file('books/' + fake.id + '.pdf', text, {createFolders: false});
  await assert.rejects(ShelfArchive.unpack(await serialize(zip)), /PDF/);
  await assert.rejects(ShelfArchive.pack([fake], async () => text), /PDF/);
  await assert.rejects(ShelfArchive.pack([book], async () => null), /PDF/);
});

test('an empty shelf still reports a complete restore', async () => {
  const values = [];
  const archive = await ShelfArchive.pack([], async () => pdf);
  assert.deepEqual(await ShelfArchive.unpack(archive, p => values.push(p)), []);
  assert.equal(values.at(-1), 100);
});

test('metadata merges cannot silently mix different PDFs or inconsistent page counts', () => {
  assert.throws(() => ShelfArchive.merge(book, {...book, id: '0'.repeat(64)}), /PDF/);
  assert.throws(() => ShelfArchive.merge(book, {...book, pages: 13}), /页数/);
});

test('new chapters stay in reading order when a restored chapter predates a local one', () => {
  const early = {page: 2, title: '序', depth: 0};
  const merged = ShelfArchive.merge(book, {...book, toc: [early, ...book.toc]});
  assert.deepEqual(merged.toc, [early, ...book.toc]);
});

test('v1 optional character anchors survive export, chat and AI metadata stay private',async()=>{
 const pos={...book.pos,offset:46,anchor:{fragment:'风拂过山谷',at:3}};
 const item={...book,pos,marks:[{...book.marks[0],offset:86}],messages:['private'],ai:{jobs:[]}};
 const out=(await ShelfArchive.unpack(await ShelfArchive.pack([item],async()=>pdf)))[0].book;
 assert.deepEqual(out.pos,pos);
 assert.equal(out.marks[0].offset,86);
 assert.equal(out.messages,undefined);assert.equal(out.ai,undefined);
 assert.equal(ShelfArchive.merge(book,out).marks.length,2);
 await assert.rejects(ShelfArchive.pack([{...book,pos:{...pos,offset:-1}}],async()=>pdf),/无效/);
});
