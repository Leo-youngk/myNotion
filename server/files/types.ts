export const typeByExtension: Record<string, string> = {
  pdf: 'application/pdf', epub: 'application/epub+zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  html: 'text/html', htm: 'text/html', txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', json: 'application/json',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', heif: 'image/heic',
};
const types = new Set(Object.values(typeByExtension));

export function attachmentMime(fileName: string, declared: string): string | undefined {
  const baseName = fileName.split(/[\\/]/).pop() || '';
  const dot = baseName.lastIndexOf('.');
  const extension = dot > 0 ? baseName.slice(dot + 1).toLowerCase() : '';
  const byName = extension && typeByExtension[extension];
  if (byName) return byName;
  const cleanDeclared = typeof declared === 'string' ? declared.split(';')[0].trim().toLowerCase() : '';
  return types.has(cleanDeclared) ? cleanDeclared : undefined;
}

export function validateAttachmentBytes(data: Uint8Array, mimeType: string) {
  if (mimeType === 'application/pdf' && !Buffer.from(data.subarray(0, 1024)).includes('%PDF-')) throw new Error('文件内容与 PDF 类型不符');
  if ((mimeType === typeByExtension.epub || mimeType === typeByExtension.docx) && !(data[0] === 0x50 && data[1] === 0x4b)) throw new Error('文件内容与压缩文档格式不符');
  if (mimeType === 'image/png' && !Buffer.from(data.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('文件内容与 PNG 类型不符');
  if (mimeType === 'image/jpeg' && (data[0] !== 0xff || data[1] !== 0xd8)) throw new Error('文件内容与 JPEG 类型不符');
  if (mimeType === 'image/gif' && !Buffer.from(data.subarray(0, 6)).toString('ascii').startsWith('GIF8')) throw new Error('文件内容与 GIF 类型不符');
  if (mimeType === 'image/webp' && (Buffer.from(data.subarray(0, 4)).toString('ascii') !== 'RIFF' || Buffer.from(data.subarray(8, 12)).toString('ascii') !== 'WEBP')) throw new Error('文件内容与 WebP 类型不符');
}


export function hasReadableAttachmentText(text: unknown): text is string {
  return typeof text === 'string' && /[^\s\u200B-\u200D\uFEFF]/u.test(text);
}

export function requireReadableAttachmentText(text: unknown, mimeType: string): string {
  if (!hasReadableAttachmentText(text)) {
    throw new Error(mimeType === typeByExtension.epub
      ? 'EPUB 没有可提取的文字正文，纯图片书籍需要 OCR；请换用带文字的版本'
      : '文件没有可提取的文字正文，请检查文件内容或换用带文字的版本');
  }
  return text;
}
