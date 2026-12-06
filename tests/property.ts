import fc from 'fast-check';
export { fc };
export const options = { numRuns: Number(process.env.PROPERTY_RUNS) || 200, ...(process.env.PROPERTY_SEED ? { seed: Number(process.env.PROPERTY_SEED) } : {}) };
export const unicodeText = fc.array(fc.constantFrom('中', '文', 'a', ' ', 'é', '😀', '👩‍💻', 'é', '１２', '*', '`', '~'), { maxLength: 30 }).map(xs => xs.join(''));
export function chunks<T>(input: T[], sizes: number[]): T[][] {
  const output: T[][] = []; let offset = 0;
  for (const size of sizes) { output.push(input.slice(offset, offset + size)); offset += size; if (offset >= input.length) break; }
  if (offset < input.length) output.push(input.slice(offset));
  return output;
}
