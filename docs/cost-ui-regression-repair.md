# Cost optimization integration and UI regression repair

The cost commit `4657519` replaced several feature-complete files from `6bfaa46` with older implementations. It removed UI and runtime contracts still used by other modules, including reasoning effort, generated UI actions, YouTube ingestion, task progress, queue pumping and resumable inline generation. The original commit failed TypeScript checks.

This repair keeps the cost modules and settings page and integrates them with the complete runtime:

- Restore grouped model selection, per-thread reasoning effort, progress phases and elapsed time, connection recovery, manual scroll-to-bottom, generated cards, composition placement and safe PWA update behavior.
- Restore YouTube search/transcripts for enabled assistants, attachment reading, current-conversation archive lookup, background jobs and request-ID retry deduplication.
- Keep deterministic local commands, compact task tools, revision-aware context frames, page diffs and telemetry. Compact schemas retain the current icon catalog, chat archive access, applicable legacy tools and agent-specific YouTube permissions.
- Keep automatic incremental summaries, recent verbatim turns, the complete stored conversation, and per-request/cumulative context budgets. Frames only reuse a retained full base; compaction or a model change rebuilds fresh reference data. Replayed frame overhead is included in budgeting and bounded.
- Cache only first-turn summaries of explicitly scoped pages when there are no tool actions, attachments, historical context or time-sensitive cues. Dependencies include implicitly prefetched pages and page children/backlinks. Provider configuration and reasoning effort are part of the key. Free-form conversations and regenerated requests use the model.
- Inline requests with an explicit request ID deduplicate only retries of that same ID. A new ID requests a new generation. Legacy inline requests without IDs can reuse an identical edit; full history, output mode, surrounding context, timezone/date and provider setup distinguish requests. Cache hashes use SHA-256, preserve code whitespace, and retained response text has a memory bound.
- Missing provider usage produces marked estimates instead of zero-cost records. Reference prices and the counterfactual baseline are estimates, not invoices or measured savings. Local shortcut/cache hits report zero model calls.
- High-level edits explain content and metadata changes together and have a composite undo record. A pending content rewrite does not first change metadata. Batch receipts list completed changes.

## Validation

- `npm run lint`: app/server and Workers type checks pass.
- `npm test`: 306 tests pass, including 6 new integration regressions covering cache identity/dependencies, warm-frame compaction/model switching, compact assistant permissions, missing usage and combined edit/undo.
- `npm run verify:invariants`: bounded enumeration passes (1,441 forests, 41,592 reparentings, 510 receipt sequences).
- `npm run smoke:workers`: real Workers/SQLite smoke passes, including UI actions, deduplication/undo/hydration, EPUB parsing, reasoning persistence, authentication, search, parser binding and mock streaming.

The cost suite simulates provider usage and workloads; it is not a paid-provider latency benchmark or a semantic quality evaluation. A test requiring a predetermined 10× improvement was replaced by checks that modeled cost decreases while novel output remains a nonzero cost. No fixed efficiency multiplier is promised.
