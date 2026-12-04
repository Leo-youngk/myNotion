# Interface performance, 2026-12-04

This release preserves the existing markup, styles, motion constants, mobile editor mount delay, chosen AI model and thinking settings. It changes work performed behind those interactions.

- The editor reuses immutable BlockNote node conversions. Ordinary edits no longer encode a whole-document fingerprint. No-op edits, nested moves and remote composition merges retain their existing save semantics.
- Save-status notifications skip content reconstruction when the snapshot and draft are unchanged; title-only drafts reuse their block projection.
- Search input stays inside SearchView rather than rendering App on every keystroke. Existing workspace metadata supplies immediate title results, with the same Chinese normalization, order, filters and 30-result cap as server search. Body search still runs on the server. A bounded per-view result cache invalidates with workspace events.
- Foreground page loads join prefetches and reuse a response younger than 1.5 seconds. New pages use the complete creation response directly. Local-draft hydration runs in parallel with the server read.
- Conditional GETs keep a validated server snapshot separate from local drafts. A 304 transfers no page body. Cached and 304 server responses now skip rebuilding blocks, children and backlinks; dependency versions still invalidate on children/backlink edits and rollback.
- Shared reads cannot repopulate caches after logout, removal or invalidation. Overlapping workspace refreshes guarantee a trailing refresh when another mutation arrives in flight.
- Speculative imports run one at a time during idle periods and pause during typing. Animation durations and spring parameters are unchanged.
- AI latency logs include token/cache counts only; no prompt, key, note text or thinking text is logged. Provider endpoint, timeout and reasoning behavior are unchanged in this release.

## Reproducible CPU benchmark

`npm run benchmark:ui` edits one of 1,000 paragraphs containing 12,000 inline segments. It compares the previous full conversion/fingerprint preparation against the new incremental preparation, discards 30 warm-up samples and records 60 samples. On the same execution host: median 12.36 ms → 0.113 ms; p95 35.64 ms → 0.217 ms (about 109× for this specific save-preparation step).

This is not a measurement of full browser paint, iPhone hardware, animation duration, network round-trip, or Gemini inference. It does not establish an application-wide 10× speedup. The backend 1,000-page/10,000-block benchmark remains approximately 1 ms for warm search and serializes only one block per one-block edit.

## Checks

Unit coverage includes nested block moves, formatting and no-op identity, prefetch/demand deduplication, invalidation races, session clearing, retry, conditional GETs, server/draft separation, local/server search parity and trailing refreshes. The Workers runtime smoke covers authentication, SQLite writes/search, parser service binding, queued AI execution, streaming and final persistence.

For real UI measurements, append `?perfDiagnostics=1` to the app URL. Opt-in console records named `ui_latency` contain event latency breakdowns and long-task durations only, without DOM scans or content collection. Normal use does not load this module. Legacy geometry diagnostics remain development-only.
