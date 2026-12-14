# Free OpenRouter models as the jury cascade's default — agy/codex demoted to fallback

status: design (REVISED — scope expanded per Anand, see provenance)
slug: openrouter-jury-lane
ticket: XOS-521
repo: ~/aiprojects/prompt-engineering-in-action

## What

When `OPENROUTER_API_KEY` is available (it now is, for Anand), the jury cascade's small-fish panel defaults to **two free (`:free`) OpenRouter models from two different underlying provider families** — not an added third lane alongside `agy`/`codex`, but the new default judging path. `agy` and `codex` stop being called for routine judging in the common case, freeing their subscription quota for what they're actually good at (agy: browser/vision/media; codex: code implementation). They remain in the code as the fallback path: if `OPENROUTER_API_KEY` is absent, or OpenRouter's lanes are unreachable at runtime, the cascade runs exactly as it does today.

## Why

Anand's own words, this session, after I confirmed OpenRouter has a real free-models tier (sourced live, not from memory — see provenance): *"yes, this should give us free jury and we can start to reduce reliance on paid agy or codex for just judging and we can use that subscription for other good capabilities that they provide."*

This is a sharper, bigger version of the original ask. The original v1 draft treated OpenRouter as an additive third lane — safe, but it left `agy`/`codex` doing the same judging work they always did, plus a third opinion. That misses the actual point: OpenRouter's free tier spans multiple genuinely distinct labs (NVIDIA Nemotron, China Telecom's TeleAI/Xing, Thinking Machines Lab's Inkling, Recursive's Flint, among others per the live collection), which is enough distinct-family diversity to BE the small-fish panel at zero marginal cost — not just supplement it. Every judging call that used to spend `agy`/`codex` CLI quota now costs nothing, and that quota goes back to the things only `agy` and `codex` can actually do (browser-driving, vision review, code generation) instead of being spent on verdicts a free model can produce just as well.

## Scope

- In:
  - A free-model discovery function against OpenRouter's models endpoint, filtering for `:free`-suffixed (or otherwise zero-cost) entries, grouped by underlying provider/family (not OpenRouter's own routing label) so two picks are **structurally** guaranteed cross-family — not just incidentally, since that's the entire point of the cascade.
  - `runOpenRouter(model, prompt)` juror function, same `JurorResult` contract as `runGemini`/`runCodex`. API-key auth (no CLI/OAuth path exists for OpenRouter).
  - `runSmallPanel()`: when OpenRouter's two free picks are both reachable, they ARE the small-fish panel. `agy`/`codex` are not invoked. When OpenRouter is unconfigured or either pick is unreachable, fall back to today's `runGoogleJudge`+`runCodex` panel — same resilience property Anand asked for ("detect if available, use it; otherwise do what ever it did before"), now scoped at the panel level rather than lane-by-lane.
  - Tiebreaker: defaults to the single most-capable FREE OpenRouter model found during discovery (keeps the default path at $0 end to end). The existing `--tiebreaker`/env override still works unchanged, so Anand can explicitly spend OpenRouter credits (or route to `agy`/`codex`) on a specific hard case without that being the default.
  - Cost receipt: `cost_usd_estimate` reports actual $0 for the free-model default path, visibly — not silently blended with the old `PRICING` table, so the receipt is honest about when real money (credits or `agy`/`codex` subscription time) is or isn't being spent.
  - Key resolution order unchanged from v1: `process.env` → `~/.co-dialectic/.env` → `$CYBORG_WORKSPACE_ENV` (default `~/anand-career-os/.env`, only if present) — this part of v1 didn't change.
- Out:
  - Removing `agy`/`codex` code paths entirely — they stay, as the fallback and as explicit-override options. This is a default-routing change, not a deletion.
  - Wiring this into `/ship-feature`'s cost-routing table or anything outside the jury cascade — still deferred, per the original ticket.
  - A UI/visual surface (Stage 5.5 `not_applicable`).

## Acceptance criteria

- [ ] With `OPENROUTER_API_KEY` unset, behavior is byte-identical to pre-change `main`
      verify: `bun run plugins/co-dialectic/skills/jury/scripts/jury_panel.ts --rubric hallucination --artifact "The Eiffel Tower was built in 1923 and is located in Madrid."` with the key unset → same 2-lane `agy`+`codex` panel as today
- [ ] With `OPENROUTER_API_KEY` set and both free picks reachable, `agy`/`codex` are NOT invoked for the small-fish panel
      verify: same command with the key set, instrumented (a temporary log line or a test spy on `runGemini`/`runCodex` during Stage 4/5) → zero calls to either during a successful OpenRouter-panel run
