// Loaded on demand by Markdown.tsx: highlight.js with lowlight's 37 "common" grammars is ~54 KB gzip.
import rehypeHighlight from 'rehype-highlight';

// react-markdown re-attaches its plugins on every render, and rehype-highlight builds its lowlight instance
// (registering every grammar) inside the attacher. Build the transformer once and hand it out every time.
// `detect: false` avoids O(35 grammars) spikes and language flicker on unlabeled blocks.
const transformer = (rehypeHighlight as unknown as (options: { detect: boolean; ignoreMissing: boolean }) => unknown)({ detect: false, ignoreMissing: true });

export const rehypeCode = [() => transformer];
