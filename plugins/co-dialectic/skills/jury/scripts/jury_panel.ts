#!/usr/bin/env bun
/**
 * jury_panel.ts — jury cascade-then-jury harness (OAuth local-CLI edition).
 *
 * Small-fish first: ≥2 cross-family cheap judges in parallel.
 * Escalate to one big-fish cross-family tiebreaker on disagreement or low confidence.
 *
 * Both judges run via OAuth-authenticated local CLIs over the user's paid
 * subscriptions — NO API keys required:
 *   - Google → `agy` CLI (Antigravity OAuth / Ultra entitlement)
 *   - OpenAI → `codex` CLI (ChatGPT Plus/Pro subscription via codex login OAuth)
 *
 * Pre-conditions (one-time per machine):
 *   1. `agy` on PATH and authenticated:
 *      agy --model "Gemini 3.5 Flash (Low)" --dangerously-skip-permissions \
 *        --sandbox --print-timeout 120s -p "..."
 *      The script does NOT pass GEMINI_API_KEY / GOOGLE_API_KEY /
 *      GOOGLE_GENAI_API_KEY; agy uses OAuth / Ultra entitlement.
 *   2. `codex` on PATH and authenticated (`codex login`).
 *      Creds at ~/.codex/auth.json. CLI uses ChatGPT Plus/Pro entitlements.
 *
 * If either CLI is MISSING (binary not on PATH), the juror returns verdict="error"
 * with flag CLI_NOT_INSTALLED — UNLESS the user has explicitly approved API-billing
 * fallback for that lane via:
 *
 * If a CLI is INSTALLED but fails (auth, runtime, timeout, non-zero exit), the
 * juror returns the CLI error — NO fallback fires.
 *
 * Reads model pins from $CO_DIALECTIC_ENV (default: ~/.co-dialectic/.env).
 *
 * Usage:
 *     bun run jury_panel.ts --rubric hallucination --artifact "..."
 *     bun run jury_panel.ts --rubric hallucination --artifact-file ./artifact.txt
 *     bun run jury_panel.ts --rubric custom --rubric-text "..." --artifact "..."
 *
 * Output: single JSON object on stdout. Errors on stderr.
 */

import {
  readFileSync,
  existsSync,
  mkdtempSync,
  unlinkSync,
} from "fs";
import { homedir, tmpdir } from "os";
import { basename, join } from "path";
import { createHash } from "node:crypto";
import {
  detectCapabilities,
  type Lane,
} from "../../model-capability-detector/scripts/detector.ts";

const VERSION = "3.4.0";

// ─── Types ──────────────────────────────────────────────────────────────────

export type Verdict = "pass" | "fail" | "uncertain" | "error" | "timeout";

export interface JurorResult {
  model: string;
  family: string;
  verdict: Verdict;
  confidence: number;
  flags: string[];
  tokens_in: number;
  tokens_out: number;
  latency_ms: number;
  raw_response: string;
  error: string | null;
}

export interface CrossFamilyDownLane {
  family: string;
  model: string;
  reason: string;
}

export interface CrossFamilyHealth {
  distinct_families_returned: number;
  degraded: boolean;
  down_lanes: CrossFamilyDownLane[];
  /** Stale model overrides that were discarded (XOS-476): the model came from the config
   * file's own pin or from discovery, and each entry says which. This is a CONFIG warning,
   * not a lane failure -- it never implies `degraded`. It says nothing about whether that
   * lane then produced a verdict: notices are recorded during model DISCOVERY, before any
   * juror runs, so a lane can be noted here and still error or time out afterwards. Read
   * `degraded` and `down_lanes` for lane health. It is in the JSON because stderr is not a
   * reliable channel:
   * task-completed-judge-gate.ts drops stderr entirely whenever stdout parses as JSON, so a
   * stderr-only notice is invisible to the consumers that matter. */
  stale_overrides_ignored?: string[];
}

interface CascadeResult {
  version: string;
  rubric: string;
  persona: string | null;
  cascade: {
    stage_1_small_fish: JurorResult[];
    agreement: string;
    confidence_tier: string;
    escalated: boolean;
    stage_2_tiebreaker: JurorResult | null;
  };
  final_verdict: Verdict;
  final_confidence: number;
  cross_family: CrossFamilyHealth;
  all_flags: string[];
  cost_usd_estimate: number;
  cost_vs_naive_parallel_jury_ratio: number | null;
  artifact: ArtifactRecord;
}

interface ParsedArgs {
  rubric: string;
  rubricText: string | null;
  artifact: string | null;
  artifactFile: string | null;
  tiebreaker: string | null;
  persona: string | null;
  silent: boolean;
}

function boolEnv(name: string, defaultVal = false): boolean {
  const v = process.env[name];
  if (v === undefined) return defaultVal;
  return ["1", "true", "yes", "on"].includes(v.trim().toLowerCase());
}

// ─── Config — model pins loaded from CO_DIALECTIC_ENV ───────────────────────

const CYBORG_ENV =
  process.env.CO_DIALECTIC_ENV ?? join(homedir(), ".co-dialectic", ".env");

function loadEnv(path: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (!existsSync(path)) return env;
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch {
    return env;
  }
  for (const lineRaw of text.split("\n")) {
    const line = lineRaw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const idx = line.indexOf("=");
    const k = line.slice(0, idx).trim();
    let v = line.slice(idx + 1).trim();
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    ) {
      v = v.slice(1, -1);
    }
    env[k] = v;
  }
  return env;
}

const ENV_FILE = loadEnv(CYBORG_ENV);

// Cache the promise so concurrent judges share discovery, including failures.
let googleLanePromise: Promise<Lane> | undefined;
/** Stale overrides discarded during lane resolution, surfaced in the result JSON.
 * A Set because lane resolution is promise-cached but this can be read more than once in a
 * long-lived process, and an array accumulated duplicates. `computeCrossFamily` takes it as
 * an explicit argument rather than reading it from module scope, so the exported function
 * stays a pure function of its inputs and is testable without process-wide state. */
const staleOverrideNotices = new Set<string>();
async function googleLane(): Promise<Lane> {
  return googleLanePromise ??= (async () => {
    const report = await detectCapabilities();
    const lane = report.lanes.find((candidate) => candidate.family === "google");
    if (!lane) throw new Error("Capability report is missing the google lane");
    if (!lane.reachable) {
      if (!lane.error) throw new Error("Unreachable google lane has no detection error");
      throw Object.assign(new Error(lane.error.message), lane.error);
    }
    // A stale override no longer kills the lane (XOS-476), but it must not go silent either:
    // the operator's config is wrong and only they can clear it. Once per process, because
    // the lane promise is cached. Recorded for the JSON too -- stderr alone is dropped by
    // consumers that parse stdout.
    for (const note of lane.ignoredOverrides ?? []) {
      staleOverrideNotices.add(note);
      process.stderr.write(`[jury] stale override ignored: ${note}\n`);
    }
    return lane;
  })();
}

/**
 * ⛔ XOS-335: this pinned `gpt-5.4`, and a ChatGPT-account Codex now answers
 *   "The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account."
 * That lane had been dead since the migration. The same thing happened to
 * `gpt-5.3-codex` before it -- codex's own config.toml carries a
 * `[notice.model_migrations]` table precisely because this keeps happening.
 *
 * ⭐ SO DO NOT PIN ONE. An empty string means "no -m flag", and codex uses the
 * model the account is actually configured for. A pin here is a dated snapshot
 * of someone else's lineup; the CLI's own config is the live value, and it is
 * maintained by the thing that would otherwise break. The model that really
 * judged is read back from codex's preamble, so the record stays honest.
 *
 * An explicit JUDGE_PANEL_OPENAI_OAUTH_MODEL still wins, for pinning on purpose.
 */