- [ ] The two free-model picks are from two distinct underlying provider families, not two variants of the same lab's models
      verify: unit test asserting the discovery/grouping function never returns two picks sharing a family group, across the current live free-models response AND a fixture with only one family available (must then correctly report degraded/fallback rather than silently picking two from one family)
- [ ] `cross_family.distinct_families_returned` reflects the OpenRouter picks' real underlying families (e.g. "nvidia", "thinking-machines"), not a literal `"openrouter"` string for both
      verify: inspect the JSON output's `stage_1_small_fish[*].family` and `cross_family` on a real run
- [ ] OpenRouter unreachable (network error, invalid key, or free tier exhausted) falls back to the `agy`+`codex` panel automatically, not a crash and not a silent zero-lane result
      verify: set `OPENROUTER_API_KEY` to an invalid value, rerun → result shows the `agy`+`codex` panel ran, with a `down_lane`/flag noting why OpenRouter was skipped
- [ ] Tiebreaker escalation on the OpenRouter default path uses a free model and reports `$0`, unless explicitly overridden
      verify: force a disagreement case (fixture/mock), confirm `cost_usd_estimate` is `0` for the OpenRouter-default run, and confirm `--tiebreaker <explicit-model>` still overrides correctly
- [ ] `aggregate()`/`computeFinalVerdict()` correctness for 2-lane panels sourced from EITHER provider pair (OpenRouter-default or agy/codex-fallback) — the aggregation logic itself shouldn't care which pair produced the verdicts
      verify: `jury_panel.test.ts` cases covering both panel sources through the same aggregation functions
- [ ] lint/typecheck/existing test suite green
      verify: this plugin's own CI command (confirm exact command during Stage 4 — not yet read)

## Unverifiable criteria

- [ ] Whether a free-tier model's judging quality is good enough to trust as the DEFAULT rather than merely a supplement — needs Anand's own read of real verdicts over time, not a command. (This is the real risk this revision takes on that v1 didn't: v1 only ADDED a lane, this REPLACES the default judges for most calls.)

## Rollback

Env-gated at the panel level: unset `OPENROUTER_API_KEY` and the cascade is back to exactly today's `agy`+`codex` behavior, no code revert needed for that. A true revert (removing the OpenRouter-default routing logic itself) is additive-to-subtractive the same way v1 was — no schema/data migration either way.

## Change manifest

```
+ added     plugins/co-dialectic/skills/jury/scripts/jury_panel.ts — free-model discovery+grouping-by-family, runOpenRouter(), OpenRouter-default small-fish panel + fallback-to-agy/codex logic, workspace-env fallback loader
~ modified  plugins/co-dialectic/skills/jury/scripts/jury_panel.ts — runSmallPanel() (now source-selecting, not hardcoded to agy+codex), runTiebreaker() (free-OpenRouter default), cost receipt ($0 path reporting)
~ modified  plugins/co-dialectic/skills/jury/scripts/jury_panel.test.ts — fallback-path tests, family-grouping tests, cost-receipt tests
~ modified  plugins/co-dialectic/skills/jury/SKILL.md — document the new default routing, the fallback condition, and that agy/codex are no longer the default judges when OpenRouter is configured
− removed   (none — agy/codex code paths retained as fallback + explicit-override)
⚙ migrated  (none)
```

No mechanical-only claim — this changes which lanes judge by default, which is exactly the kind of reasoning-level change Gate-A.7 exists to catch.

## provenance

- Source-verified this session: `jury_panel.ts` read in full. `cyborg/governance/cyborg-env-decision-2026-04-26.md` read in full. `OPENROUTER_API_KEY` confirmed present/non-empty in `~/anand-career-os/.env` by length only. OpenRouter's free-models tier confirmed via live WebSearch this session (openrouter.ai/collections/free-models, openrouter.ai/models/openrouter/free) — NOT from training recall, since pricing/catalog is exactly the kind of fact that goes stale. Specific free models named in that search (Nemotron 3 Ultra, Xing4.0, Thinking Machines Inkling, etc.) are a November 2026 snapshot per the search result itself and will need re-verifying at build time, not hardcoded.
- Not yet verified: OpenRouter's actual API response shape for filtering `:free` entries and identifying "underlying provider family" as a groupable field; this plugin's CI command.
- Anand's own words, in order, this session: "i have open router subscription and credits. I want to use it in any way in this xos" → jury cascade confirmed as the integration point → key placed in `~/anand-career-os/.env`, confirmed "for anything - like codialectic or ship feature... these plugins should detect if open router is available, use it; otherwise, do what ever it did before" → asked whether OpenRouter has free open-weight models → confirmed yes (live search) → **"yes, this should give us free jury and we can start to reduce reliance on paid agy or codex for just judging and we can use that subscription for other good capabilities that they provide."** This last line is the scope change this revision implements.
