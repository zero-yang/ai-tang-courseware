type Request = (path: string, init: RequestInit) => Promise<Response>
interface UploadGrant {
  upload_id: string
  url: string
  headers: Record<string, string>
}
type AssetUrls = Record<string, string>

const direct = { credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' } as const
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const maxMediaBytes = 50 * 1024 * 1024

export class CoursewareApiError extends Error {
  constructor(message: string, readonly status: number, readonly unavailableAssets: string[] = [],
    readonly code?: string, readonly details: { type?: string; loc?: unknown[] }[] = []) {
    super(message)
  }
}

function cosPath(value: string) {
  try {
    const url = new URL(value)
    if (typeof value === 'string' && url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash
      && /^[a-z0-9-]+-\d+\.cos\.[a-z0-9-]+\.myqcloud\.com$/.test(url.hostname)
      && url.searchParams.get('q-signature')) return url.pathname
  }
  catch { /* 无效授权不能交给浏览器。 */ }
  return ''
}

function validDownload(url: string) {
  return /^\/uploads\/[a-zA-Z0-9_.-]+$/.test(cosPath(url))
}

function checkMedia(blob: Blob) {
  if (blob.size > maxMediaBytes) throw new Error('单个媒体不能超过 50 MB')
  if (!blob.size || !/^(image|audio|video)\//.test(blob.type)) throw new Error('无法识别媒体类型，请重新上传支持的图片、音频或视频')
}

// 旧路由将 download-urls 当作 /assets/{asset_id}，其它 422 均是业务校验失败。
function legacyRoute(error: unknown) {
  if (!(error instanceof CoursewareApiError && error.status === 422 && error.code === 'validation_error'
    && error.details.length === 1)) return false
  const issue = error.details[0]
  return issue?.type === 'int_parsing' && Array.isArray(issue.loc) && issue.loc.length === 2
    && issue.loc[0] === 'path' && issue.loc[1] === 'asset_id'
}

export class CoursewareFiles {
  constructor(private request: Request, private lifetime: AbortSignal) {}

  private async withTimeout<T>(request: (signal: AbortSignal) => Promise<T>, lifetime = this.lifetime) {
    lifetime.throwIfAborted()
    const controller = new AbortController()
    const abort = () => controller.abort()
    lifetime.addEventListener('abort', abort)
    const timer = setTimeout(abort, 120000)
    try {
      return await request(controller.signal)
    }
    finally {
      clearTimeout(timer)
      lifetime.removeEventListener('abort', abort)
    }
  }

  private json<T>(path: string, init: RequestInit): Promise<T> {
    return this.withTimeout(async signal => {
      const response = await this.request(path, { ...init, signal, cache: 'no-store' })
      return response.json().catch(() => {
        signal.throwIfAborted()
        throw new Error('素材服务响应无效')
      })
    })
  }

  async upload(blob: Blob): Promise<string> {
    checkMedia(blob)
    const result = await this.uploadAsset(blob)
    if (!result || typeof result.reference !== 'string' || !/^asset:[1-9]\d*$/.test(result.reference)) {
      throw new Error('上传素材引用无效')
    }
    return result.reference
  }

  private async uploadAsset(blob: Blob): Promise<{ reference: string }> {
    const mime = blob.type.split(';', 1)[0].trim()
    let grant: UploadGrant
    try {
      grant = await this.json('/assets/uploads', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mime_type: mime, byte_size: blob.size }),
      })
    }
    catch (error) {
      if (!(error instanceof CoursewareApiError && error.status === 405)) throw error
      return this.json('/assets', { method: 'POST', body: blob, headers: { 'Content-Type': mime } })
    }
    if (!grant || typeof grant.upload_id !== 'string' || !uuid.test(grant.upload_id)
      || cosPath(grant.url) !== '/uploads/pending/' + grant.upload_id
      || !grant.headers || Object.keys(grant.headers).length !== 2
      || grant.headers['Content-Type'] !== mime || grant.headers['x-cos-forbid-overwrite'] !== 'true') {
      throw new Error('素材上传授权无效')
    }

    // PUT 后结果可能不确定，不能重发或回退，也不能传递带签名的浏览器异常。
    const response = await this.withTimeout(signal => fetch(grant.url, {
      ...direct, method: 'PUT', headers: grant.headers, body: blob, signal,
    })).catch(() => {
      this.lifetime.throwIfAborted()
      throw new Error('素材上传中断，请检查网络')
    })
    if (!response.ok) throw new Error('素材上传失败')
    return this.json('/assets/uploads/' + grant.upload_id + '/complete', { method: 'POST' })
  }

  async importUrls(ids: string[]): Promise<AssetUrls | undefined> {
    const params = new URLSearchParams({ purpose: 'import' })
    for (const id of ids) params.append('ids', id)
    try {
      const grant = await this.json<{ asset_urls: AssetUrls }>('/assets/download-urls?' + params, { method: 'GET' })
      if (!grant?.asset_urls || Array.isArray(grant.asset_urls) || ids.some(id => !validDownload(grant.asset_urls[id]))) {
        throw new Error('课件素材下载授权无效')
      }
      return grant.asset_urls
    }
    catch (error) {
      if (!legacyRoute(error)) throw error
    }
  }

  async download(id: string, lifetime: AbortSignal, signedUrl?: string): Promise<Blob> {
    if (signedUrl !== undefined) {
      if (!validDownload(signedUrl)) throw new Error('课件素材下载授权无效')
      const blob = await this.withTimeout(async signal => {
        const response = await fetch(signedUrl, { ...direct, signal }).catch(() => undefined)
        if (!response) return
        if (response.status !== 200 || Number(response.headers.get('content-length')) > maxMediaBytes) {
          await response.body?.cancel().catch(() => {})
          if (response.status >= 500 && response.status < 600) return
          throw new CoursewareApiError('课件素材下载失败', response.status)
        }
        return response.blob().catch(() => undefined)
      }, lifetime)
      if (blob) {
        checkMedia(blob)
        return blob
      }
    }
    // 旧版文档无签名，或直连网络中断、服务端故障，仅尝试一次原鉴权读取。
    return this.withTimeout(async signal => (await this.request('/assets/' + id, { signal })).blob(), lifetime)
  }
}
