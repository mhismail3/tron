# Chat performance bounds

The safety bounds chat opening, text preparation and media keep, and how to measure them. Numbers
are diagnostic, never a release budget or gate. Physical-device evidence is authoritative for
frame hitches. Never add device identifiers, profile data or fixture content to this document or
to signposts.

## Method

`scripts/tron-profile ios` runs the `ProfilingTests` scenarios in `DevicePerformance`, the
optimized hosted-test configuration (Swift `-O`, whole module, optimized Clang, with
`ENABLE_TESTABILITY` and `HOSTED_TEST`; provisioned identity; no archive), and compares runs
([development](development.md#ios-scenario-profiler)). Release-like normal-use profiling uses the
`Tron Device` / `LocalDevice` Profile action; `Release` is the `Tron Release` scheme's.

## Bounds

Safety bounds, not measured release targets.

- **Text preparation cache:** 4 MiB shared by Markdown sources and presentation, 512 Markdown
  revisions (the Gateway page ceiling), 4,096 thinking segments; each source ≤ 320,000 bytes
  (the projected-content wire ceiling, so at most 13 maximum sources); preparation concurrency
  two with newest-only admission per identity; one projection eagerly prepares at most 32
  Markdown and 128 thinking values from its newest 512 entries; older uncached pages use the
  cold path. A revised Markdown source keeps its previous document's blocks that end before a
  complete terminating line of the unchanged prefix and parses only the rest. A trailing
  paragraph that only grows on its last line keeps its inline Markdown up to the last space that
  no open delimiter, link or attribute spans and parses only the text after it. A streaming
  paragraph re-tokenizes only from its last word when the text and attributes before it are
  unchanged. All three produce exactly the from-scratch result.
- **Media:** 192-pixel thumbnails (64-point chip at 3×), 4 MiB decoded (28 full squares) and 64
  items; one fetch/decode per identity; 25 MiB encoded admission; full previews downsampled by
  ImageIO to ≤ 4,096 px and 64 MiB of rows, never inserted in the thumbnail LRU, one at a time
  with priority on the single shared decode slot; blob fetches share two slots (≤ 2 × 25 MiB
  compressed in flight) and a thumbnail or image preview holds its slot until its decode ends, so
  a slow response holds one slot while the other proceeds; ≤ 32 thumbnail flights; memory
  pressure cancels. Inline
  display cards keep one flight per artifact (≤ 4) and retain ≤ 8 prepared documents or 4 MiB
  (values over 1 MiB are not retained).

## Multi-surface workload

A manual release-validation contract: one and five concurrent active sessions with dashboard →
chat → sheet → nested sheet while streams and summaries continue; record hitches, MainActor
latency, CPU/GPU, active animations, suppressed covered-surface work and uncover-to-reconciled
latency. Gates: zero covered-surface animation clocks and transcript/dashboard installations, one
bounded catch-up before live updates resume, no authority event loss, settled screenshots,
accessibility and scroll anchors equivalent to the active baseline. Coordinator and projection
tests prove admission invariants only, never device evidence.
