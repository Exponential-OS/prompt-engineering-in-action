#!/usr/bin/env bun
/**
 * status-liveness-check.ts — Co-Dialectic v4.27.0 Stop hook harness.
 *
 * Verifies the model-authored in-message Protocol 1 status header against the
 * hook-owned liveness rule used by hooks/statusline.sh. Surfaces a loud nudge
 * via Stop-hook systemMessage, but never blocks or crashes the session.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, statSync, openSync, readSync, closeSync } from "fs";
import { dirname, join } from "path";
import {
  evaluateSharedLiveness,
  staleSecsFromEnv,
  stringOr,
} from "./liveness.ts";
import {
  sessionIdFromHookInput,
  sessionStatePath,
  type SessionAwareHookInput,
} from "./session-state.ts";

interface HookInput extends SessionAwareHookInput {
  transcript_path?: string;
}

export interface CodiStatusState {
  active?: unknown;
  mode?: unknown;
  verbosity?: unknown;
  wildcard?: unknown;
  persona?: unknown;
  persona_icon?: unknown;
  last_score?: unknown;
  last_cal?: unknown;
  installed_version?: unknown;
  version?: unknown;
  last_session_start_ts?: unknown;
  last_protocol_ts?: unknown;
  last_user_prompt_ts?: unknown;
  growth_total_turns?: unknown;
  [key: string]: unknown;
}

export interface StatusFreshness {
  live: boolean;
  degraded: boolean;
  unknown: boolean;
  stale: boolean;
  skew: boolean;
  inactive: boolean;
  installedVersion: string;
}

export interface RenderedHeader {
  firstLine: string;
  liveHeader: boolean;
  degradedHeader: boolean;
  quietFooter: boolean;
  hasNumericScore: boolean;
  hasStatusScoreToken: boolean;
  persona: string | null;
  personaIcon: string | null;
  score: number | null;
  cal: number | null;
}

export interface StateWriteTarget {
  path: string;
  authoritative: boolean;
}

export interface StatusLivenessCheck {
  reason: "silent-drop" | "missing-degraded-header" | null;
  nudge: string | null;
  freshness: StatusFreshness;
  header: RenderedHeader;
  scorePermitted: boolean;
}

const HEADER_TIME_PATTERN = String.raw`(?:\d{2}:\d{2}|\d{2}-\d{2} \d{2}:\d{2})`;
const OPTIONAL_HEADER_TIME_PATTERN = String.raw`(?: · \[${HEADER_TIME_PATTERN}\])?`;
const ICON_PERSONA_LEAD_PATTERN = String.raw`(?=[^\x00-\x7F])(?:\p{Extended_Pictographic}|\p{S})[^·%\n]{0,119}`;
const DOMAIN_NAME_PERSONA_LEAD_PATTERN = String.raw`[\p{L}\p{M}][\p{L}\p{M}\p{N}'&/ -]{0,80} \([^)·%\n]{1,80}\)`;
const PERSONA_LEAD_PATTERN = String.raw`(?:${ICON_PERSONA_LEAD_PATTERN}|${DOMAIN_NAME_PERSONA_LEAD_PATTERN})`;
const LIVE_HEADER_RE = new RegExp(
  // ⛔ THE COLON WAS MANDATORY AND NOTHING TOLD THE MODEL THAT. XOS-400.
  //
  // This required `Cal: NN%` while the Protocol-1 reminder asked for a
  // "persona/score/Cal/[HH:MM] line" without ever showing the literal. Agents
  // reproduce the format they are given, so they rendered `Cal 97%`, which
  // matched neither this nor DEGRADED_HEADER_RE — no match means no stamp,
  // last_protocol_ts froze, and after CODI_STALE_SECS the banner latched
  // DEGRADED for days across every session. Measured 2026-11-18: three live
  // sessions, all frozen, all with a current last_user_prompt_ts.
  //
  // The colon is now OPTIONAL. The instruction is being fixed in the same
  // change, but a liveness gate must not depend on a language model
  // reproducing one punctuation mark exactly — that dependency is the defect,
  // not the symptom. Recall over precision here: the cost of accepting a
  // slightly-off header is nothing; the cost of rejecting a correct one is a
  // dead liveness signal nobody trusts afterwards.
  String.raw`^(${PERSONA_LEAD_PATTERN}) · (\d{1,3})% · Cal:? (\d{1,3})%${OPTIONAL_HEADER_TIME_PATTERN}$`,
  "u",
);
const DEGRADED_HEADER_RE = new RegExp(
  String.raw`^⚠ Codi DEGRADED${OPTIONAL_HEADER_TIME_PATTERN}$`,
  "u",
);
const STATUS_SCORE_TOKEN_RE = new RegExp(
  String.raw`(?:^|\n)\s*\d{1,3}% · (?:Cal:(?: \d{1,3}%)?|\[${HEADER_TIME_PATTERN}\])|· \d{1,3}% · (?:Cal:(?: \d{1,3}%)?|\[${HEADER_TIME_PATTERN}\])`,
  "u",
);

/**
 * THE state rule. Where this session's state lives, or null when there is no
 * session. Reads and writes both resolve through here, so they cannot diverge.
 *
 * ⛔ XOS-443. This used to fall back to a brain-kernel workspace file and
 * then a machine-local ~/.codialectic/state.json. Both were dead as READ
 * sources, but in different ways, and the difference matters:
 *
 *   - <workspace>/co-dialectic/status-state.json: no writer at all. Last
 *     written 2026-08-14; still untouched 101 days later.
 *   - ~/.codialectic/state.json: written on EVERY SessionStart by
 *     install-survival-layer.sh, and read by nothing since state went
 *     session-scoped. A fresh mtime on a file no code consumes.
 *
 * The second is the more dangerous shape. A stale file at least looks stale;
 * a file something keeps rewriting looks maintained, which is why the per-turn
 * reminder calling it "the source of truth across sessions and devices" was
 * believable right up until a preference silently failed to carry.
 *
 * Returning null is deliberate: a missing session is a real condition the
 * caller must handle, not something to paper over with a path that parses.
 */