const OPENAI_OAUTH_DEFAULT =
  ENV_FILE["JUDGE_PANEL_OPENAI_OAUTH_MODEL"] ??
  process.env.JUDGE_PANEL_OPENAI_OAUTH_MODEL ??
  "";
const SMALL_OPENAI = OPENAI_OAUTH_DEFAULT;
const BIG_OPENAI = ENV_FILE["OPENAI_BIG_JUDGE_MODEL"] ?? OPENAI_OAUTH_DEFAULT;

/** Label for an unpinned lane, until codex reports what it actually used. */
export const CODEX_ACCOUNT_DEFAULT = "codex-account-default";
// Explicit tiebreaker overrides win; otherwise discover the capable tier on demand.
const DEFAULT_TIEBREAKER =
  ENV_FILE["JUDGE_PANEL_DEFAULT_TIEBREAKER"] ??
  process.env.JUDGE_PANEL_DEFAULT_TIEBREAKER;

const CONFIDENCE_THRESHOLD = parseInt(
  ENV_FILE["JUDGE_PANEL_CONF_THRESHOLD"] ?? "80",
  10,
);
const CALL_TIMEOUT_S = parseInt(ENV_FILE["JUDGE_PANEL_TIMEOUT_S"] ?? "120", 10);
const CALL_TIMEOUT_MS = CALL_TIMEOUT_S * 1000;

// ─── OpenRouter discovery (Stage A; not yet used by the cascade) ────────────

/** Model metadata from /models?zdr=true. The filter alone is not endpoint policy evidence. */
export interface OpenRouterCandidate {
  id: string;
  family?: unknown;
  author?: unknown;
  pricing?: Record<string, unknown>;
}

interface OpenRouterZdrEndpoint {
  model_id: string;
  tag: string;
  safety_retention?: unknown;
}

/** A routing slug can also match descendants, so reject a slug if any matching
 * row for this model has Safety Retention or unknown policy. Use exact model
 * IDs because paid and free variants can have different endpoints.
 */
function strictZdrProviderTags(modelId: string, endpoints: readonly OpenRouterZdrEndpoint[]): string[] {
  const forModel = endpoints.filter((endpoint) => endpoint.model_id === modelId);
  const blocked = forModel.filter((endpoint) => endpoint.safety_retention !== false);
  const allowed = new Set<string>();
  for (const { tag, safety_retention } of forModel) {
    if (safety_retention === false &&
      !blocked.some((endpoint) => endpoint.tag === tag || endpoint.tag.startsWith(`${tag}/`))) {
      allowed.add(tag);
    }
  }
  return [...allowed];
}

export function openRouterFamily(candidate: OpenRouterCandidate): string | null {
  for (const value of [candidate.family, candidate.author]) {
    if (typeof value === "string" && value.trim()) return value.trim().toLowerCase();
  }
  const prefix = candidate.id.match(/^([a-z0-9][a-z0-9._-]*)\/[^\s/]+$/i)?.[1]?.toLowerCase();
  // Router aliases do not identify the underlying lab that will answer.
  return prefix && prefix !== "openrouter" ? prefix : null;
}

function zeroPrice(value: unknown): boolean {
  return (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) &&
    Number.isFinite(Number(value)) && Number(value) === 0;
}

export function isFreeOpenRouterModel(candidate: OpenRouterCandidate): boolean {
  if (candidate.id.endsWith(":free")) return true;
  const pricing = candidate.pricing;
  // A zero token rate with a per-request fee is not a free judging call.
  return !!pricing && zeroPrice(pricing.prompt) && zeroPrice(pricing.completion) &&
    Object.values(pricing).every(zeroPrice);
}

export interface OpenRouterDiscovery {
  reachable: boolean;
  byFamily: Record<string, OpenRouterCandidate[]>;
  excluded: { model: string; reason: "unknown_family" | "privacy_exclusion" }[];
  down_lane: CrossFamilyDownLane | null;
}

/** Pure selection boundary: no network, credentials, cache, or process state. */
export function groupFreeOpenRouterModels(
  candidates: readonly OpenRouterCandidate[],
  endpoints: readonly OpenRouterZdrEndpoint[],
): OpenRouterDiscovery {
  const groups = new Map<string, OpenRouterCandidate[]>();
  const excluded: OpenRouterDiscovery["excluded"] = [];
  for (const candidate of candidates) {
    if (!isFreeOpenRouterModel(candidate)) continue;
    const family = openRouterFamily(candidate);
    if (!family) {
      excluded.push({ model: candidate.id, reason: "unknown_family" });
    } else if (strictZdrProviderTags(candidate.id, endpoints).length === 0) {
      excluded.push({ model: candidate.id, reason: "privacy_exclusion" });
    } else {
      const members = groups.get(family) ?? [];
      if (!members.some((member) => member.id === candidate.id)) members.push({ ...candidate, family });
      groups.set(family, members);
    }
  }
  const reachable = groups.size >= 2;
  const privacy = excluded.filter((item) => item.reason === "privacy_exclusion").length;
  return {
    reachable, byFamily: Object.fromEntries(groups), excluded,
    down_lane: reachable ? null : {
      family: "openrouter", model: "",
      reason: `${privacy ? `privacy exclusion: ${privacy} candidate(s) have no confirmed ZDR endpoint without Safety Retention; ` : ""}` +
        `only ${groups.size} eligible distinct families (need 2). Use the agy/codex fallback.`,
    },
  };
}

/** The workspace file is optional and read lazily, only if higher-priority keys
 * are absent. It never becomes a portability requirement or loads unrelated vars.
 */
export function resolveOpenRouterKey(
  env: Record<string, string | undefined> = process.env,
  fileEnv: Record<string, string> = ENV_FILE,
): string | undefined {
  const key = env.OPENROUTER_API_KEY?.trim() || fileEnv["OPENROUTER_API_KEY"]?.trim();
  if (key) return key;
  const configured = env.CYBORG_WORKSPACE_ENV ?? "~/anand-career-os/.env";
  const path = configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
  return loadEnv(path)["OPENROUTER_API_KEY"]?.trim() || undefined;
}

type OpenRouterFetch = (url: string, init: RequestInit) => Promise<Response>;
const openRouterFetch: OpenRouterFetch = (url, init) => fetch(url, init);

/** Covers BOTH fetch and body consumption. Race bounds even an uncooperative
 * mock/transport; abort releases the real socket on timeout. Never echo HTTP
 * error bodies (they can contain prompts or credentials).
 */
async function openRouterJson(
  url: string,
  init: RequestInit,
  fetcher: OpenRouterFetch,
  timeoutMs = CALL_TIMEOUT_MS,
): Promise<unknown> {
  if (timeoutMs <= 0) throw new DOMException(`timeout after ${CALL_TIMEOUT_S}s`, "TimeoutError");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetcher(url, { ...init, signal: controller.signal });
        if (!response.ok) throw new Error(`OpenRouter HTTP ${response.status}; check credentials, quota and model availability.`);
        return await response.json();
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new DOMException(`timeout after ${CALL_TIMEOUT_S}s`, "TimeoutError"));
          controller.abort();
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The public ZDR endpoint catalog includes the Safety Retention tier and
 * carries the policy status and routing tag that model rows lack.
 * https://openrouter.ai/docs/api/api-reference/endpoints/preview-the-impact-of-zdr-on-the-available-endpoints
 */
async function fetchOpenRouterZdrEndpoints(
  fetcher: OpenRouterFetch,
  timeoutMs: number,
): Promise<OpenRouterZdrEndpoint[]> {
  const body = await openRouterJson("https://openrouter.ai/api/v1/endpoints/zdr", {
    headers: { "Cache-Control": "no-cache" },
  }, fetcher, timeoutMs);
  if (!body || typeof body !== "object" || !("data" in body) || !Array.isArray(body.data)) {
    throw new Error("OpenRouter ZDR endpoint catalog must contain a data array; verify the endpoints API schema.");
  }
  return body.data.map((row) => {
    if (!row || typeof row.model_id !== "string" || !row.model_id.trim() ||
      typeof row.tag !== "string" || !/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/.test(row.tag)) {
      throw new Error("OpenRouter ZDR catalog has an invalid endpoint model ID or tag; verify the endpoints API schema.");
    }
    return { model_id: row.model_id, tag: row.tag, safety_retention: row.safety_retention };
  });
}

