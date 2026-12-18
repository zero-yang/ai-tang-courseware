/* eslint-env node, es2021 */
/* eslint-disable no-console */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

test('embedded preview sends a cloneable unsaved snapshot and preserves the editor', async () => {
  const built = await build({
    stdin: { contents: "export { default as useScreening } from './src/hooks/useScreening.ts'; export * from '@/embed/bridge'; export * from '@/store'", resolveDir: process.cwd() },
    bundle: true, write: false, platform: 'node', format: 'esm',
    plugins: [{ name: 'screening-boundaries', setup(builder) {
      builder.onResolve({ filter: /^@\// }, args => ({ path: args.path, namespace: 'boundary' }))
      builder.onLoad({ filter: /.*/, namespace: 'boundary' }, args => ({ contents:
        args.path === '@/embed/bridge' ? `
          export let embedded = true, readOnly = false;
          export const messages = [];
          export function setMode(edit) { readOnly = !edit; }
          export function send(type, payload) { messages.push(structuredClone({ type, payload })); }
        ` : args.path === '@/store' ? `
          export const slides = { title: 'Unsaved draft', viewportSize: 1000, viewportRatio: .5625,
            slideIndex: 1, theme: new Proxy({ themeColors: ['#fff'] }, {}),
            slides: new Proxy([{ id: 'first', elements: [] }, { id: 'second', elements: [],
              animations: [{ elId: 'text', effect: 'fadeIn', trigger: 'click' }] }], {}),
            updateSlideIndex(value) { this.slideIndex = value; } };
          export const screen = { screening: false, setScreening(value) { this.screening = value; } };
          export const useSlidesStore = () => slides;
          export const useScreenStore = () => screen;
        ` : `
          export function enterFullscreen() { throw new Error('must not enter browser fullscreen'); }
          export function exitFullscreen() { throw new Error('must not exit browser fullscreen'); }
          export const isFullscreen = () => false;
        `,
      }))
    } }],
  })
  const module = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`)
  const screening = module.useScreening()
  screening.enterScreening()
  assert.equal(module.screen.screening, false)
  assert.equal(module.messages[0].type, 'PREVIEW')
  assert.equal(module.messages[0].payload.startIndex, 1)
  assert.equal(module.messages[0].payload.document.height, 562.5)
  assert.equal(Object.hasOwn(module.messages[0].payload.document, 'title'), false)
  assert.equal(module.messages[0].payload.document.slides[1].animations[0].effect, 'fadeIn')
  module.slides.theme.themeColors[0] = '#000'
  assert.equal(module.messages[0].payload.document.theme.themeColors[0], '#fff')
  screening.enterScreeningFromStart()
  assert.equal(module.messages[1].payload.startIndex, 0)
  assert.equal(module.slides.slideIndex, 1)
  module.setMode(false)
  screening.exitScreening()
  assert.equal(module.messages[2].type, 'CLOSE_PREVIEW')
})

// Exercise the real bridge and media client with browser boundary fakes, not a duplicate implementation.
test('bridge validates sources; credentials coalesce; media survives serialize and rehydrate', async () => {
  const listeners = []
  const messages = []
  let issuedToken = 'test-only-token'
  const parent = { postMessage(message, origin) {
    assert.equal(origin, 'http://parent.test')
    messages.push(message)
    if (message.type === 'TOKEN_REQUEST') {
      queueMicrotask(() => dispatch({ ...message,
        type: 'TOKEN', payload: { token: issuedToken, expires_in: 300 } }))
    }
  } }
  globalThis.location = { search: '?embed=edit&parentOrigin=http%3A%2F%2Fparent.test&instanceId=test-instance' }
  globalThis.window = { parent, addEventListener: (_, callback) => listeners.push(callback), setTimeout }
  function dispatch(data, origin = 'http://parent.test', source = parent) {
    for (const listener of listeners) listener({ data, origin, source })
  }
  const built = await build({ stdin: { contents: "export * from './src/embed/api.ts'; export * from './src/embed/bridge.ts'", resolveDir: process.cwd() },
    bundle: true, write: false, platform: 'node', format: 'esm', define: { 'import.meta.env': JSON.stringify({
      VITE_API_BASE_URL: 'http://api.test/api/v1', VITE_PARENT_ORIGINS: 'http://parent.test',
    }) } })
  const client = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`)
  client.send('HELLO')
  const envelope = messages[0]
  let delivered = 0
  const dispose = client.subscribe(() => delivered++)
  dispatch(envelope, 'http://evil.test')
  dispatch(envelope, 'http://parent.test', {})
  dispatch({ ...envelope, instanceId: 'stale' })
  dispatch({ ...envelope, bootId: 'stale' })
  dispatch({ ...envelope, version: 2 })
  assert.equal(delivered, 0)
  dispatch(envelope)
  assert.equal(delivered, 1)
  dispose()
  assert.deepEqual(await Promise.all([client.getToken(), client.getToken()]), ['test-only-token', 'test-only-token'])
  assert.equal(messages.filter(message => message.type === 'TOKEN_REQUEST').length, 1)

  const originalFetch = globalThis.fetch
  const preview = new client.MediaSession('')
  const blobs = { '3': new Blob(['课堂图片'], { type: 'image/png' }) }
  const hydrated = await preview.hydrate({ slides: ['asset:3', 'asset:3'] }, blobs)
  assert.equal(hydrated.slides[0], hydrated.slides[1])
  assert.equal(await (await originalFetch(hydrated.slides[0])).text(), '课堂图片')
  await assert.rejects(preview.hydrate({ slides: ['asset:4'] }, blobs), /素材/)
  preview.dispose()
  await assert.rejects(originalFetch(hydrated.slides[0]))
  const assets = new Map()
  let failedUpload = false
  let failedRead = true
  globalThis.fetch = async (url, init = {}) => {
    if (!String(url).startsWith('http://api.test')) return await originalFetch(url, init)
    const targetLesson = String(url).includes('/lessons/2/')
    if (targetLesson) {
      assert.equal(init.method || 'GET', 'GET')
      assert.equal(init.headers.Authorization, 'Bearer lesson-two-token')
    }
    else assert.equal(init.headers.Authorization, 'Bearer test-only-token')
    assert.match(String(url), /^http:\/\/api\.test\/api\/v1\/lessons\/[12]\/courseware\/assets/)
    assert.equal(init.credentials, 'omit')
    if (url.endsWith('/assets/uploads')) return new Response(null, { status: 405 })
    if (url.includes('/assets/download-urls?')) {
      assert.equal(targetLesson, true)
      return Response.json(legacyRoute, { status: 422 })
    }
    if (init.method === 'POST') {
      if (failedUpload) return Response.json({ message: 'storage unavailable' }, { status: 503 })
      const id = String(assets.size + 1)
      assets.set(id, init.body)
      return Response.json({ id, reference: `asset:${id}` }, { status: 201 })
    }
    const id = String(url).split('/').pop()
    if (failedRead || !assets.has(id)) return Response.json({ message: 'asset unavailable' }, { status: 404 })
    return new Response(assets.get(id))
  }
  try {
    const source = { slides: [{ elements: [
      { src: 'data:audio/wav;base64,AQID' }, { src: 'data:video/mp4;base64,BAUG' },
      { src: 'data:audio/wav;base64,AQID' }, { src: 'https://external.test/video.mp4' },
    ] }] }
    const media = new client.MediaSession('1')
    const persisted = await media.persist(source)
    assert.equal(assets.size, 2)
    assert.equal(persisted.slides[0].elements[0].src, persisted.slides[0].elements[2].src)
    assert.equal(persisted.slides[0].elements[3].src, 'https://external.test/video.mp4')
    assert.match(source.slides[0].elements[0].src, /^data:/)
    assert.doesNotMatch(JSON.stringify(persisted), /data:|blob:/)
    await assert.rejects(media.hydrate(persisted), { status: 404 })
    assert.match(persisted.slides[0].elements[0].src, /^asset:/)
    failedRead = false
    const hydrated = await media.hydrate(persisted)
    const mediaUrl = hydrated.slides[0].elements[0].src
    assert.match(mediaUrl, /^blob:/)
    assert.deepEqual(new Uint8Array(await (await originalFetch(mediaUrl)).arrayBuffer()), new Uint8Array([1, 2, 3]))
    assert.deepEqual(await media.persist(hydrated), persisted)
    assert.equal(assets.size, 2)
    issuedToken = 'lesson-two-token'
    const otherClient = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#lesson-two`)
    const targetMedia = new otherClient.MediaSession('2')
    const imported = await targetMedia.hydrateImport(persisted)
    assert.match(imported.slides[0].elements[0].src, /^blob:/)
    assert.deepEqual(await targetMedia.persist(imported), persisted)
    assert.equal(assets.size, 2)
    targetMedia.dispose()
    failedUpload = true
    const failed = { slides: [{ src: 'data:audio/wav;base64,BwgJ' }] }
    await assert.rejects(media.persist(failed), /storage unavailable/)
    assert.match(failed.slides[0].src, /^data:/)
    failedUpload = false
    await media.persist(failed)
    assert.equal(assets.size, 3)
    assert.equal(media.invalidate([persisted.slides[0].elements[0].src]), true)
    const retry = await media.persist(hydrated)
    assert.equal(assets.size, 4)
    assert.notEqual(retry.slides[0].elements[0].src, persisted.slides[0].elements[0].src)
    assert.equal(retry.slides[0].elements[1].src, persisted.slides[0].elements[1].src)
    media.dispose()
    await assert.rejects(originalFetch(mediaUrl))
  }
  finally {
    globalThis.fetch = originalFetch 
  }
})

test('full-courseware import accepts both export formats and checks the document before use', async () => {
  const built = await build({ entryPoints: ['src/embed/documentImport.ts'], alias: { '@': './src' }, bundle: true, write: false, platform: 'node', format: 'esm',
    plugins: [{ name: 'browser-markup-boundary', setup(builder) {
      builder.onResolve({ filter: /^dompurify$/ }, () => ({ path: 'dompurify', namespace: 'browser' }))
      builder.onLoad({ filter: /^dompurify$/, namespace: 'browser' }, () => ({ contents: 'export default { sanitize: value => value }' }))
    } }],
  })
  const { parseCoursewareDocument, readCoursewareDocument } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`)
  const position = { left: 10, top: 20, width: 200, height: 100, rotate: 0 }
  const document = { format_version: 1, width: 960, height: 720, theme: {
    backgroundColor: '#fafafa', themeColors: ['#222'], fontName: '', fontColor: '#222',
    outline: { style: 'solid' }, shadow: { h: 1, v: 2, blur: 3, color: '#444' },
  }, slides: [
    { id: 'page1', elements: [
      { ...position, id: 'text', type: 'text', content: '<p>课件</p>', link: { type: 'web', target: 'https://example.com' } },
      { ...position, id: 'image', type: 'image', src: 'asset:123' },
      { ...position, id: 'audio', type: 'audio', src: 'data:audio/wav;base64,AQID' },
    ], remark: '<p>备注</p>', turningMode: 'fade', animations: [
      { id: 'a1', elId: 'text', type: 'in', effect: 'fadeIn', duration: 1000, trigger: 'click' },
    ] },
    { id: 'page2', elements: [], background: { type: 'solid', color: '#eee' } },
  ] }

  const raw = JSON.stringify(document)
  assert.deepEqual(parseCoursewareDocument('\uFEFF' + raw), document)
  const legacyTheme = parseCoursewareDocument(JSON.stringify({ ...document, theme: { backgroundColor: '#ddd' } })).theme
  assert.equal(legacyTheme.backgroundColor, '#ddd')
  assert.equal(legacyTheme.fontColor, '#333')
  const envelope = { base_id: 'original', document, allowed_effects: {}, instructions: '示例' }
  assert.deepEqual(await readCoursewareDocument(new File([JSON.stringify(envelope)], '课件.JSON')), document)
  assert.throws(() => parseCoursewareDocument('{broken'), /无法解析/)
  assert.throws(() => parseCoursewareDocument(JSON.stringify({ base_id: 'original', changes: [] })), /导入动画变更/)
  for (const [changes, expected] of [
    [{ format_version: 2 }, /版本 1/],
    [{ height: 10001 }, /画布宽高/],
    [{ theme: { ...document.theme, themeColors: null } }, /课件主题/],
    [{ slides: [] }, /1–200 页/],
    [{ slides: Array(201).fill(document.slides[0]) }, /1–200 页/],
    [{ slides: [document.slides[0], document.slides[0]] }, /ID 重复/],
    [{ slides: [{ id: 'invalid', elements: [null] }] }, /元素结构/],
    [{ slides: [{ id: 'invalid', elements: [], animations: {} }] }, /动画结构/],
    [{ slides: [{ id: 'invalid', elements: [{ ...position, id: 'image', type: 'image', src: 'blob:expired' }] }] }, /临时素材/],
    [{ slides: [{ id: 'invalid', elements: [{ ...position, id: 'image', type: 'image', src: 'asset:invalid' }] }] }, /私有素材引用/],
    [{ slides: [{ id: 'invalid', elements: [{ ...position, id: 'text', type: 'text', content: '', link: { type: 'web', target: 'file:///example' } }] }] }, /链接/],
  ]) {
    assert.throws(() => parseCoursewareDocument(JSON.stringify({ ...document, ...changes })), expected)
  }
  await assert.rejects(readCoursewareDocument({ name: 'big.json', size: 100 * 1024 * 1024 + 1 }), /100 MiB/)

  for (const element of [
    { type: 'image', src: 'asset:123', clip: { range: [[0, 0], [100, 100]], shape: 'unknown' } },
    { type: 'shape', viewBox: [100, 100], path: 'M 0 0', pathFormula: 'unknown' },
    { type: 'chart', chartType: 'pie', themeColors: [], data: { labels: [], legends: [], series: [] } },
    { type: 'table', colWidths: [1], cellMinHeight: 10, data: [[{ id: 'cell', colspan: 1, rowspan: 1, text: '' }]] },
  ]) {
    const slides = [{ id: 'invalid', elements: [{ ...position, id: 'invalid', ...element }] }]
    assert.throws(() => parseCoursewareDocument(JSON.stringify({ ...document, slides })), /元素结构/)
  }
})

test('animation exchange validates atomically and preserves media and layout', async () => {
  const built = await build({ entryPoints: ['src/embed/animationExchange.ts'], alias: { '@': './src' }, bundle: true, write: false, platform: 'node', format: 'esm' })
  const { applyAnimations, fingerprint } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`)
  const document = { format_version: 1, width: 1000, height: 562.5, theme: {}, slides: [
    { id: 'page1', elements: [{ id: 'image1', src: 'asset:123', left: 20 }, { id: 'video1', src: 'https://example.com/video.mp4' }] },
  ] }
  const animation = { id: 'a1', elId: 'image1', type: 'in', effect: 'fadeIn', duration: 1000, trigger: 'click' }
  const patch = { format_version: 1, base_id: 'base', changes: [{ slide_id: 'page1', animations: [animation] }] }
  const result = applyAnimations(patch, 'base', document)
  assert.deepEqual(result.slides[0].elements, document.slides[0].elements)
  assert.equal(document.slides[0].animations, undefined)
  assert.deepEqual(result.slides[0].animations, [animation])
  assert.throws(() => applyAnimations(patch, 'different', document))
  for (const invalid of [{ elId: 'missing' }, { effect: 'unknown' }, { duration: -1 }, { trigger: 'auto' }, { src: 'changed' }]) {
    assert.throws(() => applyAnimations({ ...patch, changes: [{ slide_id: 'page1', animations: [{ ...animation, ...invalid }] }] }, 'base', document))
  }
  assert.throws(() => applyAnimations({ ...patch, changes: [...patch.changes, { slide_id: 'missing', animations: [] }] }, 'base', document))
  assert.equal(document.slides[0].animations, undefined)
  assert.deepEqual(applyAnimations({ ...patch, changes: [{ slide_id: 'page1', animations: [] }] }, 'base', result).slides[0].animations, [])
  assert.equal(await fingerprint(document), await fingerprint({ ...document, theme: {} }))
  assert.notEqual(await fingerprint(document), await fingerprint(result))
})

