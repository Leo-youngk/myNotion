/** The literal the server historically stored for pages created without a title. */
export const UNTITLED_PAGE_TITLE = '无标题';

/** '' and the legacy literal '无标题' both mean "no title yet" (show the placeholder instead). */
export function isUntitledTitle(title: string | null | undefined): boolean {
  const trimmed = (title ?? '').trim();
  return trimmed === '' || trimmed === UNTITLED_PAGE_TITLE;
}

/** Value for an editable title field: never pre-fills the placeholder literal. */
export function editableTitle(title: string | null | undefined): string {
  return isUntitledTitle(title) ? '' : title ?? '';
}

/** Label for lists and headers. */
export function displayTitle(title: string | null | undefined): string {
  return isUntitledTitle(title) ? UNTITLED_PAGE_TITLE : (title ?? '').trim();
}
