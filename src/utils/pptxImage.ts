// pptxtojson 对 WebP 会输出缺少 MIME 的 data URL。只读取文件头，不转码图片。
const untyped = 'data:;base64,'
export function pptxImageSource(source: string): string {
  if (!source?.startsWith(untyped)) return source
  try {
    const header = atob(source.slice(untyped.length, untyped.length + 24))
    if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP'
      && ['VP8 ', 'VP8L', 'VP8X'].includes(header.slice(12, 16))) {
      return 'data:image/webp;base64,' + source.slice(untyped.length)
    }
  }
  catch { /* 未识别的内容交给保存前检查，保留原图供用户替换。 */ }
  return source
}
