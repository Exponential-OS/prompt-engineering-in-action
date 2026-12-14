# OpenRouter as an optional juror lane in the jury cascade

status: design
slug: openrouter-jury-lane
ticket: XOS-521
repo: ~/aiprojects/prompt-engineering-in-action

## What

Add OpenRouter as a third, optional small-fish juror lane in `jury_panel.ts`'s cascade, alongside the existing `agy` (Google) and `codex` (OpenAI) lanes. When `OPENROUTER_API_KEY` is available, the lane dispatches a live-discovered OpenRouter model and participates in the cascade exactly like the other two. When the key is absent, the cascade runs exactly as it does today — two-lane small-fish panel, same escalation logic, same output shape.

## Why

Anand has a paid OpenRouter subscription with unused credits and asked to put it to use "in any way in this xOS." Confirmed in this session: the jury cascade is the chosen first integration point, because its entire value proposition — cross-family diversity — currently depends on keeping two separate CLI subscriptions (`agy`, `codex`) authenticated and on a model lineup each CLI currently recognizes (XOS-335: a stale hardcoded pin silently broke both lanes for weeks). OpenRouter is one API key against dozens of model families, so it adds a third, independent source of cross-family diversity without adding a second CLI-auth surface — and it degrades to a no-op exactly when it isn't configured, so nothing about the existing two lanes changes for anyone who hasn't set up OpenRouter.

## Scope

- In:
  - A new `runOpenRouter(model, prompt)` juror function, matching the existing `runGemini`/`runCodex` contract (returns `JurorResult`), calling OpenRouter's chat-completions API directly (API-key auth — there is no CLI/OAuth path for OpenRouter, unlike the other two lanes).
  - Live model discovery against OpenRouter's own models endpoint (no hardcoded model slug), cached per-process the same way `googleLane()` caches `detectCapabilities()`.
  - `runSmallPanel()` becomes a 2-or-3-member panel depending on key availability; `aggregate()`, `computeFinalVerdict()`, and `computeCrossFamily()` are reviewed for the "exactly 2 small-fish" assumptions found in Stage-1 reading (`aggregate()`'s `verdicts.length < 2` check, `computeFinalVerdict()`'s `small[0]!.verdict` indexing) and adjusted to be correct for either 2 or 3 jurors, not just not-crash.
  - Key resolution order, reusing the SPLIT pattern already established in `cyborg/governance/cyborg-env-decision-2026-04-26.md` (universal vs. instance secrets) rather than inventing a new one: `process.env.OPENROUTER_API_KEY` → the plugin's own `~/.co-dialectic/.env` (portable, per-install override) → a workspace-instance env file, path from `$CYBORG_WORKSPACE_ENV` defaulting to `~/anand-career-os/.env` **only if that path exists** (keeps the plugin portable off this one machine/workspace — no hardcoded path when the env var and the default file are both absent).
  - `cost_usd_estimate` / `PRICING` extended to cover OpenRouter's per-model pricing (read from its models endpoint response, not hardcoded) — this is a genuinely different cost model (metered API billing) from the two existing OAuth-CLI lanes, and the receipt should say so plainly rather than blend it into the existing cost estimate silently.
- Out:
  - Any change to `agy`/`codex` lanes, the tiebreaker escalation logic itself, or which lane becomes the tiebreaker.
  - Wiring OpenRouter into `/ship-feature`'s cost-routing table or any other xOS component — explicitly deferred, per the ticket.
  - A UI/visual surface — this is a CLI/library change with no browser-visible behavior (Stage 5.5 is `not_applicable`).

## Acceptance criteria

- [ ] With `OPENROUTER_API_KEY` unset (current default state for everyone except this session), the cascade's behavior is byte-identical to before this change on the documented test trigger
      verify: `bun run plugins/co-dialectic/skills/jury/scripts/jury_panel.ts --rubric hallucination --artifact "The Eiffel Tower was built in 1923 and is located in Madrid."` with the key unset → same `stage_1_small_fish` length (2), same `cross_family.distinct_families_returned` behavior as on `main` before this branch
- [ ] With `OPENROUTER_API_KEY` set (this session's actual configured key, sourced from `~/anand-career-os/.env` — no value ever read into any agent's context, only presence/length checked), the OpenRouter lane participates and returns a real `JurorResult`
      verify: same command with the key set → `stage_1_small_fish` has 3 entries, one with `family` reflecting the OpenRouter-sourced model's actual provider family (not a literal `"openrouter"` string, since the cascade's cross-family logic counts by underlying model family)
