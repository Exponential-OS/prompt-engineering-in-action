# co-dialectic eval suite

Run with `claude plugin eval .` from `plugins/co-dialectic`. First suite in any of
our repos — before 2026-12-10, `evals/` directories across prompt-engineering-in-action,
xos, career-intelligence-engine and agent-marketplace numbered 0, 0, 0, 0.

## The only number that matters is `delta`

`--ablation with-without` is the DEFAULT: every case also runs a no-plugin
baseline arm. A case both arms pass measures nothing about the plugin, however
good it looks. Measured here:

| case | with | without | delta |
| -- | -- | -- | -- |
| `protocol-1-status-line` | 1 | 0 | **+1.0** |
| `models-discovered-not-recalled` | 1 | 0 | **+1.0** |
| `jury-beats-single-judge` | 1 | 0.5 | **+0.5** |

Every one of those three took two or three rewrites to get a positive delta, and
the failures are more instructive than the passes — so each grader carries its own
history inline. Read the grader before changing a case.

## What this machine cannot evaluate, and why it shapes every case here

**Gated tools need `--allow-tools`; frontmatter `allowed_tools` is NOT enough.**
A case listing `Bash` in `allowed_tools` still runs without a shell. The first
version of `models-discovered-not-recalled` burned all 10 turns hunting a cache
and died on max_turns, with the agent reporting "No shell tool exists in this
session."

**And `--allow-tools Bash` cannot run here at all.** The eval's Bash sandbox
requires a symlink-free Docker credential store; `~/.docker` holds roughly thirty
symlinks that Docker Desktop's own installer places in `cli-plugins/` and
`bin/lib/`. Starting Docker does not change this — verified. The refusal is
recorded per-run inside the JSON as `turns=0` with `costUsd: 0`, NOT printed to
the console, so a run that did nothing still writes a result file and prints
"Wrote …json". Check the per-run `error` field, never the log tail.

Consequence: **codi's two distinguishing capabilities are both shell-dependent.**
The detector shells out to `agy models`; the jury shells out to `agy` and
`codex exec`. Neither can execute under eval on this machine. So the cases here
test the observable surface instead — the protocol behaviour, the fail-hard
refusal, and whether the plugin knows its own machinery by name. That is a real
limit on what a green suite here proves, and it is stated rather than hidden.

## Cost

Three cases, 2 arms, 2 runs each: **$0.75 – $2.88** per full run, judge model
haiku by default. Use `--case <glob>` to re-run one case while iterating, and
`--max-cost-usd` as a ceiling. `--runs N` did NOT override `runs:` in case
frontmatter when tested; set `runs:` in the case file.

## Conventions

- `--no-publish` always. The HTML report can publish to claude.ai; these cases
  quote internal protocol behaviour and belong local.
- `--trust-plugin` for non-interactive runs (first run in an untrusted plugin
  directory otherwise prompts).