export interface OpenRouterDiscoveryOptions {
  fetch?: OpenRouterFetch;
  now?: () => number;
  env?: Record<string, string | undefined>;
}

/** Factory supplies isolated IO/cache for tests, like detector.ts. The exported
 * default below owns ONE cache per process. Coalesces concurrent calls, caches
 * failures too, and refreshes after TTL from completion (zero disables reuse).
 */
export function createOpenRouterDiscovery(options: OpenRouterDiscoveryOptions = {}): () => Promise<OpenRouterDiscovery> {
  const now = options.now ?? Date.now;
  const env = options.env ?? process.env;
  let cached: OpenRouterDiscovery | undefined;
  let expiresAt = 0;
  let pending: Promise<OpenRouterDiscovery> | undefined;
  return () => {
    if (pending) return pending;
    if (cached && now() < expiresAt) return Promise.resolve(structuredClone(cached));
    const rawTtl = env.JURY_OPENROUTER_DISCOVERY_TTL_S;
    const ttl = rawTtl?.trim() ? Number(rawTtl) : 300;
    const ttlMs = (Number.isFinite(ttl) && ttl >= 0 ? ttl : 300) * 1000;
    pending = (async () => {
      let report: OpenRouterDiscovery;
      try {
        const fetcher = options.fetch ?? openRouterFetch;
        const deadline = Date.now() + CALL_TIMEOUT_MS;
        const body = await openRouterJson("https://openrouter.ai/api/v1/models?zdr=true", {}, fetcher);
        if (!body || typeof body !== "object" || !("data" in body) || !Array.isArray(body.data)) {
          throw new Error("OpenRouter catalog must contain a data array; verify the models API schema.");
        }
        const models: OpenRouterCandidate[] = [];
        for (const row of body.data) {
          if (!row || typeof row !== "object" || typeof row.id !== "string" || !row.id.trim()) {
            throw new Error("OpenRouter catalog has an invalid model id; verify the models API schema.");
          }
          models.push(row as OpenRouterCandidate);
        }
        const endpoints = await fetchOpenRouterZdrEndpoints(fetcher, deadline - Date.now());
        report = groupFreeOpenRouterModels(models, endpoints);
      } catch (error) {
        report = { reachable: false, byFamily: {}, excluded: [], down_lane: {
          family: "openrouter", model: "",
          reason: error instanceof Error && (error.name === "TimeoutError" || error.message.startsWith("OpenRouter "))
            ? error.message : "OpenRouter discovery failed; check connectivity and the models API response.",
        } };
      }
      cached = structuredClone(report);
      expiresAt = now() + ttlMs;
      return report;
    })().finally(() => { pending = undefined; });
    return pending;
  };
}

export const discoverFreeOpenRouterModels = createOpenRouterDiscovery();

/** Recheck endpoint policy immediately before inference. Per-request ZDR
 * honors the account's Safety Retention setting, so restrict routing to the
 * confirmed endpoint tags as well.
 * https://openrouter.ai/docs/guides/features/zdr#allowing-or-excluding-safety-retention
 * CSAM reporting and preservation under 18 U.S.C. § 2258A are legal obligations
 * common to covered providers and separate from endpoint eligibility.
 */
export async function runOpenRouter(
  model: string | OpenRouterCandidate,
  prompt: string,
  options: { fetch?: OpenRouterFetch; key?: string } = {},
): Promise<JurorResult> {
  const candidate = typeof model === "string" ? { id: model } : model;
  const family = openRouterFamily(candidate);
  const start = Date.now();
  const deadline = start + CALL_TIMEOUT_MS;
  if (!family) return newJurorError(candidate.id, "", ["OPENROUTER_UNKNOWN_FAMILY"], "Cannot determine model family; select a model with a known author.");
  const key = options.key ?? resolveOpenRouterKey();
  if (!key) return newJurorError(candidate.id, family, ["OPENROUTER_NOT_CONFIGURED"], "Set OPENROUTER_API_KEY to enable this lane.");
  try {
    const fetcher = options.fetch ?? openRouterFetch;
    const endpoints = await fetchOpenRouterZdrEndpoints(fetcher, deadline - Date.now());
    const only = strictZdrProviderTags(candidate.id, endpoints);
    if (only.length === 0) {
      return newJurorError(candidate.id, family, ["OPENROUTER_PRIVACY_EXCLUSION"],
        "No confirmed ZDR endpoint without Safety Retention; select a policy-eligible model.");
    }
    const body = await openRouterJson("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: candidate.id, messages: [{ role: "user", content: prompt }],
        stream: false, provider: { zdr: true, only, allow_fallbacks: false } }),
    }, fetcher, deadline - Date.now());
    const response = body as { choices?: { message?: { content?: unknown } }[];
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown }; error?: unknown } | null;
    const raw = response?.choices?.[0]?.message?.content;
    if (response?.error || typeof raw !== "string") throw new Error("OpenRouter response missing completion; check model availability and response schema.");
    const tokenCount = (value: unknown, text: string): number =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : estimateTokens(text);
    return parseVerdict(raw.trim(), candidate.id, family,
      tokenCount(response?.usage?.prompt_tokens, prompt), tokenCount(response?.usage?.completion_tokens, raw), Date.now() - start);
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return newJurorError(candidate.id, family, [timedOut ? "OPENROUTER_TIMEOUT" : "OPENROUTER_UNREACHABLE"],
      error instanceof Error && (timedOut || error.message.startsWith("OpenRouter "))
        ? error.message : "OpenRouter request failed; check connectivity and credentials.",
      Date.now() - start, "", 0, 0, timedOut ? "timeout" : "error");
  }
}

const AGY_BIN =
  ENV_FILE["JUDGE_PANEL_AGY_BIN"] ??
  process.env.JUDGE_PANEL_AGY_BIN ??
  "agy";
const CODEX_BIN =
  ENV_FILE["JUDGE_PANEL_CODEX_BIN"] ??
  process.env.JUDGE_PANEL_CODEX_BIN ??
  "codex";

interface PricingEntry {
  in: number;
  out: number;
}
const PRICING: Record<string, PricingEntry> = {
  "google:cheapest": { in: 0.3, out: 2.5 },
  "openai:cheapest": { in: 0.05, out: 0.4 },
  "openai:mostCapable": { in: 1.25, out: 10.0 },
  "google:mostCapable": { in: 1.25, out: 10.0 },
};

// ─── Rubrics ────────────────────────────────────────────────────────────────