- [ ] No hardcoded OpenRouter model slug anywhere persistent in the diff
      verify: `grep -n "openrouter" plugins/co-dialectic/skills/jury/scripts/*.ts plugins/co-dialectic/skills/model-capability-detector/scripts/*.ts` shows no literal model-name string (a documented example in a comment is fine; a default/fallback value is not)
- [ ] A missing or invalid `OPENROUTER_API_KEY` reports as a `down_lane` with a clear, actionable reason — not a crash, not a silent skip that's indistinguishable from "never attempted"
      verify: set `OPENROUTER_API_KEY` to an obviously-invalid value, rerun the test trigger → cascade still returns a verdict from the remaining lanes; if `down_lanes` is checked, the OpenRouter entry's `reason` names the actual HTTP/auth failure, not a generic string
- [ ] `aggregate()` and `computeFinalVerdict()` produce a correct verdict (not just a non-crashing one) when 3 small-fish jurors disagree 2-1, and when all 3 agree at high confidence
      verify: unit tests in `jury_panel.test.ts` covering both 2-lane and 3-lane panels for: unanimous-high-confidence (no escalation), 2-1 split (escalation), and one lane down out of three (degraded-but-not-crashed)
- [ ] `lint`/`typecheck`/existing `jury_panel.test.ts` suite green
      verify: this plugin's own CI command (read from its `package.json`/CI config during Stage 4 — not yet confirmed which, since that wasn't needed for Stage 1 research)

## Unverifiable criteria

- [ ] Whether OpenRouter's cross-family contribution is worth its per-call metered cost long-term, compared to the existing flat-fee CLI lanes — needs Anand's own judgment after it's run for a while against real reviews, not a command.

## Rollback

Additive and env-gated end to end: deleting the `runOpenRouter` lane and its call site in `runSmallPanel()` reverts to the exact pre-change behavior, since nothing about the existing two lanes is modified in place (only the panel-size assumptions in `aggregate`/`computeFinalVerdict` are generalized, and generalizing "exactly 2" to "2 or more" is itself backward-compatible with the 2-lane case). No schema or data migration.

## Change manifest

```
+ added     plugins/co-dialectic/skills/jury/scripts/jury_panel.ts — runOpenRouter(), OpenRouter lane discovery/caching, workspace-env fallback loader
~ modified  plugins/co-dialectic/skills/jury/scripts/jury_panel.ts — runSmallPanel() (2→2-or-3 members), aggregate(), computeFinalVerdict(), computeCrossFamily()/PRICING (OpenRouter cost model)
~ modified  plugins/co-dialectic/skills/jury/scripts/jury_panel.test.ts — new test cases for 3-lane panels (unanimous, split, degraded)
~ modified  plugins/co-dialectic/skills/jury/SKILL.md — document the new lane, its key-resolution order, and that it's metered-cost (not flat-fee like the other two)
− removed   (none)
⚙ migrated  (none — additive only, no existing surface retired)
```

I claim this change is mechanical-only.

(Not claiming T0/T1 — this changes panel-size assumptions in verdict-aggregation logic, which is exactly the kind of reasoning Gate-A.7 exists to catch. Leaving the claim line out deliberately; this gets the T2 Fable review.)

## provenance

- Source-verified this session: `jury_panel.ts` read in full (`runSmallPanel`, `aggregate`, `computeFinalVerdict`, `computeCrossFamily`, the OAuth-CLI-only design, the env-loading via `CO_DIALECTIC_ENV` only). `cyborg/governance/cyborg-env-decision-2026-04-26.md` read in full (the SPLIT precedent this spec reuses). `OPENROUTER_API_KEY` confirmed present and non-empty in `~/anand-career-os/.env`, by string length only — value never read into any agent's context. `~/.zshrc`/`~/.zprofile` confirmed to source `~/anand-career-os/.env` into new shells and GUI-launched apps.
- Not yet verified: OpenRouter's actual API response shape (models endpoint, chat-completions endpoint, error format) — Stage 4 work, not asserted here. This plugin's actual lint/typecheck/CI command.
- Anand's own words (this session): "i have open router subscription and credits. I want to use it in any way in this xos" → confirmed jury cascade as the integration point → "i want to put key in thewhycyborg workspace .env file so that it can be used for anything - like codialectic or ship feature. these plugins should detect if open router is available, use it; otherwise, do what ever it did before." → "i moved it. reload variables if needed."
