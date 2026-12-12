---
name: model-capability-detector
description: Detects which model CLIs are reachable, which models they actually offer, and what each family can do — then writes the resolved choices to config. Use when a panel needs to know what it can judge with, when a model pin may be stale, or when a cross-family review reports a dead lane. Owns model resolution for jury and judge-panel so neither hardcodes a model ID.
**Version:** 5.0.0
---

### BEGIN MODEL-CAPABILITY-DETECTOR ###

# Model & Capability Detector

The single place that answers "what can I judge with right now?" — so no panel has to guess, and
no model ID is written down in source.

## Why this exists

A pinned model ID is a dated snapshot. It decays on every release, and the decay is SILENT: the
pin still looks like a value, the lane still looks configured, and the panel still returns a
verdict. Measured on 2026-12-10, every Gemini pin in this stack predated the live lineup:

```
agy models (live)   gemini-4-{neon,carbon,hydrogen}-{low,medium,high,xhigh}
                    gemini-pro-orchestrator{,-neon,-argon}
                    claude-{opus,sonnet}-5-5-*
jury resolved       gemini-3.1-flash-lite-preview     -> agy: "not recognized"
judge-panel config  "Gemini 3.8 Flash (Low)"          -> absent from lineup
Gate-A.7            gemini-2.5-flash via `gemini`     -> that binary is a dead shim
```

**Most of what broke was CAPABILITY, not model staleness.** Three of four faults were assumptions
about what a CLI can do:

| assumption | reality |
| -- | -- |
| the binary exists, so it answers | `~/.superset/bin/gemini` exits 127: "not found in PATH" |
| every CLI can list its models | `codex` has no `models` subcommand at all |
| any plausible slug is usable | `agy` rejects anything outside its lineup |
| the pin is current | it predated the lineup |

Hence "capability", not just "model".

## What it answers, per family

```
1. is the CLI REACHABLE?          asserts an ANSWER, never `command -v`        CAPABILITY
2. can it ENUMERATE models?       agy: yes   ·   codex: no subcommand          CAPABILITY
3. which models are ELIGIBLE?     own family only; proxy + routing excluded    MODEL
4. is a given choice VALID?       against the live list; stale -> discarded + named    MODEL
5. what EFFORT levels exist?      agy: in the slug · codex: no effort flag     CAPABILITY
6. what did the CLI ACTUALLY use? codex read-back from its run preamble        CAPABILITY
```

## Rules it enforces

**No static model pins.** Not a constant, not a `??` tail, not a "last resort" default. A chain
that always produces an answer cannot report that it failed — that is exactly how a stale value
won while the source comment claimed discovery takes precedence. An unresolvable family is a
named error. (A stale OVERRIDE is different and is no longer fatal — see the override table
below. Unresolvable means discovery itself produced nothing.)

**Reachability means the CLI answers.** A shim whose entire purpose is to announce the tool is
missing passes `command -v`. Availability is a round-trip whose output is asserted.

**Discovery strategy is per-family, because the CLIs do not agree on one.**

| strategy | family | mechanism |
| -- | -- | -- |
| `list` | google (`agy`) | `agy models` → filter by slug prefix → rank positionally |
| `account-default` | openai (`codex`) | pass no `-m`; read back the model from the run preamble |

`account-default` is the stronger no-pin form: nothing can go stale because nothing is chosen.

**Selection is positional, never by product name.** Ranking uses the live list's own ordering and
effort labels. Matching `Flash|Pro` is what broke — and matching `Neon|Carbon` would break
identically next generation.

**Proxied models are excluded, and this is correctness not preference.** `agy` serves
`claude-*`. Our artifact authors are Claude, so a "google" lane running a Claude model crosses no
training-distribution boundary — the cascade would report cross-family while being same-family.
The slug prefix excludes it structurally; `gemini-pro-orchestrator*` needs an explicit exclusion
because it shares the prefix.

**The env var is a validated operator override, not a fallback.**

| state | behavior |
| -- | -- |
| set, model in the live list | HONORED, even if older — naming a model is intent, not staleness |
| set, model absent | **DISCARDED and NAMED** (XOS-476). The lane stays reachable: the pin is dropped, the config file's own pin is used if that one is live, else discovery selects. The discarded value is reported in `Lane.ignoredOverrides`, on the jury's stderr, and in `cross_family.stale_overrides_ignored`. It NEVER sets `degraded`. |
| unset | discovery selects positionally |

**Why an absent model is not a named error (reversed in 5.3.0).** It was one, and it cost four
live cross-family reviews. The original reasoning — "an override is deliberate operator intent"
— holds for a pin someone typed into a file they can edit. The ones that bite are ghosts
inherited in the PROCESS environment at launch: in no file, invisible to a grep across every
dotfile, unaffected by correcting the config. The operator fixes `.env`, every audit says
clean, the lane keeps dying. And the override is only ever an optimization over what discovery
picks from the CLI's own live list, so killing the lane for a stale one spends cross-family
verification to honour a preference.

A process-env ghost that SHADOWS a valid pin in the config file does not discard it: the file's
pin is used. Otherwise a stale ghost would silently destroy the operator's real choice.

The honest limit: discovery's pick is a slug the CLI just listed, so it exists and is offered —
but nothing checks its cost, quota tier or capability. An operator pinning a model for COST or
POLICY reasons loses that guarantee when their pin goes stale, and a typo'd pin now falls back
instead of failing. The notice is what makes both recoverable, which is why it is in the JSON
and not only on stderr.

**Config is written back, and the cache is never an authority.** Resolved choices persist to
`~/.co-dialectic/.env` (override: `$CO_DIALECTIC_ENV`) for the next process and for
observability. A stale cache plus unavailable discovery is a named error — never the cached
value. A cache that can answer when the source cannot is a static pin wearing a timestamp. A
hand-set value is never silently overwritten.

## Capability gradient

Consumers get a report, not an exception:

| families reachable | result |
| -- | -- |
| 2 or more | `full` — the cascade can cross a family boundary |
| exactly 1 | `degraded`, with the DOWN lane named. Useful, and never reported as cross-family. |
| 0 | named error with per-family remediation. Never a verdict. |

One dead lane must never abort the others. This is why install no longer has to assume models are
present: one CLI is a usable install, two is the full product, zero fails loudly with
instructions.

## Usage

```ts
import { detectCapabilities } from "./scripts/detector.ts";
const report = await detectCapabilities();
```

Importing does not execute the CLI — the entrypoint is guarded by `import.meta.main`.

## Consumers

- `jury` — the cross-family reviewer (formerly `judge-panel`)
- `exponential-developer` Stage 6 / Gate-A.7, via jury

Adding a family is a data entry in the family list, not a code change. There is no Grok lane
today: no first-party xAI CLI exists, the `grok` on PATH is a dead Paradev shim, and the
third-party package requires an API key against the standing OAuth-only rule.

### END MODEL-CAPABILITY-DETECTOR ###