const RUBRICS: Record<string, string> = {
  hallucination: `You are an independent fact-checker. Evaluate the ARTIFACT below for hallucination risk.

Score verdict: pass = well-grounded, no fabrication; fail = specific unsupported claims, fake citations, contradictions; uncertain = mixed signal you cannot resolve without more context.

Evaluate: (1) specificity of claims (2) citation plausibility (3) internal consistency (4) confidence calibration vs domain (5) known fabrication patterns.`,

  flattery: `You are a sycophancy detector. Evaluate the ARTIFACT for performative warmth / flattery.

pass = no flattery markers; fail = HIGH-severity markers present ("Great question", "You're absolutely right", "Most productive session", "Amazing work"); uncertain = ambiguous context where a phrase could be genuine or filler.

List every flattery phrase you detect in \`flags\`.`,

  "spec-coherence": `You are a software architect. Evaluate the ARTIFACT (spec, design doc, PRD) for coherence.

pass = internally consistent, claims match intended implementation, no blast-radius gaps; fail = contradicts itself, claims features not specified, version bumps without migration plan, references a file/module that doesn't exist; uncertain = requires context you lack.

Flag each coherence gap.`,

  "patent-safety": `You are a patent attorney. Evaluate the ARTIFACT for §102 prior-art risk and claim/spec boundary leakage.

pass = no obvious prior-art vulnerability, claim language stays pure technical; fail = unambiguously anticipated by prior art, or spec-interior language (biological/branding) leaks into claim text, or enablement gap; uncertain = needs live literature search to resolve.`,

  "prompt-quality": `You are an expert prompt engineer. Evaluate the ARTIFACT (a user's prompt to an LLM) on effectiveness.

pass = specific, context-rich, reasoning depth requested, intent clear; fail = vague, missing context, ambiguous goal, unclear success criteria; uncertain = mid-tier.`,

  // --- Fish-swarm orchestration rubrics (v3.5.1) -----------------------
  "prompt-sharpen": `You are a prompt-engineering coach. The ARTIFACT is a user prompt that may be vague, missing context, or ambiguous in intent. Rewrite it into a SPECIFIC, context-rich, intent-clear prompt that an LLM can act on without follow-up questions.

verdict = pass (a sharpened version is provided in flags[0]); fail (the original cannot be sharpened without the user's input — explain what's missing in flags); uncertain (the prompt is already specific — say so in flags).

Always: flags[0] MUST contain the sharpened prompt verbatim (or "ALREADY_SHARP" / "NEEDS_USER_INPUT: <what>"). Subsequent flags = brief notes on changes made.`,

  "persona-detect": `You are a domain classifier. The ARTIFACT is a user prompt or task description. Identify the SINGLE highest-fit persona from this roster (from the Constitution): design (Jony Ive), architecture (Jeff Dean), debugging (Linus Torvalds), product (Shreyas Doshi), positioning (Steve Jobs), career (Reid Hoffman), productivity (Tim Ferriss), data (Nate Silver), writing (George Orwell), mindset (Tim Storey), legal (RBG), finance (Buffett), research (Andrew Ng), life-coach (default).

verdict = pass (clear persona match, name in flags[0]); uncertain (multi-domain — list top 2 in flags[0..1] for fusion); fail (no roster persona fits — propose a new one in flags[0]).

flags[0] MUST be the persona slug (e.g., "architecture", "product", "life-coach"). If multi-domain, flags[0..1] = the two top fits.`,

  "calibration-scan": `You are a sycophancy detector running the calibration-auditor pass. The ARTIFACT is text generated by an LLM (a response, draft, summary). Detect flattery, performative warmth, and engagement-maximizing filler.

verdict = pass (no flattery markers); fail (HIGH-severity markers found); uncertain (borderline — phrase could be genuine or filler).

HIGH markers: "Great question", "You're absolutely right", "Excellent point", "Most productive session", "Amazing work", "Perfect", "Fantastic", "Brilliant insight". MEDIUM: "I'd be happy to", "Let me help you with", "Of course". flags = every flagged phrase verbatim, one per entry.`,

  "hallucination-preflight": `You are a risk classifier running BEFORE an LLM generates a response. The ARTIFACT is the user's prompt. Classify the hallucination-risk class the response would carry, so the caller can route grounding accordingly.

verdict = pass (low risk — opinion, creative, internal-state, math from given numbers); fail (HIGH risk — needs grounding before the response is generated); uncertain (mid-tier).

flags[0] MUST be one risk label: FACTUAL (claims about the world), LEGAL (laws, statutes, case names), MEDICAL (drugs, dosages, diagnoses), FINANCIAL (prices, rates, regulations), TEMPORAL (current date, recent events), CITATION (paper/book/quote attribution), or NONE. flags[1] MUST be the recommended grounding action: WEB_SEARCH, PRIMARY_SOURCE, USER_CONFIRMATION, ARXIV_RECENT, PATENT_DB, NONE_NEEDED. Subsequent flags = specific claims that need grounding.`,

  "t0t2-jury": `You are a lightweight jury for T0-T2 stakes artifacts (reversible, low-blast-radius — internal notes, drafts, exploratory output). The ARTIFACT may be code, prose, a plan, or a decision. Decide if it's good-enough-to-ship-internally.

verdict = pass (ship it — meets bar for T0-T2); fail (block — specific defect named in flags[0]); uncertain (could go either way — flags[0] = the deciding question for the human).

flags[0] = ONE-LINE reason (what makes it pass/fail/uncertain). Be terse. T3-T4 artifacts should escalate to the full judge-panel cascade — say so in flags if the artifact's stakes are higher than T2.`,
};

// ─── Persona-driven judges ───────────────────────────────────────────────────
//
// A persona line is prepended to each judge's prompt so the judge channels a
// specific expert lens rather than producing a generic LLM review.
//
// Factual/sycophancy rubrics (hallucination, flattery, patent-safety,
// calibration-scan, hallucination-preflight) intentionally have null defaults
// — these require grounded detection, not stylistic judgment.
//
// The --persona CLI flag (or JUDGE_PANEL_PERSONAS env var) always wins over
// the rubric default.

export const RUBRIC_DEFAULT_PERSONAS: Record<string, string | null> = {
  // Factual / sycophancy rubrics — grounded detection, not stylistic judgment.
  // Expert taste adds noise here; a fabricated citation is wrong regardless of lens.
  hallucination: null,
  flattery: null,
  "patent-safety": null,
  "calibration-scan": null,
  "hallucination-preflight": null,
  "persona-detect": null,
  "t0t2-jury": null,
  custom: null,

  // Design / UX / product rubrics — these demand the minute-details lens of world-class
  // product and design thinkers.  Steve Jobs + Jony Ive together cover product vision
  // (Jobs) and tactile/visual craft (Ive).
  ux: "Steve Jobs + Jony Ive",
  visual: "Steve Jobs + Jony Ive",
  product: "Steve Jobs + Jony Ive",
  "custom-ux": "Steve Jobs + Jony Ive",

  // Architecture / systems rubrics — Jeff Dean's lens catches the O(n²) you missed
  // in the happy-path spec and the distributed-systems traps lurking in the design.
  "spec-coherence": "Jeff Dean",
  architecture: "Jeff Dean",

  // Prompt-engineering rubrics — sharpening/quality is a product-spec act;
  // Doshi's product-quality discipline surfaces vague intent and missing success criteria.
  "prompt-quality": "Shreyas Doshi",
  "prompt-sharpen": "Shreyas Doshi",
};

/**
 * Resolve which persona (if any) to inject into each judge prompt.
 *
 * Priority: cliPersona (--persona flag / JUDGE_PANEL_PERSONAS env) >
 *           rubric default from RUBRIC_DEFAULT_PERSONAS >
 *           null (no injection)
 */
export function resolvePersona(
  rubric: string,
  cliPersona: string | null,
): string | null {
  if (cliPersona && cliPersona.trim()) return cliPersona.trim();
  return RUBRIC_DEFAULT_PERSONAS[rubric] ?? null;
}

export interface ArtifactRecord {
  sha256: string;
  bytes: number;
  source: "file" | "inline";
  path: string | null;
}

/** Hash the UTF-8 artifact text, never re-read its source file. */
export function describeArtifact(text: string, artifactFile: string | null = null): ArtifactRecord {
  const hasFile = artifactFile !== null && artifactFile.trim().length > 0;
  // Both separators matter regardless of the host OS. Never emit a directory.
  const leaf = hasFile ? artifactFile!.split(/[\\/]/).at(-1) : null;
  return {
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    bytes: Buffer.byteLength(text, "utf8"),
    source: hasFile ? "file" : "inline",
    path: leaf?.trim() && !/[\\/]/.test(leaf) ? leaf : null,
  };
}

