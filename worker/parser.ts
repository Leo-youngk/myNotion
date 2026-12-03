import { attachmentMime, parseAttachment, validateAttachmentBytes } from '../server/files/parse';

/** Internal service binding only: no workers.dev URL, credentials, workspace or blob storage. */
export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/parse') return new Response('Not found', { status: 404 });
    const mime = attachmentMime('', request.headers.get('Content-Type') ?? '');
    if (!mime || mime.startsWith('image/')) return Response.json({ error: '不支持的解析类型' }, { status: 415 });
    const declared = Number(request.headers.get('Content-Length'));
    if (declared > 10 * 1024 * 1024) return Response.json({ error: '附件超过 10 MB' }, { status: 413 });
    try {
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength > 10 * 1024 * 1024) return Response.json({ error: '附件超过 10 MB' }, { status: 413 });
      validateAttachmentBytes(bytes, mime);
      return Response.json({ text: await parseAttachment(bytes, mime) });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : '附件解析失败' }, { status: 422 });
    }
  },
};
