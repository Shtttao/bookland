(() => {
  'use strict';

  const maxBytes = 45 * 1024, maxPages = 16, maxBlocks = 450;
  const emptySize = JSON.stringify({blocks:[]}).length;
  const invalidCursor = () => { throw Error('全书整理断点无效，请重新整理。'); };
  const checkAbort = signal => {
    if (signal?.aborted) throw new DOMException('已暂停全书整理', 'AbortError');
  };

  // Count the UTF-8 bytes inside a JSON string without serializing a huge
  // original block for every fragment. Advance only by whole Unicode scalars.
  function measure(text, start, room) {
    let end = start, bytes = 0;
    while (end < text.length) {
      const c = text.codePointAt(end);
      if (c >= 0xD800 && c <= 0xDFFF) throw Error('检测到无效的文字编码，请重新识别原页。');
      let size;
      if (c < 32) size = c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 2 : 6;
      else if (c === 34 || c === 92) size = 2;
      else size = c < 128 ? 1 : c < 2048 ? 2 : c < 65536 ? 3 : 4;
      if (bytes + size > room) break;
      end += c > 65535 ? 2 : 1;
      bytes += size;
    }
    return {end, bytes};
  }

  // The cursor always addresses the next unsent character, never a model-
  // generated position. A checkpoint is valid only after the caller commits
  // both the decisions and this cursor in one transaction.
  async function* stream(readPage, total, cursor, signal) {
    const start = cursor ?? {page:1, block:0, offset:0};
    if (![total,start.page,start.block,start.offset].every(Number.isSafeInteger) ||
        total < 0 || start.page < 1 || start.page > total+1 || start.block < 0 || start.offset < 0 ||
        (start.page === total+1 && (start.block || start.offset))) invalidCursor();
    let blocks = [], refs = new Map(), used = emptySize;
    function finish(page, block=0, offset=0) {
      const batch = {blocks, refs, first:blocks[0].page, last:blocks.at(-1).page,
                     completed:page-1, cursor:{page,block,offset}};
      blocks = []; refs = new Map(); used = emptySize;
      return batch;
    }

    checkAbort(signal);
    for (let number = start.page; number <= total; number++) {
      checkAbort(signal);
      const source = await readPage(number);
      checkAbort(signal);
      if (source?.number !== number || !Array.isArray(source.blocks)) {
        throw Error('原书第 '+number+' 页缓存不完整，请重新识别。');
      }
      const lines = source.blocks;
      const first = number === start.page ? start.block : 0;
      if (first >= lines.length && (first > 0 || (number === start.page && start.offset))) invalidCursor();
      for (let i = first; i < lines.length; i++) {
        const line = lines[i];
        if (typeof line?.text !== 'string') throw Error('原书第 '+number+' 页缺少文字片段。');
        const {text} = line;
        let offset = number === start.page && i === first ? start.offset : 0;
        if (offset && (offset >= text.length || /[\uDC00-\uDFFF]/.test(text[offset]))) invalidCursor();
        if (!text.trim()) continue;
        while (offset < text.length) {
          checkAbort(signal);
          if (blocks.length && (blocks.length >= maxBlocks || number-blocks[0].page >= maxPages)) {
            yield finish(number,i,offset);
            continue;
          }
          const block = {id:blocks.length+1, page:number, text:'', heading:!!line.heading};
          const overhead = JSON.stringify(block).length + Number(blocks.length > 0);
          const {end,bytes} = measure(text,offset,maxBytes-used-overhead);
          if (end < text.length && blocks.length) {
            // Keep normal paragraphs intact. Split only if a block cannot
            // fit by itself, never just to fill the tail of a previous batch.
            yield finish(number,i,offset);
            continue;
          }
          if (end === offset) throw Error('文字片段过长，无法整理。');
          const whole = !offset && end === text.length;
          block.text = text.slice(offset,end);
          blocks.push(block);
          refs.set(block.id, {number,i,count:lines.length,whole});
          used += overhead + bytes;
          offset = end;
        }
      }
    }
    if (blocks.length) yield finish(total+1);
  }

  function removable(block, ref, frequency) {
    const key = globalThis.PageText?.headerKey(block,ref.i,ref.count);
    if (!key) return false;
    const text = block.text.trim();
    const folio = /^[-—·\s]*([0-9]{1,6})(?:\s*\/\s*\d+)?[-—·\s]*$/.exec(text);
    if (folio) return Number(folio[1]) === ref.number;
    return frequency.get(key) >= 3;
  }

  function validate(answer, batch, frequency = new Map()) {
    const bad = () => { throw Error('Codex 排版指令未通过校验。'); };
    const ops = ['headings','joins','hide'];
    if (!answer || typeof answer !== 'object' || Object.keys(answer).length !== ops.length) bad();
    const {blocks,refs} = batch, used = new Set();
    for (const op of ops) {
      if (!Object.hasOwn(answer,op) || !Array.isArray(answer[op])) bad();
      for (const id of answer[op]) {
        if (!Number.isSafeInteger(id) || !refs.has(id) || used.has(id)) bad();
        used.add(id);
      }
    }
    // A model only saw a fragment of a split block. Never apply formatting
    // or hiding decisions for that fragment to the whole source paragraph.
    const hidden = new Set(answer.hide.filter(id => {
      const ref = refs.get(id);
      return ref.whole && removable(blocks[id-1],ref,frequency);
    }));
    const headings = new Set(answer.headings.filter(id => refs.get(id).whole && blocks[id-1].text.length <= 90));
    const edits = [];
    const add = (id,op) => {
      const {number,i} = refs.get(id);
      edits.push({number,i,op});
    };
    for (const id of headings) add(id,'headings');
    for (const id of answer.joins) {
      const curr = refs.get(id), prev = refs.get(id-1);
      if (!curr.whole || !prev?.whole || prev.number !== curr.number || curr.i !== prev.i+1) continue;
      if (blocks[id-1].heading || blocks[id-2].heading || headings.has(id-1) || hidden.has(id-1)) continue;
      add(id,'joins');
    }
    for (const id of hidden) add(id,'hide');
    return edits;
  }

  globalThis.ShuBatches = Object.freeze({stream,validate});
})();
