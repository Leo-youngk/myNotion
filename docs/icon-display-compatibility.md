# Icon identifiers stay out of display text

The affected workspace stores valid values such as `symbol:sun-horizon`. A client that still treats the icon field as plain text can print the identifier outside its icon slot. The canonical renderer already understands these IDs; older cached clients also need a compatible response.

- Current API clients advertise `X-MyNotion-Icons: symbol-v1`. Native EventSource subscriptions advertise the same format in the query string. They continue receiving canonical symbol IDs for local SVG rendering.
- Clients without that capability receive displayable legacy symbols in JSON and run-event icon metadata. This does not change storage, backup exports, note/model text, pending arguments, or assistant avatar identifiers. ETags differ by representation and responses vary by capability.
- The shared renderer recognizes catalog IDs, tolerates surrounding whitespace/case and rejects arbitrary text in an icon slot. Unknown IDs show a default SVG. Emoji/flags/ZWJ families and single-character monograms remain supported, inside bounded slots.
- Page icons, references and search already use this renderer. Callouts and custom assistant icon slots now use it as well.

Validation: 309 tests pass, including all 36 catalog mappings, malformed IDs, emoji sequences, avatar rendering, old/new HTTP negotiation, cross-format ETags and canonical storage/export preservation. App/Workers type checks, bounded invariants and the real Workers smoke suite also pass.
