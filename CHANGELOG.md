# Changelog

<!-- product-vs-solution: example - changelog is historical record; author + path references are provenance. -->


All notable changes to this repository are tracked here. This project follows [Semantic Versioning](https://semver.org/).

---
## [4.47.5] — 2026-11-23 — the Stop hook stops reading a gigabyte every turn

Two live sessions were stuck DEGRADED permanently, and no amount of correctly
rendering the Protocol 1 header cleared it. The hook that verifies the header
was being killed before it could stamp.

It did `readFileSync(transcript)` + `JSON.parse` per line, every turn. On a real
0.96GB / 291,957-line transcript: 2,907ms baseline, 26,368ms under load, against
a 10,000ms cap. The cost was never I/O — the raw byte read is 591ms. It was
291,957 JSON.parse calls.

Now 64ms on the same file. 45x, and the 26s tail with it.

The bound is "until the last user record", not a byte or line count.
`turnMessagesFromTranscript` resets `opening` on each user record, so a slice
starting mid-turn returns `opening: null` and silently reverts to judging the
LAST assistant block instead of the FIRST — the bug XOS-389 fixed. A tail
missing the user record is not a smaller correct answer, it is a wrong one.
A byte bound cannot guarantee it: measured on a live transcript, 200 lines was
900KB, 733KB of it attachment records carrying Stop-hook output.

Equivalence verified against four real transcripts (989MB, 66MB, 49MB, 22MB) —
old full-read and new tail-read agree on both `opening` and `closing` in every
case. Headroom from EOF to the last user record: 432KB worst observed against a
32MB ceiling.

Liveness semantics are untouched. A proposal to delete them was failed at 96%
by the cross-family jury, correctly.

## [4.47.4] — 2026-11-18 — ships the liveness fix that main had and no session was running

No new code. 4.47.3 already contained the DEGRADED diagnosis; this release is
what makes the *fix* reachable, and the gap between those two is the whole point.

The parser fix and the Protocol 1 wording fix landed on `main` in PR #52. Every
live session stayed DEGRADED anyway, because sessions do not run `main` — they
run `~/.claude/plugins/cache/xos/co-dialectic/<version>/`, and all five cached
copies on this machine were checked and none contained the fix. Source and
marketplace both still read `4.47.3`, so a reinstall would have been a silent
no-op against an identical version number. Merged is not shipped; a version bump
is the only thing that makes an installer notice.

What is being released (from PR #52, `19db393`):

- `status-liveness-check.ts` — `LIVE_HEADER_RE` required `Cal:` with the colon,
  while the Protocol 1 instruction said `persona/score/Cal/[HH:MM]` without one.
  A header rendered exactly as instructed did not match, so the Stop hook never
  stamped `last_protocol_ts`, so staleness only ever grew. Now `Cal:?`.
- `user-prompt-submit.ts` — Protocol 1 now states the header literally
  (`{icon} {Persona} · X% · Cal: Y% · [HH:MM]`) instead of describing it with
  slashes. The parser and the instruction were two independent descriptions of
  one format; fixing only the parser leaves the next drift free to happen.
- `brain-config.ts` (new) — codi resolves its own brain root from
  `~/.codialectic/config.json`, with a `~/codi/brain` default anchored to HOME.
  No env tier and no cwd tier, both of which were the bug. Removes codi's
  declared dependency on the private brain-kernel, so the public plugin runs
  standalone. 14 tests, the negatives carrying the weight.

## [4.47.3] — 2026-11-10 — the state-source label named the wrong file

Not a behaviour change. The liveness verdict is byte-identical before and after;
this releases an observability fix that cost a multi-hour misdiagnosis.

The per-turn reminder reported `state source: brain-kernel workspace` while the
heartbeat it had just evaluated came from the session file. Both were true at
once: `loadState()` resolved brain → legacy with no session branch, but
`recordUserPrompt` then merged the session file *over* that result, so
`last_protocol_ts` from the session file already won — through a path the source
label knew nothing about. Reading `loadState()` alone gives a confident and wrong
model of where liveness comes from, which is exactly what happened: XOS-391 was
filed on that wrong model, and the "fix" for it would have changed nothing.

Measured 2x2 (original vs patched code, stale vs fresh session heartbeat): the
verdict is identical in all four cells. Only the label changes, and only the
label was wrong.

- `loadState()` gains an explicit session branch so the precedence is legible
  where people read it, matching `statusline.sh`, which has resolved
  session → brain → legacy correctly all along.
- The source label gains a `session` case.

The underlying DEGRADED had a different cause entirely: `last_protocol_ts` was
genuinely stale since 2026-10-30 because the Stop hook declined to stamp, which
is XOS-389, fixed and released in 4.47.1.

---
## [4.47.2] — 2026-11-10 — documentation shaped like code gets read as code

`hooks.json` carried a top-level `statusLine` block whose own `_note` said it was
documentation and never executed. Claude Code's schema validator disagreed in the
only way it can, logging `unknown key "statusLine" ignored` on every session load
since 4.14.0. Surveying every installed plugin, co-dialectic was the only one with
a third top-level key; everyone else uses `description` and `hooks`.

The warning was the cheap half of the cost. The expensive half: the block held a
field named `command` containing an executable string, inside a file whose every
other entry IS executed. In the 4.47.1 review a cross-family judge flagged it as a
live call site bypassing the shebang pin, and the author agreed and pinned an
interpreter there. That pin could never run. Two readers in a row weighted the
shape over the prose, because shape is what a reader actually parses.

- Remove the `statusLine` block from `hooks.json`.
- Move its content into `install-survival-layer.sh`, directly above the code that
  writes `statusLine.command` into the user's real `settings.json` — the only
  place the status line is ever wired. A shell comment beside the mechanism
  cannot be mistaken for a call site.
- Add three tests: top-level keys limited to what the schema accepts; no key
  outside `hooks` may smuggle a `command` field; and a control proving the
  removed block would have failed both. Four mutants killed, including re-adding
  the exact block that was removed.

Nothing about behaviour changes. The status line was always wired by the
installer, and still is.

---
## [4.47.1] — 2026-11-09 — the SessionStart hook that never returned

`bash` on PATH is Homebrew 5.3.15, inside the 5.1–5.3.19 heredoc deadlock
window: bash writes a heredoc body into a pipe *before* forking the reader, and
a macOS pipe starts at 512 bytes, so any body of 513–65535 B blocks with nothing
draining it. Three of codi's hook heredocs sit in that window —
`install-survival-layer.sh` at 3436 B and 1102 B, `statusline.sh` at 804 B — and
every one was invoked through PATH bash.

Measured before the fix: **39 orphaned `install-survival-layer.sh` processes**,
oldest alive 10 days 7 hours, 17 of them reparented to PID 1. A stuck child's
blocking frame is `heredoc_write`. With a sandboxed HOME and a 25s alarm,
`/bin/bash` 3.2.57 finished in 0s and wrote state; `bash` 5.3.15 was still
blocked at 25s having written nothing.

- Pin `/bin/bash` in all four hook shell scripts and all three of `hooks.json`'s
  shell invocations.
- Pin `/bin/bash` in `install-survival-layer.sh`'s `target_cmd`, which writes
  `statusLine.command` into the user's real `~/.claude/settings.json`. This was
  the live status-line hang; pinning the shebang did nothing for it, because the
  command names its own interpreter.
- Correct 11 hook timeouts from millisecond values to seconds. `timeout` is
  seconds, so the shipped 2000–7000 meant 33 to 116 minutes. The judge gate's
  `120` was the only correct value, which is what showed the rest were a unit
  error rather than intent.

**`test:all` went from not finishing at all on macOS to 290 pass / 0 fail in
5.5s.** `hooks/xos-197-liveness.test.ts` and `tests/xos_141_liveness.test.ts`
had been recorded as "emitting zero tests" (XOS-309); they were not emitting
zero, they were deadlocked on this, with no `spawnSync` timeout to end it. They
now contribute 11 and 14 passing tests.

This survived because CI runs `ubuntu-latest`, whose pipe buffer defaults to
64KB rather than the 512 bytes measured here, so these heredocs never block
there. CI was green and was right to be — the gate simply runs on an OS where
the defect does not reproduce.

**Not fixed here:** the DEGRADED banner. An earlier draft of this change claimed
it was, and a cross-family judge panel caught the overclaim. The banner has a
separate cause — the Stop hook writes the heartbeat to
`~/.codialectic/sessions/<id>.json` while the prompt hook reads the brain-kernel
`co-dialectic/status-state.json` first, and that file has been frozen at
2026-08-14 / v4.36.0 for 87 days. Tracked as XOS-391.

---
## [4.47.0] — 2026-10-27 — the hardcoded-home-path fix, actually shipped

XOS-360 recorded this as *"fixed and merged in PR #44."* **PR #44 was still
open** — one commit behind main, CI green, untouched. The hardcoded
`/Users/<name>/.bun/bin/bun` in `hooks/codify-scan-on-md-edit.ts` was live in
source, in the vendored marketplace copy, and in the installed plugin.

The hook approves on error, so on every machine but one `spawnSync` failed and
the gate approved everything with no signal it had never worked. A belief that
something is fixed is worse than knowing it is broken, because nobody looks
again — that is the finding here, more than the path.

Found while widening `plugin-product-ship-gate` to scan `.ts`/`.py` (XOS-357):
this line came back as one of 15 hits across every engine. The widening paid for
itself on its first run.

The branch carried **4.45.0** while main had moved to 4.46.0, so merging as-is
would have regressed the version and delivered the fix to nobody — the same trap
that caught `career-intelligence` 1.0.0 the same day. Rebased, bumped across all
five version sources.

Also removed a provenance comment in `hooks/task-completed-judge-gate.ts` naming
a private workspace path, in a public repo.

### Verified with both controls

`BUN_BIN` resolves to a real executable; the meta-harness resolver finds the live
handler through generic `<home>/<workspace>/cyborg` discovery; a plain prose `.md`
returns a silent `approve`; and a file the harness genuinely BLOCKs makes the hook
emit `⚠ 1 prose-only invariant` with full context.

The positive control is the point. This repo's own record shows a prior pass
writing *"still fires its warning"* after watching one `approve` — **which is
also exactly what a dead gate returns.** Three constructed test inputs failed to
trip the harness before a real violation (`prose_only: 7` under
`references/invariants/`) was found by scanning for one rather than guessing.

## [4.46.0] — 2026-10-26 — XOS-335: the judge panel told its caller SUCCESS after reviewing nothing

Found by running the panel as the unskippable cross-family gate on a real PR. All
three lanes went down, and the process **exited 0**.

### The defect that matters

`main()` ended in `return 0`, unconditionally. So a panel where every lane failed
printed `"final_verdict": "error"`, `"distinct_families_returned": 0` and a loud
degradation flag, then reported success.

XOS-207 built that flag. It put the signal in the JSON and left the exit code
alone, so the only callers it protects are the ones that parse JSON —
`task-completed-judge-gate.ts` does, and blocks correctly. Anything shaped like
`judge_panel.ts … && merge` did not. **"I reviewed nothing" and "I reviewed and
approved" were the same signal to the shell.**

`exitCodeFor()` now returns **3 = NOT REVIEWED** when no family answered or the
verdict is `error`/`timeout`, with one sentence on stderr because stdout is
usually piped. A `fail` verdict deliberately stays **0**: that is the gate
working, the caller reads the verdict, and making a real finding look like a
crash is how a gate earns a `|| true`.

### Three dead model pins

| lane | pin | what the CLI said |
| -- | -- | -- |
| google tiebreaker | `Gemini 3.1 Pro (High)` | `not recognized as a known model` — the lane that decides a split panel |
| google small | `Gemini 3.5 Flash (Low)` | also gone |
| openai | `gpt-5.4` | `not supported when using Codex with a ChatGPT account` |

**The openai lane now pins nothing.** codex's own `config.toml` carries a
`[notice.model_migrations]` table (`gpt-5.3-codex → gpt-5.4 → gpt-5.5`), so
replacing one literal with another just resets the clock. The lane omits `-m` and
uses the account's configured model — the CLI's config is the live value,
maintained by the party that would otherwise break it. `JUDGE_PANEL_OPENAI_OAUTH_MODEL`
still wins for pinning on purpose, and the model that actually judged is read back
from codex's preamble so "name the reviewer model" survives an unpinned lane.

agy needs `--model`, so its defaults move to current ones and a rejected pin now
reads as a fix: agy answers an unknown model with its full available list, which
was being truncated inside a 500-char stderr dump. `geminiModelRemediation()`
lifts the names and the file to edit into the error message.

### The panel was discarding its own best reviews

Found while using the repaired panel: three separate lanes in one review came back
as `json decode: JSON Parse error: Unterminated string`, which reads like a flaky
CLI. It was not.

`parseVerdict()` extracted the verdict with `/\{[\s\S]*?\}/` — **non-greedy**, so
it stopped at the first `}` anywhere in the response, including one inside a
string. A juror that wrote

```
{"verdict":"fail","flags":["`{ domain: \"\" }` falls back silently"]}
```

got truncated mid-string and was recorded as a DOWN LANE. Verdict, confidence and
every finding: discarded.

⭐ **The selection bias is the real damage.** A juror that says "looks fine" has no
reason to quote code. A juror that found something quotes the line, and code is
where the braces are. So the panel dropped verdicts *in proportion to how specific
they were*, and it looked like infrastructure flakiness rather than a filter on
findings. Every one of the three lost lanes that night was carrying a real defect.

Replaced with a balanced, string- and escape-aware scan. A brace in prose before
the JSON costs a retry rather than the verdict. "Parses as JSON" turned out not to
be a sufficient acceptance test — a juror writing "note: `{}` is empty" hands you a
perfectly valid `{}`, and taking it turns a real verdict into `error` just as
surely as the truncation did — so a candidate carrying the `verdict` key wins and a
bare valid object is only the fallback.

**Two more mutants survived the first attempt at these tests:**

- Restoring the non-greedy regex *at the call site* left all tests green, because
  they called the helper directly. Testing a helper is not testing the thing that
  ships. `parseVerdict` is exported now and tested through.
- Deleting escape tracking left them green, because the escape case used `C:\\x`,
  which parses identically either way. The discriminating input is an escaped
  quote followed by a brace, still inside the string.

29 tests pass; every mutant now dies.

### One mutant survived, and that is the useful part

Four guards, four mutants. Deleting the `distinct_families_returned === 0` check
left all 22 tests green — the test written for it was passing through the *verdict*
branch instead, so the check was decorative. A test aimed at one branch that passes
via another is how a vacuous guard ships. Added the case that fails without it; 23
tests pass and all four mutants now die.

### Verified live, not recalled

`Gemini 4 Argon (High)` and the unpinned codex lane both return clean JSON. Re-run
against a real 25KB diff, the repaired panel returned **two cross-family verdicts
with three real findings** on the artifact under review — two of them found by both
families independently.

## [4.45.0] — 2026-10-26 — API-key judge lanes removed; OAuth only

- **`judge_panel.ts`: both pay-per-token fallback lanes deleted** — `runGeminiApi` (121 lines) and `runOpenaiApi` (122 lines), plus three CLI flags (`--api-fallback-approved[-gemini|-openai]`), three env vars (`JUDGE_PANEL_API_FALLBACK_APPROVED*`), the module-level approval state, the env-init call, interface fields and usage text. 1457 -> 1151 lines.
- **Behaviour when a CLI is absent is unchanged from the un-approved path**: `ensureCli()` returns the install instruction. There is no longer any path by which a judge bills a metered API — the rule was previously enforced by a flag nobody set rather than by the absence of the code.
- **Why now:** the standing rule is OAuth only, never API keys. A sibling fix was stripping credentials out of the judge subprocess environment while this script still advertised flags for spending them. A rule with a documented override is not a rule.
- Verified: `--help` no longer lists the flags, 12/12 judge-panel tests pass, and the judge-panel **eval** workflow passes without the lanes — which is the check that would have exercised them on a runner lacking the CLIs, so they were not load-bearing.

## [4.44.2] - 2026-09-29

- **Packaging: the `statusLine` entry in `hooks/hooks.json` pinned a stale `4.14.0` plugin-cache path outside the package.** Shipping version is 4.44.2, so the documented path was 30 minor versions stale, and because it named a path on the publisher's machine the `vendor-completeness` gate reported `HOST_ABSOLUTE_REFERENCE` and refused the publish. That is why co-dialectic could not be declared in that rule's registry at all, which meant nothing had ever compared the published package against its source. Worse, it documented the exact anti-pattern the installer exists to avoid: `hooks/scripts/install-survival-layer.sh` copies `statusline.sh` to a fixed resident location and points `settings.json` there so that, in its own words, there are "no version-sort gymnastics" across upgrades. The entry is never executed (Claude Code reads `statusLine` from user settings, not plugin hooks.json), so this is a documentation and packaging fix with no runtime behaviour change. It now uses `${CLAUDE_PLUGIN_ROOT}/hooks/statusline.sh`.

- **DEGRADED was a deadlock, not a transient state (XOS-308).** While degraded, the reminder tells the agent score and Cal are hidden, so it renders `· score:— · Cal:—` — which fails the LIVE header regex (that wants `93% · Cal: 97%`). The DEGRADED header `⚠ Codi DEGRADED · [HH:MM]` *would* satisfy the gate, but `user-prompt-submit.ts` never named that string: it appeared only inside the Stop hook's rejection, which arrives a turn too late to act on. Both regexes miss, the heartbeat is never stamped, and the session stays degraded permanently — the reminder's own "hide the scores" instruction is what disqualifies the header it asks for. The degradation nudge now names the exact header, with no score numbers. Verified in production, not only in tests: one session's `last_protocol_ts` advanced from `2026-08-14T09:20:27` to `2026-09-29T20:12:27Z` the moment the named header was rendered, and `state.version` self-healed `4.36.0` → `4.44.1`.
- Deliberately NOT changed: the gate still rejects a score-suppressed live header. Loosening it to accept either header was drafted and dropped — the degraded header exists so a silent drop stays visible, and a test now pins that.
- **`xos-197-liveness.test.ts`: two bugs found by actually running the suite.** (1) Three XOS-308 tests referenced `checkStatusLiveness` without importing it, so two failed with a `ReferenceError` — written but never run green. (2) All three `Bun.spawnSync` calls omitted `stdin`, so each child inherited the test runner's stdin, which never reaches EOF; `user-prompt-submit.ts` awaits `Bun.stdin.text()` and `statusline.sh` does `IFS= read -r`, so both block forever and `spawnSync` blocks the parent with them. Both now pass `stdin: "ignore"`, which is what a real hook invocation with no payload looks like.
- Known, pre-existing, NOT fixed here: `install-survival-layer merge preserves model-owned state and session marker` hangs because the script it spawns blocks; `Bun.spawnSync` blocks bun's event loop, so the per-test timeout cannot preempt it and one blocked child presents as a whole-file hang. The other 10 tests in that file pass in 120ms. Tracked as XOS-309. Left failing rather than skipped — a skipped test would make the suite report green while checking nothing, which is the sibling bug in that same ticket.

---
## [4.44.1] - 2026-09-14

- The `codify-scan-on-md-edit.ts` PreToolUse hook hardcoded `~/cyborg/rules/codify-or-mark-uncodified/handler.ts`. `~/cyborg` is being merged into `~/anand-career-os/cyborg/` and deleted; once gone, the hook's `emitSilent()` fallback made the gate go permanently dark with zero signal. It now resolves, in order, an explicit `CYBORG_ROOT` env override, the new `~/anand-career-os/cyborg/` location, then the legacy `~/cyborg/` location — falling through to the existing silent-approve behavior only when none exist (e.g. a fresh OSS install with no cyborg substrate). The in-context remediation string now cites the new canonical path.

---
## [4.44.0] - 2026-09-08

- Distribution moves to `Exponential-OS/agent-marketplace` (name `xos`); the source stays here. This repo's own `marketplace.json` is removed so there is exactly one install address — shipping from both produced a 4.43.0/4.41.1 split on one machine within the hour.
- `plugin.json` and `package.json` now declare `AGPL-3.0`, matching `LICENSE`; the public catalog had listed the plugin as `Proprietary`.

---
## [4.43.0] - 2026-08-17

- co-dialectic now installs from its own open-source marketplace (`prompt-engineering-in-action`, name `thewhyman`); all xOS products come from `agent-marketplace` (name `xos`). The installer previously added agent-marketplace with a fallback to this repo but then unconditionally installed `co-dialectic@xos` — a plugin is addressed by MARKETPLACE NAME, not repo slug, so if the fallback won, `@xos` could never resolve and the install fell through to the direct-download path that writes shadow copies of every skill.
- The address is derived from the marketplace manifest at install time and flows into the shadow helpers, which previously hardcoded `xos`. This marketplace now ships co-dialectic only; `career-os` (renamed, stale, dead URL) and `jury` (xOS) were removed.
- 27 assertions in CI; five mutations applied, five killed.

---
## [4.42.0] - 2026-08-17

- `install.sh` wrote the bare `~/.claude/skills/co-dialectic/` copy by fetching from remote `main` rather than from the plugin it had just installed, so the two could disagree at install time — observed live: bare 4.38.0 against installed plugin 4.41.1. A bare copy SHADOWS the plugin (Claude Code loads it for the unscoped name), while the version banner keeps reporting the plugin it resolved, so the drift was invisible.
- The copy now comes from the installed plugin, newest version by `sort -V`; remote survives as a fallback only. New `assert_skill_version_matches()` warns loudly on skew without failing the install, and `prune_plugin_skill_shadows()` quarantines pre-existing shadows of other plugin skills on the plugin path. Standalone installs still get every skill bare.
- `tests/test-install-shadow-source.sh` (20 assertions) wired into CI; seven mutations applied, seven killed.

---
## [4.41.1] - 2026-08-17

- `test-plugin.sh` check 15 corrupted the marketplace catalog it was meant to keep in sync: it wrote `marketplace.json` without `ensure_ascii=False` (escaping every em-dash across ~40 descriptions) and overwrote the curated co-dialectic catalog description with `plugin.json`'s stale one-liner, which still advertised v4.39.0. The sync now updates the version only, and writes UTF-8 as-is.
- `plugin.json` description refreshed to match the shipped version.

## [4.41.0] - 2026-08-17

- XOS-259: the pre-compaction handoff reminder now actually reaches the model. `precompact-handoff.ts` emitted `hookSpecificOutput.additionalContext`, but PreCompact supports no `hookSpecificOutput` at all — Claude Code rejected the whole payload, discarding the valid `systemMessage` with it and printing a hook failure on every compaction. Layer 1 of the two-layer design had never delivered anything to any session.
- Even had the field been accepted, context injected at PreCompact lands in the conversation being summarized away. The reminder now fires from a new `SessionStart` hook with `matcher: "compact"` — the documented channel where plain stdout is added to the model's context — and is consumed once so a resume cannot replay it.
- New `hooks/handoff-paths.ts` is the single path resolver imported by both the writer and the reader, so a divergence cannot fail silently. `hooks/xos-259-hook-output-schema.test.ts` (23 tests) guards the class rather than the instance: it sweeps every hook and fails if any emits `hookSpecificOutput` for an unsupported event. Five mutations applied, five killed.

## [4.40.0] - 2026-08-16

- XOS-213: one liveness rule, mechanically enforced. `statusline.sh` no longer reimplements the freshness predicate by hand; a shared fixture table (`hooks/liveness-fixtures.ts`) drives the canonical evaluator, the `user-prompt-submit` path and `statusline.sh` itself, and the suite fails if any two disagree. Fixed two real divergences on the `active` field, unifying on the tolerant `boolean-or-string` reading so a legacy string cannot manufacture a false DEGRADED.
- Version consistency repaired: `marketplace.json`, `SKILL.md` and `install.sh` had been left at 4.38.0 when 4.39.0 shipped, so the four version sources disagreed on main.

## [4.39.0] - 2026-08-14

- XOS-237: session-scoped, turn-relative liveness. `statusline.sh` reads status-line stdin and selects `~/.codialectic/sessions/<session_id>.json`; a heartbeat at or after `last_user_prompt_ts` stays LIVE regardless of elapsed tool time; missing evidence renders uninitialized rather than DEGRADED. (Entry added retroactively in 4.40.0 — the 4.39.0 release did not update this file.)

## [4.38.0] - 2026-07-05

- co-dialectic: single-key sharpen select (I/S/D, context-gated) + canonical `codi` command prefix in the Protocol-3 concise offer and reminder toggles.

## [4.37.0] - 2026-07-04

- XOS-198: codi Protocol-1 heartbeat is now deterministic. The Stop hook verifies the final transcript header, stamps liveness/counter fields to the brain state first and legacy mirror second, preserves preference fields, and the model-facing reminder no longer tells the model to write heartbeat/counter state.

## [4.36.0] - 2026-07-04

- XOS-210 (codi half): Protocol 8 auto-verify surfaces cross_family.degraded — a T3 review on <2 distinct families renders a cause-accurate loud degraded line instead of the clean 2-models-agreed line.

## [4.35.0] - 2026-07-04

- XOS-207: judge_panel.ts emits a top-level cross_family health signal (distinct_families_returned/degraded/down_lanes) so a judge lane that errors/times-out/empties is no longer silently dropped to single-family.

## [4.34.0] - 2026-07-04

- Add XOS-199 never-blocking cost-routing love-nudge: Stop detector for whale-model fish-work, per-session escalation with a three-fire cap, delegation suppression, and next-prompt UserPromptSubmit injection so routing guidance reaches the model before the next turn.

## [4.33.0] - 2026-07-03

- Fix false DEGRADED — grace-window the protocol-before-session rule so a fresh heartbeat is LIVE despite mid-session session_start re-stamps (XOS-197); stop mid-session last_session_start_ts re-stamp; unify statusline verdict; merge-not-clobber state writes.

## [4.32.0] - 2026-07-03

- Local-test / verify-access love-nudge (XOS-195 Slice A) — fail-open Stop-hook that catches 'can't test locally / no auth' responses lacking local-test evidence and reframes toward checking env + testing locally. Fires in every session.

## [4.31.0] — 2026-07-01 — XOS-167: unify co-dialectic statusline state source

XOS-167: statusline now reads the SAME state source as the survival hook (brain-kernel `co-dialectic/status-state.json` first, legacy `~/.codialectic/state.json` fallback), fixing the split-brain where a single heartbeat left the terminal statusline stale → false DEGRADED. One heartbeat to the brain-kernel path now keeps both the terminal statusline and the survival hook green. Migrated statusline STATE_PATH from legacy-only to brain-kernel-first+fallback; removed the legacy-only read.

## [4.30.0] — 2026-06-30 — XOS-148: portable hook interpreter path

hooks.json wired all 7 hooks with an absolute, machine-specific interpreter path
(`/Users/anandvallam/.bun/bin/bun`), so on any other machine — every marketplace
customer — Claude Code could not execute ANY co-dialectic hook (survival reminder,
status liveness, version banner, unit-of-work, handoff, judge gate all silently dead).
Fix: use bare `bun run` (PATH-resolved), matching the repo's own fish-gate hook
convention (install.sh). Added a test-plugin.sh guard that FAILs if hooks.json
reintroduces an absolute home-dir interpreter path.

## [4.29.0] — 2026-06-29 — XOS-149: codi liveness — version-skew gate removed (the real activation fix)

Co-Dialectic DEGRADED was driven by a `version` (model-written) vs `installed_version` (hook-written) skew — two decoupled sources that disagree under cache-sprawl / 'unknown' detection, producing PERMANENT false DEGRADED regardless of heartbeat freshness (XOS-141 shipped the right liveness logic but this version-skew gate kept it from ever activating; reproduced + fixed live 2026-06-29). Fixes: (1) statusline.sh + user-prompt-submit.ts `evaluateCodiLiveness` no longer treat version mismatch as DEGRADED — DEGRADED now means real liveness loss only (stale `last_protocol_ts` / protocol-before-session / inactive); version mismatch is informational. (2) `install-survival-layer.sh` resolves the version from the script-relative plugin.json when `CLAUDE_PLUGIN_ROOT` is unset, so `installed_version` is the real version instead of 'unknown'. (3) The degraded nudge drops the misleading "sync version" instruction (the model owns `last_protocol_ts`/scores/persona/mode; version is hook-owned, not a liveness input). Genuine stale-install detection remains the publish/skew gate's job (XOS-150), not the per-turn statusline.

## [4.28.0] — 2026-06-29 — XOS-143: waky-waky institutional-memory tier

waky-waky now loads a budgeted institutional-memory recall layer during reincarnation. New Tier 2.6 runs after active state and before per-WIP handoffs, resolving authoritative `context.memory_index_path` first: configured-but-missing/unreadable/directory paths skip the tier rather than silently loading fallback memory, and relative configured paths require `context.workspace_root` instead of cwd. When `memory_index_path` is absent, discovery falls back to `~/cyborg/memory-index.md`, then workspace `MEMORY.md`. The loader is total/fail-open for missing files, directories, unreadable paths, disappearing paths, malformed contexts, empty files, and oversized files. The index load is capped by `context.memory_index_budget_bytes` (default 12 KB); oversized indexes load only the UTF-8-safe head plus an on-demand pointer to the full index, so sessions inherit institutional learning without dumping full memory content into context. Post-compaction auto-restore now includes Tier 2.6 in the fast path.

---
## [4.27.0] — 2026-06-29 — XOS-146: in-message status header liveness

Co-Dialectic now verifies the model-authored Protocol 1 header every turn. New Stop hook `hooks/status-liveness-check.ts` reads the final assistant message plus the same `~/.codialectic/state.json` liveness source and rule used by `statusline.sh` (one shared freshness rule, so the in-message header and the terminal status line can never disagree): a score may appear only when codi is LIVE (fresh `last_protocol_ts` within the liveness window, `version` == `installed_version`, `active` true). It recognizes only anchored Protocol 1 LIVE/DEGRADED header grammar (persona-led, optional `[HH:MM]`), nudges on fabricated score-shaped tokens — with or without `Cal:` — while DEGRADED, catches score/Cal mismatches against the heartbeat, reports silent drops of the required header, and distinguishes two error paths: a response that cannot be read → fail open silently (exit 0, no nudge); missing/corrupt `state.json` → treat as DEGRADED and STILL evaluate the rendered header. The Protocol 1 contract (SKILL.md + SKILL-lite.md) is reworded to match: when DEGRADED, render `⚠ Codi DEGRADED · [HH:MM]` with no percentages, never invented/recalled from prose.

## [4.26.0] — 2026-06-29 — XOS-141: structural liveness (hook-rendered status + fail-LOUD + self-resurrect)

codi liveness made structural so the status line can never silently show a frozen/false-alive snapshot. `~/.codialectic/state.json` split into hook-owned fields (`installed_version`, `last_session_start_ts`, refreshed every SessionStart) vs model-owned (`last_protocol_ts`, score, persona — shown only when fresh). statusline.sh renders `⚠ Codi DEGRADED` on stale/version-skew/inactive instead of a frozen score. install-survival-layer.sh: create-if-missing → idempotent read-merge-write sync + corrupt-state fail-safe (backup before recreate, never silent-wipe of model fields). user-prompt-submit.ts deterministically detects degradation + injects a re-activation nudge (does not write last_protocol_ts). Protocol 1 writes the model-side heartbeat.

## [4.25.0] — 2026-06-28 — Protocol 12: Cyborg Operating Laws + persona-driven judge panel

Protocol 12 (Cyborg Operating Laws) added to co-dialectic SKILL.md as always-on physics. Root law: "How we treat our agents IS how our PRODUCTS treat our customers." Three operational consequences (principle-over-prohibition, faculty-routing, grandma-test load reduction) and two cross-cutting principles (code-is-truth, constraint-as-innovation-engine). Each law ships with a one-line litmus.

Judge panel now supports `--persona "<name(s)>"` (and `JUDGE_PANEL_PERSONAS` env var) to inject expert-persona lens into every judge prompt. Ships opinionated `RUBRIC_DEFAULT_PERSONAS` map: UX/visual/product → Steve Jobs + Jony Ive; spec/architecture → Jeff Dean; prompt-quality → Shreyas Doshi; factual/calibration rubrics → no persona (taste adds noise). CLI flag always overrides map default.

## [4.24.6] — 2026-06-26 — Protocol 1 status line: OS-grounded [HH:MM] timestamp (XOS-75)

Status line now ends with `· [HH:MM]` (OS-grounded, Protocol 17) — visible temporal grounding + a scroll anchor for long automated runs. Synced across SKILL.md, SKILL-lite.md, the user-prompt-submit reminder, and session-start.sh.

## [4.24.5] — 2026-06-25 — judge-panel: migrate canonical judge_panel.ts → agy + delete stale .py (XOS-73)

Cross-family review was broken on the live path: XOS-58 migrated the dead `judge_panel.py`, leaving the canonical `judge_panel.ts` on the defunct `gemini` CLI. Now `.ts` uses `agy` (OAuth); `.py` deleted (dual-source killed); eval + refs repointed. Functional: real verdict returned.

## [4.24.4] — 2026-06-24 — unit-of-work-check: defer to the session-logger auto-committer (XOS-63)

Cross-plugin Stop-hook race fix: in a career-os workspace the session-logger auto-commits every Stop and this check also runs on Stop with undefined relative order, so it could nag about a file the session-logger commits milliseconds later. Now defers when an auto-committer is active (recent `session-log:` commits). Fires normally elsewhere.

## [4.24.3] — 2026-06-23 — unit-of-work-check: session-delta, not absolute dirty tree (XOS-60)

Fixed success-path terminal noise: the unit-of-work-check Stop hook counted the whole dirty tree and nagged every Stop in any workspace with standing ambient cruft. Now baselines the ambient dirty set per session and warns only about paths new since session start. Workspace gate + FAIL-HARD preserved.

## [4.24.2] — 2026-06-23 — judge-panel: migrate dead Gemini CLI → agy (XOS-58)

Fixed cross-family review: the `gemini` CLI became ineligible (IneligibleTierError → Antigravity), so judge-panel's Google lane returned verdict=error. Migrated the Google lane to the `agy` (Antigravity) CLI on Google AI Ultra; family=google preserved; OAuth env-strip kept.

## [4.24.1] — 2026-06-09 — Co-Education Flywheel substrate-decouple fix (XOS-25 follow-up)

Fixed Decision-2 violation in 4.24.0 (teachme hardcoded `brain/sessions/ledger/`, breaking the substrate-agnostic kernel + its own CI). Now reads the ledger via `$CO_DIALECTIC_SESSION_LEDGER_DIR` with graceful degrade. Also brings 4.24.0 Co-Education Flywheel (teachme tool-lesson domain + Protocol-3 productivity footer + handoff session-end micro-lesson + bidirectional cyborg-side fix).

## [4.23.0] — 2026-06-05 — FORAGE: Epistemic Foraging flywheel

### Added — skills/forage/SKILL.md (new soul-tier skill)
Codifies the Constitution's Epistemic Foraging principle ([NOT CODIFIED] → live) as a
weekly tool-discovery loop: FORAGE (marketplace diff + GitHub trending +
claude-automation-recommender + P20 authority-weighted web sweep) → SCORE against the
week's WORKSPACE session-ledger friction, not novelty (never a universal/shared brain's
ledger — that degenerates the flywheel into novelty-hunting) → VERIFY in a throwaway
worktree (never propose blind; FOUNDATION-FIRST) → PROPOSE (install is HUMAN-GATED —
no auto-install from any marketplace; each verify-passed keeper files its own approval
ticket with verification evidence + one-command rollback, max 3 proposals/run) →
CODIFY (pending/keepers/rejects/deferred + autoMemoryDirectory entry + summary audit
ticket). Autonomy contract locked by Anand 2026-06-05 00:53 PDT: forage/score/verify
autonomous, INSTALL human-gated per candidate — an earlier in-flight fully-autonomous-
install answer was REVOKED (P12: weekly auto-install of third-party plugins = untrusted
code whose hooks execute on this machine).
Substrate paths via $CO_DIALECTIC_SESSION_LEDGER_DIR / $CO_DIALECTIC_TOOLS_REGISTRY
with graceful OSS fallback (Decision-2 compliant). Brain contract: reads
sessions/ledger/**, writes references/tools-registry.md.

### Fixed
- Version drift: `skills/co-dialectic/SKILL.md`, `install.sh`, and `marketplace.json`
  description were stale vs `plugin.json` — all surfaces now 4.23.0.

## [4.22.0] — 2026-06-05 — VERSION SYNC

### Fixed
- Version strings aligned: `marketplace.json`, `SKILL.md` frontmatter, and `install.sh` bumped to `4.22.0` to match `plugin.json`.
- `CHANGELOG.md` entry added for `4.22.0` (previously missing, causing CI failures on version-consistency and changelog-consistency checks).

## [4.20.0] — 2026-05-22 — TRUST THESIS REPAIR (GH #11 CRITICAL)

### Added — named-person-claim-grounding semantic gate
- New cyborg rule (three-layer TS+Bun): PreToolUse hook on Write|Edit scans proposed content for biographical/logistical/relational claims about named people and BLOCKs unverified claims, fail-closed on error. Covers the 5 acceptance shapes from issue #11 (pronoun, geography, schedule, vague-they, voice attribution).
- Constitution Ground Zero stub: NAMED-PERSON-CLAIM-GROUNDING INVARIANT.

### Added — Protocol 3 referent-ambiguity detection
- `SKILL-lite.md` Protocol 3 gains a "Referent ambiguity" criterion: when a prompt contains a pronoun / possessive / vague subject with ≥2 candidate antecedents, do NOT infer — disambiguate or ask ONE clarify question first.

### Fixed — honesty:undefined cosmetic bug in survival reminder
- `buildReminder()` emitted the literal `"honesty:undefined"` when `state.json` lacked the `honesty` field. Now only appends the suffix when honesty is a non-empty, non-default string; same defensive treatment for `state.mode` and `state.wildcard`. 6 new tests added.

### Why this exists
- **Issue #11 CRITICAL** — 5 same-class named-person hallucinations shipped in one ~50-minute session. Pattern was structural (referent ambiguity → partial-signal inference → confident ship), not "be more careful." This release ships the structural fix.

See `plugins/co-dialectic/CHANGELOG.md` for the full per-file detail.

## [4.20.0] — 2026-05-22 — TRUST THESIS REPAIR (GH #11 CRITICAL)

### Added — named-person-claim-grounding semantic gate
- New cyborg rule (three-layer TS+Bun): PreToolUse hook on Write|Edit scans proposed content for biographical/logistical/relational claims about named people and BLOCKs unverified claims, fail-closed on error. Covers the 5 acceptance shapes from issue #11 (pronoun, geography, schedule, vague-they, voice attribution).
- Constitution Ground Zero stub: NAMED-PERSON-CLAIM-GROUNDING INVARIANT.

### Added — Protocol 3 referent-ambiguity detection
- `SKILL-lite.md` Protocol 3 gains a "Referent ambiguity" criterion: when a prompt contains a pronoun / possessive / vague subject with ≥2 candidate antecedents, do NOT infer — disambiguate or ask ONE clarify question first.

### Fixed — honesty:undefined cosmetic bug in survival reminder
- `buildReminder()` emitted the literal `"honesty:undefined"` when `state.json` lacked the `honesty` field. Now only appends the suffix when honesty is a non-empty, non-default string; same defensive treatment for `state.mode` and `state.wildcard`. 6 new tests added.

### Why this exists
- **Issue #11 CRITICAL** — 5 same-class named-person hallucinations shipped in one ~50-minute session. Pattern was structural (referent ambiguity → partial-signal inference → confident ship), not "be more careful." This release ships the structural fix.

See `plugins/co-dialectic/CHANGELOG.md` for the full per-file detail.

## [4.19.1] — 2026-05-22 — HOTFIX: Stop hook schema compliance (unit-of-work-check)

### Fixed
- `hooks/unit-of-work-check.ts` `emitReminder()` was emitting `hookSpecificOutput.additionalContext`, which is **not valid for Stop hooks** (that field is PreToolUse / UserPromptSubmit only). Every Stop hook fire was generating a "Hook JSON output validation failed — (root): Invalid input" error in the agent log, surfacing the validation error to the user instead of the intended commit-protocol reminder.
- Fix: fold the context block into `systemMessage` instead of `hookSpecificOutput.additionalContext`. Banner + context now ship together via the schema-valid `systemMessage` field.
- Same-class bug previously fixed in `~/cyborg/scripts/stop-hook-learning-flywheel.ts` (commit 6bf6a8a 2026-05-22) — that fix should have been swept across all Stop hooks at the time. Single-slot-learning failure: codified rule `feedback_single_slot_learning_structural.md` exists for exactly this case and was not applied.

### Verified
- File patched at canonical source `plugins/co-dialectic/hooks/unit-of-work-check.ts`.

## [4.19.0] — 2026-05-22 — CONCISE BY DEFAULT (tone reversal)

Default verbosity flipped from verbose to concise — codi now leads with the answer; sharpening becomes opt-in via `cod sharpen`. T3+ stakes (named human, public-facing, irreversible) still get inline DIALECTIC because the user is making a one-way-door call. Users can opt back into eager tiered sharpening with `cod verbose`. New `CodiState.verbosity` field. Carries forward v4.18.0 task-first persona routing + onboarding hint. Resolves GH issue #10 (Guillaume De Smedt feedback: "I love reading — just not while in get things done mode").

## [4.14.2] — 2026-05-17 — include skills/handoff in install

skills/handoff/SKILL.md was present in source and marketplace but missing from 4.14.1 cache; patch bump forces fresh install.

## [4.14.1] — 2026-05-17 — survival auto-install + macOS portability fix

SessionStart hook auto-creates ~/.codialectic/state.json + copies statusline.sh to fixed resident path + wires settings.json statusLine. macOS BSD ls -v bug fixed (caught by judge panel) — no more version-sort gymnastics; fixed path everywhere.

## [4.14.0] — 2026-05-17 — codi SURVIVAL LAYER (never dies on compaction)

UserPromptSubmit hook reads persistent ~/.codialectic/state.json on every turn. statusline.sh renders codi state in Claude Code IDE status bar. Three persistent surfaces (hook config + state file + status line) make codi survive compaction, session restart, and skill-activation lapses.

## [4.13.1] — 2026-05-17 — 8 more techniques + SHA correction

8 technique deep-dive files added to `skills/teachme/techniques/`: role-priming, audience-priming, constraint-injection, chain-of-thought, few-shot-by-example, flipped-interaction, meta-shortcut, alternative-approaches (11 total). `growth.schema.json` prompt_hash corrected to full sha256 (64 hex chars).

## [4.13.1] — 2026-05-17 — 8 more techniques + SHA correction

Shipped 8 additional technique deep-dives (11 total in teachme/techniques/). Corrected sha256 schema: now full hash (still one-way / irreversible — that's why it's used; truncation was an unnecessary collision-resistance trade).

## [4.13.0] — 2026-05-17 — teachme + tiered sharpening (Sapiens to Cyborg)

Co-Dialectic now lives up to its Platonic-dialectic name. Protocol 3 renders three tiers per turn (IMPROVED -> SOCRATIC -> DIALECTIC); new \`teachme\` skill explains techniques + tracks growth. growth.jsonl telemetry is xOS-hydratable per SHARED-STATE HYDRATION INVARIANT.

## [4.12.2] — 2026-05-17 — product-vs-solution sweep clean

Co-dialectic plugin: 83 BLOCK hits to 0. Anand-as-author attribution exempted via markers; no runtime contamination. Plugin ships clean.

## [4.12.1] — 2026-05-17 — HOTFIX: Agent tool crash from updatedInput field drop

### Fixed
- `fish/hooks/claude-code.ts` PreToolUse hook on Agent calls was constructing `updatedInput` with only `{model, run_in_background, prompt}`, dropping `description` and `subagent_type`. Per Claude Code hook contract, `updatedInput` REPLACES the original `tool_input` — so Agent spawns crashed with `Error: undefined is not an object (evaluating 'K.length')`.
- Fix: spread original `toolInput` into `updatedInput` first, then overlay model/bg/prompt overrides. All caller-provided fields are now preserved.

### Verified
- Hook smoke-test confirms `updatedInput` contains all 5 keys: `description`, `subagent_type`, `prompt`, `model`, `run_in_background`.

## [4.12.0] — 2026-05-16 — Rename fish → Codi Agents

### Changed
- Rename user-facing terminology: "fish" → "Codi Agents" throughout handler.ts, claude-code.ts, agent-lifecycle.ts, fish-swarm/SKILL.md
- SLUG: `"fish"` → `"codi-agents"`; agent ID prefix `fish-*` → `codi-agent-*`
- System messages: `[fish lifecycle]`/`[MiroFish]` → `[Codi Agents]`
- session-start.sh: lifecycle orphan sweep switched from dead `agent_lifecycle.py` to `agent-lifecycle.ts` via Bun
- fish-swarm/SKILL.md: skill renamed to `codi-agents`; all "fish school" → "agent pool" / "Codi Agents"
- CI 54/0 clean

---

## [5.4.0] - 2026-12-19 - free OpenRouter models are the jury's default small-fish panel (XOS-521)

- **The jury cascade's small-fish panel defaults to two free, strict-ZDR, family-distinct
  OpenRouter models instead of `agy`+`codex`.** `agy`/`codex` are demoted to the automatic
  fallback: key unset, OpenRouter unreachable/timed out, or fewer than 2 eligible families.
  `runTiebreaker()` gets the same tiering — free OpenRouter first (family-distinct from both
  panel jurors), then paid OpenRouter, then `agy`/`codex` — so routine judging across the
  swarm stops spending CLI subscription quota on verdicts a free model can produce just as
  well, freeing that quota for what `agy`/`codex` are actually for (browser/vision/media,
  code implementation).
- Strict ZDR (zero data retention) applies to every OpenRouter selection — free panel, free
  tiebreaker, paid tiebreaker — cross-checked against the live `/endpoints/zdr` catalog with
  Safety Retention explicitly excluded, not just the `/models?zdr=true` filter alone.
- Quality telemetry: one JSONL record per cascade run (`$JURY_QUALITY_LOG`, default
  `~/.co-dialectic/jury-quality-log.jsonl`) so default-panel judging quality is measurable
  against the old `agy`/`codex` baseline over time, per Anand's Gate-A condition. A write
  failure never fails the cascade; it surfaces a filename + error code on stderr and in the
  JSON output, never a raw absolute path.
- Shadow-comparison mode (`$JURY_SHADOW_COMPARE_RATE`, default 0.2): a sampled fraction of
  calls runs both the OpenRouter-default and `agy`/`codex` panels concurrently and logs
  agreement, without ever changing the returned verdict — the process holds open until the
  shadow panel's JSONL append is flushed, since a short-lived CLI process has no other way to
  guarantee that write survives exit.
- Built via `agy` (Codex was rate-limited), reviewed twice by the real cross-family jury
  cascade before merge: round 1 found and fixed a path-leak in the quality-log's error
  reporting and a too-thin tiebreaker curation list; round 2 found and fixed an empty-string
  `JUDGE_PANEL_DEFAULT_TIEBREAKER` being misrouted as an explicit override. Remaining
  round-2 findings (compound-fallback `down_lanes` completeness, zero-token failed-call cost
  accounting, unlisted-tiebreaker ordering) are documented as accepted gaps in a comment
  above `runCascade()` rather than chased further.
- 454/454 tests pass. Live catalog check: selects `scaledown/toolcall-fast:free` +
  `z-ai/glm-5.3:free` as the default panel today.

---

## [5.3.0] - 2026-12-12 - a stale model override is a stale preference, not a dead lane (XOS-476)

- **A model override naming a model the CLI no longer offers is now named and discarded, and
  the lane stays up.** It used to take the whole family lane down with
  `INVALID_MODEL_OVERRIDE`, which set `cross_family.degraded` and made the jury refuse to
  issue a verdict at all. That cost four live cross-family reviews.
- The old rule's comment stated the reasoning: *"An override is deliberate operator intent,
  never a fallback or a cached choice."* That assumption is what broke. It holds for an
  override an operator typed into a file they can edit. The ones that actually bite are
  ghosts inherited in the **process environment at launch** — present in no file, invisible
  to a grep across every dotfile and LaunchAgent, and completely unaffected by correcting
  the config. So the operator fixes `.env`, every audit reports clean, and the lane keeps
  dying anyway. Observed values: `gemini-3.1-flash-lite-preview` /
  `gemini-3.1-pro-preview`, months stale, matching neither the current `.env` nor its backup.
- And the trade was always wrong: the override is only ever an *optimization* over the model
  discovery picks from the CLI's own live list. Killing the lane for a stale one spends the
  entire point of the panel — cross-family verification — to honour a preference.
- **The honest limit, stated rather than buried.** Discovery's pick is a slug the CLI just
  listed, so it exists and is offered — but nothing here checks its cost, quota tier or
  capability. An operator pinning a model for COST or POLICY reasons loses that guarantee
  when their pin goes stale, and a typo'd pin now falls back instead of failing loudly. Both
  are deliberate tradeoffs against a dead lane, and the notice is what makes them
  recoverable, which is why it is in the result JSON and not only on stderr. An earlier draft
  of this entry called the fallback "validated", which overstates it; the cross-family jury
  flagged the wording twice before it was fully corrected.
- A VALID override still wins outright and is untouched. Neither surface is FATAL: a stale
  override in the `.env` file and one in the process env are both discarded rather than
  killing the lane. They are not identical beyond that, and the earlier wording ("handled the
  same way") was too flat — a stale PROCESS override can be rescued by a live pin in the
  file, whereas a stale FILE override has nothing behind it but discovery. That asymmetry is
  what threading file provenance buys, not a fatal/non-fatal split.
- It is not silent. `Lane.ignoredOverrides` records each discarded override, and the jury
  writes it to stderr as `[jury] stale override ignored: <KEY>=<value> is not in the live
  <bin> lineup; ` followed by either `ignored in favour of discovery` or `using the config
  file's <KEY>=<rescued> instead` — the operator's config is still wrong and only they can
  clear it. A discarded preference does NOT set `degraded`, because a stale
  preference must not read to a consumer as a dead lane.
- Verified end-to-end with the real stale values live in the environment, not a fixture: the
  detector returns `status: full` with zero down lanes and google resolving to
  `gemini-4-hydrogen-low` / `gemini-4-neon-high`, and a real jury cascade returns 2 families,
  `degraded: false`, exit 0, with both overrides named on stderr.
- **Two** tests that encoded the old fatal behaviour are INVERTED IN PLACE with their
  rationale rather than deleted, so the reversal is a recorded decision rather than a silent
  loss of coverage; **seven** more are new. Counted from the diff rather than estimated:
  9 added `test(` lines minus the 2 that are the rewritten inverted pair. The jury caught
  this number wrong twice — first "three inverted", then "five new" — which is reason enough
  to record how it was counted, because a miscount in a coverage claim devalues every other
  number in the entry.
- Round 2, from that jury review: a stale ghost in the PROCESS env SHADOWS a live pin in the
  config file, because `effectiveEnv` is `{ ...parseEnv(file), ...processEnv }`. Falling
  straight to discovery there silently destroyed the operator's real choice while this entry
  claimed a valid override wins outright. The file's pin is now used when the effective one
  is stale and the file's is live. (This also retires an earlier claim that telling the two
  surfaces apart "needs provenance threaded through the merged env map" — round 2 threaded
  exactly that. What provenance buys is not a fatal/non-fatal split but the file-pin rescue.)
  Round 3 then found that `KEY=""`, the shell idiom for clearing a file pin for one
  invocation, was being read as a stale override and so RESURRECTED the pin it was clearing;
  an explicitly emptied override is now absent, not stale. Also from that review: `cross_family.stale_overrides_ignored`
  carries the notice in the JSON, because `task-completed-judge-gate.ts` drops stderr whenever
  stdout parses as JSON, so a stderr-only notice is invisible to the consumers that matter;
  and `model-capability-detector/SKILL.md` still documented an absent override as a NAMED
  ERROR, which is the same doc/code divergence this repo keeps paying for.