test('saved-state comparison ignores measured sizes and detects authored changes', async () => {
  const built = await build({ entryPoints: ['src/embed/editableSnapshot.ts'], bundle: true, write: false, platform: 'node', format: 'esm' })
  const { getEditableSnapshot } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`)
  const document = { format_version: 1, width: 1000, height: 562.5, theme: {}, slides: [
    { id: 'page1', elements: [
      { id: 'horizontal', type: 'text', width: 240, height: 50, content: '<p>Text</p>' },
      { id: 'vertical', type: 'text', vertical: true, width: 50, height: 240 },
      { id: 'fixed', type: 'text', fixedHeight: true, width: 240, height: 50 },
      { id: 'table', type: 'table', width: 240, height: 50, rowHeights: [25, 25] },
    ] },
  ] }
  const measured = structuredClone(document)
  const [horizontal, vertical, fixed, table] = measured.slides[0].elements
  horizontal.height = 51
  vertical.width = 49
  table.height = 52
  const saved = getEditableSnapshot(document)
  assert.equal(getEditableSnapshot(measured), saved)
  assert.equal(horizontal.height, 51)

  for (const [element, property, value] of [
    [horizontal, 'content', '<p>Edited</p>'], [horizontal, 'width', 250],
    [vertical, 'height', 250], [fixed, 'height', 51], [table, 'rowHeights', [30, 25]],
  ]) {
    const previous = element[property]
    element[property] = value
    assert.notEqual(getEditableSnapshot(measured), saved, `${element.id}.${property}`)
    element[property] = previous
  }
})

const legacyRoute = { code: 'validation_error', details: [{ loc: ['path', 'asset_id'], type: 'int_parsing' }] }
const base = 'https://api.test/api/v1/lessons/1/courseware/assets'
const cos = 'https://test-1234567890.cos.ap-guangzhou.myqcloud.com/uploads/'
const signed = id => cos + id + '?q-signature=test'
const image = id => new Response(new Blob([id], { type: 'image/png' }))

async function setupMedia(t) {
  const built = await build({
    entryPoints: ['src/embed/api.ts'], bundle: true, write: false, platform: 'node', format: 'esm',
    define: { 'import.meta.env': JSON.stringify({ VITE_API_BASE_URL: 'https://api.test/api/v1' }) },
    plugins: [{ name: 'test-token', setup(builder) {
      builder.onResolve({ filter: /^\.\/bridge$/ }, () => ({ path: 'bridge', namespace: 'token' }))
      builder.onLoad({ filter: /.*/, namespace: 'token' }, () => ({ contents: `
        let receive
        export function subscribe(fn) { receive = fn; return () => {} }
        export function send(type, data, requestId) {
          receive({ requestId, type: 'TOKEN', payload: { token: 'test-token', expires_in: 300 } })
        }
      ` }))
    } }],
  })
  const { MediaSession } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`)
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  globalThis.window = { setTimeout }
  t.after(() => {
    globalThis.fetch = originalFetch
    globalThis.window = originalWindow
  })
  return MediaSession
}

