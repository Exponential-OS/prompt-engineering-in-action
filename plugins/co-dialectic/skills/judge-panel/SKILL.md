---
name: judge-panel
description: >
  DEPRECATED ALIAS for the `jury` skill. Forwards to it unchanged. Use `jury`.
  Kept for one minor so that anything still typing "judge-panel" keeps working
  and is told the new name rather than silently failing to resolve.
---

# judge-panel — deprecated alias for `jury`

**This skill was renamed to `jury` in co-dialectic 5.0.0.** Nothing was removed;
only the name changed. Behavior, flags, rubrics, personas and JSON output are
identical, because this alias forwards to the same harness.

## What to do

Say **`jury`** instead. Everything else is the same:

```
bun run "${CLAUDE_PLUGIN_ROOT}/skills/jury/scripts/jury_panel.ts" \
  --rubric <slug> --artifact-file <path> [--persona "<name>"]
```

When this alias is what resolved, print one line before proceeding, then
continue with the `jury` skill exactly as written:

> `judge-panel` is now **`jury`** — forwarding. Use `jury` next time.

Then load `../jury/SKILL.md` and follow it. Do not re-implement anything here:
a shim that reimplements its target is a second source of truth that will drift
from it, which is the fork this release spent its time deleting.

## Why the rename

Two reasons, both Anand's:

1. **It is the word he uses.** "Jury beats judge" is his own thesis — the whole
   point is that a panel of cheap diverse models outperforms one expensive
   judge. The skill was named after the thing the thesis argues against.
2. **It is shorter to type**, and this skill is invoked constantly.

The split between `judge-panel` and `jury` existed because requiring several
model families complicated install. `model-capability-detector` removes that
reason: it finds what is actually reachable and the panel adapts — two or more
families run the full cascade, one runs degraded with the down lane named, zero
fails with a named error. There is no longer anything for two skills to differ
about, so there is one.

## Removal

This alias goes away one minor after 5.0.0. It exists so the rename costs a
printed line instead of a resolution failure; a rename without forwarding is how
a CLI loses trust.
