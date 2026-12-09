// Loaded on demand by Markdown.tsx: KaTeX (JS + CSS + fonts) and remark-math are ~85 KB gzip that plain replies never need.
import rehypeKatex from 'rehype-katex';
import remarkMath from 'remark-math';
import 'katex/dist/katex.min.css';

export { remarkMath };
export const rehypeMath = [[rehypeKatex, { strict: false, throwOnError: false }] as const];