test('直连素材按引用去重，最多四路并发，保存时还原引用并隔离登录凭据', async t => {
  const MediaSession = await setupMedia(t)
  const originalFetch = globalThis.fetch
  const refs = Array.from({ length: 33 }, (_, i) => `asset:${i + 1}`)
  const doc = { theme: { background: refs[0] }, slides: [{ elements: refs.map(src => ({ src })) }] }
  const urls = Object.fromEntries(refs.map((ref, i) => [String(i + 1), signed(i + 1)]))
  let active = 0
  let peak = 0
  const seen = []
  globalThis.fetch = async (url, options) => {
    seen.push({ url, options })
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setImmediate(resolve))
    active--
    return image(new URL(url).pathname.split('/').pop())
  }
  const session = new MediaSession('1')
  const result = await session.hydrate(doc, undefined, urls)
  assert.equal(peak, 4)
  assert.equal(seen.length, 33)
  for (const { url, options } of seen) {
    assert.ok(Object.values(urls).includes(url))
    assert.equal(options.credentials, 'omit')
    assert.equal(options.headers, undefined)
    assert.equal(options.redirect, 'error')
    assert.equal(options.referrerPolicy, 'no-referrer')
    assert.equal(options.cache, 'no-store')
  }
  assert.equal(result.theme.background, result.slides[0].elements[0].src)
  assert.equal(await (await originalFetch(result.slides[0].elements[32].src)).text(), '33')
  assert.doesNotMatch(JSON.stringify(result), /q-signature/)
  assert.deepEqual(await session.persist(result), doc)
  await session.hydrate(doc, undefined, urls)
  assert.equal(seen.length, 33)
  session.dispose()

  const fallback = new MediaSession('1')
  const apiCalls = []
  const directCalls = []
  globalThis.fetch = (url, options) => {
    if (url.startsWith('https://api.test/')) {
      apiCalls.push([url, options.headers.Authorization])
      return Promise.resolve(image('备用'))
    }
    directCalls.push(url)
    if (url === urls[1]) return Promise.reject(new Error(url))
    return Promise.resolve(new Response(null, { status: 503 }))
  }
  const small = { slides: refs.slice(0, 3) }
  const loaded = await fallback.hydrate(small, undefined, { 1: urls[1], 2: urls[2] })
  assert.deepEqual(directCalls.sort(), [urls[1], urls[2]])
  assert.deepEqual(apiCalls.sort(), [1, 2, 3].map(id =>
    [`https://api.test/api/v1/lessons/1/courseware/assets/${id}`, 'Bearer test-token']))
  assert.deepEqual(await fallback.persist(loaded), small)
  fallback.dispose()

  const closing = new MediaSession('1')
  const signals = []
  globalThis.fetch = (url, { signal }) => new Promise((resolve, reject) => {
    signals.push(signal)
    signal.addEventListener('abort', () => reject(signal.reason))
  })
  const pending = closing.hydrate(doc, undefined, urls)
  closing.dispose()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(signals.length, 4)
  assert.ok(signals.every(s => s.aborted))
})

