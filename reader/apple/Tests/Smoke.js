// Test-only host executes this as an async function with phase, nonce, fixture, pdf and archive arguments.
function check(condition, message) {
    if (!condition) throw new Error(message)
}
const find = selector => document.querySelector(selector)
async function until(condition, message, limit=200) {
    // An occluded WebView may throttle a 40 ms timer to one second.
    // Preserve the intended wall-clock budget and report which step failed.
    const started = performance.now()
    let nextReport = 15000
    while (performance.now() - started <= limit * 40) {
        if (condition()) return
        if (performance.now() - started >= nextReport) {
            console.info('测试等待', message, document.visibilityState,
                find('dialog[open]')?.textContent?.slice(0, 150) || find('#notice')?.textContent || '')
            nextReport += 15000
        }
        await new Promise(done => setTimeout(done, 40))
    }
    throw Error(message + ' ' + (find('dialog[open]')?.textContent || find('#notice')?.textContent || ''))
}
function click(action) {
    const el = find('[data-act="' + action + '"]')
    check(el && !el.disabled, '找不到可用按钮 ' + action)
    el.click()
}
const settled = () => find('#turning')?.hidden && !!find('#paper > *')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const enterKey = (input, isComposing = false) => input.dispatchEvent(new KeyboardEvent('keydown', {
    key:'Enter', code:'Enter', isComposing, bubbles:true, cancelable:true
}))
// These are DOM events inside WKWebView, not hardware keystrokes. Synthetic
// keydown has no implicit submission, so exercise WebKit's form path explicitly.
async function composeTitle(selector, title, unchanged, submitFrom = selector) {
    const input = find(selector), form = input.form
    const save = form.querySelector('button[type=submit]')
    check(save && !save.disabled, title + ' 缺少提交按钮')
    input.focus()
    input.dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}))
    input.value = title
    input.dispatchEvent(new CompositionEvent('compositionupdate', {bubbles:true, data:title}))
    check(enterKey(input, true), title + ' 组词回车被阻断')
    form.requestSubmit(save)
    check(find('dialog[open]') && unchanged(), title + ' 组词时误存')
    input.dispatchEvent(new CompositionEvent('compositionend', {bubbles:true, data:title}))
    check(!enterKey(input), title + ' 未拦截选词后的尾随回车')
    form.requestSubmit(save)
    await delay(180)
    check(find('dialog[open]') && unchanged() && input.value === title, title + ' 选词误存或丢字')
    const normal = find(submitFrom)
    normal.focus()
    check(enterKey(normal), title + ' 正常回车仍被阻断')
    save.click()
    form.requestSubmit(save) // A duplicate submit before the IndexedDB commit must be ignored.
    await until(() => !find('dialog[open]'), title + ' 未能保存')
}

async function checkProgress(book) {
    click('bookQueue')
    find('#bookQueue .jobEntry[data-id="' + book.id + '"]').click()
    const bar = find('#layoutProgress progress')
    check(bar?.value === book.pages && bar.max === book.pages && bar.position === 1,
          '本机识别进度与实际页数不符')
    const style = getComputedStyle(bar)
    check((style.appearance || style.webkitAppearance) === 'none' && parseFloat(style.borderRadius) > 0,
          '本机进度条未应用自定义圆角样式')
    // Only adjust the DOM meter to expose both colors. Never modify the job.
    bar.value = bar.max / 2
    bar.scrollIntoView({block:'center'})
    await delay(350)
    const {x, y, width, height} = bar.getBoundingClientRect()
    check(width > 60 && height >= 6 && bar.position === 0.5, '进度条尺寸或中点错误')
    // The snapshot and a canvas readback can use different color profiles.
    // Paint solid reference swatches below the meter in the same snapshot.
    const reference = document.createElement('div')
    Object.assign(reference.style, {position:'fixed', display:'flex', left:x+'px', top:(y+height)+'px',
                                    width:width+'px', height:height+'px', pointerEvents:'none'})
    const tokens = ['--primary', '--line']
    for (const token of tokens) {
        const swatch = document.createElement('div')
        swatch.style.cssText = 'flex:1;background:var(' + token + ')'
        reference.append(swatch)
    }
    find('#dialog').append(reference)
    try {
        const box = [x, y, width, 2 * height]
        const [pixels, expected] = await window.webkit.messageHandlers.smokeProgress.postMessage(box)
        console.info('WKWebView 进度条填充与轨道', JSON.stringify(pixels), '同帧参考色', JSON.stringify(expected))
        check(expected[0].some((v, i) => Math.abs(v - expected[1][i]) > 40), '进度条参考色无法区分')
        for (const [i, token] of tokens.entries()) {
            check(expected[i].every((v, channel) => Math.abs(v - pixels[i][channel]) <= 3),
                  '进度条像素与 ' + token + ' 不符，期望 ' + expected[i] + ' 实测 ' + pixels[i])
        }
    } finally {
        reference.remove()
        bar.value = bar.max
    }
    click('close')
}