## [5.2.0] - 2026-12-11 - jury artifact digest (XOS-474 producer)

- Append an artifact record to jury JSON: SHA-256 of the exact UTF-8 text embedded in juror prompts, byte count, source mode, and basename-only path (null for inline). Both input modes share one prompt/receipt boundary.
- Preserve all existing result fields and their ordering; add quota-free digest and output-contract tests.
- Document that this agent-computed digest is not authentication or a trust anchor. Consumer binding policy remains out of scope.
- A consumer that independently hashes the artifact can detect a receipt whose digest does not match it — a receipt for a different diff. It does NOT detect a replay where the artifact text is byte-identical: two PRs reviewing the same diff legitimately produce the same digest. It binds neither PR identity nor execution freshness, and it authenticates nothing — an agent that never ran the jury can compute a correct-looking digest.
- Harden portable basenames and empty-path handling; pin independent UTF-8, CRLF, and long-input vectors. **The generic string redactor was PULLED, not shipped.** Four attempts, and a cross-family jury found a distinct defect in each: line-suppression destroyed 3 of 5 real juror flags; an unanchored pattern produced `ruleshandler.ts`; boundary-anchoring mangled `</div>` and `GET /api/users` while leaking paths after `:`; and literal `$USER` replacement corrupted `artifact.sha256` and `final_verdict` — the digest broken by the code protecting it. The jury's verdict was to pull it for separate design review rather than patch a fifth time. What ships is structural: the artifact `path` field is a basename, and a `--artifact-file` read error reports a basename plus an error code rather than echoing the OS message. No arbitrary string is rewritten. Prompts and digest inputs are unchanged.

