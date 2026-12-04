# Continuous mobile interactions

The interface keeps its existing white surfaces, typography, editor, glass controls, model grouping and AI protocols.

- Cached small documents initialize immediately. Cold or larger documents paint a lightweight structured preview before scheduling the editor during idle time (120 ms timeout), rather than imposing 190 ms on every page. A single large paragraph/table is treated as a large document too.
- The last five compatible page presentations retain an inert copy of the actual rendered editor DOM, a visible block anchor and an editor selection bookmark. Copies are memory only, match the exact block array, and clear on logout with a generation guard against late unmounts. Large documents bypass the DOM cache. Returning to a deep page restores the anchor during layout, before a top-of-page frame paints. Restoring a bookmark does not focus the editor or open the keyboard.
- The same AI textarea moves from the blank stage to the bottom with a 220 ms translation. Text and caret are never scaled. An active input stays focused after a successful send. A keyboard change cancels a stale placement animation rather than starting a second animation.
- Modal opening geometry remains fixed during its zoom, so a keyboard resize cannot change the zoom origin halfway through the transition. Text fades in later in the opening zoom. Imperative navigation animations now honor reduced motion as well as component animations.
- Action sheets enter together in 180 ms without per-row staggering or text scaling. Pickers do not automatically focus search; rename explicitly focuses its input. Focus is contained, only the top nested sheet handles Escape, and background siblings become inert. At the top of the sheet, downward content drags may dismiss; nested scrolling and text editing retain their own gestures. Cancelled touches snap back, and a drag suppresses the click under the releasing finger.
- Top capsules follow the pager directly while dragging. Their labels keep a constant scale. Glass feedback uses smaller, more damped springs; cancelled scrolling gestures do not inject a tap rebound. Changing the reduced-motion preference clears in-flight gel transforms.
- Older chat history restoration uses a visible message anchor where available. Incoming text never automatically scrolls a reader away from history; a small “新回复” button offers an explicit jump. Streaming paragraphs use a short opacity reveal. Model checks reserve their width, and long toast text can wrap within the screen.

## Validation

- `npm run lint`
- `npm test` includes DOM interaction regressions for focus trapping, nested dialogs, scroll/drag precedence, interrupted touches, click suppression, composer element/focus continuity, cache session isolation and reading-anchor restoration.
- Gel springs are sampled at 60 Hz and 120 Hz to check their bounded scale and settle, not to claim browser frame rates.
- `npm run smoke:workers` checks the shared Worker runtime with authentication, SQLite persistence, the parser binding and mock AI streaming; it does not use a paid model.
- `npm run build`

The DOM tests use Happy DOM and controlled geometry. They do not measure Safari frame pacing or reproduce the iPhone software keyboard. Actual iPhone PWA timing and touch feel still require device validation. No application-wide speedup is claimed.