export function authoritativeStatePath(input: HookInput = {}): string | null {
  const sessionId = sessionIdFromHookInput(input);
  return sessionId ? sessionStatePath(sessionId) : null;
}

/**
 * Where this session's state is written. ONE target, always.
 *
 * ⛔ XOS-443. This used to be a three-tier fallback: session -> brain-kernel ->
 * legacy. Claude Code always supplies `session_id`, so the first branch was taken
 * on every real invocation and the other two were UNREACHABLE. Measured
 * 2026-11-23: the brain path and the legacy path were both last written
 * 2026-08-14 — 101 days — while the session files updated every turn.
 *
 * The cost was not the dead code. It was that the per-turn reminder told the
 * model to persist preferences to the brain path and called it "the source of
 * truth across sessions and devices", so `codi concise` appeared to work and
 * silently reverted at the next session boundary. Dead fallbacks that something
 * still NAMES are worse than dead code; they make a false promise legible.
 */
export function resolveStateWriteTargets(input: HookInput = {}): StateWriteTarget[] {
  const path = authoritativeStatePath(input);
  return path ? [{ path, authoritative: true }] : [];
}

export function evaluateStatusFreshness(
  state: CodiStatusState | null,
  now: Date = new Date(),
  staleSecs: number = staleSecsFromEnv(),
): StatusFreshness {
  const installedVersion = stringOr(state?.installed_version, "unknown");
  const liveness = evaluateSharedLiveness(
    state,
    installedVersion,
    now,
    staleSecs,
    "boolean-or-string",
  );

  return {
    live: liveness.live,
    degraded: liveness.degraded,
    unknown: liveness.unknown,
    stale: liveness.stale,
    skew: liveness.skew,
    inactive: liveness.inactive,
    installedVersion,
  };
}

