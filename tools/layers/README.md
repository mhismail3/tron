# Layers

`scripts/tron layers` checks a package's module dependency graph against each
module's manifest `layer` and `dependsOn` (layers below).
It covers the Gateway and iOS. Mac has no checker until its builds carry a
build stamp. It reports and is never wired into a hook, landing or queue.

```bash
scripts/tron layers [gateway]       # compare with packages/gateway/layer-baseline.json
scripts/tron layers ios             # compare with packages/ios-app/layer-baseline.json
scripts/tron layers ios --update    # remove fixed entries (or write the first baseline)
scripts/tron layers --base <ref>    # bound the baseline by <ref>'s (default origin/main)
```

Exit 0: no upward, two-way or Pi-seam violation beyond the baseline. Exit 1:
problems, listed one per line. Exit 2: usage error, ownership violations, an unowned graph file (`git add` and
own it), a missing compiler or Xcode library, or stale iOS evidence. None of
these is ever reported as clean.

## Layers

Every manifest declares one layer; dependencies point downward only.

```text
L5 composition   gateway main / iOS App / Mac App     wiring
L4 surfaces      transport+RPC dispatch / iOS UI      routes to owners
L3 modules       capability owners                    declared dependencies
L2 kernel        harness primitives                   session/run/host lifecycles
L1 contracts     wire + persisted value types         values
L0 platform      durability, logging, process, timing  foundations
```

## Gateway graph

Edges come from the pinned TypeScript compiler, not a text scan:
`tsc -p packages/gateway/tsconfig.json --noEmit --explainFiles`, run with
`scripts/tron-node`. Every reason a file is in the production program counts:
static, type-only, side-effect, re-export and dynamic imports. Type errors do not
stop the graph. Only edges between two `src/` files are read; tests and
test support are outside the production program and outside this check.
Gateway dependencies must be installed (`npm ci` in `packages/gateway`).

Module owners, layers and `dependsOn` come from `tools/ownership`; nothing here
re-derives ownership.

## iOS graph

Edges come from the Xcode index store that `scripts/tron-ios-test build` writes
into this worktree's products directory, read through the pinned Xcode's
`libIndexStore.dylib` with Python's `ctypes` (no other dependency). File A → B
means A references a symbol, by USR, whose definition is in B. That covers
types, members, extension members and implicit member expressions as the
compiler resolved them.

- **Freshness fence.** The products' `build-identity.json` (owned by
  `scripts/ios-test-build-identity.py`) must equal this worktree's current
  identity (revision, source fingerprint, worktree) on a clean tree. A stale
  stamp, a dirty tree, or a missing stamp or store is refused with "run
  `scripts/tron-ios-test build`". There is no fallback to a text scan. Every
  commit changes the revision, so check after a build of the commit you
  evaluate. A build with no Swift change was incremental and took about 20 s
  (#1459).
- **Units left by earlier builds** for files no longer tracked are ignored.
- **Coverage gaps are ratcheted, not hidden.** Owned `.swift` files the
  stamped build does not index count as `unindexed <module>` entries in the
  same shrink-only baseline. Today that is 15 files: `ProfilingTests` (12),
  whose target the UI Validation build does not compile, and the
  `MacTerminalSSH` package (3), which is compiled as a module without index
  records. The UI Validation scheme builds `TronMobileE2ETests` (not in its
  test plan) so those files are indexed. Their references are **not**
  checked.

## Rules

For each pair of distinct modules A → B with at least one file edge:
- **upward** (hard): B's layer number is higher than A's. Declaring a dependency
  never legalizes it;
- **two-way** (hard): B also imports A (recorded once per pair), so a cycle fails
  even inside one layer;
- **undeclared** (reported only): B is not in A's `dependsOn`. It is counted in the
  summary and never ratcheted or failed, until modules declare their dependencies.

An edge into an L0 (platform) or L1 (contracts) module is never upward or
undeclared: every module may import them. A cycle through one is still two-way.

**Pi seam** (Gateway, decision D2 of [kernel](../../packages/gateway/docs/kernel.md#rules-that-span-the-kernel)):
a production file not owned by `gateway/pi` (`src/kernel/pi/`) must neither import a
`@earendil-works/*` file (any import kind the compiler reports, type-only included) nor
name `@earendil-works` in its text (a runtime resolution such as `import.meta.resolve`).
It has no baseline: every finding fails. Tests and test support are outside the program.

**Test boundary** (`scripts/tron layers tests`, report only, #2316 T2.9): the same compiler graph
over every Gateway `*.test.ts`, `test-support/` and `test-fixtures/` file. Per module it prints how
many of its test files reach another module's files, the shared `gateway/test-support`, and
`test-support/gateway-registry` directly (tests that boot it through another helper are not
counted). It never fails on findings: it becomes an enforced ratchet in T2.9, or is deleted.

The ratchet is the module pair, not its file edges: splitting a file or adding
code inside an already-violating pair never fails. Edge counts are reported
(per new violation and in the summary) only. An `unindexed` rule counts files.

## Baseline

`packages/<package>/layer-baseline.json` lists today's upward and two-way pair
rules (`violations`) and, for iOS, each module's unindexed file count
(`unindexed`). An `undeclared` entry left in a base revision's baseline bounds
nothing.
It only shrinks:
- a pair rule missing from the baseline, or an unindexed count above it, fails;
- a rule fixed or a count reduced fails until `--update` tightens the baseline;
- `--update` refuses to add or raise anything, and writes a full baseline only
  when none exists;
- a baseline entry above the base revision's baseline fails, so a hand-edited or
  committed increase is caught. The base must exist (exit 2 otherwise), and a
  deleted baseline cannot be rebuilt by `--update` while the base has one.

The committed Gateway and iOS `layer-baseline.json` files are the authority for
permitted pairs and unindexed files. The checker reports the observed graph;
allowances shrink with each slice that removes one, rather than being copied here.

## Verify

`scripts/tron test tooling tools/layers/tests/test-layers.py` builds fixture
TypeScript projects with the real `tsconfig.json` and installed compiler, and
fixture Swift packages indexed by `swiftc -index-store-path` and stamped by the
real identity script. It covers:
- declared, type-only and dynamic TypeScript edges;
- the Pi seam: type-only and value imports and a resolution string outside it fail,
  its own re-exports pass;
- the test-boundary report: own-module, cross-module (type-only included), test-support and
  registry reach, exit 0, and no temporary config left behind;
- upward, re-export, two-way and same-layer cycle mutations, which fail; undeclared
  downward pairs and imports into L0/L1, which pass; and a move-only split inside a
  baselined pair, which passes;
- units of renamed files, and a new unindexed file;
- stale, dirty and missing-store refusals;
- baseline shrink-only rules and error exits. Output is kept in
`test-results/layers-cli/`.
