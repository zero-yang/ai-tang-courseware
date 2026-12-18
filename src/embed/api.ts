import { send, subscribe } from './bridge'
import { CoursewareApiError, CoursewareFiles } from './files'
import type { Slide, SlideTheme } from '@/types/slides'

export { CoursewareApiError }

export interface CoursewareDocument {
  format_version: 1
  width: number
  height: number
  theme: SlideTheme
  slides: Slide[]
}
export interface SavedCourseware {
  asset_urls?: Record<string, string>
  id: string
  revision: number
  version_no: number
  current_version_no: number
  version_count: number
  updated_at: string
  document: CoursewareDocument
}

const apiBase = import.meta.env.VITE_API_BASE_URL.replace(/\/$/, '')
let credentials: { token: string; expiresAt: number } | undefined
let pendingToken: Promise<string> | undefined
export function getToken(): Promise<string> {
  if (credentials && credentials.expiresAt > Date.now() + 60000) return Promise.resolve(credentials.token)
  if (pendingToken) return pendingToken
  pendingToken = new Promise<string>((resolve, reject) => {
    const requestId = crypto.randomUUID()
    const dispose = subscribe(message => {
      if (message.requestId !== requestId || !['TOKEN', 'TOKEN_ERROR'].includes(message.type)) return
      clearTimeout(timer)
      dispose()
      if (message.type === 'TOKEN' && typeof message.payload.token === 'string' && typeof message.payload.expires_in === 'number') {
        credentials = { token: message.payload.token, expiresAt: Date.now() + message.payload.expires_in * 1000 }
        resolve(credentials.token)
      }
      else reject(new Error('登录凭证获取失败，请返回管理端重新登录'))
    })
    const timer = window.setTimeout(() => {
      dispose(); reject(new Error('获取登录凭证超时'))
    }, 15000)
    send('TOKEN_REQUEST', {}, requestId)
  }).finally(() => {
    pendingToken = undefined
  })
  return pendingToken
}
export async function api(lessonId: string, path = '', init: RequestInit = {}): Promise<Response> {
  const token = await getToken()
  init.signal?.throwIfAborted()
  const response = await fetch(`${apiBase}/lessons/${encodeURIComponent(lessonId)}/courseware${path}`, {
    ...init, credentials: 'omit', signal: init.signal || AbortSignal.timeout(120000),
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
  })
  if (!response.ok) {
    if (response.status === 401) credentials = undefined
    const error = await response.json().catch(() => ({}))
    const unavailable = Array.isArray(error.details) ? error.details
      .filter((issue: { type?: string; loc?: unknown[] }) => issue?.type === 'asset_unavailable' && issue.loc?.[0] === 'assets')
      .map((issue: { loc: string[] }) => 'asset:' + issue.loc[1]) : []
    throw new CoursewareApiError(error.message || `请求失败（${response.status}）`, response.status, unavailable,
      error.code, Array.isArray(error.details) ? error.details : [])
  }
  return response
}

const downloadConcurrency = 4
const importBatchSize = 50

function collectAssets(value: unknown, refs: Set<string>) {
  if (typeof value === 'string' && /^asset:[1-9][0-9]*$/.test(value)) refs.add(value)
  else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) collectAssets(child, refs)
  }
}

interface LoadedAsset {
  url: Promise<string>
  controller: AbortController
  users: number
  retained: boolean
}

interface LoadOptions {
  previewAssets?: Record<string, Blob>
  assetUrls?: Record<string, string>
  importing?: boolean
  apply?: (document: CoursewareDocument) => Promise<void>
}

