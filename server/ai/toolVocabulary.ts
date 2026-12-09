/**
 * One tool vocabulary per request. Context frames, receipts and the system prompt must name only tools that the request actually
 * declares: in compact mode (production default) the model sees workspace_query / create_page / edit_page / manage_pages /
 * manage_workspace / workspace_batch / ask_user_choices / read_conversation, and the legacy names (get_page, batch_get_pages,
 * patch_blocks, trash_page ...) are not declared. Hints that point at undeclared tools make the model call tools that do not exist
 * in its schema list.
 */
export type ToolVocabulary = 'compact' | 'legacy';

/** How to read the rest of a page that was cut off after `shown` blocks. */
export function readMorePageHint(vocabulary: ToolVocabulary, shown: number, pageId?: string): string {
  return vocabulary === 'compact'
    ? `workspace_query action=get_pages ${pageId ? 'page_id=' + pageId + ' ' : ''}offset=${shown}`
    : `get_page offset=${shown}`;
}

/** How to read pages whose body was not attached. */
export function readPagesHint(vocabulary: ToolVocabulary): string {
  return vocabulary === 'compact' ? 'workspace_query action=get_pages' : 'batch_get_pages';
}

/** How to read the rest of an attachment. */
export function readMoreAttachmentHint(vocabulary: ToolVocabulary, offset?: number, attachmentId?: string): string {
  const base = vocabulary === 'compact' ? 'workspace_query action=read_attachment' : 'read_attachment';
  return base + (attachmentId ? ' attachment_id=' + attachmentId : '') + (offset !== undefined ? ' offset=' + offset : '');
}

/** How to look for pages that are not in the outline. */
export function findPagesHint(vocabulary: ToolVocabulary): string {
  return vocabulary === 'compact' ? 'workspace_query（action=search / list_pages）' : 'search_workspace / list_pages';
}
