interface TreePage {
  id: string;
  parentId?: string | null;
}

export type ChildrenByParent<P extends TreePage> = Map<string | null, P[]>;

/** Groups pages by parent id (null = root), keeping the incoming order. */
export function buildChildrenByParent<P extends TreePage>(pages: readonly P[]): ChildrenByParent<P> {
  const next: ChildrenByParent<P> = new Map();
  for (const page of pages) {
    const key = page.parentId ?? null;
    const list = next.get(key);
    if (list) list.push(page);
    else next.set(key, [page]);
  }
  return next;
}

/** Every page below `rootId` (not including it). Iterative, safe against corrupted parent loops. */
export function collectDescendantIds<P extends TreePage>(childrenByParent: ChildrenByParent<P>, rootId: string): Set<string> {
  const found = new Set<string>();
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop()!;
    for (const child of childrenByParent.get(id) ?? []) {
      if (found.has(child.id) || child.id === rootId) continue;
      found.add(child.id);
      stack.push(child.id);
    }
  }
  return found;
}

/**
 * Pages a page can be moved under: everything except itself and its descendants.
 * One pass over the tree instead of one parent-chain walk (and one Map build) per candidate.
 */
export function listMoveTargets<P extends TreePage>(pages: readonly P[], movingId: string, childrenByParent?: ChildrenByParent<P>): P[] {
  const excluded = collectDescendantIds(childrenByParent ?? buildChildrenByParent(pages), movingId);
  excluded.add(movingId);
  return pages.filter((page) => !excluded.has(page.id));
}