## [5.1.0] - 2026-12-10 - codi stops reading another plugin's environment variable

Anand: *"we are building products, not solutions for me and don't expect users to
set environment variables. learn from other plugins etc on how it is done
correctly."*

Found by running a **hostile sandbox install** — not an isolated one — against the
vendored copy a user actually gets. That distinction is the finding: a temp `HOME`
proves the install does not touch yours; a scrubbed env proves it works for
someone who is not you.

### The defect: a layering violation

```
before:  BRAIN_WORKSPACE_ROOT > ... > CAREER_HOME env > process.cwd()
after:   BRAIN_WORKSPACE_ROOT > ... > CLAUDE_PROJECT_DIR > process.cwd()
```

`CAREER_HOME` is **career-intelligence's** variable. codi is the standalone
AGPL kernel that is supposed to know nothing about any workspace product, and it
was reading one's config. A public codi user has no `CAREER_HOME` and no reason
to. `CLAUDE_PROJECT_DIR` is **host-provided** — the user sets nothing.

Four runtime files: `hooks/session-state.ts`, `hooks/unit-of-work-check.ts`,
`hooks/user-prompt-submit.ts` (doc), `hooks/scripts/install-survival-layer.sh`.

**Stated accurately rather than dramatically:** `workspaceRootFromInput` tries
FOUR host-provided sources first — `input.workspace`, `.project_dir`,
`.current_dir`, `input.cwd` — so `CAREER_HOME` was the sixth fallback and rarely
reached. The practical blast radius was small. It was still wrong, and it still
told every reader of that file that codi depends on a product it must not know
about.