function wheel(deltaX, deltaY, ctrlKey = false) {
    return find('#viewport').dispatchEvent(new WheelEvent('wheel', {
        deltaX, deltaY, ctrlKey, deltaMode:0, bubbles:true, cancelable:true
    }))
}
async function checkPaging(book) {
    const viewport = find('#viewport')
    viewport.focus({preventScroll:true})
    const opacity = selector => +getComputedStyle(find(selector)).opacity
    const hidden = () => opacity('#readBar') === 0 && opacity('#readFoot') === 0 && opacity('#quietFoot') > 0
    const start = () => settled() && book.pos.page === 4 && current.pagination?.index === 0
    await until(() => start() && hidden(), '阅读中上下栏未隐藏或静默页脚不可见')
    check(find('#quietFoot').textContent.includes(Math.round(400 / book.pages) + '%'), '静默页脚进度错位')
    const bounds = viewport.getBoundingClientRect()
    viewport.dispatchEvent(new MouseEvent('click', {bubbles:true, detail:1,
        clientX:bounds.left + bounds.width / 2, clientY:bounds.top + bounds.height / 2}))
    await until(() => opacity('#readBar') === 1 && opacity('#readFoot') === 1 && opacity('#quietFoot') === 0,
                '点击正文中央未显示上下栏')
    const samePage = current.pagination.screens.length > 1
    check(wheel(90, 0, true) && start(), '误拦截缩放手势')
    check(!wheel(20, 1) && start(), '轻微横滑误翻页或未接收手势')
    check(!wheel(28, 1) && !start(), '累计横滑超过阈值仍未开始翻屏')
    wheel(72, 2)
    wheel(48, 1)
    await until(() => settled() && book.pos.page === (samePage ? 4 : 5) &&
                current.pagination?.index === (samePage ? 1 : 0), '横滑及惯性未准确前进一屏')
    await until(hidden, '翻屏后上下栏仍未收起')
    await delay(220)
    check(!wheel(-80, 1), '反向横滑未生效')
    await until(start, '反向横滑未回到第 4 页首屏')
    console.info('WKWebView 合成 wheel 累计、惯性、反向翻屏及沉浸栏显隐通过')
}