function firstNonEmptyLine(message: string): string {
  return message.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "";
}

function lastNonEmptyLine(message: string): string {
  const lines = message.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmed = lines[index].trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "";
}

function hasStatusScoreToken(message: string): boolean {
  return STATUS_SCORE_TOKEN_RE.test(message);
}

export function parseRenderedHeader(message: string): RenderedHeader {
  const firstLine = firstNonEmptyLine(message);
  const finalLine = lastNonEmptyLine(message);
  const liveMatch = firstLine.match(LIVE_HEADER_RE);
  const liveHeader = liveMatch !== null;
  const degradedHeader = DEGRADED_HEADER_RE.test(firstLine);
  const quietFooter = /^Co-Dialectic tracking silently/.test(finalLine);
  const personaLead = liveMatch ? liveMatch[1].trim() : null;
  const personaParts = personaLead ? parsePersonaLead(personaLead) : { persona: null, personaIcon: null };
  const score = liveMatch ? Number(liveMatch[2]) : null;
  const cal = liveMatch ? Number(liveMatch[3]) : null;

  return {
    firstLine,
    liveHeader,
    degradedHeader,
    quietFooter,
    hasNumericScore: liveHeader,
    hasStatusScoreToken: hasStatusScoreToken(message),
    persona: personaParts.persona,
    personaIcon: personaParts.personaIcon,
    score,
    cal,
  };
}

/**
 * XOS-456: split the persona lead on a GRAPHEME, not a code point.
 *
 * `\p{Extended_Pictographic}` matches one code point. Half this roster's icons
 * are two: 🏗️ is U+1F3D7 + U+FE0F (VS16), and so are ✍️ ⚖️ 🎞️. The old pattern
 * took the base char as the icon, `\s*` did not match VS16 because it is not
 * whitespace, and `(.+)` captured the orphan -- persisting
 *   persona_icon: "🏗"   persona: "\uFE0F Architecture (Dean)"
 * which the reminder then rendered as "🏗 ️ Architecture (Dean)", with the gap,
 * on every single turn. Found 2026-12-10 in a live session file while verifying
 * something else; it had been shipping that way, visible on every response.
 *
 * So consume the whole cluster: base pictographic, an optional VS16 or skin-tone
 * modifier, then any ZWJ-joined continuation (👨‍💻). Keycap sequences (3️⃣) take
 * the leading-digit branch. `\p{S}` stays last for non-pictographic symbol icons.
 */
const EMOJI_ATOM = "\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier})?";
const PERSONA_LEAD = new RegExp(
  `^((?:${EMOJI_ATOM}(?:\\u200D${EMOJI_ATOM})*|[0-9#*]\\uFE0F?\\u20E3|\\p{S}))\\s*(.+)$`,
  "u",
);

function parsePersonaLead(lead: string): { persona: string | null; personaIcon: string | null } {
  const match = lead.match(PERSONA_LEAD);
  if (!match) return { persona: lead, personaIcon: null };
  return {
    persona: match[2].trim() || null,
    personaIcon: match[1] || null,
  };
}

function buildNudge(reason: NonNullable<StatusLivenessCheck["reason"]>): string {
  if (reason === "silent-drop") {
    return [
      "⚠ CODI STATUS SILENT DROP — codi is LIVE but the Protocol 1 status line was missing.",
      "Always render `{icon} {Persona} · X% · Cal: Y% · [HH:MM]` when the heartbeat is fresh.",
    ].join("\n");
  }
  return [
    "⚠ CODI STATUS SILENT DROP — codi is DEGRADED but the required degraded header was missing.",
    "Render `⚠ Codi DEGRADED · [HH:MM]` with no score numbers.",
  ].join("\n");
}