### Why the official pattern settles this

Across all 43 plugins in `claude-plugins-official`, **zero** require a user-set
env var to locate anything: `${CLAUDE_PLUGIN_ROOT}` 280 uses / 64 files,
`$CLAUDE_PROJECT_DIR` 14, `${CLAUDE_SKILL_DIR}` 20, and fixed dotdirs
(`~/.claude` 65, `~/.local` 11). An env var is acceptable only as an **optional
override over a working default** — which `BRAIN_WORKSPACE_ROOT` and
`detector.ts:379`'s `CO_DIALECTIC_ENV` both are, and which `CAREER_HOME` was not.

371 tests, 0 fail, unchanged.

## [5.0.1] - 2026-12-10 - first full-repo simplify pass, behavior-preserving

Anand: *"go, do full simplify on those 2 plugins."* The standalone whole-repo pass
that exponential-developer 1.13.0's Stage 5.6 specified — own branch, own PR,
nothing else in it.

**Instrument: `codex-single-pass`**, named because the stage now requires naming
what ran. `/simplify` is a built-in slash command and an agent cannot invoke one.

**8 files, 11 insertions, 54 deletions (net −43).** Dead private functions,
redundant guards, one-caller indirections, unused constants.

**Before == after, verified by me rather than taken from the builder's report:**

```
371 pass / 0 fail across 22 files        (unchanged)
test-plugin.sh  79 PASS / 0 FAIL / 0 WARN  (unchanged, G1-G11 all green)
```

Two things worth recording:

**The builder reported 78/1, not 79/0, and that was the honest number.** Its
sandbox has no DNS, so `test-plugin.sh`'s remote-fetch check failed with
`curl: (6) Could not resolve host: raw.githubusercontent.com`. It said so and
explicitly declined to claim the acceptance bar was met. Re-run with network, the
gate is 79/0/0. A builder that reports the failing number it actually saw is worth
more than one that reports the number you asked for.

**It was warned off two files and respected both.** `hooks/status-liveness-check.ts`
lost 10 lines, which looked alarming given the warning — but the removal was an
unused private `readFinalAssistantMessage`, and the multi-code-point persona-icon
regex (`EMOJI_ATOM` / `PERSONA_LEAD`) is untouched with its 9 tests green. The
deliberate jq/python3 duplication in `hooks/statusline.sh` was left alone too.

Zero changes discarded — nothing it attempted crossed a pinned behavior.

## [5.0.0] - 2026-12-10 - model & capability detection replaces every static pin; judge-panel becomes jury (XOS-456)

**BREAKING.** Four distinct breaks, each able to fail a caller. Migration below.

### Why a major

Every Gemini model pin in this stack predated the live lineup, and the decay was SILENT — the pin
still looked like a value, the lane still looked configured, and the panel still returned a
verdict. Measured 2026-12-10:

