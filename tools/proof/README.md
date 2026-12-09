# Proof toolchain

`scripts/tron proof` owns the pinned Dafny toolchain and the check that proof blocks
([packages/core](../../packages/core/README.md)) pass with it.

```bash
scripts/tron proof bootstrap   # install the pin if absent, then re-verify it; prints versions and the entry point
scripts/tron proof doctor      # re-verify only; never downloads or writes
scripts/tron proof check [<block>...] [--json] [--root <dir>] [--cache <file>]
scripts/tron proof mutate <block> [--root <dir>] [--jobs 1..4] [--out <digest.json>] [--report <full.json>] [--laws <file>]
                          [--config <mutate.json>] [--only <id>] [--list] [--equiv <id>] [--recheck <report.json> [--sample N]]
scripts/tron proof packet <block> [--root <dir>] [--write] [--no-verify] [--recheck]
scripts/tron proof packet --batch <out.md> [--root <dir>] <block>...
scripts/tron proof packet --fresh [--root <dir>]
scripts/tron proof facade <block> [--check]
scripts/tron proof wire --generate <in.dfy> <out-dir>
scripts/tron proof wire --protocol [--check]
```

`bootstrap`/`doctor`: exit 0 when the install matches `dafny.pin`; 1 when missing or mismatched, with the
fix; 64 on usage.

## Pin

`dafny.pin` holds the exact versions and sha256 digests: the official `dafny-4.11.0-arm64-macos-13.zip`
release archive, its 290-file extracted tree, the bundled .NET 8.0.19 runtime files, the bundled Z3 4.12.1
(the default solver) and Z3 4.14.1 (the alternate for solver-portability checks), and the key Dafny
assemblies. The archive is self-contained, so nothing else is installed: no sudo, Homebrew or global tool.

## Install

The install is one per-user cache shared by every worktree, outside `~/.tron`:
`${XDG_CACHE_HOME:-$HOME/Library/Caches}/tron-proof/` holds `dafny-<version>/` (the verified tree),
`cache/` (the archive), `bin/dafny` (the only entry point callers use) and `bin/z3` (the pinned solver).
Every `bootstrap` and `doctor` run re-verifies the tree digest, file count, component digests, the
generated `bin/dafny` wrapper and the reported versions, so a shared cache cannot drift and a tampered
tree is refused. `bootstrap` serialises installers on `.install.lock` and extracts through a staging
directory. `bin/dafny` turns telemetry off and passes `--cores ${DAFNY_CORES:-1}` to verifying commands
unless the caller sets `--cores` (the Mac is shared).

Bump: edit every line of `dafny.pin` from the new release's published digests, run the test below, and
re-check every block on the new pin in the same change; a solver bump is a full re-check.

## Check

`lawcheck/lawcheck.mjs` (`proof check`) checks the named blocks of `<root>/blocks` (default
`packages/core`) and every block below them, deps first, one `dafny verify --cores 1
--verify-included-files` per block on the pinned wrapper after `doctor` passes. A block's key is the
sha256 of the pin, the checker source and flags, the block's own files and the interface files of its
transitive deps; a passing key is cached in `<git dir>/proof/lawcheck-cache.json` (per worktree), so a
cached block is not re-run. It refuses unknown deps, cycles, and any `include` (comments are blanked
first) from an impl file outside the block's own files and its deps' interfaces, or from an interface
file outside the interface files of the block and its deps. Exit 0: every block passed; 1: a block failed (its verifier output is
printed and blocks above it do not run); 2: usage, block graph or toolchain error.

## Mutation

`mutate/mutate.mjs` (`proof mutate`) checks that a block's laws reject every first-order change to its
compiled functions. Config: `blocks/<block>/mutate.json`, every path relative to the core root:
`{block, tier: "high-stakes"|"leaf", impl, symbols, excludeSymbols?, verify, laws: {"<id> <name>": ["Module.Lemma"]},
helpers?, kinds?, translate, accepted?, report, resourceLimit?}`. Each mutant runs in its own copy
of the core root (so relative includes hold) with the pinned wrapper after `doctor` passes.

1. **Baseline.** The unmutated block must verify and show a Passed row for every law; else exit 2.
2. **Mutants** of the `symbols` bodies only (ghost code and proofs are never mutated): `relational`, `boundary`,
   `arith`, `drop-operand`, `off-by-one`, `constant`, `branch`, `constructor`, `swap-args`, `logic`. Identical
   sources are deduplicated; ids are stable (`<function>/<op>/<from>-><to>#<n>`). A compiled method is
   never mutated (its loops carry proof annotations the tool cannot tell from code): it goes in `excludeSymbols`,
   and its contract must fix what it returns.
3. **Verdicts.** `killed`: a lemma listed in `laws` failed, or a compiled function's own well-formedness check did.
   Never a kill: `unknown-timeout` (timed out, out of resource or inconclusive; retried once alone), `unmapped`
   (only a lemma not in `laws` failed, so it cannot mask a vacuous law), `verifier-error`, `survived`. `stillborn` (resolution/type error) is excluded from the score.