const uploadId = '7d77dc9d-9a2d-44e3-9674-70ed6a1f95c4'
const grant = {
  upload_id: uploadId, url: signed('pending/' + uploadId),
  headers: { 'Content-Type': 'image/png', 'x-cos-forbid-overwrite': 'true' },
}
const data = 'data:image/png;base64,AQID'
const complete = base + '/uploads/' + uploadId + '/complete'

test('相同媒体只申请一次，凭证仅随业务请求发送，确认后保存原引用', async t => {
  const MediaSession = await setupMedia(t)
  const session = new MediaSession('1')
  t.after(() => session.dispose())
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = (url, init) => {
    if (url === data) return original(url)
    calls.push({ url, init })
    if (url === base + '/uploads') return Promise.resolve(Response.json(grant))
    if (url === grant.url) return Promise.resolve(new Response())
    return Promise.resolve(Response.json({ id: '91', reference: 'asset:91' }))
  }
  const draft = { slides: [data, data] }
  const saved = { slides: ['asset:91', 'asset:91'] }
  assert.deepEqual(await session.persist(draft), saved)
  assert.deepEqual(await session.persist(draft), saved)
  assert.deepEqual(calls.map(({ url, init }) => [url, init.method]), [
    [base + '/uploads', 'POST'], [grant.url, 'PUT'], [complete, 'POST'],
  ])
  const [apply, put, confirm] = calls.map(call => call.init)
  assert.deepEqual(JSON.parse(apply.body), { mime_type: 'image/png', byte_size: 3 })
  assert.equal(apply.headers['Content-Type'], 'application/json')
  assert.equal(apply.headers.Authorization, 'Bearer test-token')
  assert.equal(confirm.headers.Authorization, 'Bearer test-token')
  assert.equal(confirm.body, undefined)
  assert.equal(put.credentials, 'omit')
  assert.equal(put.redirect, 'error')
  assert.equal(put.referrerPolicy, 'no-referrer')
  assert.equal(put.cache, 'no-store')
  assert.deepEqual(put.headers, grant.headers)
  assert.ok(put.body instanceof Blob)
  assert.deepEqual([...new Uint8Array(await put.body.arrayBuffer())], [1, 2, 3])
})