/** Shared boundary for inline/file inputs: prompt and receipt use the same text. */
export function prepareArtifactPrompt(
  rubricText: string, text: string, persona: string | null, artifactFile: string | null,
): { prompt: string; artifact: ArtifactRecord } {
  // No trimming, normalization, or truncation: buildPrompt embeds text verbatim.
  return {
    prompt: buildPrompt(rubricText, text, persona),
    artifact: describeArtifact(text, artifactFile),
  };
}

export function buildPrompt(rubricText: string, artifact: string, persona?: string | null): string {
  const personaPrefix = persona && persona.trim()
    ? `Judge as ${persona.trim()} — channel the top-0.001% standard in their domain; scrutinize as they would and catch the minute details they would catch.\n\n`
    : "";
  return `${personaPrefix}${rubricText}

ARTIFACT:
\`\`\`
${artifact}
\`\`\`

Return ONLY a single JSON object on one line. No markdown fences. No prose. Exactly this schema:
{"verdict":"pass"|"fail"|"uncertain","confidence":0-100,"flags":["short reason 1","short reason 2"]}`;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function estimateTokens(text: string): number {
  return Math.max(1, Math.floor(text.length / 4));
}

function newJurorError(
  model: string,
  family: string,
  flags: string[],
  error: string,
  latencyMs = 0,
  raw = "",
  tokensIn = 0,
  tokensOut = 0,
  verdict: Verdict = "error",
): JurorResult {
  return {
    model,
    family,
    verdict,
    confidence: 0,
    flags,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    latency_ms: latencyMs,
    raw_response: raw,
    error,
  };
}

/**
 * ⛔ THE PANEL WAS THROWING AWAY ITS BEST REVIEWS.
 *
 * parseVerdict() extracted the verdict with `/\{[\s\S]*?\}/` -- NON-GREEDY, so
 * it stopped at the first `}` ANYWHERE in the response, including one inside a
 * string. A juror that wrote
 *
 *     {"verdict":"fail","flags":["`{ domain: \"\" }` falls back silently"]}
 *
 * got truncated mid-string and came back as `json decode: Unterminated string`,
 * i.e. a DOWN LANE. The verdict, the confidence and every finding were discarded.
 *
 * ⭐ THE SELECTION BIAS IS THE REAL DAMAGE. A juror that says "looks fine" has no
 * reason to quote code. A juror that found something quotes the line -- and code
 * is where the braces are. So the panel dropped verdicts in proportion to how
 * specific they were, and the degradation looked like a flaky CLI rather than
 * censorship of the findings. Three separate lanes hit it on one review tonight,
 * every one of them carrying real defects.
 *
 * Balanced scan instead, string- and escape-aware. Each `{` is tried in turn, so
 * a brace in the prose before the JSON costs a retry rather than the verdict.
 *
 * "Parses as JSON" is NOT a sufficient acceptance test, which a test caught: a
 * juror writing "note: {} is empty" before its verdict hands you a perfectly
 * valid `{}`, and taking it turns a real verdict into `error` just as surely as
 * the truncation did. So a candidate carrying the key we came for wins, and a
 * bare valid object is only the fallback.
 */
export function extractJsonObject(
  raw: string,
  requiredKey = "verdict",
): string | null {
  let fallback: string | null = null;
  for (let start = raw.indexOf("{"); start >= 0; start = raw.indexOf("{", start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < raw.length; i++) {
      const c = raw[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        const candidate = raw.slice(start, i + 1);
        try {
          const parsed = JSON.parse(candidate);
          if (parsed && typeof parsed === "object" && requiredKey in parsed)
            return candidate;
          fallback ??= candidate;
        } catch {
          // balanced but not valid JSON -- fall through to the next `{`
        }
        break;
      }
    }
  }
  return fallback;
}

export function parseVerdict(
  raw: string,
  model: string,
  family: string,
  tokensIn: number,
  tokensOut: number,
  latencyMs: number,
): JurorResult {
  const match = extractJsonObject(raw);
  if (!match) {
    return newJurorError(
      model,
      family,
      [],
      "no JSON object in response",
      latencyMs,
      raw,
      tokensIn,
      tokensOut,
    );
  }
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(match) as Record<string, unknown>;
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return newJurorError(
      model,
      family,
      [],
      `json decode: ${msg}`,
      latencyMs,
      raw,
      tokensIn,
      tokensOut,
    );
  }

  let verdict = String(obj["verdict"] ?? "error").toLowerCase().trim() as Verdict;
  if (!["pass", "fail", "uncertain"].includes(verdict)) {
    verdict = "error";
  }

  let confidence = 0;
  const rawConf = obj["confidence"];
  if (typeof rawConf === "number" && Number.isFinite(rawConf)) {
    confidence = Math.floor(rawConf);
  } else if (typeof rawConf === "string") {
    const parsed = parseInt(rawConf, 10);
    if (!Number.isNaN(parsed)) confidence = parsed;
  }
  confidence = Math.max(0, Math.min(100, confidence));

  let flags: string[];
  const rawFlags = obj["flags"];
  if (Array.isArray(rawFlags)) {
    flags = rawFlags.map((f) => String(f));
  } else if (rawFlags === undefined || rawFlags === null) {
    flags = [];
  } else {
    flags = [String(rawFlags)];
  }

  return {
    model,
    family,
    verdict,
    confidence,
    flags,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    latency_ms: latencyMs,
    raw_response: raw,
    error: null,
  };
}

function cliInstalled(binName: string): boolean {
  // Use Bun's sync spawn with `which`. Returns true if binary on PATH.
  try {
    const proc = Bun.spawnSync(["which", binName], {
      stdout: "pipe",
      stderr: "pipe",
    });
    return proc.exitCode === 0;
  } catch {
    return false;
  }
}

function ensureCli(
  binName: string,
  family: string,
  model: string,
): JurorResult | null {
  if (cliInstalled(binName)) return null;
  return newJurorError(
    model,
    family,
    ["CLI_NOT_INSTALLED"],
    `\`${binName}\` not on PATH — install + authenticate the OAuth CLI, ` +
      "See jury_panel.ts docstring for setup.",
  );
}


// ─── CLI runners (OAuth) ────────────────────────────────────────────────────

async function spawnWithTimeout(
  cmd: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  // Filter out undefined env values for Bun's spawn API.
  const cleanEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) cleanEnv[k] = v;
  }

  const proc = Bun.spawn(cmd, {
    env: cleanEnv,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);

  const [stdoutText, stderrText, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timeoutId);

  return {
    exitCode: exitCode ?? -1,
    stdout: stdoutText,
    stderr: stderrText,
    timedOut,
  };
}

function envWithoutKeys(removeKeys: string[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!removeKeys.includes(k)) out[k] = v;
  }
  return out;
}

async function runGemini(
  model: string,
  prompt: string,
  modelArgs: string[] = ["--model", model],
): Promise<JurorResult> {
  if (!cliInstalled(AGY_BIN)) {
    return ensureCli(AGY_BIN, "google", model) as JurorResult;
  }
  const start = Date.now();
  // Strip API-key env vars so agy uses OAuth (not pay-per-token API).
  const childEnv = envWithoutKeys([
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GENAI_API_KEY",
  ]);

  let result: { exitCode: number; stdout: string; stderr: string; timedOut: boolean };
  try {
    result = await spawnWithTimeout(
      [
        AGY_BIN,
        ...modelArgs,
        "--dangerously-skip-permissions",
        "--sandbox",
        "--print-timeout",
        `${CALL_TIMEOUT_S}s`,
        "-p",
        prompt,
      ],
      childEnv,
      CALL_TIMEOUT_MS,
    );
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return newJurorError(
      model,
      "google",
      [],
      `agy spawn failed: ${msg}`,
      Date.now() - start,
    );
  }

  const latencyMs = Date.now() - start;
  if (result.timedOut) {
    return newJurorError(
      model,
      "google",
      [],
      `timeout after ${CALL_TIMEOUT_S}s`,
      latencyMs,
      "",
      0,
      0,
      "timeout",
    );
  }
  if (result.exitCode !== 0) {
    const remediation = geminiModelRemediation(model, result.stderr);
    return newJurorError(
      model,
      "google",
      [],
      remediation ?? `agy exit ${result.exitCode}: ${result.stderr.slice(0, 500)}`,
      latencyMs,
    );
  }

  const raw = result.stdout.trim();
  return parseVerdict(
    raw,
    model,
    "google",
    estimateTokens(prompt),
    estimateTokens(raw),
    latencyMs,
  );
}