check(location.protocol === 'file:', '要求从程序包离线加载')
if (!fixture) {
    console.info('Mac 测试', phase, document.visibilityState, innerWidth, innerHeight)
    await until(() => window.shuyuReady || window.shuyuError, '应用未启动')
    check(window.shuyuReady === true, String(window.shuyuError || '应用未启动'))
    check(typeof window.pdfjsLib?.getDocument === 'function', 'PDF.js 未加载')
    check(typeof window.JSZip === 'function', 'JSZip 未加载')
    check(typeof window.nativeResult === 'function' && typeof nativeCall === 'function', '缺少原生回调')
    check(ShuAI.supported && !!(await ShuAI.call('cancel',{id:crypto.randomUUID()})), '未接通 AI 原生桥')
    check(ShuDesktop.reading && !ShuAI.chat() && !ShuAI.session(), '启动后应能离线阅读且无授权')
    check(phase === 'write' || phase === 'read', '仅允许隔离样书写入和重启回读')
    prefs.agentWholeBooks=false;savePrefs()
    let blocked = false
    try { await ShuAI.call('status') } catch { blocked = true }
    check(blocked, '未连接适配器时意外启用 AI')

    // A trailing comment uniquely identifies this run without changing the PDF's page content.
    const bytes = Uint8Array.from(atob(pdf) + '\n% ' + nonce + '\n', c => c.charCodeAt(0))
    const id = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
                          n => n.toString(16).padStart(2, '0')).join('')
    const card = () => find('.book[data-id="' + id + '"]')
    if (phase === 'write') {
        check(!card(), '本轮测试书籍已存在')
        console.info('开始导入隔离样书')
        const input = find('#pdfInput')
        check(input?.multiple, '缺少 PDF 多选入口')
        const transfer = new DataTransfer()
        transfer.items.add(new File([bytes], '书屿测试.pdf', {type:'application/pdf'}))
        input.files = transfer.files
        input.dispatchEvent(new Event('change', {bubbles:true}))
        // Metadata admission can wait up to 75 s for a real pressure
        // warning. The default UI wait (8 s) expires before the 15 s gate.
        await until(card, '导入后未找到书籍',1950)
        console.info('导入完成，检查本机排版进度')
    }
    check(card(), '重启后书架未读回导入的书籍')
    check(ShuWorker.available,'未注册 PDFKit 识别插件')
    await until(()=>card().querySelector('.layoutBadge')?.dataset.state==='done','本机整书识别未完成',1450)
    const item = books.find(b=>b.id===id)
    check(ShuLayout.status(item).completed===item.pages,'并未实际识别到最后一页')
    const cached=await ShuLayout.parts(item,4)
    check(cached?.some(line=>line.text.includes('原书与书架')),'第 4 页未进入阅读版')
    console.info('后台整书处理通过',item.pages,'页')
    const cover = card().querySelector('img')
    check(cover?.src.startsWith('data:image/'), '书架未生成原书封面')
    await cover.decode()
    check(cover.naturalWidth > 100, '封面图片未能解码')
    const persisted = await readPDF(id)
    check(persisted.length === bytes.length && bytes.every((v, i) => persisted[i] === v), 'PDF 数据不一致')
    if (phase === 'write') {
        await checkProgress(item)
        const original = item.title
        card().querySelector('[data-act="more"]').click()
        click('edit')
        await composeTitle('#rename', '中文书名测试', () => item.title === original)
    }
    check(item.title === '中文书名测试', '中文书名未正确保存')
    card().querySelector('[data-act="read"]').click()
    await until(settled, '书籍打开失败')
    if (phase === 'write') {
        click('toc')
        const entry = [...document.querySelectorAll('#entries [data-act="entry"]')]
            .find(el => el.textContent.includes('用一个 ZIP 搬走整套书架'))
        check(entry, '未读出原书目录')
        entry.click()
        await until(() => settled() && find('#pageNum').value === '4', '目录跳转失败')
    }
    check(find('#pageNum').value === '4', '原书页码未保存')
    if (find('#paper canvas')) click('mode')
    await until(() => settled() && find('#paper p'), '未提取原页文本')
    check(find('#screenCount')?.textContent.includes('屏'), 'Mac 分页未启用')
    // A narrow window can put the target sentence on a later screen.
    const initialScreen = current.pagination.index
    const screens = []
    while (ShuPager.move(-1)) {}
    do { screens.push(find('#paper .screen-body').textContent) } while (ShuPager.move(1))
    while (current.pagination.index > initialScreen) ShuPager.move(-1)
    const text = screens.join('')
    const expectedText=cached.map(block=>block.text).join('')
    if(text!==expectedText)console.info('样书逐段定位',JSON.stringify({phase,toc:item.toc,actual:[text.length,text.slice(0,80),text.slice(-40)],expected:[expectedText.length,expectedText.slice(0,80),expectedText.slice(-40)],samples:cached.slice(0,3)}))
    // The source label now lives on the reader, leaving only the
    // chapter or book title in the visible header.
    const caption = find('#paper .paper-label > span:first-child')?.textContent
    check(current.view === 'text' && current.source === '本机排版', '未使用已识别的本机正文')
    check(caption && (caption === item.title || item.toc.some(entry => entry.title === caption)),
          '页眉未正确显示书名或章节')
    check(text.includes('原书与书架') && text === expectedText,
          '原书第 4 页分屏正文有缺漏或重复')
    console.info('逐屏核对正文通过', screens.length, '屏')
    check(find('#askPanel')?.hidden, '问书未默认隐藏')
    if (phase === 'write') await checkPaging(item)
    check(find('[data-act="openAsk"]').hidden && !ShuAI.enabled(), '无外部授权时仍出现可用的问书入口')
    window.shuyuPlugins()
    await until(() => find('#agentSelect'), '缺少 Agent 适配器选择框')
    const select = find('#agentSelect')
    check(['codex','claude','kimi','antigravity','deepseek','deepseek-api','custom'].every(
        key => [...select.options].some(option => option.value === key)), '桌面适配器列表不完整')
    select.value = 'custom'
    select.dispatchEvent(new Event('change'))
    click('agentConnect')
    await until(() => find('#aiStatus.ok') && ShuAI.chat(), '离线模拟适配器未连接')
    check(!find('#useAuto').checked, '切换 Agent 时不应自动整理全书')
    click('close')
    click('openAsk')
    check(!find('#askPanel').hidden && find('#askInput'), '问书面板无法打开')
    await current.chat.loaded
    if (phase === 'write') {
        const question = find('#askInput')
        question.value = '请引用前一页，解释这段内容'
        question.dispatchEvent(new Event('input', {bubbles:true}))
        click('askSend')
        await until(() => find('.aiReply')?.textContent.includes('仅在样书中回复'),
            '模拟问书失败 · ' + (find('#askBody')?.textContent || ''))
        const before = capturePos()
        const cite = find('[data-act="askCite"]')
        check(cite && +cite.dataset.page < before.page,'未得到早于当前页的有效引用')
        cite.click()
        await until(() => settled() && current.book.pos.page === +cite.dataset.page, '引用原页定位失败')
        click('history')
        await until(() => settled() && !find('#askPanel').hidden && current.book.pos.page === before.page,
            '回到原处未恢复提问前的原页和问书面板')
        const after = capturePos()
        check(after.page === before.page && after.para === before.para && after.offset === before.offset,
            '回到原处未恢复提问前的精确位置')
        console.info('原生模拟问书、引用与回到原处通过', before.page, before.para, before.offset)
    }
    await until(() => find('.aiReply')?.textContent.includes('仅在样书中回复'), '未保留历史问答')
    console.info('本地对话保留通过', phase)
    click('askClose')
    if (phase === 'write') {
        await ShuPager.flow('scroll')
        check(wheel(1, 90) && item.pos.page === 4, '滚动模式误拦截纵向滚动')
        click('openAsk')
        const v = find('#viewport')
        check(v.clientWidth > 0 && v.scrollWidth <= v.clientWidth + 1, '打开问书后正文横向溢出')
        console.info('问书并排阅读宽度', v.clientWidth, '横向溢出', v.scrollWidth - v.clientWidth)
        click('askClose')
        await ShuPager.flow('paged')
        const before = item.marks.length
        click('bookmark')
        const cancel = find('#dialog .actions [data-act=close]')
        cancel.focus()
        check(document.activeElement === cancel, '取消按钮无法聚焦')
        if (enterKey(cancel)) cancel.click()
        await until(() => !find('dialog[open]'), '取消未关闭书签弹窗')
        check(item.marks.length === before, '取消误存书签')
        console.info('键盘取消书签通过')
        click('bookmark')
        await composeTitle('#entryTitle', '测试书签', () => item.marks.length === before)
        check(item.marks.length === before + 1 && item.marks.at(-1).title === '测试书签' &&
              item.marks.at(-1).page === 4, '书签标题、位置或保存次数错误')
        const chapters = item.toc.length
        click('toc')
        click('chapter')
        await composeTitle('#entryTitle', '测试章节', () => item.toc.length === chapters, '#entryPage')
        check(item.toc.length === chapters + 1 && item.toc.some(c => c.title === '测试章节' && c.page === 4),
              '章节标题、位置或保存次数错误')
        click('drawerClose')
        console.info('WKWebView 书名、书签、章节合成组词、尾随回车和单次提交通过')
    } else {
        click('toc')
        check(find('#entries').textContent.includes('测试章节'), '重启后无法读回章节')
        click('marksTab')
        check(find('#entries').textContent.includes('测试书签'), '重启后无法读回书签')
        click('drawerClose')
    }
    click('mode')
    await until(() => settled() && find('#paper canvas'), '原版切换失败')
    const rendered = find('#paper canvas')
    const pixels = rendered.getContext('2d').getImageData(0, 0, rendered.width, rendered.height).data
    check(pixels.some((v, i) => i % 4 !== 3 && v < 160), '原页渲染为空白')
    console.info('封面 ' + cover.naturalWidth + ' px，原书第 4 页 ' + rendered.width + ' px，正文、书签和原版通过')
    click('back')
    await until(() => find('#reader').hidden && card(), '返回书架失败')
    if (phase === 'write') {
        click('backup')
        click('export')
        await until(() => find('#notice').textContent.includes('已导出'), '导出备份失败')
        console.info('书架导出成功，开始扫描识别')
        const scanned = Uint8Array.from(atob(scan) + '\n% ' + nonce + '\n', c => c.charCodeAt(0))
        const scanID = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', scanned)),
                          n => n.toString(16).padStart(2, '0')).join('')
        const scanCard = () => find('.book[data-id="' + scanID + '"]')
        const pick = new DataTransfer()
        pick.items.add(new File([scanned], '纯图中文扫描.pdf', {type:'application/pdf'}))
        const scanInput = find('#pdfInput')
        scanInput.files = pick.files
        scanInput.dispatchEvent(new Event('change', {bubbles:true}))
        // The second file goes through the same pressure gate and bounded
        // metadata retry as the first. Even the initial yellow hold exceeds 8s.
        await until(scanCard, '未能导入扫描件',1950)
        await until(()=>['done','error'].includes(scanCard().querySelector('.layoutBadge')?.dataset.state),'后台扫描未完成',2250)
        const ss=ShuLayout.status(books.find(b=>b.id===scanID));
        check(ss.state==='done','扫描任务异常 · '+ss.detail)
        console.info('扫描识别完成',ss.detail)
        scanCard().querySelector('[data-act="read"]').click()
        await until(settled, '扫描页打开失败')
        const result = find('#paper .screen-body').textContent.replace(/\s/g,'')
        check(current.view === 'text' && /本机识别|本机排版/.test(current.source) && result.includes('图书馆') && result.includes('2026'), '扫描页 OCR 失败 ' + result)
        console.info('无文字层中文 PDF 识别通过',result)
        click('back')
        await until(() => find('#reader').hidden && scanCard(), '从扫描件返回失败')
        scanCard().querySelector('[data-act="more"]').click()
        click('remove')
        click('deleteBook')
        await until(() => !scanCard(), '测试扫描件清理失败')
        const empty = await new JSZip().generateAsync({ type: 'uint8array' })
        check(await nativeCall('saveZip', empty, 'cancel.zip') === 'cancel', '取消保存的回调错误')
    } else {
        const unpacked = await ShelfArchive.unpack(from64(archive))
        const restored = unpacked.find(item => item.book.id === id)
        check(restored?.book.pos.page === 4 && restored.book.marks.some(m => m.title === '测试书签'),
              '备份缺少原书进度或书签')
        check(restored.bytes.length === bytes.length && bytes.every((v, i) => restored.bytes[i] === v),
              '备份的 PDF 数据不一致')
        console.info('已从磁盘读回 ZIP，PDF、书签和进度一致')
        check((await readStore('pdf',id))?.shuyuFile===1,'新导入的文件应由原生文件库持有')
        const staged=await ShuStream.unpack(new Blob([from64(archive)]),()=>{})
        check(staged.some(v=>v.book.id===id&&v.bytes.pages===7),'原生流式备份未能往返')
        for(const row of staged)await ShuFiles.discard(row.staged.token)
        const oldZip=await ShelfArchive.pack([item],readPDF);
        const older=await ShuStream.unpack(new Blob([oldZip]),()=>{})
        check(older.length===1&&older[0].book.pos.page===4,'旧版 ZIP 回读失败')
        await ShuFiles.discard(older[0].staged.token)
        console.info('新旧 ZIP 双向校验、临时文件取消通过')
        // Remove only this run's nonce-tagged sample from the test bundle.
        card().querySelector('[data-act="more"]').click()
        click('remove')
        click('deleteBook')
        await until(() => !card(), '测试图书移除失败')
    }
}