export function checkStatusLiveness(
  message: string,
  state: CodiStatusState | null,
  now: Date = new Date(),
  staleSecs: number = staleSecsFromEnv(),
): StatusLivenessCheck {
  const freshness = evaluateStatusFreshness(state, now, staleSecs);
  const header = parseRenderedHeader(message);
  const scorePermitted = freshness.live;

  let reason: StatusLivenessCheck["reason"] = null;
  if (header.quietFooter) {
    reason = null;
  } else if (freshness.unknown) {
    // No session heartbeat is not evidence of failure. A valid header below
    // will initialize it; absence remains quiet rather than crying wolf.
    reason = null;
  } else if (!scorePermitted) {
    if (!header.liveHeader && !header.degradedHeader) {
      reason = freshness.degraded ? "missing-degraded-header" : "silent-drop";
    }
  } else if (!header.liveHeader) {
    reason = "silent-drop";
  }

  return {
    reason,
    nudge: reason ? buildNudge(reason) : null,
    freshness,
    header,
    scorePermitted,
  };
}

function readState(path: string): CodiStatusState {
  if (!existsSync(path)) throw new Error("state missing");
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("state is not an object");
  }
  return parsed as CodiStatusState;
}

function readExistingStateForWrite(path: string): CodiStatusState | null {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as CodiStatusState;
  } catch {
    return null;
  }
}

function readBaseStateForWrite(
  targets: StateWriteTarget[],
  input: HookInput = {},
): CodiStatusState {
  for (const target of targets) {
    const state = readExistingStateForWrite(target.path);
    if (state !== null) return state;
  }

  // XOS-443: the brain/legacy seeding that used to live here is gone. It read two
  // files that have not been written since 2026-08-14, so `seed` was always null
  // and a new session always started from {} regardless. Removing it makes the
  // behaviour the code already had legible, instead of implying a cross-session
  // preference carry that never happened.
  return {};
}

export function resolvePluginVersion(
  existingState: CodiStatusState = {},
  hookDir: string = import.meta.dir,
): string | undefined {
  try {
    const pluginJson = join(hookDir, "..", ".claude-plugin", "plugin.json");
    const parsed = JSON.parse(readFileSync(pluginJson, "utf8"));
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Fall through to state-backed version.
  }
  return typeof existingState.version === "string" && existingState.version.length > 0
    ? existingState.version
    : undefined;
}

function numericTurnCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function buildStampedState(
  existingState: CodiStatusState,
  header: RenderedHeader,
  now: Date,
  version: string | undefined,
): CodiStatusState {
  const next: CodiStatusState = {
    ...existingState,
    last_protocol_ts: now.toISOString(),
    growth_total_turns: numericTurnCount(existingState.growth_total_turns) + 1,
  };

  // A rendered Protocol-1 header proves codi executed → it is active. On a
  // missing/corrupt state file existingState is {} (no active), so default to
  // true here; nullish-coalesce preserves an explicit active:false (user turned
  // codi off). Without this, a from-scratch/corrupt-recovery write would leave
  // active:undefined → isActive()===false → a NEW DEGRADED-on-next-turn path
  // in the very saga this ticket ends (XOS-198 review finding).
  next.active = existingState.active ?? true;

  if (header.liveHeader) {
    next.persona = header.persona;
    next.persona_icon = header.personaIcon;
    next.last_score = header.score;
    next.last_cal = header.cal;
  }

  if (version) next.version = version;
  return next;
}