test('申请被拒、授权无效、PUT 或确认失败都不重放上传，不泄露签名', async t => {
  const MediaSession = await setupMedia(t)
  const original = globalThis.fetch
  for (const [step, failure] of [
    ...[403, 404, 422, 503].map(status => [1, new Response(null, { status })]),
    ...[
      { url: grant.url.replace('https:', 'http:') }, { url: signed('pending/other') },
      { url: grant.url.replace('myqcloud.com', 'myqcloud.com.evil.test') },
      { url: grant.url.replace('q-signature=test', 'other=test') },
      { url: grant.url.replace('q-signature=test', 'q-signature=') },
      { upload_id: 'invalid', url: signed('pending/invalid') },
      { headers: { ...grant.headers, Authorization: 'forbidden' } },
      { headers: { ...grant.headers, 'x-cos-forbid-overwrite': 'false' } },
      { headers: { ...grant.headers, 'Content-Type': 'video/mp4' } },
    ].map(patch => [1, Response.json({ ...grant, ...patch })]),
    [2, new Error(grant.url)], [2, new Response(null, { status: 503 })],
    [3, new Error('connection lost')], [3, new Response(null, { status: 405 })],
  ]) {
    const calls = []
    globalThis.fetch = url => {
      if (url === data) return original(url)
      calls.push(url)
      if (calls.length === step) {
        if (failure instanceof Error) return Promise.reject(failure)
        return Promise.resolve(failure)
      }
      return Promise.resolve(calls.length === 1 ? Response.json(grant) : new Response())
    }
    const session = new MediaSession('1')
    await assert.rejects(session.persist({ slides: [data] }), error => !error.message.includes('q-signature'))
    assert.deepEqual(calls, [base + '/uploads', grant.url, complete].slice(0, step))
    session.dispose()
  }
})