// Also check raw Blob persistence, including the independent --fixture mode.
const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('shuyu_native_smoke', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('files')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => resolve(request.result)
})
const expected = '%PDF-1.7\n书屿-' + nonce
const saved = await new Promise((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite')
    const files = tx.objectStore('files')
    const request = phase === 'write'
        ? files.put(new Blob([expected], {type:'application/pdf'}), 'sample')
        : files.get('sample')
    tx.oncomplete = () => resolve(request.result)
    tx.onabort = () => reject(tx.error)
})
db.close()
if (phase === 'read') {
    check(saved instanceof Blob && await saved.text() === expected, '重启后无法读回 PDF Blob')
    return '重启后已读回 PDF Blob'
}
async function native(name, base64) {
    if (!fixture) {
        try {
            const result = await nativeCall(name, from64(base64), 'test.zip')
            return { result, error: '' }
        } catch (error) { return { result: '', error: String(error) } }
    }
    return new Promise((resolve, reject) => {
        window.nativeResult = (id, result, error) => {
            if (id !== nonce) return reject(new Error('原生回调 ID 错误'))
            resolve({result, error})
        }
        window.webkit.messageHandlers[name].postMessage({id:nonce, data:base64, name:'test.zip'})
    })
}
const invalid = await native('saveZip', btoa('broken'))
check(!invalid.result && invalid.error.includes('备份'), '导出未拒绝无效的 ZIP 数据')
const canvas = document.createElement('canvas')
canvas.width = 840
canvas.height = 180
const ctx = canvas.getContext('2d')
ctx.fillStyle = 'white'
ctx.fillRect(0, 0, 840, 180)
ctx.fillStyle = 'black'
ctx.font = 'bold 92px Helvetica'
ctx.fillText('SHUYU 2026', 50, 120)
const ocr = await native('ocr', canvas.toDataURL('image/jpeg').split(',')[1])
check(!ocr.error && ocr.result.includes('2026'), 'Vision 识别失败 ' + JSON.stringify(ocr))
return (fixture ? '原生壳' : '书屿、PDF.js、JSZip') + '已启动，已验证导出错误回调、Vision 识别、写入 PDF Blob'