function atomicWriteJson(path: string, value: CodiStatusState): void {
  const dir = dirname(path);
  const tmpPath = join(dir, `.status-state.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(tmpPath, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmpPath, path);
}

export function stampProtocolHeartbeat(
  header: RenderedHeader,
  now: Date = new Date(),
  options: { hookDir?: string; targets?: StateWriteTarget[]; input?: HookInput } = {},
): void {
  if (!header.liveHeader && !header.degradedHeader && !header.quietFooter) return;

  const input = options.input ?? {};
  const targets = options.targets ?? resolveStateWriteTargets(input);
  const existing = readBaseStateForWrite(targets, input);
  const version = resolvePluginVersion(existing, options.hookDir);
  const next = buildStampedState(existing, header, now, version);
  for (const target of targets) {
    try {
      atomicWriteJson(target.path, next);
    } catch {
      // Stop hooks fail open: heartbeat writes must never block the session.
    }
  }
}

function textFromContent(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textFromContent);
  if (!value || typeof value !== "object") return [];

  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof record.text === "string") parts.push(record.text);
  if (record.content !== undefined) parts.push(...textFromContent(record.content));
  if (record.message !== undefined) parts.push(...textFromContent(record.message));
  return parts;
}

function assistantTextFromRecord(record: unknown): string | null {
  if (!record || typeof record !== "object") return null;
  const obj = record as Record<string, unknown>;
  const message = obj.message && typeof obj.message === "object"
    ? obj.message as Record<string, unknown>
    : null;
  const role = obj.role ?? message?.role;
  const type = obj.type;
  const isAssistant = role === "assistant" || type === "assistant";
  if (!isAssistant) return null;

  const content = message?.content ?? obj.content ?? obj.text;
  const text = textFromContent(content).join("\n").trim();
  return text.length > 0 ? text : null;
}

export function finalAssistantMessageFromTranscript(transcript: string): string | null {
  let finalMessage: string | null = null;
  for (const line of transcript.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const text = assistantTextFromRecord(JSON.parse(trimmed));
    if (text) finalMessage = text;
  }
  return finalMessage;
}

/**
 * A REAL user turn, not a tool result.
 *
 * ⛔ Claude Code records tool results as role:"user" records whose content is
 * entirely `tool_result` blocks. Treating those as turn boundaries makes
 * "first assistant block after the last user message" collapse straight back
 * to the last block — the bug this exists to fix, wearing the fix as a
 * costume. Verified against a live 18,418-record transcript whose five most
 * recent user records were all tool_result.
 *
 * Malformed blocks (null, bare strings) do NOT establish a boundary either: a
 * judge caught the first version accepting them, which reintroduces the same
 * collapse on exactly the inputs least worth trusting.
 */
function isUserTurnRecord(record: unknown): boolean {
  if (!record || typeof record !== "object") return false;
  const obj = record as Record<string, unknown>;
  const message = obj.message && typeof obj.message === "object"
    ? obj.message as Record<string, unknown>
    : null;
  const isUser = (obj.role ?? message?.role) === "user" || obj.type === "user";
  if (!isUser) return false;

  const content = message?.content ?? obj.content;
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some((b) => {
    if (!b || typeof b !== "object") return false;
    return (b as Record<string, unknown>).type !== "tool_result";
  });
}

export interface TurnMessages {
  /** First assistant text of the CURRENT turn — where Protocol 1 puts the header. */
  opening: string | null;
  /** Last assistant text in the transcript — what this hook checked before XOS-389. */
  closing: string | null;
}

/**
 * Both ends of the current turn, in ONE pass.
 *
 * ⛔ XOS-389. Protocol 1 says "begin EVERY response with the status header",
 * and this hook verified that against the LAST assistant block. Those coincide
 * only when a turn makes no tool calls. The moment a turn does real work the
 * final block is mid-turn narration or a closing summary, the header sits a
 * dozen blocks earlier, and the hook reported CODI STATUS SILENT DROP and
 * wrote no heartbeat.
 *
 * So every substantial turn dropped the stamp and only trivial turns kept codi
 * alive. Measured 2026-11-06: last_protocol_ts 181 hours stale on a session
 * that had rendered the header on every turn of a 20-hour run. Worse than a
 * missed stamp, the instruction became unfollowable — comply, nothing changes,
 * the reminder becomes noise. XOS-308 fixed the nudge so a degraded session
 * knew WHAT to render; this is that rendering it still did not help.
 *
 * ⚠️ `opening` is null when no genuine user turn is found. It deliberately does
 * NOT fall back to the transcript's first assistant message: a judge flagged
 * that the first version did, so in a long session an ancient header from
 * hours earlier would satisfy the check and report a FALSE LIVE. A liveness
 * gate that lies permissively defeats its own purpose.
 *
 * Single pass because this runs on a Stop hook every turn and transcripts
 * reach 18k+ records; the first version read and JSON-parsed the file twice.
 * Stop-hook latency is not academic here — a perf fix once cut eight gates
 * from this machine's settings in a single edit.
 */
/**
 * Read only the tail of a transcript — enough to contain the CURRENT turn.
 *
 * ⛔ WHY THIS EXISTS. XOS-436 / XOS-435.
 *
 * This hook used `readFileSync(transcript)` and then `JSON.parse` on every line.
 * Measured 2026-11-23 against a real 0.96GB / 291,957-line transcript:
 *   raw byte read      591ms
 *   full hook          2.9s baseline, 26.4s under load
 *   hook timeout cap   10s
 * The cost is not I/O — it is 291,957 JSON.parse calls. Two live sessions sat
 * permanently DEGRADED because the Stop hook was killed at the cap before it
 * could stamp, every turn.
 *
 * ⭐ THE BOUND IS "UNTIL THE LAST USER RECORD", NOT A BYTE OR LINE COUNT.
 *
 * `turnMessagesFromTranscript` resets `opening` on each user record, so a slice
 * that starts MID-TURN never sets `seenUserTurn`, returns `opening: null`, and
 * silently reverts to the pre-XOS-389 behaviour of judging the LAST assistant
 * block instead of the first. That is the exact bug XOS-389 fixed. A tail that
 * omits the user record is therefore not a smaller correct answer — it is a
 * wrong one.
 *
 * A byte/line bound cannot guarantee this. Measured on a live transcript, 200
 * lines was 900KB, 733KB of it `attachment` records carrying Stop-hook output;
 * one noisy turn can push the user record arbitrarily far back. So: grow the
 * window until a user record is in range, with a hard ceiling so a pathological
 * transcript degrades instead of hanging.
 *
 * ⚠ THE CLIFF, STATED RATHER THAN HIDDEN. If a single turn emits more than
 * TAIL_MAX_BYTES of records with no user record in range, this returns a slice
 * without a turn boundary, `opening` comes back null, and the caller falls back
 * to `closing` — i.e. the PRE-XOS-389 behaviour. That is a real correctness
 * cliff, not a smaller correct answer.
 *
 * Measured headroom on live transcripts 2026-11-23 (distance from EOF to the
 * last user record):
 *     989MB transcript -> 432.3 KB
 *      66MB transcript ->   3.7 KB
 *      49MB transcript ->  16.5 KB
 * Worst observed is 432 KB against a 32 MB ceiling — 76x headroom, and the
 * 256 KB first window already covers two of the three without growing. The
 * cliff is reachable in principle and was not reached by any real session.
 */
const TAIL_START_BYTES = 256 * 1024;
const TAIL_MAX_BYTES = 32 * 1024 * 1024;

export function tailContainingCurrentTurn(
  path: string,
  startBytes = TAIL_START_BYTES,
  maxBytes = TAIL_MAX_BYTES,
): string {
  const size = statSync(path).size;
  if (size <= startBytes) return readFileSync(path, "utf8");

  let window = startBytes;
  const fd = openSync(path, "r");
  try {
    for (;;) {
      const span = Math.min(window, size);
      const buf = Buffer.allocUnsafe(span);
      readSync(fd, buf, 0, span, size - span);
      let text = buf.toString("utf8");

      // The first line is almost certainly truncated mid-record. Drop it unless
      // we are reading from byte 0, where it is genuinely the file's first line.
      if (span < size) {
        const nl = text.indexOf("\n");
        text = nl === -1 ? "" : text.slice(nl + 1);
      }

      if (span >= size || containsUserRecord(text)) return text;
      if (window >= maxBytes) return text; // ceiling: degrade, never hang
      window = Math.min(window * 4, maxBytes);
    }
  } finally {
    closeSync(fd);
  }
}

/** Does this slice contain a turn boundary? Decides whether the window is big enough. */
function containsUserRecord(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      if (isUserTurnRecord(JSON.parse(trimmed))) return true;
    } catch {
      continue;
    }
  }
  return false;
}

export function turnMessagesFromTranscript(transcript: string): TurnMessages {
  let closing: string | null = null;
  let opening: string | null = null;
  let seenUserTurn = false;

  for (const line of transcript.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record: unknown;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue; // a malformed line must not blind the whole check
    }

    if (isUserTurnRecord(record)) {
      seenUserTurn = true;
      opening = null; // a new turn begins; discard the previous turn's opening
      continue;
    }

    const text = assistantTextFromRecord(record);
    if (!text) continue;
    closing = text;
    if (seenUserTurn && opening === null) opening = text;
  }

  return { opening, closing };
}

/** The opening block of the current turn, or null. */
export function openingAssistantMessageFromTranscript(transcript: string): string | null {
  return turnMessagesFromTranscript(transcript).opening;
}

/**
 * The message the header contract is verified against.
 *
 * Counts if the header OPENS the response (the contract) or CLOSES it (what
 * was checked before XOS-389). Strictly additive: no turn that satisfied the
 * old check starts failing, and a turn that actually followed Protocol 1
 * finally registers.
 *
 * ⚠️ Opening is preferred. Checking closing first was a preference inversion a
 * judge flagged — Protocol 1 names the opening as canonical, so when both ends
 * carry a header the parsed persona, score and cal must come from the one the
 * contract is about.
 */
export function readMessageForVerification(input: HookInput): string {
  if (typeof input.transcript_path !== "string" || input.transcript_path.trim().length === 0) {
    throw new Error("missing transcript path");
  }
  const raw = tailContainingCurrentTurn(input.transcript_path);
  const { opening, closing } = turnMessagesFromTranscript(raw);
  if (closing === null && opening === null) {
    throw new Error("missing final assistant message");
  }
  const carriesHeader = (text: string | null): boolean => {
    if (text === null) return false;
    const h = parseRenderedHeader(text);
    return h.liveHeader || h.degradedHeader || h.quietFooter;
  };
  if (carriesHeader(opening)) return opening as string;
  if (carriesHeader(closing)) return closing as string;
  return (closing ?? opening) as string;
}

function readFinalAssistantMessage(input: HookInput): string {
  if (typeof input.transcript_path !== "string" || input.transcript_path.trim().length === 0) {
    throw new Error("missing transcript path");
  }
  const raw = tailContainingCurrentTurn(input.transcript_path);
  const message = finalAssistantMessageFromTranscript(raw);
  if (message === null) throw new Error("missing final assistant message");
  return message;
}

function emitSilent(): never {
  process.exit(0);
}

function emitNudge(nudge: string): never {
  process.stdout.write(JSON.stringify({ systemMessage: nudge }) + "\n");
  process.exit(0);
}

async function main(): Promise<void> {
  let input: HookInput = {};
  try {
    const raw = (await Bun.stdin.text()).trim();
    if (!raw) emitSilent();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) emitSilent();
    input = parsed as HookInput;
  } catch {
    emitSilent();
  }

  let message = "";
  try {
    message = readMessageForVerification(input);
  } catch {
    emitSilent();
  }

  // No session id is a known, expected condition -- not an error. Handle it as
  // a value so the only thing the catch below covers is a genuinely unreadable
  // or malformed state file.
  const statePath = authoritativeStatePath(input);
  let state: CodiStatusState | null = null;
  if (statePath) {
    try {
      state = readState(statePath);
    } catch {
      state = null;
    }
  }

  const result = checkStatusLiveness(message, state);
  stampProtocolHeartbeat(result.header, new Date(), { input });
  if (result.nudge) emitNudge(result.nudge);
  emitSilent();
}

if (import.meta.main) {
  main().catch(() => {
    process.exit(0);
  });
}