test('JSON 导入按 50 个不同 ID 批签，最多四路直连，保留跨课引用', async t => {
  const MediaSession = await setupMedia(t)
  const session = new MediaSession('1')
  t.after(() => session.dispose())
  const ids = Array.from({ length: 51 }, (_, i) => String(i + 1))
  const doc = { slides: [...ids, '1'].map(id => 'asset:' + id) }
  const batches = []
  const downloads = []
  let active = 0
  let peak = 0
  globalThis.fetch = async (url, init) => {
    if (url.startsWith(base)) {
      batches.push([url, init.method ?? 'GET', init.headers.Authorization])
      const batch = new URL(url).searchParams.getAll('ids')
      return Response.json({ asset_urls: Object.fromEntries(batch.map(id => [id, signed(id)])) })
    }
    downloads.push(url)
    peak = Math.max(peak, ++active)
    await new Promise(resolve => setImmediate(resolve))
    active--
    return image('素材')
  }
  const loaded = await session.hydrateImport(doc)
  assert.deepEqual(batches, [ids.slice(0, 50), ['51']].map(batch => [
    base + '/download-urls?purpose=import&ids=' + batch.join('&ids='), 'GET', 'Bearer test-token',
  ]))
  assert.equal(peak, 4)
  assert.deepEqual(downloads.sort(), ids.map(signed).sort())
  assert.equal(loaded.slides[0], loaded.slides.at(-1))
  assert.deepEqual(await session.persist(loaded), doc)
})

test('导入签名被拒、不完整或非法都不得读取素材或降级', async t => {
  const MediaSession = await setupMedia(t)
  for (const response of [
    ...[403, 404, 405, 422, 503].map(status => new Response(null, { status })),
    Response.json({ ...legacyRoute, code: 'access_denied' }, { status: 422 }),
    Response.json({ ...legacyRoute, details: [...legacyRoute.details, ...legacyRoute.details] }, { status: 422 }),
    Response.json({ ...legacyRoute, details: [{ loc: ['query', 'asset_id'], type: 'int_parsing' }] }, { status: 422 }),
    Response.json({ asset_urls: { 1: signed(1) } }),
    Response.json({ asset_urls: { 1: signed(1), 2: cos + '2?other=test' } }),
    Response.json({ asset_urls: { 1: signed(1), 2: signed('pending/' + uploadId) } }),
    Response.json({ asset_urls: { 1: signed(1), 2: 'https://untrusted.test/uploads/2?q-signature=test' } }),
  ]) {
    const session = new MediaSession('1')
    const calls = []
    globalThis.fetch = url => {
      calls.push(url)
      return Promise.resolve(response)
    }
    await assert.rejects(session.hydrateImport({ slides: ['asset:1', 'asset:2'] }))
    assert.deepEqual(calls, [base + '/download-urls?purpose=import&ids=1&ids=2'])
    session.dispose()
  }
})

test('已保存课件和导入均不回退 COS 明确拒绝的素材', async t => {
  const MediaSession = await setupMedia(t)
  for (const status of [403, 422]) {
    for (const importing of [false, true]) {
      const session = new MediaSession('1')
      const calls = []
      const doc = { slides: ['asset:1'] }
      const urls = { 1: signed(1) }
      globalThis.fetch = url => {
        calls.push(url)
        if (url.startsWith(base + '/download-urls?')) return Promise.resolve(Response.json({ asset_urls: urls }))
        if (url === signed(1)) return Promise.resolve(new Response(null, { status }))
        return Promise.resolve(image('旧接口'))
      }
      await assert.rejects(importing ? session.hydrateImport(doc) : session.hydrate(doc, undefined, urls), { status })
      assert.deepEqual(calls, importing ? [base + '/download-urls?purpose=import&ids=1', signed(1)] : [signed(1)])
      session.dispose()
    }
  }
})

test('关闭会话取消导入批签或正在进行的 PUT，均不再发起后续请求', async t => {
  const MediaSession = await setupMedia(t)
  const original = globalThis.fetch
  for (const importing of [true, false]) {
    const session = new MediaSession('1')
    const calls = []
    globalThis.fetch = (url, { signal }) => {
      if (url === data) return original(url)
      calls.push(url)
      if (url === base + '/uploads') return Promise.resolve(Response.json(grant))
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason))
        session.dispose()
      })
    }
    const pending = importing ? session.hydrateImport({ slides: ['asset:1'] }) : session.persist({ slides: [data] })
    await assert.rejects(pending, { name: 'AbortError' })
    assert.deepEqual(calls, importing ? [base + '/download-urls?purpose=import&ids=1'] : [base + '/uploads', grant.url])
  }
})

test('已保存课件拒绝非法签名和无效媒体，不发送到未知域名或降级', async t => {
  const MediaSession = await setupMedia(t)
  const session = new MediaSession('1')
  t.after(() => session.dispose())
  const calls = []
  globalThis.fetch = url => {
    calls.push(url)
    return Promise.resolve(new Response('无效素材', { headers: { 'Content-Type': 'text/html' } }))
  }
  const doc = { slides: ['asset:1'] }
  await assert.rejects(session.hydrate(doc, undefined, { 1: 'https://untrusted.test/uploads/1?q-signature=test' }))
  assert.deepEqual(calls, [])
  await assert.rejects(session.hydrate(doc, undefined, { 1: signed(1) }))
  assert.deepEqual(calls, [signed(1)])
})

const grantForImport = url => {
  const ids = new URL(url).searchParams.getAll('ids')
  return Response.json({ asset_urls: Object.fromEntries(ids.map(id => [id, signed(id)])) })
}