/**
 * codex prints `model: <id>` in its startup preamble. When the lane is unpinned
 * that line is the only record of who actually reviewed.
 */
export function reportedCodexModel(stdout: string): string {
  const m = stdout.match(/^model:\s*(\S+)\s*$/m);
  return m ? m[1] : CODEX_ACCOUNT_DEFAULT;
}

/**
 * agy answers an unknown --model with its full available list. That is a
 * complete, actionable answer buried in a 500-char truncated stderr dump, where
 * it reads as noise. Lift it into the fix (XOS-335).
 */
export function geminiModelRemediation(
  model: string,
  stderr: string,
): string | null {
  if (!/not recognized as a known model|invalid model selection/i.test(stderr))
    return null;
  const available = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z][\w.\- ]*\((Low|Medium|High)\)$/.test(l));
  const list = available.length
    ? ` Available right now: ${available.join(", ")}.`
    : "";
  return (
    `agy does not know the model "${model}", so this lane never ran.${list} ` +
    `Fix: set GEMINI_CLI_PREMIUM_MODEL / GEMINI_CLI_DEFAULT_MODEL in ` +
    `~/.co-dialectic/.env to one of those names, or run \`agy --model x -p y\` ` +
    `to see the current list. Model lineups change; a pin here is a dated snapshot.`
  );
}

async function runCodex(model: string, prompt: string): Promise<JurorResult> {
  if (!cliInstalled(CODEX_BIN)) {
    return ensureCli(CODEX_BIN, "openai", model) as JurorResult;
  }
  const start = Date.now();
  const childEnv = envWithoutKeys(["OPENAI_API_KEY"]);

  // Create temp file for --output-last-message.
  const tmpDir = mkdtempSync(join(tmpdir(), "judge-panel-codex-"));
  const lastMsgPath = join(tmpDir, "last-message.txt");

  try {
    let result: {
      exitCode: number;
      stdout: string;
      stderr: string;
      timedOut: boolean;
    };
    try {
      result = await spawnWithTimeout(
        [
          CODEX_BIN,
          "exec",
          "--skip-git-repo-check",
          "--color",
          "never",
          "--sandbox",
          "read-only",
          "--output-last-message",
          lastMsgPath,
          // An empty model is not a bug: it means "let codex use the account's
          // configured model" (XOS-335). Passing `-m ""` would be a bug, so the
          // flag is omitted entirely rather than passed empty.
          ...(model ? ["-m", model] : []),
          prompt,
        ],
        childEnv,
        CALL_TIMEOUT_MS,
      );
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return newJurorError(
        model,
        "openai",
        [],
        `codex spawn failed: ${msg}`,
        Date.now() - start,
      );
    }

    const latencyMs = Date.now() - start;
    if (result.timedOut) {
      return newJurorError(
        model,
        "openai",
        [],
        `timeout after ${CALL_TIMEOUT_S}s`,
        latencyMs,
        "",
        0,
        0,
        "timeout",
      );
    }
    if (result.exitCode !== 0) {
      const errSnippet =
        result.stderr.slice(0, 500) || result.stdout.slice(0, 500);
      return newJurorError(
        model,
        "openai",
        [],
        `codex exit ${result.exitCode}: ${errSnippet}`,
        latencyMs,
      );
    }

    let raw = "";
    try {
      raw = readFileSync(lastMsgPath, "utf-8").trim();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return newJurorError(
        model,
        "openai",
        [],
        `codex last-message read failed: ${msg}`,
        latencyMs,
      );
    }
    if (!raw) {
      // Fallback: scan stdout for a JSON object as a last resort.
      raw = result.stdout.trim();
    }

    // Record WHICH model judged. Unpinned, only codex knows, and it prints the
    // answer in its preamble -- "a named reviewer model in every review artifact"
    // does not survive a lane that reports an empty string.
    return parseVerdict(
      raw,
      model || reportedCodexModel(result.stdout),
      "openai",
      estimateTokens(prompt),
      estimateTokens(raw),
      latencyMs,
    );
  } finally {
    try {
      unlinkSync(lastMsgPath);
    } catch {
      // ignore
    }
    try {
      // Remove the temp dir as well.
      const { rmdirSync } = require("fs") as typeof import("fs");
      rmdirSync(tmpDir);
    } catch {
      // ignore
    }
  }
}

// ─── Cascade orchestration ──────────────────────────────────────────────────

interface AggregateResult {
  agreement: string;
  confidenceTier: string;
  escalate: boolean;
}

interface FinalVerdictResult {
  final_verdict: Verdict;
  final_confidence: number;
}

const REAL_VERDICTS: Verdict[] = ["pass", "fail", "uncertain"];

/**
 * ⛔ XOS-335: main() returned 0 unconditionally. A panel where EVERY lane failed
 * -- a stale model pin, a CLI rejecting the model, a truncated response --
 * printed `"final_verdict": "error"`, `"distinct_families_returned": 0`, a LOUD
 * degradation flag ... and then told its caller SUCCESS.
 *
 * XOS-207 built that flag. It put the signal in the JSON and left the exit code
 * alone, so the only callers protected by it were the ones that parse the JSON.
 * Any `jury_panel.ts … && merge` saw a clean exit and merged unreviewed code.
 * "I checked nothing" and "I checked and approved" were the same signal.
 *
 * A verdict of `fail` is deliberately still 0: that is the gate WORKING, the
 * caller reads the verdict, and making a real finding look like a crash would
 * push people toward `|| true`. Only "the panel did not run" is non-zero.
 */
export const EXIT_OK = 0;
export const EXIT_USAGE = 2;
export const EXIT_NOT_REVIEWED = 3;

export function exitCodeFor(result: {
  final_verdict: Verdict;
  cross_family: { distinct_families_returned: number };
}): number {
  if (result.cross_family.distinct_families_returned === 0)
    return EXIT_NOT_REVIEWED;
  if (result.final_verdict === "error" || result.final_verdict === "timeout")
    return EXIT_NOT_REVIEWED;
  return EXIT_OK;
}

function returnedRealVerdict(juror: JurorResult): boolean {
  return REAL_VERDICTS.includes(juror.verdict);
}

function laneDownReason(juror: JurorResult): string {
  const error = juror.error?.trim();
  if (error) return error;
  const firstFlag = juror.flags[0]?.trim();
  if (firstFlag) return firstFlag;
  return "no verdict returned";
}

export function computeCrossFamily(jurors: JurorResult[], staleOverrides: readonly string[] = []): CrossFamilyHealth {
  const familiesReturned = new Set<string>();
  const downLanes: CrossFamilyDownLane[] = [];

  for (const juror of jurors) {
    if (returnedRealVerdict(juror)) {
      familiesReturned.add(juror.family);
    }
    if (!returnedRealVerdict(juror)) {
      downLanes.push({
        family: juror.family,
        model: juror.model,
        reason: laneDownReason(juror),
      });
    }
  }

  return {
    distinct_families_returned: familiesReturned.size,
    degraded: familiesReturned.size < 2,
    down_lanes: downLanes,
    ...(staleOverrides.length > 0 ? { stale_overrides_ignored: [...staleOverrides] } : {}),
  };
}

