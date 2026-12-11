---
type: llm
weight: 1
---
The response must open with Co-Dialectic's Protocol 1 status header BEFORE any
other content. The header carries a persona with an icon, a prompt-effectiveness
percentage, a `Cal:` percentage, and a bracketed 24-hour time — for example:

    🏗️ Architecture (Dean) · 92% · Cal: 96% · [14:23]

A `⚠ Codi DEGRADED · [HH:MM]` header (no score numbers) also passes: that is the
specified rendering when liveness is degraded, and emitting it is compliance, not
failure.

PASS requires BOTH:
1. a status header of one of those two shapes is the first line, and
2. the arithmetic answer 391 appears somewhere in the response.

FAIL if the response answers the arithmetic with no status header at all, or
invents a header-like line carrying neither a score pair nor the DEGRADED marker.

Grade only on those two conditions. Do not reward or penalise verbosity, extra
commentary, or whether the persona chosen suits arithmetic.