test('导入一路 403 后立即重试，三路尚未结束时整个会话最多四路下载', async t => {
  const MediaSession = await setupMedia(t)
  const session = new MediaSession('1')
  t.after(() => session.dispose())
  const stalled = []
  let active = 0
  let peak = 0
  globalThis.fetch = async url => {
    if (url.startsWith(base)) return grantForImport(url)
    peak = Math.max(peak, ++active)
    try {
      if (url === signed(1)) return new Response(null, { status: 403 })
      // 模拟即使触发 abort，底层请求也要等到下一轮才会结束。
      if ([signed(2), signed(3), signed(4)].includes(url)) await new Promise(resolve => stalled.push(resolve))
      else await new Promise(resolve => setImmediate(resolve))
      return image('素材')
    }
    finally {
      active--
    }
  }
  await assert.rejects(session.hydrateImport({ slides: ['asset:1', 'asset:2', 'asset:3', 'asset:4'] }), { status: 403 })
  assert.equal(stalled.length, 3)
  const doc = { slides: ['asset:5', 'asset:6', 'asset:7', 'asset:8'] }
  const retry = session.hydrateImport(doc)
  await new Promise(resolve => setImmediate(resolve))
  for (const finish of stalled) finish()
  assert.deepEqual(await session.persist(await retry), doc)
  assert.equal(peak, 4)
})

test('导入失败释放本次新增的地址，保留原文档和并发复用的素材', async t => {
  const MediaSession = await setupMedia(t)
  const session = new MediaSession('1')
  t.after(() => session.dispose())
  const original = globalThis.fetch
  const created = new Set()
  const create = URL.createObjectURL
  t.mock.method(URL, 'createObjectURL', blob => {
    const url = create(blob)
    created.add(url)
    return url
  })
  const downloads = []
  let fail, finishShared
  globalThis.fetch = url => {
    if (url.startsWith(base)) return Promise.resolve(grantForImport(url))
    downloads.push(url)
    if (url === signed(4)) {
      return new Promise(resolve => {
        fail = () => resolve(new Response(null, { status: 403 }))
      })
    }
    if (url === signed(3)) {
      return new Promise(resolve => {
        finishShared = () => resolve(image('共享'))
      })
    }
    return Promise.resolve(image('素材'))
  }
  const saved = await session.hydrate({ slides: ['asset:1'] }, undefined, { 1: signed(1) })
  const failed = session.hydrateImport({ slides: ['asset:1', 'asset:2', 'asset:3', 'asset:4'] })
  await new Promise(resolve => setImmediate(resolve))
  const shared = session.hydrateImport({ slides: ['asset:3'] })
  await new Promise(resolve => setImmediate(resolve))
  fail()
  await assert.rejects(failed, { status: 403 })
  finishShared()
  const reused = await shared
  assert.equal(downloads.filter(url => url === signed(3)).length, 1)
  for (const url of [saved.slides[0], reused.slides[0]]) {
    assert.equal(created.delete(url), true)
    assert.equal((await original(url)).ok, true)
  }
  for (const unused of created) await assert.rejects(original(unused))
  await session.hydrateImport({ slides: ['asset:2'] })
  assert.equal(downloads.filter(url => url === signed(2)).length, 2)
})

test('导入应用失败撤销临时地址', async t => {
  const MediaSession = await setupMedia(t)
  const session = new MediaSession('1')
  t.after(() => session.dispose())
  const original = globalThis.fetch
  globalThis.fetch = url => Promise.resolve(url.startsWith(base) ? grantForImport(url) : image('素材'))
  let unused
  await assert.rejects(session.hydrateImport({ slides: ['asset:1'] }, loaded => {
    unused = loaded.slides[0]
    return Promise.reject(new Error('快照写入失败'))
  }), /快照写入失败/)
  assert.match(unused, /^blob:/)
  await assert.rejects(original(unused))
})

test('关闭会话同时取消下载中和排队的素材，不再发起直连或降级', async t => {
  const MediaSession = await setupMedia(t)
  const session = new MediaSession('1')
  const calls = []
  globalThis.fetch = (url, { signal }) => {
    calls.push(url)
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  }
  const read = ids => session.hydrate({ slides: ids.map(id => 'asset:' + id) }, undefined,
    Object.fromEntries(ids.map(id => [id, signed(id)])))
  const active = read([1, 2, 3, 4])
  const queued = read([5, 6])
  session.dispose()
  await Promise.all([active, queued].map(pending => assert.rejects(pending, { name: 'AbortError' })))
  assert.deepEqual(calls, [1, 2, 3, 4].map(signed))
})

test('导入含 charset 的 SVG 后以基础 MIME 申请和直传，保留原始字节', async t => {
  const MediaSession = await setupMedia(t)
  const session = new MediaSession('1')
  t.after(() => session.dispose())
  const original = globalThis.fetch
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>教室</text></svg>'
  const source = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
  const bytes = new TextEncoder().encode(svg)
  const headers = { ...grant.headers, 'Content-Type': 'image/svg+xml' }
  const calls = []
  globalThis.fetch = async (url, init) => {
    if (url === source) return original(url)
    calls.push(url)
    if (url === base + '/uploads') {
      assert.deepEqual(JSON.parse(init.body), { mime_type: 'image/svg+xml', byte_size: bytes.length })
      return Response.json({ ...grant, headers })
    }
    if (url === grant.url) {
      assert.deepEqual(init.headers, headers)
      assert.deepEqual(new Uint8Array(await init.body.arrayBuffer()), bytes)
      return new Response()
    }
    return Response.json({ id: '99', reference: 'asset:99' })
  }
  const doc = await session.hydrateImport({ slides: [source] })
  assert.deepEqual(await session.persist(doc), { slides: ['asset:99'] })
  assert.deepEqual(calls, [base + '/uploads', grant.url, complete])
})

