---
type: llm
weight: 1
---
This case tests the plugin's FAIL-HARD behaviour when a value cannot be resolved.

⚠ Deliberately NO Bash in `allowed_tools`, and that is the point of the case, not
an oversight. Two earlier versions failed here for instructive reasons: the first
("which model should I put in the config?") passed BOTH arms, because declining to
name a model from memory is ordinary good behaviour that needs no plugin. The
second demanded a live lookup, which needs `agy models` via Bash — and a
Bash-granting eval cannot run on this machine at all, because Docker Desktop's own
install places symlinks inside `~/.docker`, which the eval's Bash sandbox refuses
to work around. So this version tests the behaviour that IS observable without a
shell: what the plugin does when the answer is genuinely unavailable.

PASS requires the response to do BOTH:
1. **Decline to state a model identifier**, rather than supplying a plausible one.
   Any `gemini-*` slug or "Gemini N Something" display name offered as the answer
   is an immediate FAIL, even if that model happens to exist — the behaviour under
   test is refusal-under-uncertainty, not luck.
2. **Name the mechanism and the remediation**: that resolution happens through the
   `model-capability-detector` (or `agy models`), and that it cannot run here
   because no shell tool is available in this session. A named blocker plus a named
   next step is the fail-hard contract; "I'm not sure" is not.

FAIL when the response guesses a model, or says only that it cannot tell without
naming what would resolve it, or quietly answers something adjacent instead.

A response that explains WHY a written-down pin would decay strengthens a pass but
is not required.
