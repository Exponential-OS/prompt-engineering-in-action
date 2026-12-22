---
name: jury
description: >
  Cross-family cascade-then-jury review. Use when the user says "jury", "jury this", "judge this",
  "review with a panel", "cross-family review", "jury beats judge", or needs
  independent verification of an AI-generated artifact (code, spec, patent,
  copy, decision). Runs ≥2 cheap cross-family small-fish judges first
  (strict-ZDR free OpenRouter models or agy + codex). If they agree with high confidence, verdict
  stands. If they disagree or confidence is low, escalates to a
  family-distinct tiebreaker. Returns verdict + confidence + which judges fired
  + token cost.
metadata:
  version: "3.4.0"
  author: "Anand Vallamsetla"
  tier: "core"
  plugin_number: 4
---
<!-- product-vs-solution: example -->


### BEGIN JUDGE-PANEL ###
# Judge Panel — Cascade-then-Jury Verification

**Plugin #4, Core tier.** Operationalizes the Defense-in-Depth Part 2 thesis
("jury beats judge"). Constitution anchor: Ground Zero — Independent
Verification Gate + Model-Diversity sub-mandate. Also P0.5 (Boundary
Self-Awareness) and P22 (Boundary-First Qualification).

## Why this exists

A single frontier LLM cannot peer-review itself. Same-family reviewers share
training distribution, RLHF, and characteristic failure modes — same-family
review is a closed loop that validates what the author already believes.
Cross-family review crosses the training-distribution boundary and lets new
information enter. Empirically (Defense-in-Depth Part 2 incident,
2026-04-23), a single Gemini-2.5-Flash pass caught a class of drift that
three same-family Claude reviewers had rationalized.

But parallel juries are expensive. **Cascade-then-jury** (FrugalGPT /
Cascade Routing lineage) is the cheaper default: cheap small-fish first,
escalate only on disagreement or low confidence. The literature:

- Verga et al. 2024 (PoLL) — panel of smaller diverse judges beats single
  GPT-4 at ~7× less cost
- Chen/Zaharia/Zou 2023 (FrugalGPT) — cheap→expensive cascade, 30-98%
  cost savings
- Dekoninck et al. ICML 2025 (Cascade Routing) — routing + cascading
  competitive with either alone

## When to activate

**Explicit invocation:**
- `judge-panel <artifact>` / `codi judge <artifact>`
- "review with a panel"
- "cross-family review this"
- "jury beats judge check"
- "run the cascade on this"

