import type { ProviderProtocol } from '../../src/types/workspace';
// The observed Neon minimal response arrived at 33.1 s, after the old 30 s cutoff.
// This is a first-response budget, shared by headers and the first complete SSE event.
export const GEMINI_FIRST_RESPONSE_MS = 125_000;
export function headerWaitMs(protocol: ProviderProtocol, generation: boolean) {
  return protocol === 'gemini' && generation ? GEMINI_FIRST_RESPONSE_MS : 30_000;
}
export function remainingFirstEventMs(startedAt: number, now = Date.now()) {
  return Math.max(1, GEMINI_FIRST_RESPONSE_MS - (now - startedAt));
}
