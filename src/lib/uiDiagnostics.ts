type Geometry = ReturnType<Element['getBoundingClientRect']>;
const toBox = (box: Geometry | undefined) => box && ({ x: box.x, y: box.y, width: box.width, height: box.height });

export function installUiDiagnostics() {
  const sampled: unknown[] = [];
  const observed: unknown[] = [];
  const keep = (items: unknown[], value: unknown) => {
    items.push(value);
    if (items.length > 2400) items.shift();
  };
  for (const entryType of ['layout-shift', 'longtask', 'event']) {
    if (!PerformanceObserver.supportedEntryTypes.includes(entryType)) continue;
    const observer = new PerformanceObserver((entries) => entries.getEntries().forEach((entry) => keep(observed, entry.toJSON())));
    observer.observe({ type: entryType, buffered: true });
  }

  let last = performance.now();
  let header: Element | null = null;
  let composer: Element | null = null;
  let headerChanges = 0;
  let composerChanges = 0;
  const sample = (now: number) => {
    const active = (query: string) => Array.from(document.querySelectorAll(query)).filter((element) => !element.closest('[inert]')).at(-1) || null;
    const nextHeader = active('[data-ui-header]');
    const nextComposer = active('[data-ui-composer]');
    if (header !== nextHeader) { header = nextHeader; headerChanges += 1; }
    if (composer !== nextComposer) { composer = nextComposer; composerChanges += 1; }
    const scroller = active('.notion-scroll');
    const scrollBox = scroller?.getBoundingClientRect();
    const visibleBlock = scrollBox && document.elementFromPoint(scrollBox.left + 32, scrollBox.top + 32)?.closest('[data-id]');
    keep(sampled, {
      now, frameMs: now - last, viewportHeight: window.visualViewport?.height, offsetTop: window.visualViewport?.offsetTop,
      keyboard: document.documentElement.hasAttribute('data-keyboard-open'), header: toBox(header?.getBoundingClientRect()),
      composer: toBox(composer?.getBoundingClientRect()), scrollTop: scroller?.scrollTop,
      visibleBlock: visibleBlock?.getAttribute('data-id'), anchorTop: visibleBlock?.getBoundingClientRect().top, headerChanges, composerChanges,
    });
    last = now;
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
  Object.defineProperty(window, 'mynotionUIDiagnostics', { value: { sampled, observed } });
}