4. **Gate.** PASS only for a full run (no `--only`) with valid > 0, stillborn ≤ 40% and zero survived and
   unknown. An `accepted` entry exempts a mutant only if it holds: `equivalent` makes the tool prove
   `F == F_mutant` on F's whole domain (its preconditions: the impl's, else those it inherits from the laws'
   signature, which Dafny enforces at every call; optional `hint` proof body); `out-of-contract` only for `tier: "leaf"`. A stale accepted id exits 2, and every compiled
   function must be in `symbols` or `excludeSymbols` with a reason.
5. **Binding.** The report's `inputsHash` is the block hash (`packet/hash.mjs`: the whole mutate.json plus the
   block's laws, impl, verify and `lawContext` files); `--laws` (replaces the block's first laws file in the
   copies) and `--config` runs are marked `override:` and never match. `toolHash` covers the parsed JavaScript
   programs of mutate.mjs and hash.mjs, excluding source positions and comments. The Gateway's lockfile-pinned
   `rolldown/utils` parser supplies the AST; prepare its development dependencies with
   `scripts/tron-node exec npm --prefix packages/gateway ci`. Invalid checker syntax refuses hashing.
   Comment-only tool edits preserve mutation freshness; code edits still stale every report.
6. **Report.** `--out` writes the committed digest: the summary, per-law kills, `statuses` (sha256 over every
   mutant's id, status and acceptance) and the mutants not killed by a law (`notKilled`, each with its change and
   acceptance). The full per-mutant report goes only where `--report <file>` names, never into source.
7. **Recheck.** `--recheck <digest>` never trusts a digest: it regenerates every mutant, re-resolves each to find
   the stillborn ones, rebuilds every label (listed ones as listed, the rest killed), recomputes counts, verdict and
   `statuses`, rejects acceptances not in mutate.json, re-runs every listed one and N killed ones chosen with a
   fresh random seed.
8. **Solver cap.** `--jobs` 1..4 (default 2), each Dafny with `--cores 1`; every child runs in its own process
   group and is killed with its solvers on exit or signal.

Exit 0: PASS; 1: FAIL; 2: config, baseline or toolchain error. Limits: mutants are first-order; the tokenizer
covers the Dafny subset blocks use (no attributes inside bodies, no nested comments in mutated bodies); Dafny
reports a solver "unknown" on a goal as an ordinary failure, so such a failure of a mapped law counts as a kill;
a forged `killed` label in a report is caught only if sampled.

## Packet

`packet/packet.mjs` (`proof packet`) renders a block's law review packet, `blocks/<block>/LAWS.md` with `--write`,
from the sources, so it cannot drift from what is proven. Per law: its plain-English comment and Dafny statement
from the block's laws file (a lemma, or a compiled method whose contract is the law), supporting lemmas, mutation kills and the reviewer's verdict. Per block: the
implementation under test, the definitions the laws use, `// Assumption A<n>:` world-model assumptions, the
law-kind table and five gates, each bound to the block hash:

- **Proof:** `doctor`, then `dafny verify --verify-included-files` on each `verify` file.
- **Independent review:** `REVIEW.json` at the current hash and tier, every law ACCEPT, every accepted mutant
  AGREE, reviewer agent and model different from the writer's, and the reviewer's Pi transcript naming the
  hash and exactly that model. `reviewer.session` is the transcript's path below its project directory of
  `~/.tron/agent/sessions` (read, never written), so a committed review holds no machine path; it must match
  exactly one transcript.
- **Mutation:** the `report` digest for the current hash and checker, PASS, with its `statuses` prefix (with `--recheck`, re-run with 12 samples).
- **Cut over:** names the shell that runs the block (`block.json` `shell`); every core block has one.

A gate for another hash shows STALE. Exit 1 lists packet problems: a missing English comment, a law lemma not
found, a lemma neither a law nor a declared helper, a law-marked lemma not listed, an escape hatch, an
unaccounted law kind (high-stakes) or a report acceptance not in mutate.json. `--fresh`, a gate step, needs no Dafny: it exits 1 naming each block whose mutation report (passing, current checker), `REVIEW.json` or `LAWS.md` is not for its current block hash, or whose `LAWS.md` cut-over row does not name its `block.json` `shell` (the shell is not in the block hash, so moving it needs only a packet rewrite, not a new mutation run or review), or whose `block.json` names an `impl` other than `mutate.json`'s or any `deps` (neither is in the block hash).

## Façade and wire

[dafny2wire/README.md](dafny2wire/README.md) owns `proof facade` (a block's compiled core and typed façade, in
its shell) and `proof wire` (the protocol's generated TypeScript and Swift codecs).

## Verify

Each test file under `tools/proof/tests/` is its own contract:
`scripts/tron test tooling tools/proof/tests/test-proof.py` (install and pin), and
`lawcheck.test.mjs`, `gates.test.mjs` (about 2 minutes), `wire.test.mjs` and `facade.test.mjs` through
`scripts/tron-node exec node --test <file>`, on fixtures under `tests/fixtures/` except the protocol test of
`wire.test.mjs`, which reads the real `packages/core/wire/Protocol.dfy`.
`scripts/tron test tooling tools/proof/tests/test-core.py` is the gate test of the real blocks and protocol:
`proof check`, a fresh packet equal to each committed `LAWS.md` with proof PASS, current mutation PASS and
every law ACCEPT, fresh façades, every `method-mutants.json` change failing verification, and the `^protocol`
test of `wire.test.mjs` (generated protocol types; TypeScript and Swift codecs agree). An edit that skips any
of these fails it.