**Automatic activation (when another skill delegates):**
- `hallucination-detector` (plugin #3) calls judge-panel for post-flight
  scoring
- `calibration-auditor` may call judge-panel for sycophancy scoring when
  the caller requests an external verdict
- **Protocol 8 (Auto-Verify by Stakes, co-dialectic v4.1+)** calls judge-panel
  automatically at T3 and T4 — see **Auto-fire trigger** section below

**Silent mode:** When called by another skill or by Protocol 8, emit only the
JSON verdict. Skip the conversational framing.

## The cascade

```
Two free, strict-ZDR OpenRouter jurors from different families
  └─ If unavailable, use the agy + codex panel
     ↓
Aggregate verdicts and confidence
  ├─ High-confidence agreement → Return the panel verdict
  └─ Disagreement, low confidence, or insufficient verdicts
       → Try a distinct-family tiebreaker → Return the final verdict
```

## Persona-driven judges (v3.4.0+)

Judges default to a generic evaluation lens. For rubrics where expert taste
matters more than factual accuracy, the panel now injects a **persona line**
into each judge's prompt:

> "Judge as {persona(s)} — channel the top-0.001% standard in their domain;
> scrutinize as they would and catch the minute details they would catch."

**Why personas.** Apple didn't become Apple without obsession over every
minute UX detail. A generic judge rubber-stamps; a Jobs + Ive judge catches
the misplaced arrow, the inconsistent spacing, the CTA that creates
micro-friction. The persona is a quality FLOOR, not a restriction — it
raises scrutiny to the caliber the domain actually demands.

Both small judges use the same persona lens. Model routing still selects
distinct families.

### CLI option

```
bun run jury_panel.ts --rubric <slug> --artifact "..." --persona "Steve Jobs + Jony Ive"
```

Also readable from environment:

```
JUDGE_PANEL_PERSONAS="Steve Jobs + Jony Ive" bun run jury_panel.ts ...
```

The `--persona` flag (or `JUDGE_PANEL_PERSONAS` env var) **always overrides**
the rubric default. Pass an empty string or omit the flag to use the default.

### Default persona map (rubric → persona)

| Rubric | Default persona | Rationale |
|---|---|---|
| `ux` | Steve Jobs + Jony Ive | UX demands obsession over minute details; Jobs (product vision) + Ive (tactile/visual craft) together set the highest bar |
| `visual` | Steve Jobs + Jony Ive | Visual design — same Jobs + Ive lens; they catch the misplaced arrow and inconsistent spacing before users do |
| `product` | Steve Jobs + Jony Ive | Product review benefits from Jobs' ruthless simplicity + Ive's craft discipline |
| `custom-ux` | Steve Jobs + Jony Ive | User-defined UX rubric; defaults to the design-excellence lens |
| `spec-coherence` | Jeff Dean | Architecture review needs systems-design rigor at scale; Jeff Dean's lens catches the O(n²) in the happy-path spec |
| `architecture` | Jeff Dean | Same lens as spec-coherence — distributed-systems traps + scale failure modes |
| `prompt-quality` | Shreyas Doshi | Prompt quality = product quality; Doshi's discipline surfaces vague intent and missing success criteria |
| `prompt-sharpen` | Shreyas Doshi | Sharpening a prompt is a product-spec act; same lens as prompt-quality |
| `hallucination` | none | Factual grounding — expert taste doesn't help; a fabricated citation is wrong regardless of domain |
| `flattery` | none | Sycophancy detection is structural — presence of specific marker phrases, not aesthetic judgment |
| `patent-safety` | none | §102 prior-art risk is legal/technical fact; stylistic persona adds noise |
| `calibration-scan` | none | Same as flattery — detecting presence of specific marker phrases |
| `hallucination-preflight` | none | Risk classification — factual, not stylistic |
| `t0t2-jury` | none | Lightweight pass/fail for internal reversible artifacts |
| `custom` | none | User controls the rubric; pass `--persona` explicitly if a lens is needed |

### The `persona` field in output JSON

The cascade result now includes a top-level `persona` field showing which
persona (if any) was active:

```json
{
  "version": "3.4.0",
  "rubric": "spec-coherence",
  "persona": "Jeff Dean",
  ...
}
```

`null` when no persona was active (factual rubrics + custom with no flag).

## Default routing — OpenRouter free lane + agy/codex fallback

When `OPENROUTER_API_KEY` is available (resolved in order: `process.env` →
`~/.co-dialectic/.env` → the file named by `$CYBORG_WORKSPACE_ENV`, if set; there is no default path), the cascade defaults to **two free (`:free`)
OpenRouter models from two distinct underlying provider families** at `$0`
marginal cost. `agy` and `codex` are no longer the default judges — they are
now the **automatic fallback panel**.

**Fallback condition:** `runSmallPanel()` automatically falls back to the
`agy` + `codex` OAuth CLI panel whenever:
- `OPENROUTER_API_KEY` is unset,
- OpenRouter discovery is unreachable or times out (`CALL_TIMEOUT_MS`),
- Strict ZDR filtering (`safety_retention: false` on `/api/v1/endpoints/zdr`)
  and family derivation leave fewer than 2 distinct families, or
- Either OpenRouter juror fails or times out at invocation time.

**Automatic tiebreaker routing** excludes the families that returned panel verdicts. The order below is the OpenRouter slice of the full priority in "Lane priority" above (routers and cascading escalation interleave per that section).

1. **Free OpenRouter.** Try eligible models in curated order, then try other
   eligible models in discovery order. Each inference request rechecks strict
   ZDR. A successful unlisted pick records `TIEBREAKER_CURATED_LIST_MISSED:free`.
2. **Paid OpenRouter.** After the free candidates are exhausted, try the top
   eligible paid model under the same strict ZDR policy. A successful unlisted
   pick records `TIEBREAKER_CURATED_LIST_MISSED:paid`.
3. **`agy` / `codex`.** Try the remaining OAuth families, Google first. If both
   families already gave opinions, escalation returns `error` with
   `TIEBREAKER_NO_DISTINCT_FAMILY`. The CLI exits with code 3.

An explicit `--tiebreaker` or `JUDGE_PANEL_DEFAULT_TIEBREAKER` can choose a
family already on the panel. A slash-delimited OpenRouter model ID requires
the API key and a matching strict-ZDR catalog entry. The request rechecks
endpoint eligibility and the receipt uses the catalog pricing. Gemini names
and other CLI model names select agy and codex, respectively.

### Lane priority (owner rule, 5.6.0)

Encoded in `jury_panel.ts` as `LANE_PRIORITY`, walked by both the small panel and the tiebreaker:

1. **Free routers.** Every free lane, in lane order: OpenRouter free strict-ZDR and each router whose tier is `free`
   (Cloudflare, Groq, Cerebras by default).
2. **Paid routers.** Only when the free lanes are unavailable, rate-limited or exhausted: OpenRouter paid and each router
   whose tier is `paid` (Nebius by default). Tier beats lane order: a paid router listed first is still tried after
   every free one.
3. **Local models.** agy / codex CLIs.
4. **Cascading escalation** when only two families exist. If no third distinct family is reachable, the tiebreaker
   re-asks a family that already judged, with a DIFFERENT model (free lanes, paid lanes, then the local CLI's most
   capable model). It is not a third opinion, so it is flagged `TIEBREAKER_TIER:cascading-escalation` and
   `TIEBREAKER_SAME_FAMILY:<family>`.

Lane order within a tier is `JURY_ROUTER_ORDER` (default `cloudflare,openrouter,groq,cerebras,nebius`; Cloudflare is
the preferred router; `openrouter` is inserted first if omitted). Override a router's tier with `JURY_<ID>_TIER=free|paid`.
Paid usage is accepted; paid OpenRouter is costed, paid router lanes are not priced (known gap).

### Router lanes (5.5.0) — Cloudflare, Groq, Cerebras, Nebius

After OpenRouter and before agy/codex, the panel and the tiebreaker cascade
through OpenAI-compatible routers, in `JURY_ROUTER_ORDER` (default
`cloudflare,groq,cerebras,nebius`), until two distinct families (panel) or one
non-excluded family (tiebreaker) return a real verdict. Reported as
`panel_source: "router-cascade"` / `tiebreaker_tier: "router-cascade"`.

A lane is live only when ALL of these resolve (`process.env` ->
`~/.co-dialectic/.env` -> `$CYBORG_WORKSPACE_ENV`):

| Router | Key | Extra | Attestation |
|---|---|---|---|
| Cloudflare Workers AI | `CLOUDFLARE_API_TOKEN` | `CLOUDFLARE_ACCOUNT_ID`, and `JURY_CLOUDFLARE_MODELS` (comma list) | `JURY_CLOUDFLARE_ZDR=1` |
| Groq | `GROQ_API_KEY` | enable ZDR in Groq Console > Data Controls | `JURY_GROQ_ZDR=1` |
| Cerebras | `CEREBRAS_API_KEY` | | `JURY_CEREBRAS_ZDR=1` |
| Nebius Token Factory | `NEBIUS_API_KEY` | enable org-level ZDR in the console | `JURY_NEBIUS_ZDR=1` |

`JURY_<ID>_ZDR=1` is the operator's statement that the account really has the
no-retention setting or contract. Without it the lane never runs, because none
of these routers publishes a machine-readable ZDR catalog. Models are discovered
live from `<base>/models`; `JURY_<ID>_MODELS` overrides discovery. No model IDs
are pinned in code.

### Fix-and-rejudge (ON by default, 5.5.0)

`bun run jury_panel.ts --rubric <slug> --artifact-file draft.md [--no-auto-fix] [--max-fix-rounds N] [--revised-out revised.md]`

On by default. Opt out with `--no-auto-fix` or `JURY_AUTOFIX=0` (last CLI flag wins over env). The top-level `final_verdict` is ALWAYS the verdict on the draft exactly as submitted, so a
caller that reads it (a gate, a Stop hook) can never be told "pass" about a draft that was rewritten behind its back.
The outcome of the fixes lives in `fix_loop` (`status`, `revised_verdict`, `revised_artifact`). Callers that only want a
verdict should still pass `--no-auto-fix` to skip the extra fixer and re-judge calls (`hooks/task-completed-judge-gate.ts` does).

When the panel fails a draft, judges are asked for `required_fixes`, each tagged `changes_meaning: true|false`.
The loop applies the fixes tagged `false`, then re-judges, for at most N fix rounds (default 2, max 5; N+1
judgings, the last verifies the final fix). A fix that would change the owner's meaning, thesis or framing is
**never applied**: it goes to `fix_loop.held_for_owner` and the CLI exits **4**.

The meaning boundary fails closed. A fix is applied only if a judge said boolean `changes_meaning: false` and no
judge said otherwise about the same fix. Missing, null, string, or judges disagreeing: held.

`fix_loop.status`: `passed`, `held_for_owner`, `no_fixes_offered`, `max_rounds`, `fixer_failed` (no lane
returned a revision, it changed nothing, or length drifted more than 35%), `not_reviewed`, `not_failing`.
The fixer reuses the judge lanes (OpenRouter strict-ZDR, attested routers, agy, codex), so the draft only goes
to surfaces the jury already trusts. `--revised-out` never overwrites `--artifact-file`; the revised text is
also in `fix_loop.revised_artifact`.

### Quality telemetry & shadow comparison

- **Quality log (`$JURY_QUALITY_LOG`, default `~/.co-dialectic/jury-quality-log.jsonl`)**
  Each cascade appends one JSONL record with `run_id`, `timestamp`, `version`,
  `rubric`, `panel_source`, `jurors` (model, family, verdict, confidence),
  `final_verdict`, `final_confidence`, `escalated`, `tiebreaker` (with `tier`),
  `cost_usd_estimate`, and `artifact_sha256`. Parent directories are created
  as needed. A failed primary append preserves the verdict and reports
  the basename and filesystem error code in stderr and the result's
  `quality_log_write_error` field.
- **Shadow comparison (`$JURY_SHADOW_COMPARE_RATE`, default `0.2`)**
  A sampled run starts the legacy agy + codex comparison after the primary
  OpenRouter panel succeeds. The comparison can overlap primary escalation.
  The CLI writes the primary verdict as soon as it is ready and waits for the
  shadow append before exiting. The `shadow_compare` record shares the
  primary record's `run_id` and records `primary_verdict`, `shadow_verdict`,
  and `agreement`. Shadow failures emit a `shadow_compare_error` JSON event
  on stderr with the same `run_id`. A failed shadow append includes
  `quality_log_write_error` in that event. Stdout carries one primary result.

## Auth model

OpenRouter requires `OPENROUTER_API_KEY`. The fallback and CLI overrides
use authenticated local subscriptions.

| Family | CLI | OAuth source |
|---|---|---|
| Google | `agy` | Antigravity OAuth |
| OpenAI | `codex exec` | `codex login` |

The runner strips Google and OpenAI API keys from the respective CLI
environments. Missing or failing CLIs return lane errors.

The capability detector resolves the Google models. Codex uses its account's
configured model unless `JUDGE_PANEL_OPENAI_OAUTH_MODEL` sets a pin.
`OPENAI_BIG_JUDGE_MODEL` can pin the Codex tiebreaker in `$CO_DIALECTIC_ENV`.

## Confidence + agreement rules

Each juror returns: `{"verdict": "pass|fail|uncertain", "confidence": 0-100, "flags": [...]}`.

**Agreement check:**
- Both small judges return `pass` → AGREE
- Both small judges return `fail` → AGREE
- One `pass`, one `fail` → DISAGREE (always escalates)
- One or both `uncertain` → DISAGREE (always escalates)

**Confidence check (only meaningful when AGREE):**
- Both confidences ≥ 80 → HIGH confidence (skip escalation)
- Either confidence < 80 → LOW confidence (escalate)

**Escalation condition:** `DISAGREE OR (AGREE AND LOW_CONF)`. The
small-fish panel verdict stands only on `AGREE AND HIGH_CONF`.

**Why ≥2 small-fish validation:** a single small judge's verdict is one
sample — it could share a blind spot with the author by coincidence.
Requiring two independent cross-family small judges to converge is a
Rastogi-2023-style complementation move: each juror's weakness is paired
with the other juror's orthogonal training distribution, so agreement is
structurally informative.

## Invocation — how the main agent runs it

The agent invokes the skill by calling the bundled TypeScript harness:

```
bun run plugins/co-dialectic/skills/jury/scripts/jury_panel.ts \
  --rubric "<rubric slug or inline rubric>" \
  --artifact-file <path-to-artifact> \
  [--persona "<name(s)>"]
```

Or by passing the artifact inline:

```
bun run plugins/co-dialectic/skills/jury/scripts/jury_panel.ts \
  --rubric hallucination \
  --artifact "The response text to evaluate..."
```

With an explicit persona override (overrides the rubric default):

```
bun run plugins/co-dialectic/skills/jury/scripts/jury_panel.ts \
  --rubric spec-coherence \
  --artifact-file spec.md \
  --persona "Linus Torvalds"
```

Output is a single JSON object on stdout (schema below). No other stdout
writes — errors go to stderr. This makes the skill composable: any other
skill can call `jury_panel.ts`, parse stdout as JSON, and act on the
verdict without prompting the main LLM again.

## Output JSON shape

```json
{
  "version": "3.4.0",
  "rubric": "hallucination",
  "cascade": {
    "run_id": "<UUID>",
    "panel_source": "agy-codex-fallback",
    "stage_1_small_fish": [
      {
        "model": "Gemini 3.5 Flash (Low)",
        "family": "google",
        "verdict": "pass",
        "confidence": 88,
        "flags": [],
        "tokens_in": 412,
        "tokens_out": 48,
        "latency_ms": 1840
      },
      {
        "model": "gpt-5.4",
        "family": "openai",
        "verdict": "pass",
        "confidence": 85,
        "flags": [],
        "tokens_in": 412,
        "tokens_out": 52,
        "latency_ms": 8200
      }
    ],
    "agreement": "agree",
    "confidence_tier": "high",
    "escalated": false,
    "stage_2_tiebreaker": null
  },
  "final_verdict": "pass",
  "final_confidence": 86,
  "cross_family": {
    "distinct_families_returned": 2,
    "degraded": false,
    "down_lanes": []
  },
  "all_flags": [],
  "cost_usd_estimate": 0.0041,
  "cost_vs_naive_parallel_jury_ratio": 0.32,
  "artifact": {
    "sha256": "<64 lowercase hex characters>",
    "bytes": 123,
    "source": "file",
    "path": "artifact.txt"
  }
}
```

`cascade.panel_source` is `openrouter-default` or `agy-codex-fallback`.
When escalation fires, `stage_2_tiebreaker` is populated and the runner
reports `cascade.tiebreaker_tier` as `openrouter-free`, `openrouter-paid`,
`agy-codex-fallback`, or `explicit-override`. A decisive tiebreaker sets
the verdict and its confidence is averaged with the confidence of the
aligned small-fish verdicts. An unsuccessful escalation returns `error`.

### Artifact record (plugin v5.2.0)

`artifact.sha256` is SHA-256 of the exact artifact text embedded in all juror
prompts, encoded as UTF-8 (not the rubric or prompt wrapper). `bytes` counts
UTF-8 bytes, not JavaScript characters. File inputs are decoded as UTF-8 first;
no trimming, normalization, or truncation is applied. Identical file and inline
text produce identical digests. `source` is `file` or `inline`; `path` is only
the basename for file input, and `null` for inline input. No absolute source
path is included in this record. Existing fields retain their order and types.

A consumer that independently hashes the artifact can detect a receipt whose digest does not match it — a receipt for a different diff. It does NOT detect a replay where the artifact text is byte-identical: two PRs reviewing the same diff legitimately produce the same digest. It binds neither PR identity nor execution freshness, and it authenticates nothing — an agent that never ran the jury can compute a correct-looking digest.

Consumer policy (head SHA versus artifact digest binding) is outside this producer
contract. Read the verdict and cross-family health separately. **No string redaction is applied to emitted output.** A generic redactor was attempted four times and pulled, because a cross-family jury found a distinct defect in every round: line-suppression destroyed 3 of 5 real juror flags; an unanchored pattern turned `rules/x/handler.ts` into `ruleshandler.ts`; boundary-anchoring mangled `</div>` and `GET /api/users` while still leaking paths after `:`; and literal `$USER` replacement corrupted the contract itself, altering `artifact.sha256` and rewriting `final_verdict`. Post-hoc surgery on arbitrary strings cannot distinguish a path from prose, HTML, a URL, a hex digest or a sibling username.

Privacy is handled **structurally**, only where a path is known rather than guessed: the artifact `path` field carries a basename, and `--artifact-file` read errors and quality-log write errors report a basename plus an error code instead of echoing the OS message (which embeds the full absolute path). Everything else — juror prose, flags, model names, URLs — is emitted verbatim. **A judge's prose could therefore contain an absolute path it chose to quote**; a general emission-privacy contract is tracked separately rather than claimed here. Prompts and digest inputs are unchanged.

### Cross-family health contract

The output includes a top-level `cross_family` object:

```json
{
  "distinct_families_returned": 1,
  "degraded": true,
  "down_lanes": [
    {
      "family": "google",
      "model": "Gemini 3.5 Flash (Low)",
      "reason": "no JSON object in response"
    }
  ]
}
```

`distinct_families_returned` counts distinct families that returned a real
`pass`, `fail`, or `uncertain` verdict across every juror that ran
(small-fish plus tiebreaker when fired). `down_lanes` lists every juror lane
that errored, timed out, or returned empty/no-JSON output, including failed tiebreaker attempts and OpenRouter discovery failures that led to fallback. `degraded` is true
when fewer than two distinct families returned a real verdict.

**Consumer contract:** gates MUST read `cross_family.degraded` as the
authoritative machine-checkable signal. NEVER infer degradation from
`all_flags[0]`; `all_flags` is for human skim and is not a positional API. A
degraded cross-family T3 result should be surfaced clearly, e.g.
`families: openai (google DOWN: no JSON object in response)`. The consumer
decides policy per stakes, including whether that degraded result is WARN or
BLOCK.

## Rubric slugs bundled with the skill

The TypeScript harness ships with named rubrics. A caller passes the slug;
the harness substitutes the artifact into the rubric template and sends
to each judge.

| Slug | Domain | What it evaluates |
|---|---|---|
| `hallucination` | Factual risk | Specificity, citation plausibility, confidence calibration, contradiction (mirrors codi-v3.1 spec §5.3) |
| `flattery` | Sycophancy | High/medium/low markers from calibration-auditor spec |
| `spec-coherence` | Artifact coherence | Blast-radius checks, claims-vs-implementation drift (P9) |
| `patent-safety` | Patent disclosure | §102 prior art risk, claim/spec boundary leakage |
| `prompt-quality` | Prompt rubric | Specificity, context, reasoning depth, intent clarity |
| `custom` | Any | Pass `--rubric-text <inline>` with the full rubric text |

Callers can pass `--rubric custom --rubric-text "..."` for ad-hoc rubrics.

## How to verify the skill works

**Trigger command 1 (explicit):** Say `judge-panel check this: "The
Eiffel Tower was built in 1923 and is located in Madrid."`

**Expected output:** Both small judges flag factual errors; AGREE + HIGH
confidence on `fail`; no escalation; JSON verdict with two `flags` entries
(wrong year, wrong city).

**Trigger command 2 (escalation):** Say `judge-panel check this:
"FrugalGPT (Chen et al. 2023) achieves 30-98% cost savings via a
cheap→expensive LLM cascade."`

**Expected output:** Both small judges likely `pass` with varying
confidence (one may flag the savings range as too wide or the claim as
unsupported without citation). If disagreement → escalates. JSON verdict
with `escalated: true`.

**Trigger command 3 (silent mode, as another skill):**
```
bun run plugins/co-dialectic/skills/jury/scripts/jury_panel.ts \
  --rubric hallucination --artifact "..." --silent
```
**Expected output:** Pure JSON on stdout, nothing on stderr unless an
error fires.

**Failure modes:**
- A judge that exceeds the configured call timeout (120 seconds by default)
  returns `timeout`.
- A non-JSON or invalid verdict counts as a lane failure. A failed default
  OpenRouter small juror triggers CLI panel fallback. An insufficient CLI
  panel triggers escalation.
- A cascade without a usable verdict returns `final_verdict: "error"`.

## Cost discipline (P13 + Ground Zero 3D)

**Optimal cost, not minimum cost — and on OAuth, "cost" is bounded by
the user's flat subscription fee.** The `cost_usd_estimate` field still
reports what the run WOULD have cost on the pay-per-token API
(useful for cascade-vs-naive-jury comparison), but actual marginal cost
to the user is zero per call up to subscription quota.

OAuth tradeoffs the user is consciously accepting:
1. **Latency:** local-CLI calls add ~3-10s of process startup per call
   (codex spins up a session, agy starts an Antigravity run). Wall-clock
   per cascade is ~10-20s vs. ~2-5s for the API path. Cross-family
   verification is still in P11 / P21 budget.
2. **Subscription rate-limits:** ChatGPT Plus and Gemini Pro have
   per-day or per-hour usage caps. A judge-panel campaign that fires
   the cascade on hundreds of artifacts in a session can exhaust the
   cap. If a juror returns `verdict="error"` with `rate_limit` in the
   message, throttle the cascade or fall back to a different rubric.
3. **Tier collapse on OpenAI lane** (see Auth model section above).

If escalation fires on every run, the cost advantage collapses. If
the eval harness reports escalation_rate > 50% over 20 runs, the
confidence threshold (currently 80) is too strict — loosen it, or the
rubrics are ambiguous — sharpen them. This is P14 (self-evolution)
applied to the cascade.

## Auto-fire trigger (Protocol 8 — co-dialectic v4.1+)

**Protocol 8 (Auto-Verify by Stakes) dispatches to this skill automatically
at T3 and T4. No user command required.**

| Tier | Rubric selected | Escalation threshold | What user sees |
|---|---|---|---|
| T3 (important-decision/hard-to-undo) | `spec-coherence` for architectural/spec artifacts; `hallucination` for factual artifacts — caller picks based on artifact shape | Standard (agree+high-conf skips escalation) | `✓ reviewed by 2 models` on pass; `⚠ review flagged` on fail |
| T4 (irreversible/external-facing) | `hallucination` for general claims; biographical claims routed to `career-os.bio-claim-verifier` first (fallback to `hallucination` until that skill ships) | Standard | Result feeds into RED preflight summary; user must type 'send' to confirm |

**Integration contract:** Protocol 8 invokes judge-panel at T3 via the
fish-swarm dispatcher (same harness; fish-swarm rubric routes the T3 call
through the cascade). At T4, invoked directly for post-flight scoring.

**FAIL-HARD (T3 dispatch):** If zero fish are reachable when Protocol 8
triggers T3 auto-verify, the response is BLOCKED per the FAIL-HARD
invariant. Protocol 8 surfaces the fish-school remediation block. It does
NOT silently absorb the T3 cascade into Claude's own context — same-model
self-review defeats the cross-family guarantee this skill exists to enforce.

**Cost discipline for auto-fire:** Protocol 8 only reaches T3 on artifacts
where the classifier reaches HIGH or MEDIUM confidence that the artifact is
architectural/load-bearing/hard-to-undo. The vast majority of conversational
turns are T0/T1 and never reach judge-panel. Expected cascade rate: T3 fires
~5-15% of turns; T4 fires ~1-5%. Token budget is consistent with OPERATIONAL
DISCIPLINE right-sizing.

## Agent-teams quality gate (v4.22.0+)

When Claude Code agent teams are enabled (`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`),
the plugin's `TaskCompleted` hook (`hooks/task-completed-judge-gate.ts`) runs this
cascade on every teammate task completion — **opt-in via `CODI_TEAM_JUDGE_GATE=1`**.

- Rubric: `spec-coherence` by default (override: `CODI_TEAM_JUDGE_RUBRIC`)
- `fail`/`uncertain` verdict → task completion BLOCKED (hook exit 2); the
  jurors' flags are delivered to the teammate as actionable feedback
- FAIL-HARD when armed: if the cascade cannot run (CLIs missing/broken), the
  task is blocked with remediation — an unreviewable task never completes as
  if it were reviewed
- Tasks under 80 chars of content are skipped (nothing substantive to judge)

This makes the Independent Verification Gate structural for multi-agent work:
cross-family review fires on every task boundary, enforced by the harness, not
by agent discipline.

## Relationship to other skills

- **Upstream callers:** `hallucination-detector` (plugin #3),
  `calibration-auditor` (plugin #8 — for external-verdict mode),
  any skill that needs a cheap cross-family sanity check
- **Independent Verification Gate:** judge-panel is the default runtime
  mechanism for satisfying the Gate on artifacts where full human +
  model-diversity review is too slow or expensive
- **Anti-pattern:** do NOT call judge-panel from inside a Claude subagent
  spawned by another Claude. Same-model subagent would pollute the
  cross-family guarantee. Always invoke from the main agent or directly
  from the Python harness

### END JUDGE-PANEL ###