export class MediaSession {
  private stableReferences = new Map<string, string>()
  private uploads = new Map<string, Promise<string>>()
  private loaded = new Map<string, LoadedAsset>()
  private activeDownloads = 0
  private waiting = new Set<() => void>()
  private urls = new Set<string>()
  private lifetime = new AbortController()
  private files: CoursewareFiles
  constructor(lessonId: string) {
    this.files = new CoursewareFiles((path, init) => api(lessonId, path, init), this.lifetime.signal)
  }
  private async map(value: unknown, transform: (value: string) => string | Promise<string>): Promise<unknown> {
    if (typeof value === 'string') return transform(value)
    if (Array.isArray(value)) {
      const result = []
      for (const child of value) result.push(await this.map(child, transform))
      return result
    }
    if (value && typeof value === 'object') {
      const result: Record<string, unknown> = {}
      for (const [key, child] of Object.entries(value)) result[key] = await this.map(child, transform)
      return result
    }
    return value
  }
  invalidate(references: string[]) {
    const missing = new Set(references)
    const recoverable = new Set<string>()
    for (const [source, reference] of this.stableReferences) {
      if (missing.has(reference)) {
        this.stableReferences.delete(source)
        this.uploads.delete(source)
        this.loaded.delete(reference)
        recoverable.add(reference)
      }
    }
    return recoverable.size === missing.size
  }
  async persist(document: CoursewareDocument): Promise<CoursewareDocument> {
    this.lifetime.signal.throwIfAborted()
    return await this.map(document, async value => {
      if (this.stableReferences.has(value)) return this.stableReferences.get(value)!
      if (!value.startsWith('blob:') && !value.startsWith('data:')) return value
      let upload = this.uploads.get(value)
      if (!upload) {
        upload = (async () => {
          if (value.startsWith('blob:')) this.urls.add(value)
          const blob = await fetch(value, { signal: this.lifetime.signal }).then(response => response.blob()).catch(() => {
            this.lifetime.signal.throwIfAborted()
            throw new Error('本地素材已失效，请重新选择素材后保存')
          })
          const reference = await this.files.upload(blob)
          this.lifetime.signal.throwIfAborted()
          this.stableReferences.set(value, reference)
          return reference
        })()
        this.uploads.set(value, upload)
        upload.catch(() => this.uploads.delete(value))
      }
      return await upload
    }) as CoursewareDocument
  }
  // 名额跟随实际下载，取消后等请求真正结束再让下一份素材开始。
  private async download(id: string, signal: AbortSignal, signedUrl?: string) {
    if (this.activeDownloads < downloadConcurrency) this.activeDownloads++
    else {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          this.waiting.delete(start)
          reject(signal.reason)
        }
        const start = () => {
          this.waiting.delete(start)
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        this.waiting.add(start)
        signal.addEventListener('abort', cancel, { once: true })
      })
    }
    try {
      signal.throwIfAborted()
      return await this.files.download(id, signal, signedUrl)
    }
    finally {
      const next = this.waiting.values().next().value
      if (next) next()
      else this.activeDownloads--
    }
  }
  private async loadAsset(ref: string, signal: AbortSignal, options: LoadOptions) {
    const id = ref.slice(6)
    const blob = options.previewAssets ? options.previewAssets[id] : await this.download(id, signal, options.assetUrls?.[id])
    signal.throwIfAborted()
    if (!(blob instanceof Blob)) throw new Error('课件素材缺失，请重新加载')
    const url = URL.createObjectURL(blob)
    this.urls.add(url)
    this.stableReferences.set(url, ref)
    return url
  }
  hydrate(document: CoursewareDocument, previewAssets?: Record<string, Blob>, assetUrls?: Record<string, string>) {
    return this.loadDocument(document, { previewAssets, assetUrls })
  }
  hydrateImport(document: CoursewareDocument, apply?: LoadOptions['apply']) {
    return this.loadDocument(document, { importing: true, apply })
  }
  private async loadDocument(document: CoursewareDocument, options: LoadOptions) {
    const refs = new Set<string>()
    collectAssets(document, refs)
    const used = new Map<string, LoadedAsset>()
    let committed = false
    try {
      const pending = [...refs]
      let sign = options.importing
      while (pending.length) {
        const batch = pending.splice(0, options.importing ? importBatchSize : pending.length)
        if (sign) {
          options.assetUrls = await this.files.importUrls(batch.map(ref => ref.slice(6)))
          sign = !!options.assetUrls
        }
        await this.loadBatch(batch, used, options)
      }
      this.lifetime.signal.throwIfAborted()
      const result = await this.map(document, value => used.get(value)?.url ?? value) as CoursewareDocument
      this.lifetime.signal.throwIfAborted()
      if (options.apply) {
        await options.apply(result)
        this.lifetime.signal.throwIfAborted()
      }
      committed = true
      return result
    }
    finally {
      // 已提交的文档保留到会话结束。多个导入共用的素材由最后一个使用者决定是否释放。
      for (const [ref, asset] of used) {
        if (committed) asset.retained = true
        asset.users--
        if (asset.retained || asset.users) continue
        if (this.loaded.get(ref) === asset) this.loaded.delete(ref)
        asset.controller.abort()
        asset.url.then(url => {
          this.stableReferences.delete(url)
          if (this.urls.delete(url)) URL.revokeObjectURL(url)
        }, () => {})
      }
    }
  }
  private async loadBatch(refs: string[], used: Map<string, LoadedAsset>, options: LoadOptions) {
    const queue = refs.values()
    let failed = false
    const worker = async () => {
      while (!failed) {
        this.lifetime.signal.throwIfAborted()
        const next = queue.next()
        if (next.done) return
        const ref = next.value
        let asset = this.loaded.get(ref)
        if (!asset) {
          const controller = new AbortController()
          const url = this.loadAsset(ref, controller.signal, options)
          asset = { controller, url, users: 0, retained: false }
          this.loaded.set(ref, asset)
        }
        asset.users++
        used.set(ref, asset)
        try {
          await asset.url
        }
        catch (error) {
          failed = true
          throw error
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(downloadConcurrency, refs.length) }, worker))
  }
  dispose() {
    this.lifetime.abort()
    for (const asset of this.loaded.values()) asset.controller.abort()
    for (const url of this.urls) URL.revokeObjectURL(url)
    this.urls.clear()
    this.stableReferences.clear()
    this.loaded.clear()
    this.uploads.clear()
  }
}