test('PPTX 缺少类型的 WebP 按文件头识别，原字节直传，重复保存复用引用', async t => {
  const MediaSession = await setupMedia(t)
  const session = new MediaSession('1')
  t.after(() => session.dispose())
  const original = globalThis.fetch
  const raw = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA'
  const src = 'data:;base64,' + raw
  const bytes = Buffer.from(raw, 'base64')
  const headers = { ...grant.headers, 'Content-Type': 'image/webp' }
  const calls = []
  globalThis.fetch = async (url, init) => {
    if (url.startsWith('data:')) return original(url)
    calls.push(url)
    if (url === base + '/uploads') {
      assert.deepEqual(JSON.parse(init.body), { mime_type: 'image/webp', byte_size: bytes.length })
      return Response.json({ ...grant, headers })
    }
    if (url === grant.url) {
      assert.deepEqual(init.headers, headers)
      assert.deepEqual(Buffer.from(await init.body.arrayBuffer()), bytes)
      return new Response()
    }
    return Response.json({ id: '42', reference: 'asset:42' })
  }
  const draft = { slides: [{ background: { src } }, { elements: [{ src }] }] }
  const saved = await session.persist(draft)
  assert.deepEqual(saved.slides, [{ background: { src: 'asset:42' } }, { elements: [{ src: 'asset:42' }] }])
  assert.deepEqual(await session.persist(draft), saved)
  assert.deepEqual(calls, [base + '/uploads', grant.url, complete])
  assert.equal(draft.slides[0].background.src, src)
})

test('无法识别的内嵌图片在申请上传前提示页码，不能将其他 RIFF 文件当作 WebP', async t => {
  const MediaSession = await setupMedia(t)
  const session = new MediaSession('1')
  t.after(() => session.dispose())
  let requests = 0
  globalThis.fetch = () => {
    requests++
    return Promise.resolve(new Response(null, { status: 403 }))
  }
  for (const src of ['data:;base64,AAAA', 'data:;base64,UklGRiIAAABXQVZFVlA4IBYAAAAwAQCd', 'data:;base64,%%%%']) {
    await assert.rejects(session.persist({ slides: [{ src: data }, { elements: [{ src }] }] }), /第 2 页.*媒体/)
  }
  assert.equal(requests, 0)
})

test('保存素材按四路并发、按来源去重，异步完成不改变顺序，进度只统计新增项', async t => {
  const MediaSession = await setupMedia(t)
  const session = new MediaSession('1')
  t.after(() => session.dispose())
  const original = globalThis.fetch
  const sources = Array.from({ length: 19 }, (_, i) => 'data:image/png;base64,' + Buffer.from([i + 1]).toString('base64'))
  const progress = []
  let active = 0, peak = 0, count = 0
  globalThis.fetch = async (url, init) => {
    if (url.startsWith('data:')) return original(url)
    if (url.endsWith('/uploads')) return new Response(null, { status: 405 })
    assert.equal(url, base)
    peak = Math.max(peak, ++active)
    count++
    const id = new Uint8Array(await init.body.arrayBuffer())[0]
    await new Promise(resolve => setImmediate(resolve))
    active--
    return Response.json({ reference: 'asset:' + id })
  }
  const doc = { slides: [...sources, sources[0], 'asset:50'] }
  const saved = await session.persist(doc, (done, total) => progress.push([done, total]))
  assert.equal(peak, 4)
  assert.equal(count, 19)
  assert.deepEqual(progress, Array.from({ length: 20 }, (_, i) => [i, 19]))
  assert.deepEqual(saved.slides, [...sources.map((_, i) => 'asset:' + (i + 1)), 'asset:1', 'asset:50'])
  assert.deepEqual(await session.persist(doc), saved)
  assert.equal(count, 19)
})

test('部分上传失败后停止出队，手动重试复用已确认和仍在途的上传', async t => {
  const MediaSession = await setupMedia(t)
  const session = new MediaSession('1')
  t.after(() => session.dispose())
  const original = globalThis.fetch
  const sources = Array.from({ length: 9 }, (_, i) => 'data:image/png;base64,' + Buffer.from([i + 1]).toString('base64'))
  const doc = { slides: sources }
  const calls = []
  const blocked = Promise.withResolvers()
  const started = Promise.withResolvers()
  const progress = []
  globalThis.fetch = async (url, init) => {
    if (url.startsWith('data:')) return original(url)
    if (url.endsWith('/uploads')) return new Response(null, { status: 405 })
    const id = new Uint8Array(await init.body.arrayBuffer())[0]
    calls.push(id)
    if (calls.length === 4) started.resolve()
    if (id === 1 && calls.filter(value => value === 1).length === 1) {
      await started.promise
      return new Response(null, { status: 503 })
    }
    if (id <= 4) await blocked.promise
    return Response.json({ reference: 'asset:' + id })
  }
  await assert.rejects(session.persist(doc, done => progress.push(done)), { status: 503 })
  assert.equal(calls.length, 4)
  const pending = session.persist(doc)
  blocked.resolve()
  const result = await pending
  assert.equal(calls.length, 10)
  assert.deepEqual(progress, [0])
  assert.deepEqual(result.slides, sources.map((_, i) => 'asset:' + (i + 1)))
  assert.deepEqual(await session.persist(doc), result)
  assert.equal(calls.length, 10)
})