```
agy models (live)   gemini-4-{neon,carbon,hydrogen}-{low,medium,high,xhigh}
                    gemini-pro-orchestrator{,-neon,-argon} · claude-{opus,sonnet}-5-5-*
jury resolved       gemini-3.1-flash-lite-preview   -> agy: "invalid model selection"
judge-panel config  "Gemini 3.8 Flash (Low)"        -> absent from the lineup
```

The root cause was not the pin. `resolveModels` already intended discovery to win — its own
comment said *"a stale env pin must never beat the discovered latest"* — but discovery FAILED
SILENTLY: the parser required `/Gemini ([\d.]+) (Flash|Pro)/`, today's lineup contains zero
"Flash" rows, so it returned null, and the `?? env ?? ENV_FILE ?? FALLBACK` chain guaranteed
something plausible came out anyway. **A chain that always produces an answer cannot report that
it failed.**

And most of what broke was CAPABILITY, not model staleness — three of four faults were
assumptions about what a CLI can do:

| assumption | reality |
| -- | -- |
| the binary exists, so it answers | `~/.superset/bin/gemini` exits 127: "not found in PATH" |
| every CLI can list its models | `codex` has no `models` subcommand at all |
| any plausible slug is usable | `agy` rejects anything outside its lineup |

### Added — `model-capability-detector`

One skill owns model resolution for every panel. **No static model pins anywhere**: no constant,
no `??` tail, no last-resort default. An unresolvable family is a named error.

- **Reachability means the CLI ANSWERS.** `command -v` returns 0 for a shim whose only job is to
  report the tool missing; availability is now a round-trip whose output is asserted.
- **Discovery strategy is per-family**, because the CLIs do not agree on one. `list` for `agy`
  (`agy models`, filter by slug prefix, rank positionally); `account-default` for `codex` (pass no
  `-m`, read the model back from its run preamble). The second is the stronger no-pin form —
  nothing can go stale because nothing is chosen.
- **Selection is positional, never by product name.** Matching `Flash|Pro` is what broke; matching
  `Neon|Carbon` would break identically next generation.
- **Proxied models excluded, as correctness not preference.** `agy` serves `claude-*`; our
  artifact authors are Claude, so a "google" lane running a Claude model crosses no
  training-distribution boundary and the cascade would report cross-family while being
  same-family.
- **The env var is a validated operator override, not a fallback** — honored when the model is
  live (even if older; naming a model is intent), named error when absent, discovery when unset.
- **Config write-back**, and the cache is never an authority: stale cache + unavailable discovery
  is a named error, never the cached value. A cache that can answer when the source cannot is a
  static pin wearing a timestamp.

### Changed — capability gradient instead of an install-time assumption

| families reachable | behavior |
| -- | -- |
| 2+ | full cascade |
| exactly 1 | degraded, with the DOWN lane named — useful, never reported as cross-family |
| 0 | named error with per-family remediation |

This is why the panel no longer needs multiple models present at install: one CLI is a usable
install, two is the full product, zero fails loudly. The original reason `judge-panel` and `jury`
were split was that multi-model requirements complicated install. Detection removes that reason.

### Changed — the status line names the RUNNING version and its loaded scope

The registry was not merely under-displayed, it was contradictory:

```
co-dialectic  registry 4.47.5@user + 4.47.5@project · disk 4.47.0/4.47.4/4.47.5/4.47.6
              RUNNING  4.47.6 — present in NO registry entry
```

The version that governs behavior now comes from session state (the only authority — a plugin
binds at session start and never rebinds) and appears in the status line with its scope. A `DRIFT`
marker appears ONLY when sources disagree; a warning that always fires is worth the same as one
that never does.

### BREAKING — migration

| break | migration |
| -- | -- |
| skill `judge-panel` renamed `jury` | `codi:judge-panel` forwards for one minor and prints the new name. A rename without forwarding is how a CLI loses trust. |
| `jury@xos` catalog entry retired | `claude plugin install co-dialectic@xos` — one install now carries jury, the detector and the other nine skills. Removed in the same push that publishes 5.0.0, so there is never a window where both resolve and drift. |
| duplicate jury sources deleted | `xos/plugins/cross/jury` and `codi/plugins/jury` had FORKED (1327 vs 1341 lines). The fork line turned out to be the extraction seam: each side had grown exactly the half it needed, so nothing was lost. |
| static model pins removed | A caller that "worked" by silently judging with an unverified model now fails named. **That is the fix, not a regression** — but it will read as one to anyone who never knew which model was judging, which is everyone. |

Unchanged: verdict semantics, rubric set, persona map, JSON output shape (apart from
`cross_family` becoming reliably populated). A consumer parsing verdicts needs no change.

### Added — the status line names the version AND the scope it loaded from

`install_scope` did not exist in session state, so no surface could have shown it even in
principle. It is now derived from `CLAUDE_PLUGIN_ROOT` — the path the running plugin was
actually loaded from, which outranks any registry, because a registry records an intent to
install and that is the record that was already wrong:

```
🏗️ Architecture (Dean) · 94% · Cal: 97% · 🤖 Codi: full · v5.0.0 user · 🔪 brutal
🏗️ Architecture (Dean) · 94% · Cal: 97% · 🤖 Codi: full · v4.47.6→5.0.0 user DRIFT
```

`DRIFT` appears ONLY when the session's bound version and the installed one disagree — a
session cannot rebind a plugin mid-flight, so that is a real, actionable event (restart).
A marker that fires every turn carries exactly as much information as one that never fires.
An absent `CLAUDE_PLUGIN_ROOT` reports `unknown` rather than guessing a scope.

### Fixed

- **The persona icon was being split mid-grapheme, visibly, on every response.**
  `\p{Extended_Pictographic}` matches one code point, but `🏗️` is two (U+1F3D7 + U+FE0F),
  as are `✍️` and `⚖️`. The base character became `persona_icon`, `\s*` did not match VS16
  because it is not whitespace, and the orphan stayed glued to the name — persisting
  `persona_icon: "🏗"`, `persona: "\uFE0F Architecture (Dean)"` and rendering
  `🏗 ️ Architecture (Dean)`, with that gap, every turn. Found in a live session file while
  verifying something unrelated. Now consumes the whole cluster (base + VS16/modifier +
  ZWJ continuation), with keycap and non-pictographic-symbol branches kept. Pinned by 9
  tests covering every roster icon; 5 of them fail against the old pattern.
- Protocol-0 welcome printed a hardcoded `v4.9.0` for 38 releases. The gate checked
  `**Version:**` and was right to pass; the display string was a separate, ungated literal.

## [4.47.6] - 2026-11-23

### Fixed — codi state had three read paths; two of them were not real sources (XOS-443)

State resolved through a three-tier fallback, and the two upper tiers failed in
opposite directions:

- `<workspace>/co-dialectic/status-state.json` had **no writer** — last written
  2026-08-14, untouched 101 days later.
- `~/.codialectic/state.json` had **no reader** — `install-survival-layer.sh`
  rewrites it every SessionStart (mtime verified 2026-11-23 14:01) and nothing
  has consumed it since state went session-scoped.

Meanwhile the reminder injected into every prompt told the model to persist
preferences to the brain-kernel path and called it "the source of truth across
sessions and devices". `codi concise` therefore appeared to work and silently
reverted at the next session boundary. The actively-rewritten file was the
worse of the two: staleness is visible, but a file something keeps touching
looks maintained.

- `authoritativeStatePath` returns `string | null`, session-scoped only;
  `resolveStateWriteTargets` derives from it so read and write cannot diverge
- deleted `legacyStatePath`, `brainStatePath`, `homeDir`, and the unreachable
  `"brain"`/`"legacy"` variants of `LoadedStateSource`
- `statusline.sh` carried its own copy of the same fallback and would have
  rendered a stale score as the live session; it now renders `uninitialized`
- the reminder states that preferences are SESSION-SCOPED

**Behavior change users will notice:** preferences no longer carry across
sessions. They never actually did; the reminder just claimed they would.

### Fixed — first-run onboarding would have re-fired forever

`growth_total_turns` was doing two jobs: counting a session's turns, and
standing in for "has this person seen the first-run hint". Session-scoping the
counter would have re-shown a 16-line orientation block for the first three
prompts of every session. Onboarding now has its own marker, written atomically
and self-describing. The migration probe requires three prior sessions, not
one, so a new user who types one turn and reopens is not wrongly marked
onboarded.

### Scoped out, filed

- **XOS-445** — retire the installer's unread `state.json` write (~200 lines in
  the fresh-machine bootstrap; its own reviewable unit)
- **XOS-446** — `install-survival-layer.sh` hangs in a clean sandbox.
  Pre-existing (reproduced at HEAD), completes normally in the real
  environment, root cause not identified.

Review: cross-family judge panel, three rounds — FAIL 93%, FAIL 92%, PASS 95%.
It caught a factual error and a real threshold bug; both fixes are in the diff.
Tests: 235 pass, 0 fail across 15 files, mutation-checked.

---

## [4.11.0] — 2026-05-15 — Complete Python→TypeScript Migration

### Changed
- Migrate judge_panel.py → judge_panel.ts (TypeScript+Bun cross-family cascade harness)
- Update install.sh: fish hook wired as `bun run .../claude-code.ts`; fetch_skill_extras downloads .ts files
- Update test-plugin.sh: check judge_panel.ts in sandbox; exclude node_modules+venv from symlink scan
- Zero HOW.py files remain in co-dialectic. P4 three-layer fully compliant.

---

## [4.10.0] — 2026-05-15 — TypeScript Fish Swarm

### Changed
- Migrate fish swarm from Python to TypeScript+Bun (P4 three-layer architecture)
  - `handler.ts` replaces `HOW.py` — typed Invariant layer, `@anthropic-ai/sdk`
  - `hooks/claude-code.ts` replaces `hooks/claude-code.py` — completion cmd uses bun
  - `scripts/agent-lifecycle.ts` replaces `scripts/agent_lifecycle.py`
- Fix stuck background agents: completion detection via explicit `bun run agent-lifecycle.ts complete`
  injected into agent prompt (not broken file-path polling)
- Added `package.json` with `@anthropic-ai/sdk` dep; Bun 1.3.14 required

---

## [4.9.0] — 2026-05-10 — Wildcard Mode

### Added

- **🃏 Wildcard Mode** (`wildcard on` / `codi wildcard` / `wildcard off`): overlay toggle that appends a steel-man of the opposite position at the end of strategic and open-ended outputs. Fires on: strategy, architecture, product/career recommendations. Does not fire on mechanical tasks, factual lookups, or prompt-sharpening turns. Anti-pattern explicitly enforced: hedges and "of course there are tradeoffs" non-answers are rejected in favor of arguments the agent could defend for 60 seconds.

---

## [4.8.1] — 2026-05-10 — Ghost-Buster (fixup)

### Fixed

- **Session-start poll fallback bug:** `|| echo '{}'` fired when `poll` exited 2 (WARN = stuck agents found), replacing real output with `{}` and reporting 0 stuck. Changed to `; true` so POLL_OUT always carries the actual poll result.

---

## [4.8.0] — 2026-05-10 — Ghost-Buster

### Fixed

- **Fish lifecycle registration gap:** `claude-code.py` PreToolUse hook now calls `register` after every successful background spawn (previously only called `check-dedup`, so the registry stayed empty and stuck agents were never tracked). Each spawn gets a unique `fish_id` (UUID-based) injected into the agent's prompt as a completion contract: `python3 agent_lifecycle.py complete --agent-id <id>`.
- **Session-start orphan sweep:** `session-start.sh` now calls `agent_lifecycle.py poll --timeout-min 10` at session start and surfaces stuck agent count in the kernel `systemMessage`. Agents that timed out in a prior session are detected on the next `waky waky` / session open.
- **Root cause addressed:** the 2026-05-09 ghost agents (3 idle agents burning tokens with no task) were caused by this registration gap — agents were spawned as background, the registry was empty, `poll` never ran, and compaction dropped any notification handlers. These two changes close the loop.

---

## [4.7.0] — 2026-05-05

**Codename:** External-Ready — onboarding skill + personal-content clean for first external users.

### Added

- **Onboarding skill** (`skills/onboarding/SKILL.md`): self-explanatory first-time setup. Walks any new user through what Co-Dialectic does, Step 1-4 quickstart, daily command reference, and session personalization. No external docs required. Trigger: "onboard me", "codi setup", "get started", "/co-dialectic-onboarding".
- **Session-start hint:** kernel message now includes onboarding hint for new users.

### Fixed

- **I1 personal content:** removed `**Author:**` line from SKILL.md body (body copy must be generic; attribution belongs in frontmatter only).
- **I2 external refs:** 4 references to personal workspace paths removed from shipped SKILL.md files:
  - `waky-waky/SKILL.md`: `constitution_path` → `principles_path` in context registry schema
  - `waky-waky/SKILL.md`: `~/cyborg/` reference in boundary explanation
  - `unknown-unknown/SKILL.md`: `CONSTITUTION.md` → "your principles document"
  - `co-dialectic/SKILL.md`: `WIP/specs/` → "a local specs file"
- **Plugin product ship gate now passes** (`bash ~/cyborg/rules/plugin-product-ship-gate/HOW.sh`).

---

## [4.6.3] — 2026-05-05

**Codename:** Self-Healing Skill Sync — plugin keeps userSettings skill current automatically.

### Fixed

- **Stale userSettings skill:** `session-start.sh` now checks `~/.claude/skills/co-dialectic/SKILL.md` version against the plugin cache version. If stale (or missing), it overwrites from plugin cache. `claude plugin update` now fully propagates — `/co-dialectic` skill invocation always loads the current version.

---

## [4.6.2] — 2026-05-05

**Codename:** Compaction Immunity — P0 first, kernel hooks, no more silent disappearing.

### Fixed

- **Compaction survival:** SKILL.md reordered — P0 (init) is now line 22, Metadata moved to bottom. After context compaction, truncated SKILL.md still contains full P0-P3 protocols. Root cause: 700 chars of header/metadata was consuming the truncation budget before any protocol logic.
- **Spec/code gap closed:** "Protocol 0 post-compaction re-init" was claimed in plugin.json description but relied on Protocol 0 being present after compaction. Now structurally guaranteed by reorder.

### Added

- **`hooks/hooks.json`:** Native plugin hooks — `SessionStart` injects kernel systemMessage; `UserPromptSubmit` re-fires kernel stub every turn (belt + suspenders).
- **`hooks/scripts/session-start.sh`:** Injects compact kernel on session open.
- **`hooks/scripts/inject-kernel.sh`:** Fires every message — approves prompt + attempts systemMessage injection. Compaction-immune by construction.

---

