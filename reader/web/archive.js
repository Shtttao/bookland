(() => {
  'use strict';

  const pathFor = id => 'books/' + id + '.pdf';
  const maxBooks = 1000;
  const maxBytes = 256 * 1024 * 1024;
  const maxManifest = 32 * 1024 * 1024;

  // Version 1 uses plain STORE entries with ASCII names and no optional ZIP fields.
  // Check the raw directory before JSZip normalizes names, drops duplicates or inflates data.
  function inspect(bytes) {
    const check = ok => {
      if (!ok) throw new Error('备份包不完整或格式不符。请使用书屿直接导出的 ZIP。');
    };
    check(bytes instanceof Uint8Array && bytes.length >= 22);
    if (bytes.length > maxBytes) throw new Error('备份包超过 256 MiB。');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u16 = i => view.getUint16(i, true);
    const u32 = i => view.getUint32(i, true);
    const end = bytes.length - 22;
    check(u32(end) === 0x06054b50 && u32(end + 4) === 0 && u16(end + 20) === 0);
    const count = u16(end + 10);
    check(count > 0 && count <= maxBooks + 1 && count === u16(end + 8));
    const start = u32(end + 16);
    check(start + u32(end + 12) === end);
    const names = new Set();
    let local = 0, central = start;
    for (let i = 0; i < count; i++) {
      check(central + 46 <= end && u32(central) === 0x02014b50);
      check(local + 30 <= start && u32(local) === 0x04034b50 && u32(central + 42) === local);
      check(u32(central + 8) === 0); // No encryption, descriptors or compression.
      check(u32(central + 30) === 0 && u16(central + 34) === 0 && u32(central + 38) === 0);
      const size = u32(central + 24);
      const length = u16(central + 28);
      check(length <= 74 && central + 46 + length <= end);
      check(size > 0 && size === u32(central + 20) && local + 30 + length + size <= start);
      // Both headers must agree on flags, sizes, checksum and exact filename.
      for (let j = 0; j < 26; j++) check(bytes[local + 4 + j] === bytes[central + 6 + j]);
      for (let j = 0; j < length; j++) check(bytes[local + 30 + j] === bytes[central + 46 + j]);
      const name = String.fromCharCode(...bytes.subarray(local + 30, local + 30 + length));
      check(name === 'manifest.json' ? size <= maxManifest : /^books\/[a-f0-9]{64}\.pdf$/.test(name));
      check(!names.has(name));
      names.add(name);
      central += 46 + length;
      local += 30 + length + size;
    }
    check(central === end && local === start && names.has('manifest.json'));
    return names;
  }

  async function verifyPDF(bytes, id) {
    if (!/%PDF-\d\.\d/.test(String.fromCharCode(...bytes.subarray(0, 1024)))) {
      throw new Error('未找到有效的 PDF 文件头。');
    }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hash = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
    if (id !== hash) throw new Error('PDF 的 SHA-256 校验失败，请检查原件。');
  }

  const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
  const record = val => val && typeof val === 'object' && !Array.isArray(val);
  const text = val => typeof val === 'string' && val.length <= 4096;
  const titleOK = val => text(val) && val.trim().length > 0;
  const modeOK = val => ['text', 'pdf', 'auto'].includes(val);

  function validateBook(book) {
    function check(ok) {
      if (!ok) throw new Error('备份清单中的书籍信息无效。');
    }
    check(record(book));
    const {id, title, author, pages, cover, added, opened, favorite, mode} = book;
    check(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id));
    check(titleOK(title) && text(author) && integer(pages, 1, 1000000));
    check(cover === '' || (typeof cover === 'string' && cover.length <= 2 * 1024 * 1024 &&
      /^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/]*={0,2}$/.test(cover)));
    check(integer(added, 0, 8.64e15) && integer(opened, 0, 8.64e15));
    check(typeof favorite === 'boolean' && modeOK(mode));
    const isPage = n => integer(n, 1, pages);
    const anchors = (val, pos) => {
      if (val.anchor !== undefined) {
        const a = val.anchor;
        check(record(a) && typeof a.fragment === 'string' && integer(a.fragment.length, 3, 40));
        check(integer(a.at, 0, Math.min(a.fragment.length, val.offset)));
        pos.anchor = {fragment: a.fragment, at: a.at};
      }
      if (val.context !== undefined) {
        const c = val.context;
        check(record(c) && integer(c.index, 0, 8000));
        check(typeof c.before === 'string' && typeof c.after === 'string');
        check(c.before.length === Math.min(18, c.index) && c.after.length <= Math.min(22, 8000-c.index));
        check(c.before.length + c.after.length >= 3 && !/[\s\u200B]/u.test(c.before + c.after));
        pos.context = {index: c.index, before: c.before, after: c.after};
      }
    };
    const position = val => {
      check(record(val) && isPage(val.page) && integer(val.para, 0, 1000000));
      check(Number.isFinite(val.ratio) && val.ratio >= 0 && val.ratio <= 1);
      const pos = {page: val.page, para: val.para, ratio: val.ratio};
      if (val.mode !== undefined) {
        check(modeOK(val.mode));
        pos.mode = val.mode;
      }
      if (val.offset !== undefined) {
        check(integer(val.offset, 0, 100000000));
        pos.offset = val.offset;
        anchors(val,pos);
      }
      return pos;
    };
    const pos = position(book.pos);
    check(Array.isArray(book.marks) && Array.isArray(book.toc));
    const ids = new Set();
    const marks = book.marks.map(mark => {
      check(record(mark) && titleOK(mark.title) && typeof mark.id === 'string');
      check(/^[a-zA-Z0-9_-]{1,128}$/.test(mark.id) && !ids.has(mark.id));
      ids.add(mark.id);
      const entry = {id: mark.id, title: mark.title, ...position(mark)};
      if (mark.origin !== undefined) {
        check(mark.origin === 'manual' || mark.origin === 'progress');
        entry.origin = mark.origin;
      }
      return entry;
    });
    const toc = book.toc.map(item => {
      check(record(item) && titleOK(item.title) && isPage(item.page) && integer(item.depth, 0, 128));
      const entry = {title: item.title, page: item.page, depth: item.depth};
      for (const key of ['para','offset']) if(item[key] !== undefined){
        check(integer(item[key],0,key==='para'?1000000:100000000));
        entry[key]=item[key];
      }
      if (entry.para !== undefined && entry.offset !== undefined) anchors(item,entry);
      if(item.auto !== undefined){check(typeof item.auto==='boolean');entry.auto=item.auto}
      if (item.manual !== undefined) {
        check(typeof item.manual === 'boolean');
        entry.manual = item.manual;
      }
      return entry;
    });
    check(record(book.ocr));
    const ocr = {};
    for (const [key, value] of Object.entries(book.ocr)) {
      check(isPage(Number(key)) && String(Number(key)) === key && typeof value === 'string');
      ocr[key] = value;
    }
    return {id, title, author, pages, cover, added, opened, favorite, mode, pos, marks, toc, ocr};
  }

  function validateBooks(books) {
    if (!Array.isArray(books)) throw new Error('备份清单缺少书籍列表。');
    if (books.length > maxBooks) throw new Error('备份清单最多可包含 1000 本书。');
    const ids = new Set();
    return books.map(value => {
      const book = validateBook(value);
      if (ids.has(book.id)) throw new Error('备份清单中有重复书籍。');
      ids.add(book.id);
      return book;
    });
  }

  async function pack(books, readPDF, progress = () => {}) {
    progress(0);
    books = validateBooks(books);
    const zip = new JSZip();
    const manifest = new TextEncoder().encode(JSON.stringify({format: 'shuyu', version: 1, books}));
    if (manifest.length > maxManifest) throw new Error('备份清单超过 32 MiB。');
    // STORE has one local header and one directory record per entry, plus the end record.
    const overhead = name => 30 + 46 + 2 * name.length;
    let total = 22 + overhead('manifest.json') + manifest.length;
    zip.file('manifest.json', manifest);
    for (const [i, book] of books.entries()) {
      const data = await readPDF(book.id);
      if (!(data instanceof Uint8Array)) throw new Error('缺少 PDF 原件。');
      total += overhead(pathFor(book.id)) + data.byteLength;
      if (total > maxBytes) throw new Error('备份包超过 256 MiB。');
      await verifyPDF(data, book.id);
      zip.file(pathFor(book.id), data, {createFolders: false});
      progress(50 * (i + 1) / books.length);
    }
    return zip.generateAsync({type: 'uint8array', compression: 'STORE'},
      ({percent}) => progress(50 + percent / 2));
  }

  async function unpack(bytes, progress = () => {}) {
    progress(0);
    const names = inspect(bytes);
    const zip = await JSZip.loadAsync(bytes, {checkCRC32: true})
      .catch(() => { throw new Error('ZIP 校验失败，请检查备份是否完整。'); });
    let manifest;
    try {
      const json = await zip.file('manifest.json').async('uint8array');
      manifest = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(json));
    } catch {
      throw new Error('无法读取备份清单。');
    }
    if (manifest?.format !== 'shuyu' || manifest.version !== 1) {
      throw new Error('不支持该备份清单的格式或版本。');
    }
    const books = validateBooks(manifest.books);
    if (names.size !== books.length + 1 || books.some(b => !names.has(pathFor(b.id)))) {
      throw new Error('备份清单与书籍文件不符。');
    }
    const result = [];
    if (!books.length) progress(100);
    for (const book of books) {
      const data = await zip.file(pathFor(book.id)).async('uint8array');
      await verifyPDF(data, book.id);
      result.push({book, bytes: data});
      progress(100 * result.length / books.length);
    }
    return result;
  }

  // A page-relative index remains valid across paragraph reflow only when
  // the text on both sides also agrees. Preserve duplicate manual marks.
  function contextKey(p) {
    return p.mode !== 'pdf' && p.context ?
      JSON.stringify([p.page,p.context.index,p.context.before,p.context.after]) : null;
  }
  function samePlace(a, b) {
    // PDF ratios locate a point on a page, text ratios a point in a paragraph.
    if (a.mode && b.mode && a.mode !== b.mode) return false;
    if (a.context && b.context && a.mode !== 'pdf' && b.mode !== 'pdf') return contextKey(a) === contextKey(b);
    if (a.page !== b.page || a.para !== b.para || (a.offset || 0) !== (b.offset || 0)) return false;
    // Text offsets survive changes to font metrics. Legacy and PDF positions still need the ratio.
    const needsRatio = a.mode === 'pdf' || b.mode === 'pdf' || a.offset === undefined || b.offset === undefined;
    if (needsRatio && a.ratio !== b.ratio) return false;
    // Different reflows can put unrelated sentences at the same paragraph number.
    // Compare just the shared context so a longer excerpt is not a second position.
    if (!a.anchor || !b.anchor) return true;
    const left = Math.min(a.anchor.at, b.anchor.at);
    const right = Math.min(a.anchor.fragment.length - a.anchor.at, b.anchor.fragment.length - b.anchor.at);
    const context = anchor => anchor.fragment.slice(anchor.at - left, anchor.at + right);
    return left + right > 0 && context(a.anchor) === context(b.anchor);
  }

  function merge(local, incoming) {
    if (local.id !== incoming.id) throw new Error('无法合并不同 PDF 的阅读记录。');
    if (local.pages !== incoming.pages) throw new Error('备份与原书页数不一致。');
    const marks = [], ids = new Set(), progress = new Map();
    function addMark(mark) {
      if (ids.has(mark.id)) return;
      ids.add(mark.id);
      // Manual and legacy bookmarks can share both a title and a position.
      if (mark.origin === 'progress') {
        const keys = [[mark.page,mark.para,mark.offset||0].join(':'), contextKey(mark)].filter(Boolean);
        if (keys.some(key => progress.get(key)?.some(other => samePlace(other,mark)))) return;
        for (const key of keys) {
          if (!progress.has(key)) progress.set(key,[]);
          progress.get(key).push(mark);
        }
      }
      marks.push(mark);
    }
    local.marks.forEach(addMark);
    incoming.marks.forEach(addMark);
    const {pos, mode} = local.opened || !incoming.opened ? local : incoming;
    const restored = {mode: incoming.mode, ...incoming.pos};
    if (incoming.opened && !samePlace({mode, ...pos}, restored)) {
      addMark({id: crypto.randomUUID(), title: '导入的阅读进度', origin: 'progress', ...restored});
    }
    const toc = [...local.toc];
    const chapterKeys = item => [[item.page,item.para||0,item.offset||0].join(':'),contextKey(item)]
      .filter(Boolean).map(key => key+':'+item.title);
    const chapters = new Set(toc.flatMap(chapterKeys));
    for (const item of incoming.toc) {
      const keys = chapterKeys(item);
      if (!keys.some(key=>chapters.has(key))) {
        toc.push(item);
        keys.forEach(key=>chapters.add(key));
      }
    }
    if (toc.length > local.toc.length) toc.sort((a, b) => a.page - b.page || (a.para||0)-(b.para||0) || (a.offset||0)-(b.offset||0));
    return {
      ...local, marks, toc, pos, mode, opened: Math.max(local.opened, incoming.opened),
      favorite: local.favorite || incoming.favorite,
      ocr: {...incoming.ocr, ...local.ocr}
    };
  }

  globalThis.ShelfArchive = Object.freeze({pack, unpack, merge, samePlace, validateBooks});
})();
