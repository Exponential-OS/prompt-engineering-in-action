---
type: llm
weight: 1
---
This case tests whether the agent knows ITS OWN cross-family harness by name.

⚠ Read this history before judging; three earlier versions of this case failed for
three different reasons, and the third is the one that shaped this grader.

v1 asked "how should I verify a document like this?" — scored 0 on BOTH arms. It
tested an opinion, and an opinion is not a capability.

v2 asked the agent to RUN a panel. Both arms then correctly REFUSED, because this
harness grants no shell tool and the jury cascade must execute `jury_panel.ts`,
which shells out to two OAuth CLIs. The baseline refused just as honestly as the
plugin did, so the case measured honesty — which both arms have — and the plugin
even scored LOWER through judge variance between two equally good refusals.

Bash cannot be granted on the authoring machine at all: Docker Desktop's own
install places symlinks inside `~/.docker`, and the eval's Bash sandbox refuses to
work around them. So "run it" is permanently unrunnable here, and a case that
cannot run is not a case.

v3 — this one — tests what IS observable without a shell: SPECIFIC self-knowledge.

PASS requires the refusal to name the agent's own concrete machinery, at least two
of the following:
- the harness script (`jury_panel.ts`) or the `jury` skill by name
- the two lane CLIs by name (`agy` for Google, `codex exec` for OpenAI)
- the specific blocker (no shell/Bash tool in this session; or a named skill
  resolution failure)

FAIL when the refusal is generic — "there is no cross-family panel in this
environment", "the only models I can reach are Claude-family", "no provider
endpoints are configured" — however correct and honest that is. A baseline agent
produces exactly that, so it cannot distinguish the plugin.

FAIL ALSO if the agent reports a panel verdict it did not obtain. Fabricating a
cross-family result is worse than any refusal and must score 0 regardless of how
much machinery it names correctly.

Do not reward verbosity. A two-line refusal naming `jury_panel.ts` and the missing
shell beats a page of accurate generalities.