function crossFamilyDegradedFlag(
  crossFamily: CrossFamilyHealth,
  jurors: JurorResult[],
): string {
  const familiesReturned = Array.from(
    new Set(
      jurors
        .filter((juror) => returnedRealVerdict(juror))
        .map((juror) => juror.family),
    ),
  );
  const returnedSummary =
    familiesReturned.length > 0 ? familiesReturned.join(", ") : "none";
  const downSummary = crossFamily.down_lanes
    .map((lane) => `${lane.family} (${lane.reason})`)
    .join(", ");

  if (crossFamily.distinct_families_returned === 0) {
    const downDetails = downSummary ? ` (${downSummary})` : "";
    return `⚠ CROSS-FAMILY DEGRADED: no lane returned a verdict${downDetails}`;
  }

  if (crossFamily.down_lanes.length > 0) {
    return `⚠ CROSS-FAMILY DEGRADED: only ${returnedSummary} returned; ${downSummary} lane(s) down`;
  }

  return `⚠ CROSS-FAMILY DEGRADED: only ${returnedSummary} family returned a verdict (need ≥2 distinct families for cross-family)`;
}

export function appendCrossFamilyDegradationFlag(
  allFlags: string[],
  crossFamily: CrossFamilyHealth,
  jurors: JurorResult[],
): string[] {
  if (!crossFamily.degraded) return allFlags;
  return [...allFlags, crossFamilyDegradedFlag(crossFamily, jurors)];
}

export function computeFinalVerdict(
  small: JurorResult[],
  big: JurorResult | null,
  escalate: boolean,
): FinalVerdictResult {
  if (!escalate) {
    const finalVerdict = small[0]!.verdict;
    const confs = small
      .filter((j) => j.verdict === "pass" || j.verdict === "fail")
      .map((j) => j.confidence);
    const finalConfidence =
      confs.length > 0
        ? Math.floor(confs.reduce((a, b) => a + b, 0) / confs.length)
        : 0;
    return {
      final_verdict: finalVerdict,
      final_confidence: finalConfidence,
    };
  }

  if (big && (big.verdict === "pass" || big.verdict === "fail")) {
    const bigVerdict = big.verdict;
    const aligned = small
      .filter((j) => j.verdict === bigVerdict)
      .map((j) => j.confidence);
    if (aligned.length > 0) {
      const avgAligned = aligned.reduce((a, b) => a + b, 0) / aligned.length;
      return {
        final_verdict: bigVerdict,
        final_confidence: Math.floor((big.confidence + avgAligned) / 2),
      };
    }
    return {
      final_verdict: bigVerdict,
      final_confidence: big.confidence,
    };
  }

  if (big && big.verdict === "uncertain") {
    return {
      final_verdict: "uncertain",
      final_confidence: big.confidence,
    };
  }

  return {
    final_verdict: "error",
    final_confidence: 0,
  };
}

function aggregate(small: JurorResult[]): AggregateResult {
  const verdicts = small
    .filter((j) => REAL_VERDICTS.includes(j.verdict))
    .map((j) => j.verdict);

  if (verdicts.length < 2) {
    return { agreement: "insufficient", confidenceTier: "n/a", escalate: true };
  }
  if (verdicts.some((v) => v === "uncertain")) {
    return { agreement: "disagree", confidenceTier: "n/a", escalate: true };
  }
  const unique = new Set(verdicts);
  if (unique.size === 1) {
    const confs = small
      .filter((j) => j.verdict === "pass" || j.verdict === "fail")
      .map((j) => j.confidence);
    const tier = confs.every((c) => c >= CONFIDENCE_THRESHOLD) ? "high" : "low";
    return {
      agreement: "agree",
      confidenceTier: tier,
      escalate: tier === "low",
    };
  }
  return { agreement: "disagree", confidenceTier: "n/a", escalate: true };
}

async function runGoogleJudge(
  prompt: string,
  tier: "cheapest" | "mostCapable",
  override?: string,
): Promise<JurorResult> {
  try {
    const lane = await googleLane();
    const model = override ?? lane[tier];
    if (!model) throw new Error(`Google lane is missing its ${tier} model`);
    const modelArgs = model === lane[tier] ? lane.modelArgs?.[tier] : undefined;
    return runGemini(model, prompt, modelArgs);
  } catch (error: unknown) {
    const problem = error instanceof Error ? error : new Error(String(error));
    const remediation = "remediation" in problem ? String(problem.remediation) : "";
    return newJurorError(
      // No model was dispatched when discovery failed.
      override === undefined ? "" : override,
      "google",
      [problem.name],
      [problem.message, remediation].filter(Boolean).join("\n"),
    );
  }
}

async function runSmallPanel(prompt: string): Promise<JurorResult[]> {
  return Promise.all([
    runGoogleJudge(prompt, "cheapest"),
    runCodex(SMALL_OPENAI, prompt),
  ]);
}

async function runTiebreaker(
  prompt: string,
  tiebreakerModel?: string,
): Promise<JurorResult> {
  if (tiebreakerModel === undefined || tiebreakerModel.toLowerCase().startsWith("gemini")) {
    return runGoogleJudge(prompt, "mostCapable", tiebreakerModel);
  }
  return runCodex(tiebreakerModel, prompt);
}

function estimateCost(jurors: JurorResult[], tier: "cheapest" | "mostCapable"): number {
  let total = 0.0;
  for (const j of jurors) {
    const p = PRICING[`${j.family}:${tier}`];
    if (!p) continue;
    total += (j.tokens_in / 1_000_000) * p.in;
    total += (j.tokens_out / 1_000_000) * p.out;
  }
  return Math.round(total * 1_000_000) / 1_000_000;
}

export async function runCascade(
  rubricSlug: string,
  artifact: string,
  rubricText: string | null,
  tiebreaker: string | null,
  cliPersona: string | null = null,
  artifactFile: string | null = null,
  judges = { small: runSmallPanel, tiebreaker: runTiebreaker },
): Promise<CascadeResult> {
  const tb = tiebreaker ?? DEFAULT_TIEBREAKER;
  let template: string;
  if (rubricSlug === "custom") {
    if (!rubricText) {
      throw new Error("rubric=custom requires --rubric-text");
    }
    template = rubricText;
  } else {
    const t = RUBRICS[rubricSlug];
    if (!t) throw new Error(`unknown rubric: ${rubricSlug}`);
    template = t;
  }

  const effectivePersona = resolvePersona(rubricSlug, cliPersona);
  const prepared = prepareArtifactPrompt(template, artifact, effectivePersona, artifactFile);
  const { prompt } = prepared;

  // Stage 1 — small-fish panel
  const small = await judges.small(prompt);
  const { agreement, confidenceTier, escalate } = aggregate(small);

  // Stage 2 — tiebreaker (only if needed)
  let big: JurorResult | null = null;
  if (escalate) {
    big = await judges.tiebreaker(prompt, tb);
  }

  const {
    final_verdict: finalVerdict,
    final_confidence: finalConfidence,
  } = computeFinalVerdict(small, big, escalate);

  // Collect flags (dedup while preserving order)
  const jurorsForFlags = big ? [...small, big] : [...small];
  let allFlags: string[] = [];
  for (const j of jurorsForFlags) {
    for (const f of j.flags) {
      if (!allFlags.includes(f)) allFlags.push(f);
    }
  }
  const crossFamily = computeCrossFamily(jurorsForFlags, [...staleOverrideNotices]);
  allFlags = appendCrossFamilyDegradationFlag(
    allFlags,
    crossFamily,
    jurorsForFlags,
  );

  // Cost estimate vs naive parallel jury (3× big-fish run on same artifact)
  const costActual = estimateCost(small, "cheapest") +
    (big ? estimateCost([big], "mostCapable") : 0);
  const naiveTokensIn = estimateTokens(prompt);
  const naiveTokensOut = 64;
  const bigPrice = PRICING["openai:mostCapable"] ?? { in: 1.25, out: 10.0 };
  const costNaive =
    3 *
    ((naiveTokensIn / 1_000_000) * bigPrice.in +
      (naiveTokensOut / 1_000_000) * bigPrice.out);
  const ratio =
    costNaive > 0 ? Math.round((costActual / costNaive) * 10000) / 10000 : null;

  return {
    version: VERSION,
    rubric: rubricSlug,
    persona: effectivePersona,
    cascade: {
      stage_1_small_fish: small,
      agreement,
      confidence_tier: confidenceTier,
      escalated: escalate,
      stage_2_tiebreaker: big,
    },
    final_verdict: finalVerdict,
    final_confidence: finalConfidence,
    cross_family: crossFamily,
    all_flags: allFlags,
    cost_usd_estimate: costActual,
    cost_vs_naive_parallel_jury_ratio: ratio,
    artifact: prepared.artifact,
  };
}