## [4.6.1] — 2026-05-05

**Codename:** Emoji Color System — semantic color via emoji, Doshi + Ive merged.

### Changed

- **Verification signals:** `✓` → `🟢` for pass, `🟡` for pass-with-flags. Green = verified/success; Amber = attention needed.
- **Score lift:** `65% → ~88%` → `65% → 🟢 ~88%` — green on the destination, not the start.
- **Agent-swarm routing:** `💰 Routed` → `🔵 Routed` — blue = informational system signal (not financial).
- **Color system semantics:** 🟢 verified/pass/improvement · 🟡 metric/watch · 🔵 system/routing · 🔴 live/hold (existing) · no color = secondary/hints.

---

## [4.6.0] — 2026-05-05

**Codename:** Benefit-Forward UX — Doshi audit of all user-facing Protocol surfaces.

### Changed

- **Protocol 0 welcome** (`co-dialectic/SKILL.md`): rewritten benefit-forward. New tagline: "Sharper prompts. Grounded answers. Smarter cost routing — all automatic." Explicitly lists 3 user benefits (↑ Sharper prompts / ✓ Grounded answers / 💰 Cost routing). Explains prompt score (%) and Cal score for new users. Version reference corrected to 4.6.0. Replaces: "You sharpen the AI. The AI sharpens you." (tagline, no benefit statement).
- **Protocol 3 prompt improvement** (`co-dialectic/SKILL.md`): Drive mode now shows estimated score lift (e.g., `65% → ~88%`) alongside the rewritten prompt. Makes the gain visible, not just the mechanism.
- **Protocol 8 T2 footer** (`co-dialectic/SKILL.md`): `✓ checked` → `✓ Grounded — no hallucinations detected`. Outcome language replaces jargon.
- **Protocol 8 T3 footer** (`co-dialectic/SKILL.md`): `✓ reviewed by 2 models` → `✓ 2 independent models agreed — clean`. Outcome + agreement signal replaces process label.
- **Protocol 8 judge-panel parse signals** (`co-dialectic/SKILL.md`): matching language update for `final_verdict == "pass"` and pass-with-flag cases.
- **Hints footer new-user tier** (`co-dialectic/SKILL.md`): `(💡 "codi help" · "codi personas" · "Be Jony Ive")` → `(💡 Score improving. "codi help" to explore · "codi personas" to see all experts)`. Benefit-nudge replaces bare command list.
- **Protocol 11 agent-swarm status** (`co-dialectic/SKILL.md`): `agent-swarm:active` jargon removed → `💰 Routed` (user benefit language; fires once on fan-out, not every turn).

---

## [4.5.0] — 2026-05-05

**Codename:** P4 Four Failure Mode Fixes — semantic gates + agent lifecycle + product hygiene.

### Added

- **Semantic T3 classification** (`claude-code.py`): replaced keyword regex with Haiku API call (`claude-haiku-4-5-20251001`, max_tokens=5, timeout=8s). Keyword logic kept as fail-open fallback. Explicitly names canonical docs (BRIEF.md, CONSTITUTION.md, brain/identity/, campaign masters) as T3 in system prompt. Closes P4 weakness-seam: "Is this T3?" is a semantic question — keyword regex was the wrong gate type.
- **Background agent lifecycle manager** (`fish/scripts/agent_lifecycle.py`): new script. Commands: `register`, `check-dedup`, `poll`, `status`, `complete`. State: `~/.co-dialectic/agent-lifecycle.json` (atomic writes). Timeout ceiling 10 min → flags as stuck. Capacity error detection. File dedup: BLOCKs spawn when running agent owns overlapping target files.
- **Worktree isolation → force foreground** (`claude-code.py`): `isolation=worktree` agents now force `run_in_background=False`. Observed failure: worktree agents hung silently for 20+ min with no completion. Worktree git setup (branch creation, lock) can hang; foreground ensures immediate failure visibility.
- **Runtime-agnostic executor type registry** (`claude-code.py`): `CODI_EXECUTOR_TYPES` env var with three-way logic: unset=Claude Code defaults (`elite-code-writer`, `codex:codex-rescue`), `""`=disable executor special-casing, `"a,b"`=custom runtime list. Removes Claude Code hardcode from product definition.
- **Fish-swarm dispatch mandate table** (`fish-swarm/SKILL.md`): explicit MUST-spawn table for 7 task patterns. Added whale-inline anti-patterns section with 2026-05-05 observed examples (200-line Rumsfeld audit, gap analysis, prompt-sharpen absorbed inline). Litmus test codified.
- **Protocol 0 post-compaction re-init** (`co-dialectic/SKILL.md`): detects "previously invoked" in system-reminder, re-fires Protocol 0 + mandatory fish health probe. Fixes codi stopping mid-session after context compaction.
- **Plugin user-content gate** (`~/cyborg/rules/plugin-user-content-gate/HOW.sh`): structural gate scanning all `plugins/*/SKILL.md` for 10 forbidden user-specific patterns. Exempts legitimate attribution (frontmatter `author:`, `**Author:**`). Exit 0=PASS, 1=BLOCK.
- **Pre-commit hook** (`.githooks/pre-commit`): wires plugin-user-content-gate into `prompt-engineering-in-action` git commit lifecycle.

### Changed

- **waky-waky SKILL.md**: replaced `~/anand-career-os/` Tier 1-4 hardcoded load paths with Context Registry pattern (`~/.codialectic/context.json`). Added `Context Registry Contract` section with schema. Generalized worked examples to `/path/to/...` placeholders.
- **handoff SKILL.md**: replaced personal script paths and personal GitHub repo reference in hook JSON example with generic placeholders.
- **co-dialectic SKILL.md**: removed personal marketing "More from the Author" section from product definition.
- **Background dedup check** (`claude-code.py`): added file path extraction regex + `agent_lifecycle.py check-dedup` call before every background spawn.

---

## [4.4.8] — 2026-05-04

**Codename:** Revert OAuth hack — API key only, complexity not justified.

### Reverted

- **`judge_panel.py`**: removed `GOOGLE_BEARER_TOKEN` bearer token path — `generativelanguage.googleapis.com` does not accept ADC/user OAuth tokens (returns `ACCESS_TOKEN_SCOPE_INSUFFICIENT`). API key is the only supported path for this endpoint.
- **`co-dialectic-judge-panel-eval.yml`**: back to API key only (`GOOGLE_API_KEY`). Removed `GOOGLE_BEARER_TOKEN`. Cost ~$0.01/run; not worth the complexity.
- **`cyborg/scripts/check-oauth.py`** and **`git-push-token-refresh.py`**: deleted. Hook mechanism confirmed non-functional for this API.
- **`~/.claude/settings.json`**: removed SessionStart `check-oauth` hook and PreToolUse `git-push-token-refresh` hook.

---

## [4.4.7] — 2026-05-04

**Codename:** Hack-only CI — strip WIF scaffold, keep bearer-token hack clearly labeled.

### Changed

- **`co-dialectic-judge-panel-eval.yml`**: removed WIF/OIDC scaffold (dead weight — no cost saving vs API key). CI now has only the hack path: `GOOGLE_BEARER_TOKEN` (from push-time hook, subscription billing) with `GOOGLE_API_KEY` as fallback. `TODO` comment left in workflow pointing to WIF as the future keyless path.

---

## [4.4.6] — 2026-05-04

**Codename:** OAuth-first CI — OIDC/WIF primary path, bearer-token hack fallback.

### Added

- **`judge_panel.py` — OAuth bearer token support**: `_run_gemini_api()` now prefers `GOOGLE_BEARER_TOKEN` (OAuth bearer auth, subscription billing) over `GOOGLE_API_KEY` (pay-per-token). Token source is transparent to the code — works whether token came from OIDC/WIF (proper path) or from the local hook (hack).
- **`co-dialectic-judge-panel-eval.yml` — OIDC/WIF structure**: CI workflow now has `id-token: write` permission, a WIF auth step (activates when `WIF_IDENTITY_PROVIDER` + `WIF_SERVICE_ACCOUNT` secrets are set), and a bearer token extraction step. OIDC is the proper path; the `GOOGLE_BEARER_TOKEN` secret (from the hack) is the working fallback. `GOOGLE_API_KEY` kept as last resort.
- **`cyborg/scripts/check-oauth.py`** (SessionStart hook): warns at session start if ADC token is expired. Non-blocking.
- **`cyborg/scripts/git-push-token-refresh.py`** (PreToolUse/Bash hook, **labeled HACK**): intercepts `git push`, captures local ADC token, writes to `GOOGLE_BEARER_TOKEN` GitHub Secret. Lets CI use subscription billing instead of API billing. Non-blocking — push proceeds even if token unavailable.

### Architecture note

OIDC/WIF is the primary path (no stored secrets, proper keyless auth). The bearer-token hook is explicitly a hack — interim until WIF is configured. WIF setup instructions are inlined in the CI workflow. Once WIF is set up, delete `git-push-token-refresh.py` and the `GOOGLE_BEARER_TOKEN` secret for the Google lane.

---

## [4.4.5] — 2026-05-04

**Codename:** CI auto-escalate — judge panel eval fires automatically on judge panel code changes.

### Changed

- **`co-dialectic-judge-panel-eval.yml`**: auto-triggers on push/PR to `skills/judge-panel/**` or `tests/**` (not only on manual dispatch). Path-scoped so it doesn't run on every push — only when judge panel logic or eval corpus changes.
- **CI tiebreaker model**: uses `gemini-3.1-flash-lite-preview` as tiebreaker in CI (override via `GEMINI_CLI_PREMIUM_MODEL`) — `gemini-3.1-pro-preview` was timing out at 120s in headless runner. Timeout reduced to 30s (`JUDGE_PANEL_TIMEOUT_S=30`) to fail fast rather than hang.

---

## [4.4.4] — 2026-05-04

**Codename:** CI clean push — judge panel eval moved to on-demand workflow.

### Changed

- **CI restructure**: `co-dialectic-ci.yml` (push-triggered) no longer runs judge panel eval — keeps every push zero-cost. Judge panel eval moved to `co-dialectic-judge-panel-eval.yml` (`workflow_dispatch` only — run manually from Actions tab when needed). Separates "does it build?" from "does the cascade work?", which has API cost.

---

## [4.4.3] — 2026-05-04

**Codename:** CI judge panel green — API fallback for headless runner + ZeroDivisionError fix.

### Fixed

- **`judge_panel_eval.py` ZeroDivisionError** when `avg_cost_vs_naive_parallel_jury=0` (zero-cost run). Now prints `n/a (zero cost)` instead of crashing.
- **CI: judge panel eval now passes on GitHub Actions**. Added `pip install anthropic` step + `JUDGE_PANEL_API_FALLBACK_APPROVED=1` + `GOOGLE_API_KEY` / `OPENAI_API_KEY` secrets — enables API-fallback path when `gemini`/`codex` CLIs are not installed on the runner.

---

## [4.4.2] — 2026-05-04

**Codename:** CI full coverage — install smoke, fish tier breadth, judge panel corpus.

### Added

- **CI: install smoke test** (`--smoke-install`). Full `install.sh` run in a temp `$HOME`; verifies every skill lands at `~/.claude/skills/`, judge-panel hook present, hygiene skill correctly absent.
- **CI: fish gate tier coverage**. T0 (skip), T1, T2, T3 each exercised independently — confirms tier-routing code paths all return valid JSON verdicts.
- **CI: judge panel eval**. Runs `tests/judge_panel_eval.py` against the 8-case seeded-flaw corpus with `ANTHROPIC_API_KEY` secret. Catches cascade regressions.
- **CI: Claude CLI install step**. `npm install -g @anthropic-ai/claude-code` on ubuntu runner — enables section 17 (plugin install sandbox) which was previously warning/skipping.
- **GitHub Actions secret**: `ANTHROPIC_API_KEY` set on `Exponential-OS/prompt-engineering-in-action`.

---

## [4.4.1] — 2026-05-04

**Codename:** CI gate — co-dialectic ships its first GitHub Actions workflow.

### Added

- **`.github/workflows/co-dialectic-ci.yml`**. Triggered on push/PR to `plugins/co-dialectic/**`. Runs: `test-plugin.sh` (17-section suite: structure, JSON validity, SKILL.md format, version consistency across 4 files, marketplace sync, install sandbox), fish gate Python syntax compile checks (`HOW.py` + `hooks/claude-code.py`), fish gate stdin smoke-test with T1 payload. Zero CI → full coverage in one workflow.

---

## [4.4.0] — 2026-05-04

**Codename:** Self-contained fish — codi ships and wires its own fish gate. No cyborg dependency required.

### Added

- **`fish/` directory in plugin** (`plugins/co-dialectic/fish/`). HOW.py (Haiku pre-task gate engine) + `hooks/claude-code.py` (Claude Code PreToolUse adapter) now ship inside the plugin itself. Previously these lived only in `~/cyborg/rules/codi-fish-precheck/` — a cyborg-layer staging path not available on fresh installs.
- **`install.sh` fish gate wiring**. Both install paths (marketplace via `claude plugin install` and direct download) now call `install_fish_gate()` + `wire_agent_hook()` after skill install. Files land at `~/.claude/skills/co-dialectic/fish/`; the Agent PreToolUse hook is merged into `~/.claude/settings.json` via stdlib Python — no jq dependency.
- **`unwire_agent_hook()`** in uninstall path. Cleanly removes the fish gate hook from `~/.claude/settings.json` on uninstall.

### How it works

`install.sh` → downloads `fish/HOW.py` + `fish/hooks/claude-code.py` → wires `PreToolUse → Agent → python3 ~/.claude/skills/co-dialectic/fish/hooks/claude-code.py` into `~/.claude/settings.json`. Every subsequent `Agent()` spawn in Claude Code reads the actual task from `tool_input.prompt` (stdin JSON), infers stakes (T1/T2/T3), and runs Haiku as the fish before the sub-agent executes.

---

## [4.3.0] — 2026-05-04

**Codename:** Fish-mandatory-gate — codi fish-swarm is now a required pre-task gate, not an optional orchestration layer.

### Added

