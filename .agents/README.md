# Tron agent guidance

[AGENTS.md](../AGENTS.md) owns shared rules and safety boundaries. Skills add task-specific
procedures; they grant no permission to mutate code, data, devices or a running service.
`scripts/check-agent-policy.sh` checks that this catalog matches `.agents/skills/` and that each
skill's metadata is valid.

## Skill catalog

| Skill | Use |
|---|---|
| [tron-home-audit](skills/tron-home-audit/SKILL.md) | Repeatable Home behavior, memory-quality and prompt-cache reports with comparable cohorts and deployment evidence |
| [tron-code-health](skills/tron-code-health/SKILL.md) | Ownership and architecture review, honest exhaustive coverage, deletion-first simplification, and root-cause hardening |
| [tron-performance](skills/tron-performance/SKILL.md) | Profiling a demonstrated bottleneck or comparing alternatives under a frozen experiment |
| [tron-ios](skills/tron-ios/SKILL.md) | Required routing for iOS build, test, simulator, device, signing, archive, and artifact work |
| [tron-workspace-housekeeping](skills/tron-workspace-housekeeping/SKILL.md) | Evidence-based post-merge cleanup of branches, inactive worktrees, and stale Git metadata; protect active agents and unmerged work |
| [tron-tool-views](skills/tron-tool-views/SKILL.md) | Change a tool or inbound-event sheet through its Gateway template or a `state/tool-views` override, with validation feedback |
| [tron-work](skills/tron-work/SKILL.md) | Ordinary Git/gh issue research, isolated work and landing; guarded publication and exact-head preservation |

Capability-use skills (`jev`, `raindrop`, `x`) are global, not project skills. Reusable webpage
source follows [tools/web](../tools/web/README.md). Attribution for adapted guidance:
[NOTICE.md](skills/NOTICE.md).