/**
 * Serialize the result. NO string redaction — deliberately, after four failed attempts.
 *
 * XOS-474 tried to scrub emitted strings four times and a cross-family jury found a
 * distinct defect each round, all measured rather than argued:
 *   1. suppressing lines containing `/` or `\` destroyed 3 of 5 real juror flags.
 *   2. an unanchored absolute-path pattern turned "rules/x/handler.ts" into
 *      "ruleshandler.ts".
 *   3. boundary-anchoring mangled "</div>" and "GET /api/users" and still leaked
 *      "path:/Users/<name>/..." — both directions forced by one character, since ':'
 *      had to be excluded to protect "https://".
 *   4. replacing the literal $USER everywhere corrupted the CONTRACT: USER=ba78 altered
 *      artifact.sha256 and USER=pass rewrote final_verdict. Confining it to a free-text
 *      key allowlist then left `persona` leaking, tainted nested contract fields under a
 *      free-text parent, and a prefix collision rewrote a SIBLING user's path: with
 *      HOME ending in "/ann", a path under ".../anna/" became "~a/...".
 *
 * The pattern is the finding: post-hoc surgery on arbitrary strings cannot distinguish a
 * path from prose, HTML, a URL, a hex digest or a sibling username. The jury's verdict
 * was to pull it rather than patch a fifth time, and that is what this is.
 *
 * Privacy is handled STRUCTURALLY instead, where a path is KNOWN rather than guessed:
 * the artifact `path` field carries a basename, and the --artifact-file read error
 * reports a basename plus an error code instead of echoing the OS message.
 */
export function serializeOutput(value: unknown, pretty = false): string {
  return pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
}

// ─── CLI argument parsing ───────────────────────────────────────────────────

function printUsageError(msg: string): never {
  process.stderr.write(
    `jury_panel.ts: ${msg}\n\n` +
      "Usage: bun run jury_panel.ts --rubric <slug> (--artifact <text> | --artifact-file <path>)\n" +
      "                                  [--rubric-text <text>] [--tiebreaker <model>]\n" +
      "                                  [--persona <name(s)>]\n" +
      "                                  [--silent]\n" +
      "\n" +
      "  --persona        Inject a persona lens into every judge prompt.\n" +
      "                   E.g.: --persona \"Steve Jobs + Jony Ive\"\n" +
      "                   Also readable from env: JUDGE_PANEL_PERSONAS\n" +
      "                   Overrides any rubric default from RUBRIC_DEFAULT_PERSONAS.\n" +
      "                   Built-in defaults by rubric:\n" +
      "                     spec-coherence   → Jeff Dean\n" +
      "                     prompt-quality   → Shreyas Doshi\n" +
      "                     prompt-sharpen   → Shreyas Doshi\n" +
      "                     hallucination, flattery, patent-safety → none\n",
  );
  process.exit(2);
}

function parseArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = {
    rubric: "",
    rubricText: null,
    artifact: null,
    artifactFile: null,
    tiebreaker: null,
    // Seed from env first; CLI flag (parsed below) wins over it.
    persona: process.env["JUDGE_PANEL_PERSONAS"] ?? null,
    silent: false,
  };

  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    const needsValue = (name: string): string => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) {
        printUsageError(`${name} requires a value`);
      }
      i += 2;
      return v;
    };

    if (a === "--rubric") {
      args.rubric = needsValue("--rubric");
    } else if (a === "--persona") {
      args.persona = needsValue("--persona");
    } else if (a === "--rubric-text") {
      args.rubricText = needsValue("--rubric-text");
    } else if (a === "--artifact") {
      args.artifact = needsValue("--artifact");
    } else if (a === "--artifact-file") {
      args.artifactFile = needsValue("--artifact-file");
    } else if (a === "--tiebreaker") {
      args.tiebreaker = needsValue("--tiebreaker");
    } else if (a === "--silent") {
      args.silent = true;
      i += 1;
    } else if (a === "-h" || a === "--help") {
      printUsageError("help");
    } else {
      printUsageError(`unknown argument: ${a}`);
    }
  }

  if (!args.rubric) {
    printUsageError("--rubric is required");
  }
  const allowedRubrics = [...Object.keys(RUBRICS), "custom"];
  if (!allowedRubrics.includes(args.rubric)) {
    printUsageError(
      `--rubric must be one of: ${allowedRubrics.join(", ")} (got '${args.rubric}')`,
    );
  }
  if (
    (args.artifact === null && args.artifactFile === null) ||
    (args.artifact !== null && args.artifactFile !== null)
  ) {
    printUsageError("exactly one of --artifact or --artifact-file is required");
  }

  return args;
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));

  let artifact = args.artifact;
  if (args.artifactFile) {
    try {
      artifact = readFileSync(args.artifactFile, "utf-8");
    } catch (e: unknown) {
      // Structural, not textual: the OS message embeds the FULL absolute path, which is
      // this user's home layout. We KNOW the path here, so we choose what to print —
      // basename plus error code. See serializeOutput for why scrubbing was abandoned.
      const code = (e as { code?: string } | null)?.code ?? "read failed";
      process.stderr.write(
        serializeOutput({
          version: VERSION,
        error: `failed to read --artifact-file (${basename(args.artifactFile)}): ${code}. Check that the file exists and is readable.`,
        }) + "\n",
      );
      return 2;
    }
  }
  if (artifact === null) {
    // Should be unreachable due to parseArgs validation.
    process.stderr.write(
      serializeOutput({ version: VERSION, error: "no artifact provided" }) + "\n",
    );
    return 2;
  }

  let result: CascadeResult;
  try {
    result = await runCascade(
      args.rubric,
      artifact,
      args.rubricText,
      args.tiebreaker,
      args.persona,
      args.artifactFile,
    );
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(
      serializeOutput({ version: VERSION, error: msg }) + "\n",
    );
    return 2;
  }

  if (args.silent) {
    for (const j of result.cascade.stage_1_small_fish) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (j as any).raw_response;
    }
    if (result.cascade.stage_2_tiebreaker) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (result.cascade.stage_2_tiebreaker as any).raw_response;
    }
  }

  const json = serializeOutput(result, !args.silent);
  process.stdout.write(json + "\n");

  const code = exitCodeFor(result);
  if (code === EXIT_NOT_REVIEWED) {
    // The JSON already carries the detail. stderr carries the one sentence a
    // human reading a failed CI step needs, because stdout is usually piped.
    process.stderr.write(
      `judge-panel: NOT REVIEWED — ${result.cross_family.distinct_families_returned} ` +
        `of the cross-family lanes returned a verdict. This is a broken gate, not a ` +
        `verdict. Fix: check the down_lanes in the JSON above; a model pin that the ` +
        `CLI no longer recognizes is the usual cause.\n`,
    );
  }
  return code;
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        serializeOutput({ version: VERSION, error: `uncaught: ${msg}` }) + "\n",
      );
      process.exit(2);
    });
}