- **`codi-fish-precheck` cyborg rule** (`~/cyborg/rules/codi-fish-precheck/`). Tier router HOW.py fires Haiku as a lightweight fish before any Agent() spawn. T0 → skip. T1-T2 → Haiku pre-check (PASS/WARN/BLOCK). T3-T4 → escalate to Independent Verification Gate. Ships with AUDIT.py, WATCH.py, manifest.json, EXPERIMENTS/ledger.json.
- **PreToolUse hook on `Agent` tool** in `~/.claude/settings.json`. Every `Agent()` spawn in Claude Code now routes through `codi-fish-precheck` automatically — fish is mandatory, not opt-in.
- **`json-for-machine-files` cyborg rule** (`~/cyborg/rules/json-for-machine-files/`). BLOCK machine-pattern YAML in agent directories; enforce JSON (jq/jsonpath/stdlib-native) for all agent-managed configs. YAML acceptable only for human-authored configs (GitHub Actions, docker-compose).
- **`marketplace_managed` flag in workspace.manifest.yaml**. `co-dialectic` and `career-os-plugin` now carry `marketplace_managed: true` + `plugin:` fields, preventing skill-compiler.sh from overwriting marketplace installs from git repos.
- **skill-compiler.sh marketplace guard** (`~/anand-career-os/ci/skill-compiler.sh`). Checks `marketplace_managed` flag before copying from git repo; emits warning to use `claude plugin install` instead.

### Changed

- **`plugin.json` version** bumped `4.2.1` → `4.3.0`.
- **`install.sh` version** bumped `4.2.1` → `4.3.0`.
- **`co-dialectic/SKILL.md`** — frontmatter + Protocol 0 welcome banner bumped to `4.3.0`.

---

## [4.2.1] — 2026-04-30

**Codename:** Naming-collision fix — `claude plugin install co-dialectic@xos` now fully activates `codi on`.

### Fixed

- **Plugin naming-collision workaround.** Claude Code's plugin system does not register a skill whose directory name matches the plugin name. After `claude plugin install`, the main `co-dialectic/SKILL.md` was silently absent from `~/.claude/skills/`, causing `codi on` to fail. `install.sh` now curls the skill directly into `~/.claude/skills/co-dialectic/SKILL.md` immediately after a successful plugin install. The §17 smoke test validates this end-to-end.
- **`download_skills_direct()` helper.** New prompt-free fallback in `install.sh` for when `claude plugin install` is unavailable or the user opts out. Prevents the ANSWERS-stream token-consumption bug that caused skills to be silently skipped when falling back to direct download.
- **§17 CI check always-on.** Removed `--plugin-install` flag gate; §17 (plugin install sandbox) runs unconditionally with a `command -v claude` guard.

### Changed

- **`plugin.json` version** bumped `4.2.0` → `4.2.1`.
- **`install.sh` version** bumped `4.2.0` → `4.2.1`.
- **`co-dialectic/SKILL.md`** — frontmatter + Protocol 0 welcome banner bumped to `4.2.1`.

---

## [4.2.0] — 2026-04-30

**Codename:** Protocol 12 removal — clean boundary between codi kernel and workspace adapters.

### Removed

- **Protocol 12 — Hygiene Cycle** (`skills/hygiene/SKILL.md` + `example-session-end.json`) deleted.
  Root cause: Protocol 12 referenced `~/cyborg/*`, `~/anand-career-os/brain/`, and `git -C ~/cyborg` commands — all thewhyman-specific substrate paths inside a public open-source plugin. Violates Architecture Decision 2 (no cyborg substrate content inside co-dialectic SKILL.md).
  Hygiene (sweep/codify/reorg/merge/pull) is a workspace-adapter responsibility. Codi emits the `session_end.json` beacon; workspace adapters consume it and run their own hygiene. Codi does not prescribe the substrate.

### Changed

- **Protocol 8 — UX vocabulary cleanup.** Tier labels renamed from raw `T0-T4` notation to plain-English (`Safe → Private → Shared → Significant → Live`) at the user-facing surface. Internal tier classifier unchanged; only the user-visible language updated.
- **`plugin.json` version** bumped `4.1.0` → `4.2.0`. Description updated to remove hygiene cycle reference and adopt plain-English tier labels.
- **`install.sh` version** bumped `4.1.0` → `4.2.0`.
- **`handoff/SKILL.md`** — removed Protocol 12 hygiene-key from multi-protocol-write contract; schema note simplified.
- **`co-dialectic/SKILL.md` Protocol 4 forward-ref** — removed Protocol 12 hygiene pointer.
- **`ARCHITECTURE-DECISIONS.md`** — Decision 5 added: documents the removal, the principled boundary, anti-patterns, and the workspace-adapter pattern for future hygiene implementations.

### Architecture

- **Decision 5** codifies the kernel/adapter split: codi captures and emits (Protocol 9 beacon); workspace adapters decide how and where to persist. Any hygiene implementation ships as a workspace-registered hook consuming `session_end.json` — zero codi changes needed.

---

## [4.1.0] — 2026-04-27

**Codename:** Five-protocol release — Auto-Verify · Auto-Handoff · Honesty Selector · Agent-Swarm · Hygiene.

### Added — five new protocols (build → judge → revise → re-judge cycle)

- **Protocol 8 — Auto-Verify by Stakes** (`co-dialectic/SKILL.md` + `hallucination-detector/SKILL.md` + `judge-panel/SKILL.md` + `unknown-unknown/SKILL.md`). T0-T4 stakes-tier classifier (LLM-inferred, not regex) with auto-fire cascade: T2 = passive hallucination scan, T3 = cross-family judge-panel (Gemini Flash Lite + GPT-5.4 via fish-swarm; FAIL-HARD if no fish reachable), T4 = full cascade + canonical-claim verifier (dispatches to `career-os.outreach-fact-check` for biographical claims) + unknown-unknown adjacency surfacer + **explicit human "send"/"ship it"/"verified" confirmation REQUIRED before emit**. Plain-English status surface — user never sees raw tier labels. Default: ON every fresh session. Toggle: `codi verify on/off/status/why`. Advanced opt-out for T4: `codi t4-auto on` (session-scoped, RED warning). Closes the biographical-outreach near-miss class via auto-T4 on any career-claim artifact.

- **Protocol 9 — Auto-Handoff on Closure Detection** (`co-dialectic/SKILL.md` + `handoff/SKILL.md`). Auto-fires on session-closing words ("bye", "see you", "thank you", "handoff", "close session" — and natural-language equivalents). Writes a canonical session-end beacon at `~/.codialectic/hooks/session_end.json` (single multi-protocol JSON; per-protocol top-level keys: `"hygiene": {...}`, `"handoff": {...}`). Schema v1.0 — uuid-v4 session_id, model nested, honesty enum (`brutal`/`grounded`/`soft`).

- **Protocol 10 — Honesty Selector** (`co-dialectic/SKILL.md` + `calibration-auditor/SKILL.md`). Three postures: `honesty grounded` (default, session start), `honesty brutal` (maximum challenge, no softening), `honesty soft` (momentum-first, minor concerns held). Status-line indicator appended for non-default postures (`🔪 honesty:brutal`, `🤝 honesty:soft`). T3+ auto-downgrade: when `honesty soft` is active and the output is a high-stakes artifact, silently upgrades to grounded for that single response. Backwards-compat alias policy for one minor version: `tone:brutal` / `tone:soft` / `tone:grounded` accepted and remapped.

- **Protocol 11 — Agent-Swarm Default-On** (`co-dialectic/SKILL.md` + `fish-swarm/SKILL.md`). Replaces "fish swarm" terminology with "agent swarm" at the user surface. Auto-on at session start; user can disable with `codi swarm off` if too many parallel outputs are annoying. Sub-agent outputs skip Verify (Protocol 8); parent runs Verify ONCE on the synthesized top-level output at the seam where it meets the user/world (T4 fires at the seam, not inside sub-agents).

- **Protocol 12 — Hygiene Cycle** (`co-dialectic/SKILL.md` + `hygiene/SKILL.md`). Per-conversation immune cycle: **sweep + codify + reorg + merge + pull**. Operationalizes Constitution EMERGENT SYSTEM IMMUNITY invariant per unit-of-work. Closes the conversation by ensuring lessons land in `~/cyborg/*`, file sprawl is checked, brain-writes are merged + pushed, and the next conversation starts on fresh brain. Minimal 5-field schema in the session_end.json beacon; multi-protocol context note in example.

### Changed

- **Welcome banner version** bumped `v3.5.1` → `v4.1.0` across all SKILL.md files.
- **`hallucination-detector` / `judge-panel` / `unknown-unknown` skills** integrated as Protocol 8 dispatch targets (toggle controls applied at the protocol layer, not per-skill).
- **`calibration-auditor/SKILL.md`** (`3.1.0` → `3.1.1`): T3+ auto-downgrade interaction codified; LOW threshold tightened on brutal posture.
- **Plugin version** bumped: `4.0.0` → `4.1.0`.

### Discipline

All five protocols shipped through the build → judge → revise → re-judge cycle:
- P8: APPROVE 87/100 · P9: APPROVE 91/100 · P10: APPROVE 91/100 · P11: APPROVE 84/100 · P12: APPROVE 91/100.
- Post-merge: P10 had a v3.5.1 banner remnant (line 38 SKILL.md) — fixed in `e612afb`.
- Spec contradictions on Protocol 11 sub-agent verification reconciled in `cef3aa0` (pre-merge spec cleanup).

---

## [3.3.0] — 2026-04-24

**Codename:** Anti-drift. Command rename + swarm reasoning primitive.

### Added

- **Protocol 6 — Internal Swarm Escalation (AI-to-AI / AI-to-Self)** added to the core Co-Dialectic skill. Three rules: (1) self-correction via internal dialectic before touching Ground Zero invariants, (2) swarm escalation to Human Cyborg on stalemate instead of silent failure, (3) misunderstanding-as-growth (Platonic dialectic applied — extract generative value from API failures, peer surprises, user rejections). Merged from the Antigravity thread's swarm-reasoning spec (`WIP/career-os-product/feature-specs/co-dialectic-v3-mem0-integration-SPEC.md`). Forward-compatible: runs today via in-context recall; binds to Mem0 / Neo4j when the Docker swarm architecture is deployed.
- **Spec-first ownership contract.** `WIP/prompt-engineering-in-action-product/co-dialectic/01_SPECS/v3.3.0-SPEC.md` (private) defines: only the Co-Dialectic thread edits canonical SKILL.md files. Other threads propose via specs. Target-location skill files are auto-generated artifacts.

### Changed

- **Command prefix renamed `cod` → `codi`** across all six SKILL.md files. Four-letter prefix, phonetically unambiguous. Description still accepts `cod` as a trigger keyword for backward-compatibility; user-facing commands use `codi`. Brand name stays Co-Dialectic (the plugin registered as `co-dialectic` in the marketplace; unchanged).
- Plugin version: `3.2.1` → `3.3.0` (user-facing command surface changed).

### Infrastructure — anti-drift (workspace-level)

This ships on the **workspace** side (`anand-career-os`), not in the plugin repo:

- **`ci/skill-compiler.sh` NEW** — reads `workspace.manifest.yaml`, iterates `(skill, agent)` pairs, runs per-agent transformer, writes target with auto-generated banner + canonical-SHA stamp. Same pattern as `ci/mcp-compiler.sh`. Two transformers today: `claude-code` (identity copy) + `antigravity` (identity copy). Stubs for cursor / gemini-cli / codex / cowork / windsurf / cline / aider / roo warn pending v3.4.0 without silently failing.
- **`workspace.manifest.yaml` updated** — `antigravity` added to `distribute_to` enum for the co-dialectic skill. Ownership note inlined: only Co-Dialectic thread edits canonical.
- **Banner discipline** — generated target files carry `<!-- AUTO-GENERATED from <canonical> @<sha>. DO NOT EDIT. Edits overwritten on next sync. Propose changes via spec in WIP/... or edit canonical if you own it. -->`. Banner placed AFTER YAML frontmatter (not before — Claude Code's frontmatter parse requires `---` on line 1).
- **Drift problem resolved**: as of v3.3.0 compile, canonical content at `~/aiprojects/prompt-engineering-in-action/plugins/co-dialectic/skills/co-dialectic/SKILL.md` is mirrored to both `~/.claude/skills/co-dialectic/SKILL.md` (Claude Code) and `~/.gemini/antigravity/skills/co-dialectic/SKILL.md` (Antigravity) on every sync. Local edits at target locations die on next compile; banner warns.

### Deferred to v3.3.1 (docs-only, no skill behavior change)

- Main README "Try Now" install-prompt rewrite (two-path CDN URL + inline fallback + user-consent ask)
- "For Agents" CDN section restructured as per-runtime branch tree
- `docs/PROTOCOL.md` addendum documenting Protocol 6 + Mem0/Neo4j-on-Docker reference
- Chrome-extension teaser in web-AI path

Shipping docs separately so v3.3.0 lands today with the anti-drift infrastructure + command rename + Protocol 6 merge — user's stated top-priority value.

---

## [3.2.1] — 2026-04-24

**Docs + install fixes on top of v3.2.0.** Backwards compatible. No skill-level behavior changes.

### Fixed

- `install.sh`: the curl-one-line installer previously copied only the core `co-dialectic/SKILL.md` into directory-based tools (Claude Code, Antigravity). Users who did NOT go through the plugin marketplace were silently missing 5 of 6 skills (calibration-auditor, hallucination-detector, judge-panel, unknown-unknown, waky-waky). Rewrote install/uninstall flow around a shared `PLUGIN_SKILLS` inventory — all 6 skills now install together; judge-panel's `scripts/judge_panel.py` downloads and chmod+x's automatically.
- `install.sh` `--bg-check`: the background update checker greps `**Version:**` in SKILL.md, but v3+ SKILL files use YAML frontmatter (`version: "X.Y.Z"`). The check silently never fired. Now parses frontmatter first, legacy format as fallback.
- Main README: stale "Co-Dialectic v2.2.0" in the "Version and Update Nudges" section (3 minor versions behind) corrected to v3.2.0.
- Plugin README: license mis-stated as MIT (repo is AGPL-3.0), corrected. Files table expanded to list all 6 skills + the eval harness. "Architecture (v2.2+)" section rewritten for v3.
- Main README "Try Now" section: previously led with the gift-prompt path only — Claude Code users reading top-down ran `install.sh` instead of `/plugin install co-dialectic@thewhyman` and got the partial install described above. Now distinguishes three install paths by environment (Claude Code plugin / one-line curl / web-AI gift-prompt).

### Added

- `docs/PROTOCOL.md` — Phase 2 (Signal Phase) portable-contract spec. Canonical JSON shape for `judge-panel` output, the six-skill composition diagram, the minimum surfaces any agent runtime needs to expose to claim "Co-Dialectic-compatible." Published so the architecture — not just the code — becomes the durable artifact.

---

## [3.2.0] — 2026-04-24

**Codename:** Jury Beats Judge. Defense-in-Depth Part 2 thesis shipped as a runnable skill.

### Added — 2 base plugins (Scope D)

- **Plugin #4 — Judge Panel** (Core tier). Cross-family cascade-then-jury review. Two cheap cross-family small-fish judges (Gemini Flash + GPT-nano) run in parallel; if they agree with high confidence, the verdict stands. If they disagree or confidence is low, escalates to one expensive cross-family tiebreaker (default GPT-5.4). Returns JSON verdict + confidence + flags + juror breakdown + cost. Stdlib Python only (`urllib`) — no SDK dependency. Triggers: `judge-panel`, `jury beats judge`, `cross-family review`, `review with a panel`. Ships with reproducible eval harness (`tests/judge_panel_eval.py`) and 8-case seeded-flaw corpus. Constitution anchor: Ground Zero — Independent Verification Gate + Model-Diversity sub-mandate; P0.5 (Boundary Self-Awareness); P22 (Boundary-First Qualification).
- **Plugin #3 — Hallucination Detector** (Core tier). Pre-flight risk-domain classification (factual / legal / medical / financial / code / citation / creative / summarization) + post-flight hallucination scoring that delegates to `judge-panel`. Surfaces grounding suggestions before HIGH-risk prompts ship; maps the cascade verdict onto a 0-100 hallucination risk score with `✓/~/⚠ Hall` status-line label. Constitution anchor: Ground Zero — Data Integrity; P13 (real-world stakes); P0.5 (Boundary Self-Awareness — training-cutoff boundary).

### Eval results (empirical receipts)

`tests/RESULTS.md`, 8-case seeded-flaw corpus, real cross-family API calls:
- Accuracy: **100% (8/8)** · F1 (fail class): **1.000** (P=1.000, R=1.000)
- Panel agreement rate: 75% · escalation rate: 25%
- Total eval cost: **$0.00295** · ~0.037¢ per check · **7.5× cheaper** than a naive parallel Opus jury

### Changed

- Plugin manifest version: `3.1.0` → `3.2.0` (`plugins/co-dialectic/.claude-plugin/plugin.json`) + marketplace manifest.
- `install.sh`: `VERSION="3.0.0"` → `VERSION="3.2.0"`; background update-check now parses the YAML-frontmatter `version:` field (v3+ format) with legacy-`**Version:**` fallback.
- Plugin README (`plugins/co-dialectic/README.md`): lists all 6 skills; license corrected MIT → AGPL-3.0.
- Main README: `Try Now` section now distinguishes three install paths (Claude Code `/plugin install`, one-line curl, gift-prompt for web-AI); `What's New in v3.2.0` callout; `Version and Update Nudges` v2.2.0 → v3.2.0.

### Public artifacts

- Release tag: `v3.2.0` on `origin/main`
- Public repo: `github.com/thewhyman/prompt-engineering-in-action`
- Accompanying article: Defense in Depth, Part 2 — "Jury Beats Judge" (shipped 2026-04-23 on Substack)

---

## [3.1.0] — 2026-04-19

**Codename:** Observer. First release of the Co-Dialectic **wire protocol** base plugins.

v3.1 re-frames Co-Dialectic from a single SKILL into the open wire protocol for human-AI interaction — the HTTP of AI. Conversations flow through a pluggable middleware chain of observers. See the xOS architecture taxonomy (`xOS-product/ARCHITECTURE-TAXONOMY.md`) for the full layer stack: Constitution → Co-Dialectic wire → AgencyOS specialist library → xOS audience-scoped products.

This release ships the first three Soul + Continuity tier base plugins on top of the existing prompt-sharpening core.

### Added — 3 base plugins (Scope C)

- **Plugin #12 — Waky Waky** (Continuity tier). Session-reincarnation ritual. Triggers: `waky waky`, `reincarnate`, `wake up the swarm`, `restore context`. Loads Constitution, identity, root handoff, per-WIP handoffs, and conversation-relevant people/company files in a single invocation. Confirms with a compact status block — never auto-summarizes context. Honors scope boundaries (P12). Constitution anchor: Session Handoff Protocol; P15.
- **Plugin #8 — Calibration Auditor** (Soul tier). Passive observer that enforces the Zero-Flattery Ground-Zero invariant. Scans draft responses for HIGH-severity sycophancy ("Great question", "You're absolutely right", "Most productive session"), MEDIUM-severity filler ("Happy to help", "Of course"), and LOW-severity overuse ("Totally", "For sure"). Strips flattery inline, surfaces a compact audit flag, preserves substance. Interacts with `cod tone` settings. Constitution anchor: Ground Zero — Zero Flattery.
- **Plugin #7 — Unknown Unknown** (Soul tier). Rumsfeld Matrix agent. Triggers: `unknown unknowns`, `cross-pollinate`, `N-dimensional extraction`, `what am I missing`. Scans MEMORY indices, `workspace.manifest.yaml`, active WIPs, and conversation context to enumerate 5-7 named adjacency slots (brand, framework, ritual trigger, hiring filter, marketing hook, product feature, IP, Constitution principle, persona, relationship). Surfaces — never auto-writes. Constitution anchor: Meta-Learning; Epistemic Foraging; Co-Education Flywheel.

Each plugin ships as a single SKILL.md under `plugins/co-dialectic/skills/<plugin-name>/` with an embedded "How to verify" section — concrete trigger commands and expected outputs for post-merge verification.

### Changed

- Plugin manifest version: `3.0.0` → `3.1.0` (`plugins/co-dialectic/.claude-plugin/plugin.json`).
- Marketplace manifest version: `3.0.0` → `3.1.0` (`.claude-plugin/marketplace.json`).

### Roadmap context

v3.1 Scope C ships the 3 plugins above. Plugins #1 (Prompt Improver), #2 (Persona Detector), and #6 (Status Line Renderer) already exist in the core `co-dialectic` SKILL. Plugins #3 (Hallucination Detector), #4 (Judge Selector), #5 (Beacons Emitter) are spec'd in `codi-v3.1-spec.md` and ship as their implementations stabilize. See `BASE-PLUGINS-V3.md` for the full 17-plugin roadmap across 5 tiers (Core 6 · Soul 5 · Continuity 3 · Kinetic 2 · Privacy 1).

---

## [3.0.0] — 2026-04-14

Tagged release of Co-Dialectic v3 foundation — prompt-sharpening core with persona system, context health monitoring, gamification, tone selector, and SKILL.md thin-core / README CDN architecture. This was the last release before the wire-protocol re-framing.

---

## Older

Pre-3.0 history lives in git tags and commit log. `git log --oneline --tags` for the timeline.

---

## [5.4.1] - 2026-12-20 - the OpenRouter jury lane works when Codex is not logged in (XOS-521 follow-up)

- **Root cause of "OpenRouter 400/429/403, then codex login failure":** under strict ZDR the free pool is one usable chat family (`z-ai/glm-5.3:free`) plus `scaledown/toolcall*:free`, which are constrained-decoding models that only return tool choices and always HTTP 400 on a chat prompt. The panel counted scaledown as the second family, every run failed that lane, and the whole panel fell back to agy + codex, which is dead without `codex login`. The 403 on the paid tiebreaker is a per-key spend limit of $0 (account setting, not code).
- **Fix:** `isChatJudgeCapable` excludes toolcall/no-`max_tokens` models from free and paid judge pools. When only one usable OpenRouter family exists (or one lane fails), the panel pairs the surviving OpenRouter lane with agy (Google) as `panel_source: "openrouter-agy-hybrid"` and never touches codex. agy + codex remains the fallback only when OpenRouter yields nothing.
- Tests: 107 pass (was 105), fixtures no longer use toolcall models as chat judges.

---

## [5.4.2] - 2026-12-20 - retry the free lane on an upstream 429/503 (XOS-521 follow-up)

- `z-ai/glm-5.3:free` intermittently returns 429 "temporarily rate-limited upstream" (provider shared pool overloaded, not the key's 50/day quota), which dropped the panel back onto the dead codex lane. OpenRouter calls now retry twice (2s, 4s backoff) on a 429 before the lane is reported down.

---

## [5.4.3] - 2026-12-20 - a known-down local lane is skipped and named, not spawned (XOS-521 follow-up)

- **Finding:** routing already tries OpenRouter first (free strict-ZDR, then paid OpenRouter) and only then agy/codex. The tiebreaker still ended with no verdict because, under strict ZDR, the free pool holds ONE chat family (z-ai). Stage 1 pairs it with agy (google), so a tiebreaker needs a third family: paid OpenRouter (403 on a $0-limit account) or codex (not logged in).
- **Change:** the tiebreaker consults the capability detector and skips a CLI lane already known to be down, flagging `CLI_LANE_SKIPPED:<family>` and recording a down-lane reason, instead of spawning it to rediscover the failure. The no-verdict error now names the skipped lanes and the families already used in stage 1.
- **Not changed:** strict ZDR is not relaxed. A third eligible family needs `codex login`, OpenRouter credit, or an explicit ZDR decision by the operator.
- Tests: 108 pass (was 107).

---

## [5.5.0] - 2026-12-22 - router lanes: Cloudflare, Groq, Cerebras, Nebius join the cascade (XOS-521)

- **Finding:** the jury was "blocking everything" because OpenRouter's free strict-ZDR pool holds exactly one text model (`z-ai/glm-5.3:free`, one family). A two-family free panel could rarely form, the paid tier needed credit, and the agy/codex fallback was down whenever `codex login` lapsed. Verified live 2026-12-22 against `/api/v1/endpoints/zdr` (research: `WIP/xOS-platform/research/2026-12-22-jury-router-comparison.md` in the workspace repo).
- **Change:** four OpenAI-compatible router lanes (Cloudflare Workers AI, Groq, Cerebras, Nebius Token Factory) cascade after OpenRouter and BEFORE agy/codex, for both the small-fish panel (`panel_source: "router-cascade"`) and the tiebreaker (`tiebreaker_tier: "router-cascade"`). Families are derived to match OpenRouter's author prefixes, so stage-1 family exclusion works across lanes.
- **Cloudflare Workers AI is the primary router lane** (default `JURY_ROUTER_ORDER` starts with `cloudflare`); paid models are allowed, nothing restricts it to free.
- **Strict ZDR is an explicit attestation, not an assumption.** None of these routers publishes a machine-readable ZDR catalog. A lane runs only when its key is set AND `JURY_<ID>_ZDR=1` records that the operator confirmed the no-retention setting/contract. No attestation, no request, no prompt leaves the machine.
- **No model pins.** Models come from live `GET <base>/models`, or from the operator's `JURY_<ID>_MODELS` list (needed for Cloudflare, whose OpenAI-compat model listing is unverified).
- Env: `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`, `GROQ_API_KEY`, `CEREBRAS_API_KEY`, `NEBIUS_API_KEY`; `JURY_ROUTER_ORDER` (default `cloudflare,groq,cerebras,nebius`). Read from `process.env` -> `~/.co-dialectic/.env` -> `$CYBORG_WORKSPACE_ENV`.
- **Not verified live:** no router keys were available when this shipped; the lanes are covered by injected-fetch tests only. First real run per router is the live test.
- **Known gap:** router-lane cost is reported as 0 (Nebius draws on prepaid credit once the free credit ends).
- Tests: new `router_lanes.test.ts` (8), attestation gate mutation-checked.
- **Fix-and-rejudge, ON BY DEFAULT**: owner requirement 2026-12-22, default-on confirmed 12:26 PM PT. Opt out with `--no-auto-fix` or `JURY_AUTOFIX=0`. `final_verdict` under auto-fix describes the REVISED draft; `fix_loop.original_verdict` is the verdict on the draft as submitted, and the task-completed judge gate passes `--no-auto-fix` so it keeps judging the artifact as submitted. Judges return `required_fixes` tagged `changes_meaning`; non-meaning fixes are applied by a fixer lane and the jury re-runs, bounded (default 2 rounds, max 5). Any fix that would change meaning, thesis or framing is never applied: held in `fix_loop.held_for_owner`, CLI exit 4. Fail-closed classification (only boolean `false` applies; disagreement or missing holds). New `autofix.ts`, `autofix.test.ts` (20 tests; both the meaning guard and the round bound mutation-checked).

---

## [5.5.1] - 2026-12-22 - no default path inside one person's home directory (XOS-521)

- The marketplace validator rejected 5.5.0: `jury_panel.ts` defaulted the workspace env file to a path in the author's home directory (a leak and a product bug on every other machine; the pattern predates 5.5.0 in `resolveOpenRouterKey` and was copied into the router settings reader). Both now go through one helper with **no default**: the file is used only when `CYBORG_WORKSPACE_ENV` is set (process env, then `~/.co-dialectic/.env`).
- **Migration:** if your keys live in a workspace `.env`, add `CYBORG_WORKSPACE_ENV=<path>` to `~/.co-dialectic/.env`.

---

## [5.6.0] - 2026-12-22 - lane priority: free routers, paid routers, local, cascading escalation (XOS-521)

Owner rule (Anand, 12:45 PM PT): "prioritize routers (free first, then paid), local, then cascading escalation when only 2 models available."

- **Encoded as `LANE_PRIORITY`** in `jury_panel.ts`; the small panel and the tiebreaker both walk it. Free lanes (OpenRouter free + routers with tier `free`) are exhausted before any paid lane; paid lanes before agy/codex; local before escalation.
- **Router tiers.** Cloudflare, Groq, Cerebras default to `free`; Nebius to `paid`; `JURY_<ID>_TIER` overrides. Tier beats lane order. Cloudflare leads the default lane order (`cloudflare,openrouter,groq,cerebras,nebius`); `openrouter` is now a lane in that list.
- **Paid OpenRouter now serves the small panel too** (it previously only served the tiebreaker), and is costed.
- **New last tier, cascading escalation.** With only two families reachable the tiebreaker used to return `TIEBREAKER_NO_DISTINCT_FAMILY` (exit 3, "not reviewed"). It now re-asks a judged family with a different, more capable model, flagged `TIEBREAKER_TIER:cascading-escalation` + `TIEBREAKER_SAME_FAMILY:<family>`. It is explicitly not a third opinion. Two older tests pinned the old give-up behavior and were updated.
- **Safety fix to default-on auto-fix:** top-level `final_verdict` / `final_confidence` are now ALWAYS the judgment of the draft as submitted (5.5.x reported the REVISED draft's verdict). A gate that reads `final_verdict` (the `human-judgment-primacy` Stop hook does, via `--silent`) could otherwise have been told `pass` about text the loop had rewritten. The revised outcome is in `fix_loop.revised_verdict` / `revised_confidence` / `revised_artifact`.
- Unchanged: auto-fix default-on (`--no-auto-fix` / `JURY_AUTOFIX=0`), the fail-closed meaning guard, the 35% drift guard.
- Tests: new `lane_priority.test.ts` (16); the order and the escalation tier are each mutation-checked.

