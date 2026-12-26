#!/usr/bin/env bun
/**
 * jury_panel.ts — jury cascade-then-jury harness.
 *
 * Small-fish first: ≥2 cross-family cheap judges in parallel.
 * Escalate to one big-fish cross-family tiebreaker on disagreement or low confidence.
 *
 * The default panel uses strict-ZDR free models when OPENROUTER_API_KEY is set.
 * The fallback panel uses OAuth-authenticated local CLIs:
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
 * Missing or failing OAuth CLIs return lane errors.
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
  appendFileSync,
  mkdirSync,
  writeFileSync,
} from "fs";
import { homedir, tmpdir } from "os";
import { basename, dirname, join, resolve } from "path";
import { createHash, randomUUID } from "node:crypto";
import { runFixLoop, parseRequiredFixes, buildFixerPrompt, extractRevised, type RequiredFix, type FixLoopReport } from "./autofix.ts";
import { applyXLengthGuard, rubricHasXLimit, xLengthPromptNote, xWeightedLength, type XLengthGuardRecord } from "./x_length.ts";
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
  /** Present only when the judge was asked for fixes (fix-and-rejudge mode). */
  required_fixes?: RequiredFix[];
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

export type PanelSource = "openrouter-default" | "openrouter-agy-hybrid" | "router-cascade" | "agy-codex-fallback";
export type TiebreakerTier =
  | "openrouter-free"
  | "openrouter-paid"
  | "router-cascade"
  | "cascading-escalation"
  | "agy-codex-fallback"
  | "explicit-override";

interface CascadeResult {
  version: string;
  rubric: string;
  persona: string | null;
  cascade: {
    run_id: string;
    stage_1_small_fish: JurorResult[];
    agreement: string;
    confidence_tier: string;
    escalated: boolean;
    stage_2_tiebreaker: JurorResult | null;
    panel_source?: PanelSource;
    tiebreaker_tier?: TiebreakerTier;
  };
  final_verdict: Verdict;
  final_confidence: number;
  cross_family: CrossFamilyHealth;
  all_flags: string[];
  cost_usd_estimate: number;
  cost_vs_naive_parallel_jury_ratio: number | null;
  artifact: ArtifactRecord;
  quality_log_write_error?: string;
  /** Present when the rubric states an X 280 limit: deterministic weighted length and any fabricated >280 claims discarded. */
  x_length_guard?: XLengthGuardRecord;
  fix_loop?: FixLoopReport;
}

interface ParsedArgs {
  rubric: string;
  rubricText: string | null;
  artifact: string | null;
  artifactFile: string | null;
  tiebreaker: string | null;
  persona: string | null;
  silent: boolean;
  autoFix: boolean;
  maxFixRounds: number;
  revisedOut: string | null;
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

// ─── OpenRouter discovery ────────────────────────────────────────────────────

/** Model metadata from /models?zdr=true. The filter alone is not endpoint policy evidence. */
export interface OpenRouterCandidate {
  id: string;
  family?: unknown;
  author?: unknown;
  pricing?: Record<string, unknown>;
  supported_parameters?: unknown;
}

/** A judge must be able to write free text. Constrained-decoding models such as
 * scaledown/toolcall*:free only return tool choices (HTTP 400 "requires a non-empty
 * 'tools' array" on a chat prompt) and advertise no `max_tokens` parameter, so they
 * can never produce a verdict. Excluding them is what lets the panel see that the
 * free strict-ZDR pool really holds one usable family, instead of two with a dead one. */
export function isChatJudgeCapable(candidate: OpenRouterCandidate): boolean {
  if (/toolcall/i.test(candidate.id)) return false;
  const params = candidate.supported_parameters;
  return !Array.isArray(params) || params.includes("max_tokens");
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
  paidByFamily?: Record<string, OpenRouterCandidate[]>;
  excluded: { model: string; reason: "unknown_family" | "privacy_exclusion" | "not_chat_capable" }[];
  down_lane: CrossFamilyDownLane | null;
}

/** Pure selection boundary for paid OpenRouter models (used by tiebreaker Tier 2).
 * Applies the exact same family-derivation and strict-ZDR policy as free models. */
export function groupPaidOpenRouterModels(
  candidates: readonly OpenRouterCandidate[],
  endpoints: readonly OpenRouterZdrEndpoint[],
): Record<string, OpenRouterCandidate[]> {
  const groups = new Map<string, OpenRouterCandidate[]>();
  for (const candidate of candidates) {
    if (isFreeOpenRouterModel(candidate)) continue;
    if (!isChatJudgeCapable(candidate)) continue;
    const family = openRouterFamily(candidate);
    if (!family) continue;
    if (strictZdrProviderTags(candidate.id, endpoints).length === 0) continue;
    const members = groups.get(family) ?? [];
    if (!members.some((member) => member.id === candidate.id)) {
      members.push({ ...candidate, family });
    }
    groups.set(family, members);
  }
  return Object.fromEntries(groups);
}

/**
 * Curated, ordered, latency-first tiebreaker preference lists.
 * Re-verified against live OpenRouter /api/v1/models?zdr=true + /api/v1/endpoints/zdr.
 * Ordered by latency-class first (fast/flash/mini/haiku), with judging quality as
 * tie-break among fast options — NOT ordered by context window or parameter count.
 */
export const TIEBREAKER_FREE_PREFERENCES: readonly string[] = [
  "z-ai/glm-5.3:free",
  "scaledown/toolcall-fast:free",
  "scaledown/toolcall:free",
  // Fast catalog entries to prefer if strict ZDR endpoints become available.
  "nvidia/nemotron-3.5-lightning:free",
  "google/gemma-4-26b-a4b-it:free",
];

export const TIEBREAKER_PAID_PREFERENCES: readonly string[] = [
  "anthropic/claude-haiku-5.5",
  "openai/gpt-6-luna",
  "google/gemma-4-26b-a4b-it",
  "deepseek/deepseek-v4.1-flash",
  "mistralai/mistral-5-flash",
  "qwen/qwen4-35b-a3b",
  "z-ai/glm-5.3-flash",
  "xiaomi/mimo-v2.6-flash",
  "minimax/minimax-m3.1-flash",
];

export interface TiebreakerPick {
  candidate: OpenRouterCandidate;
  family: string;
  curatedMiss: boolean;
}

/**
 * Select a family-distinct tiebreaker candidate within a single tier.
 * Prefers entries in `preferences` order; if none of the curated entries are
 * live/family-distinct/policy-eligible, degrades within the SAME tier by picking
 * the first live family-distinct candidate in discovery order (`curatedMiss: true`).
 */
export function selectTiebreakerCandidate(
  byFamily: Record<string, OpenRouterCandidate[]>,
  excludeFamilies: readonly string[],
  preferences: readonly string[],
): TiebreakerPick | null {
  return rankTiebreakerCandidates(byFamily, excludeFamilies, preferences)[0] ?? null;
}

function rankTiebreakerCandidates(
  byFamily: Record<string, OpenRouterCandidate[]>,
  excludeFamilies: readonly string[],
  preferences: readonly string[],
): TiebreakerPick[] {
  const excluded = new Set(
    excludeFamilies.map((f) => f.trim().toLowerCase()).filter(Boolean),
  );
  const eligibleFamilies = Object.entries(byFamily).filter(
    ([family, candidates]) =>
      !excluded.has(family.trim().toLowerCase()) && candidates.length > 0,
  );
  const byId = new Map<string, TiebreakerPick>();
  for (const [family, candidates] of eligibleFamilies) {
    for (const candidate of candidates) {
      if (!byId.has(candidate.id)) {
        byId.set(candidate.id, { candidate, family, curatedMiss: true });
      }
    }
  }

  const ranked: TiebreakerPick[] = [];
  for (const prefId of preferences) {
    const hit = byId.get(prefId);
    if (hit) {
      ranked.push({ ...hit, curatedMiss: false });
      byId.delete(prefId);
    }
  }

  return [...ranked, ...byId.values()];
}

/** Pick 2 free OpenRouter candidates from 2 distinct families for the small-fish panel. */
export function pickSmallPanelCandidates(
  byFamily: Record<string, OpenRouterCandidate[]>,
  preferences: readonly string[] = TIEBREAKER_FREE_PREFERENCES,
): [OpenRouterCandidate, OpenRouterCandidate] | null {
  const families = Object.entries(byFamily).filter(([, list]) => list.length > 0);
  if (families.length < 2) return null;
  const pickFromFamily = (list: OpenRouterCandidate[]): OpenRouterCandidate => {
    for (const prefId of preferences) {
      const match = list.find((c) => c.id === prefId);
      if (match) return match;
    }
    return list[0]!;
  };
  return [pickFromFamily(families[0]![1]), pickFromFamily(families[1]![1])];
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
    if (!isChatJudgeCapable(candidate)) {
      excluded.push({ model: candidate.id, reason: "not_chat_capable" });
      continue;
    }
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
        `only ${groups.size} eligible distinct families (need 2). Pair the OpenRouter lane with agy.`,
    },
  };
}

/** Optional workspace env file, named by CYBORG_WORKSPACE_ENV (process env, then ~/.co-dialectic/.env).
 * There is deliberately NO default path: this plugin ships in a public catalog, and a default inside one
 * person's home directory is a leak and a product bug on every other machine. */
function workspaceEnvValue(
  name: string,
  env: Record<string, string | undefined>,
  fileEnv: Record<string, string>,
): string | undefined {
  const configured = env.CYBORG_WORKSPACE_ENV?.trim() || fileEnv["CYBORG_WORKSPACE_ENV"]?.trim();
  if (!configured) return undefined;
  const path = configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
  return loadEnv(path)[name]?.trim() || undefined;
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
  return workspaceEnvValue("OPENROUTER_API_KEY", env, fileEnv);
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
        // A 429 on an inference POST from a free model is usually the upstream provider's shared pool being
        // briefly overloaded ("temporarily rate-limited upstream"), not this key's quota.
        // Retry twice with a short backoff before reporting the lane down; the overall
        // deadline above still bounds the total wait.
        const retryDelayMs = Number(process.env.JURY_OPENROUTER_RETRY_DELAY_MS ?? 2000);
        let response = await fetcher(url, { ...init, signal: controller.signal });
        for (let attempt = 1; attempt <= 2 && init.method === "POST" && response.status === 429; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
          response = await fetcher(url, { ...init, signal: controller.signal });
        }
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
        report = {
          ...groupFreeOpenRouterModels(models, endpoints),
          paidByFamily: groupPaidOpenRouterModels(models, endpoints),
        };
      } catch (error) {
        report = { reachable: false, byFamily: {}, paidByFamily: {}, excluded: [], down_lane: {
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
const discoveryByEnv = new WeakMap<
  NonNullable<OpenRouterDiscoveryOptions["env"]>,
  typeof discoverFreeOpenRouterModels
>();

function discoveryForEnv(env?: OpenRouterDiscoveryOptions["env"]): typeof discoverFreeOpenRouterModels {
  if (!env || env === process.env) return discoverFreeOpenRouterModels;
  const cached = discoveryByEnv.get(env);
  if (cached) return cached;
  const discover = createOpenRouterDiscovery({ env });
  discoveryByEnv.set(env, discover);
  return discover;
}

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

// ─── OpenAI-compatible router lanes (Cloudflare, Groq, Cerebras, Nebius) ─────
//
// OpenRouter's free strict-ZDR pool is one model (a single family), so a two-family free panel
// rarely forms and the jury falls to agy/codex. These lanes add more families at $0-ish cost.
// Unlike OpenRouter, none of these publishes a machine-readable ZDR catalog, so strict-ZDR is an
// EXPLICIT ATTESTATION: a lane runs only when its key is set AND `JURY_<ID>_ZDR=1` records that
// the account really has the no-retention setting/contract. No attestation, no lane, no prompt
// leaves the machine. Models are discovered live from `<base>/models` (or listed by the operator
// in `JURY_<ID>_MODELS`), never pinned here, so a model release cannot strand the lane (XOS-456).

export type LaneTier = "free" | "paid";

export interface RouterSpec {
  id: string;
  keyEnv: string;
  /** Which cost tier this router's lane belongs to unless `JURY_<ID>_TIER` overrides it. */
  defaultTier: LaneTier;
  /** Returns the OpenAI-compatible base URL, or undefined when a required setting is missing. */
  baseUrl: (env: Record<string, string | undefined>) => string | undefined;
}

export const ROUTER_SPECS: readonly RouterSpec[] = [
  { id: "cloudflare", keyEnv: "CLOUDFLARE_API_TOKEN", defaultTier: "free",
    baseUrl: (env) => env.CLOUDFLARE_ACCOUNT_ID?.trim()
      ? `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID.trim())}/ai/v1` : undefined },
  { id: "groq", keyEnv: "GROQ_API_KEY", defaultTier: "free", baseUrl: () => "https://api.groq.com/openai/v1" },
  { id: "cerebras", keyEnv: "CEREBRAS_API_KEY", defaultTier: "free", baseUrl: () => "https://api.cerebras.ai/v1" },
  { id: "nebius", keyEnv: "NEBIUS_API_KEY", defaultTier: "paid", baseUrl: () => "https://api.tokenfactory.nebius.com/v1" },
];

/** Family names match OpenRouter's author prefixes so stage-1 `excludeFamilies` works across lanes. */
const ROUTER_FAMILY_PATTERNS: readonly [RegExp, string][] = [
  [/gpt-oss/, "openai"], [/glm|zai-org/, "z-ai"], [/qwen|qwq/, "qwen"], [/llama/, "meta-llama"],
  [/deepseek/, "deepseek"], [/kimi|moonshot/, "moonshotai"], [/mistral|mixtral|codestral/, "mistralai"],
  [/gemma/, "google"], [/minimax/, "minimax"], [/nemotron/, "nvidia"],
];
const ROUTER_NON_CHAT = /embed|whisper|guard|safeguard|moderation|tts|speech|orpheus|image|flux|rerank|diffusion|vision-?only|ocr/;

export function routerFamily(modelId: string): string | null {
  const id = modelId.toLowerCase();
  if (ROUTER_NON_CHAT.test(id)) return null;
  return ROUTER_FAMILY_PATTERNS.find(([pattern]) => pattern.test(id))?.[1] ?? null;
}

export interface RouterModel { router: string; id: string; family: string }

export interface RouterDeps {
  env?: Record<string, string | undefined>;
  fileEnv?: Record<string, string>;
  fetch?: OpenRouterFetch;
}

function routerSetting(name: string, deps: RouterDeps): string | undefined {
  const env = deps.env ?? process.env;
  const direct = env[name]?.trim() || (deps.fileEnv ?? ENV_FILE)[name]?.trim();
  if (direct) return direct;
  return workspaceEnvValue(name, env, deps.fileEnv ?? ENV_FILE);
}

/** THE lane priority (owner rule, 2026-12-22): free routers, then paid routers, then local CLIs
 * (agy / codex), then cascading escalation inside the already-judged families when no third
 * distinct family exists. Both the small panel and the tiebreaker walk this list in order. */
export const LANE_PRIORITY = ["free-routers", "paid-routers", "local-cli", "cascading-escalation"] as const;

/** Lane order WITHIN a cost tier. "openrouter" is a lane like any router. Cloudflare is the preferred
 * router, so it leads; OpenRouter is inserted first when the operator's list omits it. */
export const DEFAULT_ROUTER_ORDER = "cloudflare,openrouter,groq,cerebras,nebius";

export function laneOrder(deps: RouterDeps = {}): string[] {
  const listed = (routerSetting("JURY_ROUTER_ORDER", deps) ?? DEFAULT_ROUTER_ORDER)
    .split(",").map((id) => id.trim().toLowerCase()).filter(Boolean);
  return listed.includes("openrouter") ? listed : ["openrouter", ...listed];
}

export interface EnabledRouter { spec: RouterSpec; base: string; key: string; tier: LaneTier }

/** Routers that are fully configured AND attested strict-ZDR, in lane order, optionally one tier only. */
export function enabledRouters(deps: RouterDeps = {}, tier?: LaneTier): EnabledRouter[] {
  const lookup: Record<string, string | undefined> = {};
  for (const name of ["CLOUDFLARE_ACCOUNT_ID"]) lookup[name] = routerSetting(name, deps);
  const out: EnabledRouter[] = [];
  for (const id of laneOrder(deps)) {
    const spec = ROUTER_SPECS.find((s) => s.id === id);
    if (!spec) continue;
    const key = routerSetting(spec.keyEnv, deps);
    const attested = routerSetting(`JURY_${id.toUpperCase()}_ZDR`, deps) === "1";
    const base = spec.baseUrl(lookup);
    const configured = routerSetting(`JURY_${id.toUpperCase()}_TIER`, deps);
    const laneTier: LaneTier = configured === "free" || configured === "paid" ? configured : spec.defaultTier;
    if (key && attested && base && (!tier || laneTier === tier)) out.push({ spec, base, key, tier: laneTier });
  }
  return out;
}

async function routerJson(url: string, init: RequestInit, fetcher: OpenRouterFetch, label: string, timeoutMs = CALL_TIMEOUT_MS): Promise<unknown> {
  if (timeoutMs <= 0) throw new DOMException(`timeout after ${CALL_TIMEOUT_S}s`, "TimeoutError");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        let response = await fetcher(url, { ...init, signal: controller.signal });
        if (init.method === "POST" && response.status === 429) {
          await new Promise((resolve) => setTimeout(resolve, Number(process.env.JURY_OPENROUTER_RETRY_DELAY_MS ?? 2000)));
          response = await fetcher(url, { ...init, signal: controller.signal });
        }
        // Never echo bodies: they can carry prompts or credentials.
        if (!response.ok) throw new Error(`${label} HTTP ${response.status}; check credentials, quota and model availability.`);
        return await response.json();
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(new DOMException(`timeout after ${CALL_TIMEOUT_S}s`, "TimeoutError")); controller.abort(); }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** One model per distinct family for a router (operator list wins over live discovery). */
export async function discoverRouterModels(
  router: { spec: RouterSpec; base: string; key: string },
  deps: RouterDeps = {},
  all = false,
): Promise<RouterModel[]> {
  const fetcher = deps.fetch ?? openRouterFetch;
  const listed = routerSetting(`JURY_${router.spec.id.toUpperCase()}_MODELS`, deps);
  const ids = listed
    ? listed.split(",").map((s) => s.trim()).filter(Boolean)
    : ((await routerJson(`${router.base}/models`, { headers: { Authorization: `Bearer ${router.key}` } }, fetcher, router.spec.id) as
        { data?: { id?: unknown }[] } | null)?.data ?? []).flatMap((row) => typeof row.id === "string" ? [row.id] : []);
  const byFamily = new Map<string, RouterModel>();
  const everyModel: RouterModel[] = [];
  for (const id of ids) {
    const family = routerFamily(id);
    if (!family) continue;
    everyModel.push({ router: router.spec.id, id, family });
    if (!byFamily.has(family)) byFamily.set(family, { router: router.spec.id, id, family });
  }
  // `all` lists every model (cascading escalation needs a DIFFERENT model of an already-judged family).
  return all ? everyModel : [...byFamily.values()];
}

export async function runRouterModel(
  router: { spec: RouterSpec; base: string; key: string },
  model: RouterModel,
  prompt: string,
  deps: RouterDeps = {},
): Promise<JurorResult> {
  const start = Date.now();
  const label = router.spec.id;
  try {
    const body = await routerJson(`${router.base}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${router.key}`, "Content-Type": "application/json" },
      // Reasoning models (GLM, gpt-oss) spend tokens thinking; without a cap some routers default low and
      // return empty content. Verified live on Cloudflare 2026-12-22: GLM-5.3 empty at 200, fine at 1500.
      body: JSON.stringify({ model: model.id, messages: [{ role: "user", content: prompt }], stream: false,
        max_tokens: Number(routerSetting("JURY_ROUTER_MAX_TOKENS", deps)) || 4096 }),
    }, deps.fetch ?? openRouterFetch, label) as { choices?: { message?: { content?: unknown } }[];
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown }; error?: unknown } | null;
    const raw = body?.choices?.[0]?.message?.content;
    if (body?.error || typeof raw !== "string") throw new Error(`${label} response missing completion; check model availability and response schema.`);
    const count = (value: unknown, text: string): number =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : estimateTokens(text);
    return parseVerdict(raw.trim(), `${label}:${model.id}`, model.family,
      count(body?.usage?.prompt_tokens, prompt), count(body?.usage?.completion_tokens, raw), Date.now() - start);
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return newJurorError(`${label}:${model.id}`, model.family, [timedOut ? "ROUTER_TIMEOUT" : "ROUTER_UNREACHABLE"],
      error instanceof Error && (timedOut || error.message.startsWith(`${label} `))
        ? error.message : `${label} request failed; check connectivity and credentials.`,
      Date.now() - start, "", 0, 0, timedOut ? "timeout" : "error");
  }
}

/** Cascade across attested routers (in order) until `count` real verdicts from distinct, non-excluded
 * families are collected. A lane that errors is recorded in `downLanes` and the cascade moves on. */
export async function collectRouterJurors(
  prompt: string,
  count: number,
  excludeFamilies: readonly string[],
  downLanes: CrossFamilyDownLane[],
  deps: RouterDeps = {},
  run: typeof runRouterModel = runRouterModel,
  scope: { tier?: LaneTier; lane?: string } = {},
): Promise<JurorResult[]> {
  const seen = new Set(excludeFamilies.map((f) => f.toLowerCase()));
  const jurors: JurorResult[] = [];
  for (const router of enabledRouters(deps, scope.tier)) {
    if (scope.lane && router.spec.id !== scope.lane) continue;
    if (jurors.length >= count) break;
    let models: RouterModel[];
    try {
      models = await discoverRouterModels(router, deps);
    } catch (error) {
      downLanes.push({ family: router.spec.id, model: "", reason: error instanceof Error ? error.message : `${router.spec.id} discovery failed` });
      continue;
    }
    for (const model of models) {
      if (jurors.length >= count) break;
      if (seen.has(model.family)) continue;
      const juror = await invokeJuror(() => run(router, model, prompt, deps), model.family, `${router.spec.id}:${model.id}`);
      if (returnedRealVerdict(juror)) { jurors.push(juror); seen.add(model.family); }
      else downLanes.push(jurorDownLane(juror));
    }
  }
  return jurors;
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
  requestFixes = false,
): { prompt: string; artifact: ArtifactRecord } {
  // No trimming, normalization, or truncation: buildPrompt embeds text verbatim.
  return {
    prompt: buildPrompt(rubricText, text, persona, requestFixes),
    artifact: describeArtifact(text, artifactFile),
  };
}

export function buildPrompt(rubricText: string, artifact: string, persona?: string | null, requestFixes = false): string {
  // X-length rubrics get the deterministic weighted count so judges never have to estimate it.
  const lengthNote = rubricHasXLimit(rubricText) ? xLengthPromptNote(xWeightedLength(artifact.trim())) + "\n\n" : "";
  const personaPrefix = persona && persona.trim()
    ? `Judge as ${persona.trim()} — channel the top-0.001% standard in their domain; scrutinize as they would and catch the minute details they would catch.\n\n`
    : "";
  const schema = requestFixes
    ? `{"verdict":"pass"|"fail"|"uncertain","confidence":0-100,"flags":["short reason 1"],"required_fixes":[{"fix":"one concrete edit","changes_meaning":true|false}]}
required_fixes: list each concrete edit needed to make this pass. Set changes_meaning to false ONLY for edits that leave the author's meaning, thesis, claims and framing untouched (typos, wording, formatting, a wrong date or number the author's own sources correct). Set it to true for anything that alters what the author is saying or arguing. If unsure, true. Use [] when verdict is pass.`
    : `{"verdict":"pass"|"fail"|"uncertain","confidence":0-100,"flags":["short reason 1","short reason 2"]}`;
  return `${personaPrefix}${rubricText}

ARTIFACT:
\`\`\`
${artifact}
\`\`\`

${lengthNote}Return ONLY a single JSON object on one line. No markdown fences. No prose. Exactly this schema:
${schema}`;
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
    ...(Array.isArray(obj["required_fixes"]) ? { required_fixes: parseRequiredFixes(obj["required_fixes"]) } : {}),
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
    return await runGemini(model, prompt, modelArgs);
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

export interface OpenRouterPanelDeps {
  env?: Record<string, string | undefined>;
  fileEnv?: Record<string, string>;
  key?: string;
  discover?: () => Promise<OpenRouterDiscovery>;
  runOpenRouterFn?: (
    model: string | OpenRouterCandidate,
    prompt: string,
    options?: { fetch?: OpenRouterFetch; key?: string },
  ) => Promise<JurorResult>;
  runGoogleFn?: (
    prompt: string,
    tier: "cheapest" | "mostCapable",
    override?: string,
  ) => Promise<JurorResult>;
  runCodexFn?: (model: string, prompt: string) => Promise<JurorResult>;
  /** Liveness of a local OAuth CLI lane. Defaults to the capability detector, but only for a
   * lane whose run function is NOT injected, so injected test doubles are never second-guessed. */
  cliReachable?: (family: "google" | "openai") => Promise<{ reachable: boolean; reason?: string }>;
  /** Injection point for the non-OpenRouter router lanes (fetch + env). */
  router?: RouterDeps;
  runRouterFn?: typeof runRouterModel;
}

interface SmallPanelMeta {
  panelSource: PanelSource;
  downLanes: CrossFamilyDownLane[];
  /** Paid OpenRouter spend inside the panel. Paid router lanes are not priced (known gap). */
  costUsd?: number;
}

interface TiebreakerMeta {
  tier: TiebreakerTier;
  candidate?: OpenRouterCandidate;
  flags: string[];
  downLanes: CrossFamilyDownLane[];
  failedCost: number;
}

const smallPanelMetaMap = new WeakMap<JurorResult[], SmallPanelMeta>();
const tiebreakerMetaMap = new WeakMap<JurorResult, TiebreakerMeta>();

async function invokeJuror(
  run: () => Promise<JurorResult>,
  family: string,
  model: string,
): Promise<JurorResult> {
  try {
    return await run();
  } catch {
    return newJurorError(model, family, ["JUROR_INVOCATION_FAILED"],
      "Juror invocation failed before returning a verdict; check the lane setup.");
  }
}

async function discoverOpenRouter(
  discover: () => Promise<OpenRouterDiscovery>,
): Promise<OpenRouterDiscovery> {
  try {
    return await discover();
  } catch {
    return {
      reachable: false, byFamily: {}, paidByFamily: {}, excluded: [],
      down_lane: {
        family: "openrouter", model: "",
        reason: "OpenRouter discovery failed; check connectivity and the models API response.",
      },
    };
  }
}

function jurorDownLane(juror: JurorResult): CrossFamilyDownLane {
  return { model: juror.model, family: juror.family, reason: laneDownReason(juror) };
}

export async function runAgyCodexSmallPanel(
  prompt: string,
  deps?: Pick<OpenRouterPanelDeps, "runGoogleFn" | "runCodexFn">,
): Promise<JurorResult[]> {
  const googleFn = deps?.runGoogleFn ?? runGoogleJudge;
  const codexFn = deps?.runCodexFn ?? runCodex;
  return Promise.all([
    invokeJuror(() => googleFn(prompt, "cheapest"), "google", ""),
    invokeJuror(() => codexFn(SMALL_OPENAI, prompt), "openai", SMALL_OPENAI),
  ]);
}

export function createSmallPanelRunner(
  deps: OpenRouterPanelDeps = {},
): (prompt: string) => Promise<JurorResult[]> {
  const discover = deps.discover ?? discoveryForEnv(deps.env);
  const openRouterFn = deps.runOpenRouterFn ?? runOpenRouter;
  return async (prompt: string): Promise<JurorResult[]> => {
    const key = deps.key ?? resolveOpenRouterKey(deps.env, deps.fileEnv);
    const downLanes: CrossFamilyDownLane[] = [];
    // Lanes that already returned a real verdict. A hybrid panel pairs one of these with agy
    // (Google), so a missing `codex login` or a single rate-limited free model no longer drops
    // the whole panel onto a dead Codex lane.
    let survivors: JurorResult[] = [];
    let costUsd = 0;
    const sources = new Set<string>();
    const need = () => 2 - survivors.length;
    let discovery: OpenRouterDiscovery | undefined;
    const orDiscovery = async () => (discovery ??= await discoverOpenRouter(discover));

    const openRouterLane = async (tier: LaneTier): Promise<void> => {
      if (!key) return;
      const found = await orDiscovery();
      if (tier === "free" && need() === 2) {
        const picks = found.reachable ? pickSmallPanelCandidates(found.byFamily) : null;
        if (picks) {
          const jurors = await Promise.all(picks.map((pick) =>
            invokeJuror(() => openRouterFn(pick, prompt, { key }), openRouterFamily(pick) ?? "openrouter", pick.id),
          ));
          downLanes.push(...jurors.filter((juror) => !returnedRealVerdict(juror)).map(jurorDownLane));
          const real = jurors.filter(returnedRealVerdict);
          if (real.length) sources.add("openrouter-free");
          survivors.push(...real);
          return;
        }
        downLanes.push(found.down_lane ?? {
          family: "openrouter", model: "", reason: "OpenRouter returned fewer than 2 distinct families",
        });
      }
      // One family at a time, preferred order, skipping families already on the panel.
      const pool = tier === "free" ? found.byFamily : (found.paidByFamily ?? {});
      const prefs = tier === "free" ? TIEBREAKER_FREE_PREFERENCES : TIEBREAKER_PAID_PREFERENCES;
      let attempts = 0;
      for (const pick of rankTiebreakerCandidates(pool, survivors.map((j) => j.family), prefs)) {
        if (need() <= 0 || attempts >= 4) break;
        if (survivors.some((j) => j.family === pick.family)) continue;
        attempts++;
        const juror = await invokeJuror(() => openRouterFn(pick.candidate, prompt, { key }), pick.family, pick.candidate.id);
        if (returnedRealVerdict(juror)) {
          survivors.push(juror);
          sources.add(tier === "free" ? "openrouter-free" : "openrouter-paid");
          if (tier === "paid") costUsd += estimateOpenRouterCost(juror, pick.candidate);
        } else downLanes.push(jurorDownLane(juror));
      }
    };

    // LANE_PRIORITY tiers 1 and 2: every free lane (in lane order), then every paid lane.
    const order = laneOrder(deps.router);
    for (const tier of ["free", "paid"] as const) {
      for (const lane of order) {
        if (need() <= 0) break;
        if (lane === "openrouter") { await openRouterLane(tier); continue; }
        const got = await collectRouterJurors(prompt, need(), survivors.map((j) => j.family), downLanes,
          deps.router, deps.runRouterFn, { tier, lane });
        if (got.length) sources.add("router");
        survivors.push(...got);
      }
    }
    if (survivors.length >= 2) {
      const panel = survivors.slice(0, 2);
      const freeOpenRouterOnly = sources.size === 1 && sources.has("openrouter-free");
      smallPanelMetaMap.set(panel, {
        panelSource: freeOpenRouterOnly ? "openrouter-default" : "router-cascade", downLanes, costUsd,
      });
      return panel;
    }

    // LANE_PRIORITY tier 3: local CLIs.
    if (survivors.length > 0) {
      const googleFn = deps?.runGoogleFn ?? runGoogleJudge;
      const google = await invokeJuror(() => googleFn(prompt, "cheapest"), "google", "");
      if (returnedRealVerdict(google) && survivors[0]!.family !== "google") {
        const hybrid = [survivors[0]!, google];
        smallPanelMetaMap.set(hybrid, { panelSource: "openrouter-agy-hybrid", downLanes, costUsd });
        return hybrid;
      }
    }

    const jurors = await runAgyCodexSmallPanel(prompt, deps);
    smallPanelMetaMap.set(jurors, { panelSource: "agy-codex-fallback", downLanes });
    return jurors;
  };
}

const defaultSmallPanel = createSmallPanelRunner();

export async function runSmallPanel(prompt: string): Promise<JurorResult[]> {
  return defaultSmallPanel(prompt);
}

export interface TiebreakerContext {
  excludeFamilies?: string[];
  /** Models already used in stage 1, so cascading escalation picks a DIFFERENT model. */
  excludeModels?: string[];
}

export function createTiebreakerRunner(
  deps: OpenRouterPanelDeps = {},
): (
  prompt: string,
  tiebreakerModel?: string,
  context?: TiebreakerContext,
) => Promise<JurorResult> {
  const discover = deps.discover ?? discoveryForEnv(deps.env);
  const googleFn = deps.runGoogleFn ?? runGoogleJudge;
  const codexFn = deps.runCodexFn ?? runCodex;
  const openRouterFn = deps.runOpenRouterFn ?? runOpenRouter;
  const cliReachable = deps.cliReachable ?? (async (family: "google" | "openai") => {
    if (family === "google" ? deps.runGoogleFn : deps.runCodexFn) return { reachable: true };
    try {
      const lane = (await detectCapabilities()).lanes.find((candidate) => candidate.family === family);
      if (!lane) return { reachable: true }; // unknown lane: let it run and report its own error
      return lane.reachable
        ? { reachable: true }
        : { reachable: false, reason: lane.error?.message?.split("\n").pop()?.trim() || "unreachable" };
    } catch {
      return { reachable: true }; // detector failure must never remove a lane
    }
  });

  return async (prompt, tiebreakerModel, context) => {
    const key = deps.key ?? resolveOpenRouterKey(deps.env, deps.fileEnv);
    const excludeFamilies = (context?.excludeFamilies ?? []).map((family) => family.trim().toLowerCase());
    const excludeModels = new Set(context?.excludeModels ?? []);
    const downLanes: CrossFamilyDownLane[] = [];
    let failedCost = 0;

    const finish = (
      juror: JurorResult, tier: TiebreakerTier, flags: string[] = [], candidate?: OpenRouterCandidate,
    ): JurorResult => {
      tiebreakerMetaMap.set(juror, { tier, candidate, flags, downLanes, failedCost });
      return juror;
    };
    const invokeOpenRouter = (candidate: OpenRouterCandidate, apiKey: string) =>
      invokeJuror(() => openRouterFn(candidate, prompt, { key: apiKey }), openRouterFamily(candidate) ?? "openrouter", candidate.id);

    if (tiebreakerModel !== undefined) {
      if (tiebreakerModel.includes("/")) {
        if (!key) {
          return finish(newJurorError(tiebreakerModel, "openrouter", ["OPENROUTER_NOT_CONFIGURED"],
            "Set OPENROUTER_API_KEY to use this override."), "explicit-override");
        }
        const discovery = await discoverOpenRouter(discover);
        const candidate = [...Object.values(discovery.byFamily), ...Object.values(discovery.paidByFamily ?? {})]
          .flat().find(({ id }) => id === tiebreakerModel);
        if (!candidate) {
          if (discovery.down_lane && !discovery.reachable) downLanes.push(discovery.down_lane);
          return finish(newJurorError(tiebreakerModel, "openrouter", ["OPENROUTER_OVERRIDE_UNAVAILABLE"],
            "No matching strict ZDR catalog entry; choose an eligible model ID."), "explicit-override");
        }
        return finish(await invokeOpenRouter(candidate, key), "explicit-override", [], candidate);
      }

      const juror = tiebreakerModel.toLowerCase().startsWith("gemini")
        ? await invokeJuror(() => googleFn(prompt, "mostCapable", tiebreakerModel), "google", tiebreakerModel)
        : await invokeJuror(() => codexFn(tiebreakerModel, prompt), "openai", tiebreakerModel);
      return finish(juror, "explicit-override");
    }

    let discovery: OpenRouterDiscovery | undefined;
    const orDiscovery = async (): Promise<OpenRouterDiscovery> => {
      if (!discovery) {
        discovery = await discoverOpenRouter(discover);
        // reachable describes two-family free panel readiness; a tiebreaker only needs one family.
        if (!discovery.reachable && discovery.down_lane) downLanes.push(discovery.down_lane);
      }
      return discovery;
    };
    const order = laneOrder(deps.router);

    // LANE_PRIORITY tiers 1 and 2: free lanes first, then paid lanes, each in lane order.
    for (const tier of ["free", "paid"] as const) {
      for (const lane of order) {
        if (lane === "openrouter") {
          if (!key) continue;
          const found = await orDiscovery();
          if (tier === "free") {
            for (const pick of rankTiebreakerCandidates(found.byFamily, excludeFamilies, TIEBREAKER_FREE_PREFERENCES)) {
              const juror = await invokeOpenRouter(pick.candidate, key);
              if (returnedRealVerdict(juror)) {
                return finish(juror, "openrouter-free", pick.curatedMiss ? ["TIEBREAKER_CURATED_LIST_MISSED:free"] : [], pick.candidate);
              }
              downLanes.push(jurorDownLane(juror));
            }
          } else {
            const paidPick = selectTiebreakerCandidate(found.paidByFamily ?? {}, excludeFamilies, TIEBREAKER_PAID_PREFERENCES);
            if (paidPick) {
              const juror = await invokeOpenRouter(paidPick.candidate, key);
              if (returnedRealVerdict(juror)) {
                return finish(juror, "openrouter-paid", paidPick.curatedMiss ? ["TIEBREAKER_CURATED_LIST_MISSED:paid"] : [], paidPick.candidate);
              }
              downLanes.push(jurorDownLane(juror));
              if (juror.tokens_in || juror.tokens_out) failedCost = estimateOpenRouterCost(juror, paidPick.candidate);
            }
          }
          continue;
        }
        const [routerPick] = await collectRouterJurors(prompt, 1, excludeFamilies, downLanes, deps.router, deps.runRouterFn, { tier, lane });
        if (routerPick) return finish(routerPick, "router-cascade", [`TIEBREAKER_TIER:router-cascade:${tier}`]);
      }
    }

    // LANE_PRIORITY tier 3: local CLIs, a distinct family only.
    const flags = ["TIEBREAKER_TIER:agy-codex-fallback"];
    let lastFailure: JurorResult | undefined;
    const cliLanes = [
      { family: "google", model: "", run: () => googleFn(prompt, "mostCapable") },
      { family: "openai", model: BIG_OPENAI, run: () => codexFn(BIG_OPENAI, prompt) },
    ];
    const skippedLanes: string[] = [];
    for (const lane of cliLanes) {
      if (excludeFamilies.includes(lane.family)) continue;
      // A lane the capability detector already knows is down (e.g. codex "Not logged in") is
      // skipped, not spawned: spawning only re-learns the same failure, slowly, and buries the
      // real cause under that lane's CLI error text.
      const status = await cliReachable(lane.family);
      if (!status.reachable) {
        skippedLanes.push(`${lane.family}: ${status.reason}`);
        downLanes.push({ family: lane.family, model: lane.model, reason: `skipped, lane is down: ${status.reason}` });
        flags.push(`CLI_LANE_SKIPPED:${lane.family}`);
        continue;
      }
      const juror = await invokeJuror(lane.run, lane.family, lane.model);
      if (returnedRealVerdict(juror)) return finish(juror, "agy-codex-fallback", flags);
      if (lastFailure) {
        downLanes.push(jurorDownLane(lastFailure));
        failedCost += estimateCost([lastFailure], "mostCapable");
      }
      lastFailure = juror;
    }

    // LANE_PRIORITY tier 4: cascading escalation. No third distinct family is reachable, so only two
    // families exist. Escalate INSIDE a family that already judged, to a different model (free lanes,
    // paid lanes, then the local CLI's most capable model). It is not a third opinion: it is flagged.
    const judged = new Set(excludeFamilies);
    const escalationFlags = ["TIEBREAKER_TIER:cascading-escalation", ...flags.filter((f) => f.startsWith("CLI_LANE_SKIPPED"))];
    const escalated = (juror: JurorResult, candidate?: OpenRouterCandidate) =>
      finish(juror, "cascading-escalation", [...escalationFlags, `TIEBREAKER_SAME_FAMILY:${juror.family}`], candidate);
    if (judged.size > 0) {
      for (const tier of ["free", "paid"] as const) {
        for (const lane of order) {
          if (lane === "openrouter") {
            if (!key) continue;
            const found = await orDiscovery();
            const pool = tier === "free" ? found.byFamily : (found.paidByFamily ?? {});
            const picks = Object.entries(pool).filter(([family]) => judged.has(family.toLowerCase()))
              .flatMap(([, list]) => list).filter((candidate) => !excludeModels.has(candidate.id)).slice(0, 2);
            for (const candidate of picks) {
              const juror = await invokeOpenRouter(candidate, key);
              if (returnedRealVerdict(juror)) return escalated(juror, candidate);
              downLanes.push(jurorDownLane(juror));
            }
            continue;
          }
          for (const router of enabledRouters(deps.router, tier)) {
            if (router.spec.id !== lane) continue;
            let models: RouterModel[] = [];
            try { models = await discoverRouterModels(router, deps.router, true); } catch { continue; }
            const run = deps.runRouterFn ?? runRouterModel;
            for (const model of models.filter((m) => judged.has(m.family) && !excludeModels.has(`${router.spec.id}:${m.id}`)).slice(0, 2)) {
              const juror = await invokeJuror(() => run(router, model, prompt, deps.router), model.family, `${router.spec.id}:${model.id}`);
              if (returnedRealVerdict(juror)) return escalated(juror);
              downLanes.push(jurorDownLane(juror));
            }
          }
        }
      }
      for (const lane of cliLanes.filter((l) => judged.has(l.family))) {
        const status = await cliReachable(lane.family);
        if (!status.reachable) continue;
        const juror = await invokeJuror(lane.run, lane.family, lane.model);
        if (returnedRealVerdict(juror)) return escalated(juror);
        downLanes.push(jurorDownLane(juror));
      }
    }

    const unavailable = lastFailure ?? newJurorError("", "", ["TIEBREAKER_NO_DISTINCT_FAMILY"],
      "No family-distinct tiebreaker available and cascading escalation found no usable model; configure an eligible router lane or select an explicit override." +
      (skippedLanes.length ? ` Local OAuth lanes skipped as down: ${skippedLanes.join("; ")}.` : "") +
      (excludeFamilies.length ? ` Families already judged in stage 1: ${excludeFamilies.join(", ")}.` : ""));
    return finish(unavailable, "agy-codex-fallback", flags);
  };
}

const defaultTiebreaker = createTiebreakerRunner();

export async function runTiebreaker(
  prompt: string,
  tiebreakerModel?: string,
  context?: TiebreakerContext,
): Promise<JurorResult> {
  return defaultTiebreaker(prompt, tiebreakerModel, context);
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

export function estimateOpenRouterCost(
  juror: JurorResult,
  candidate?: OpenRouterCandidate,
): number {
  if (!candidate || isFreeOpenRouterModel(candidate)) return 0;
  const pricing = candidate.pricing;
  if (!pricing) return 0;
  const promptRate = Number(pricing.prompt ?? 0);
  const completionRate = Number(pricing.completion ?? 0);
  const requestRate = Number(pricing.request ?? 0);
  let total = 0;
  if (Number.isFinite(promptRate) && promptRate > 0) {
    total += juror.tokens_in * promptRate;
  }
  if (Number.isFinite(completionRate) && completionRate > 0) {
    total += juror.tokens_out * completionRate;
  }
  if (Number.isFinite(requestRate) && requestRate > 0) {
    total += requestRate;
  }
  return Math.round(total * 1_000_000) / 1_000_000;
}

// ─── Quality telemetry & shadow comparison ─────────────────────────────────

export function getQualityLogPath(
  env: Record<string, string | undefined> = process.env,
): { path: string; isDefault: boolean } {
  const configured = env.JURY_QUALITY_LOG?.trim();
  if (configured) return { path: configured, isDefault: false };
  return {
    path: join(homedir(), ".co-dialectic", "jury-quality-log.jsonl"),
    isDefault: true,
  };
}

export function appendQualityLog(
  record: Record<string, unknown>,
  options: {
    env?: Record<string, string | undefined>;
    logPath?: string;
    shadowRunId?: string;
  } = {},
): string | null {
  const path = options.logPath || getQualityLogPath(options.env).path;
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify(record) + "\n", "utf-8");
    return null;
  } catch (err: unknown) {
    const code = (err as { code?: unknown } | null)?.code;
    const label = typeof code === "string" && /^[A-Z][A-Z0-9_]+$/.test(code) ? code : "write failed";
    const reason = `${basename(path).split(/[\\/]/).at(-1)?.replace(/[\r\n]/g, " ")}: ${label}`;
    if (options.shadowRunId) {
      reportShadowError(options.shadowRunId, { quality_log_write_error: reason });
    } else {
      process.stderr.write(`[jury] QUALITY LOG WRITE FAILED: ${reason}\n`);
    }
    return reason;
  }
}

function reportShadowError(runId: string, details: Record<string, string>): void {
  process.stderr.write(serializeOutput({ type: "shadow_compare_error", run_id: runId, ...details }) + "\n");
}

export function getShadowCompareRate(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.JURY_SHADOW_COMPARE_RATE;
  if (raw === undefined || raw.trim() === "") return 0.2;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 0.2;
  return Math.max(0, Math.min(1, parsed));
}

export function shouldRunShadowCompare(
  rate = getShadowCompareRate(),
  rng: () => number = Math.random,
): boolean {
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  return rng() < rate;
}

export interface RunCascadeOptions {
  env?: Record<string, string | undefined>;
  qualityLogPath?: string;
  shadowCompareRate?: number;
  rng?: () => number;
  shadowSmall?: (prompt: string) => Promise<JurorResult[]>;
  shadowTiebreaker?: (prompt: string) => Promise<JurorResult>;
  onShadowPromise?: (promise: Promise<void>) => void;
  /** Ask judges for structured required_fixes (fix-and-rejudge mode). */
  requestFixes?: boolean;
}

/** Known accepted gaps (XOS-521 Stage B, after 2 rounds of cross-family jury review plus one
 * direct fix — not chased further; heuristic routing code, diminishing returns past this point):
 * - In the rare compound-fallback path where one CLI tiebreaker lane (agy or codex) fails before
 *   the other succeeds, the failed lane's attempt is not recorded in down_lanes/failedCost. Does
 *   not affect final_verdict correctness, only the completeness of the quality-log's diagnostic
 *   trail for that one rare branch.
 * - Automatic paid-tier escalation has no separate spend cap/opt-in beyond OPENROUTER_API_KEY
 *   being set. This is spec-authorized behavior (Anand, Gate-A: "it may be better to use a 3rd
 *   model... we have to pay for higher level"), not a regression — flagged by the jury as a
 *   defense-in-depth suggestion, not a correctness bug.
 * - A failed paid OpenRouter call with zero reported tokens is not reflected in cost_usd_estimate;
 *   shadow-compare calls are also not included in the primary cost receipt.
 * - Unlisted free tiebreaker candidates (outside TIEBREAKER_FREE_PREFERENCES) are tried in
 *   family-grouped order rather than raw discovery order.
 * See XOS-521 for the full jury transcripts this was triaged from.
 */
export async function runCascade(
  rubricSlug: string,
  artifact: string,
  rubricText: string | null,
  tiebreaker: string | null,
  cliPersona: string | null = null,
  artifactFile: string | null = null,
  judges?: {
    small: (prompt: string) => Promise<JurorResult[]>;
    tiebreaker: (
      prompt: string,
      tiebreakerModel?: string,
      context?: TiebreakerContext,
    ) => Promise<JurorResult>;
  },
  options: RunCascadeOptions = {},
): Promise<CascadeResult> {
  // An empty-string override (e.g. an unset-but-defined env var) must fall through to
  // automatic selection, not be treated as "explicitly override to Codex with no model".
  const tb = (tiebreaker || options.env?.JUDGE_PANEL_DEFAULT_TIEBREAKER || DEFAULT_TIEBREAKER) || undefined;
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
  const prepared = prepareArtifactPrompt(template, artifact, effectivePersona, artifactFile, options.requestFixes === true);
  const { prompt } = prepared;

  const env = options.env ?? process.env;
  const shadowRate = options.shadowCompareRate ?? getShadowCompareRate(env);
  const runId = randomUUID();
  const activeJudges = judges ?? (options.env
    ? { small: createSmallPanelRunner({ env }), tiebreaker: createTiebreakerRunner({ env }) }
    : { small: runSmallPanel, tiebreaker: runTiebreaker });

  // Stage 1 — small-fish panel
  const small = await activeJudges.small(prompt);
  const smallMeta = smallPanelMetaMap.get(small);
  const panelSource: PanelSource =
    smallMeta?.panelSource ??
    (small.every((j) => j.family === "google" || j.family === "openai")
      ? "agy-codex-fallback"
      : small.some((j) => j.family === "google") ? "openrouter-agy-hybrid" : "openrouter-default");

  // Deterministic X-length guard: runs BEFORE aggregation so a fabricated >280 fail cannot drive escalation.
  const xGuard = applyXLengthGuard(small, artifact, template);

  const { agreement, confidenceTier, escalate } = aggregate(small);

  // Confirm the primary panel succeeded before starting its shadow. The
  // shadow can overlap the primary tiebreaker and handles rejection immediately.
  const shadowPanel = panelSource === "openrouter-default" && shouldRunShadowCompare(shadowRate, options.rng)
    ? Promise.resolve().then(() => (options.shadowSmall ?? runAgyCodexSmallPanel)(prompt)).catch(() => {
        reportShadowError(runId, { error: "Shadow panel invocation failed." });
        return null;
      })
    : null;

  // Stage 2 — tiebreaker (only if needed)
  let big: JurorResult | null = null;
  let bigMeta: TiebreakerMeta | undefined;
  if (escalate) {
    big = await invokeJuror(() => activeJudges.tiebreaker(prompt, tb, {
      excludeFamilies: small.filter(returnedRealVerdict).map((j) => j.family),
      excludeModels: small.filter(returnedRealVerdict).map((j) => j.model),
    }), "", tb ?? "");
    bigMeta = tiebreakerMetaMap.get(big);
    if (xGuard) {
      const tbRecord = applyXLengthGuard([big], artifact, template);
      if (tbRecord) xGuard.discarded.push(...tbRecord.discarded);
    }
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
  for (const lane of smallMeta?.downLanes ?? []) {
    const fbFlag = `OPENROUTER_FALLBACK: ${lane.model ? `${lane.model}: ` : ""}${lane.reason}`;
    if (!allFlags.includes(fbFlag)) allFlags.push(fbFlag);
  }
  for (const f of bigMeta?.flags ?? []) {
    if (!allFlags.includes(f)) allFlags.push(f);
  }

  const crossFamily = computeCrossFamily(jurorsForFlags, [...staleOverrideNotices]);
  for (const lane of [...(smallMeta?.downLanes ?? []), ...(bigMeta?.downLanes ?? [])]) {
    if (!crossFamily.down_lanes.some((existing) =>
      existing.family === lane.family && existing.model === lane.model && existing.reason === lane.reason)) {
      crossFamily.down_lanes.push(lane);
    }
  }
  allFlags = appendCrossFamilyDegradationFlag(
    allFlags,
    crossFamily,
    jurorsForFlags,
  );

  // Cost estimate: $0 for OpenRouter free models, real pricing for paid OpenRouter, PRICING table for agy/codex
  const smallCost =
    (panelSource === "openrouter-default" || panelSource === "router-cascade" ? 0 : estimateCost(small, "cheapest"))
    + (smallMeta?.costUsd ?? 0);
  const bigCost = !big ? 0 : bigMeta?.candidate
    ? estimateOpenRouterCost(big, bigMeta.candidate)
    : estimateCost([big], "mostCapable");
  const costActual = Math.round((smallCost + bigCost + (bigMeta?.failedCost ?? 0)) * 1_000_000) / 1_000_000;

  const naiveTokensIn = estimateTokens(prompt);
  const naiveTokensOut = 64;
  const bigPrice = PRICING["openai:mostCapable"] ?? { in: 1.25, out: 10.0 };
  const costNaive =
    3 *
    ((naiveTokensIn / 1_000_000) * bigPrice.in +
      (naiveTokensOut / 1_000_000) * bigPrice.out);
  const ratio =
    costNaive > 0 ? Math.round((costActual / costNaive) * 10000) / 10000 : null;

  const qualityLogError = appendQualityLog(
    {
      run_id: runId,
      timestamp: new Date().toISOString(),
      version: VERSION,
      rubric: rubricSlug,
      panel_source: panelSource,
      jurors: small.map((j) => ({
        model: j.model,
        family: j.family,
        verdict: j.verdict,
        confidence: j.confidence,
      })),
      final_verdict: finalVerdict,
      final_confidence: finalConfidence,
      escalated: escalate,
      tiebreaker: big
        ? {
            model: big.model,
            family: big.family,
            verdict: big.verdict,
            confidence: big.confidence,
            tier: bigMeta?.tier ?? "agy-codex-fallback",
          }
        : null,
      cost_usd_estimate: costActual,
      artifact_sha256: prepared.artifact.sha256,
    },
    { env, logPath: options.qualityLogPath },
  );

  if (shadowPanel) {
    const shadowDone = (async () => {
      try {
        const shadowSmall = await shadowPanel;
        if (!shadowSmall) return;
        const shadowAgg = aggregate(shadowSmall);
        let shadowBig: JurorResult | null = null;
        if (shadowAgg.escalate) {
          shadowBig = options.shadowTiebreaker
            ? await options.shadowTiebreaker(prompt)
            : await runGoogleJudge(prompt, "mostCapable");
        }
        const shadowFinal = computeFinalVerdict(
          shadowSmall,
          shadowBig,
          shadowAgg.escalate,
        );
        appendQualityLog(
          {
            type: "shadow_compare",
            run_id: runId,
            timestamp: new Date().toISOString(),
            rubric: rubricSlug,
            artifact_sha256: prepared.artifact.sha256,
            primary_panel: panelSource,
            primary_verdict: finalVerdict,
            primary_confidence: finalConfidence,
            shadow_panel: "agy-codex",
            shadow_verdict: shadowFinal.final_verdict,
            shadow_confidence: shadowFinal.final_confidence,
            shadow_jurors: shadowSmall.map((j) => ({
              model: j.model,
              family: j.family,
              verdict: j.verdict,
              confidence: j.confidence,
            })),
            agreement: shadowFinal.final_verdict === finalVerdict,
          },
          { env, logPath: options.qualityLogPath, shadowRunId: runId },
        );
      } catch {
        reportShadowError(runId, { error: "Shadow comparison failed." });
      }
    })();
    options.onShadowPromise?.(shadowDone);
  }

  return {
    version: VERSION,
    rubric: rubricSlug,
    persona: effectivePersona,
    cascade: {
      run_id: runId,
      stage_1_small_fish: small,
      agreement,
      confidence_tier: confidenceTier,
      escalated: escalate,
      stage_2_tiebreaker: big,
      panel_source: panelSource,
      ...(bigMeta?.tier ? { tiebreaker_tier: bigMeta.tier } : {}),
    },
    final_verdict: finalVerdict,
    final_confidence: finalConfidence,
    cross_family: crossFamily,
    all_flags: allFlags,
    cost_usd_estimate: costActual,
    cost_vs_naive_parallel_jury_ratio: ratio,
    artifact: prepared.artifact,
    ...(xGuard ? { x_length_guard: xGuard } : {}),
    ...(qualityLogError ? { quality_log_write_error: qualityLogError } : {}),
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

// ─── Fix-and-rejudge: default fixer ──────────────────────────────────────────

export const EXIT_HELD_FOR_OWNER = 4;

/** Default fixer: ask the first lane that returns text to apply ONLY the listed fixes. It reuses
 * the judge lanes (OpenRouter strict-ZDR, attested routers, agy, codex), so the draft goes to the
 * same privacy-vetted surfaces the jury already uses. Lanes answer through parseVerdict, which
 * keeps the model's raw text even when it is not a verdict, so `raw_response` is the revision. */
export async function defaultFixer(
  artifact: string,
  fixes: readonly string[],
  deps: OpenRouterPanelDeps = {},
): Promise<string | null> {
  const prompt = buildFixerPrompt(artifact, fixes);
  const revisionOf = (juror: JurorResult): string | null => extractRevised(juror.raw_response ?? "");
  const key = deps.key ?? resolveOpenRouterKey(deps.env, deps.fileEnv);
  if (key) {
    const discovery = await discoverOpenRouter(deps.discover ?? discoveryForEnv(deps.env));
    const runOr = deps.runOpenRouterFn ?? runOpenRouter;
    for (const candidate of Object.values(discovery.byFamily).flat().slice(0, 3)) {
      const revised = revisionOf(await invokeJuror(() => runOr(candidate, prompt, { key }), openRouterFamily(candidate) ?? "openrouter", candidate.id));
      if (revised) return revised;
    }
  }
  const runRouter = deps.runRouterFn ?? runRouterModel;
  for (const router of enabledRouters(deps.router)) {
    let models: RouterModel[] = [];
    try { models = await discoverRouterModels(router, deps.router); } catch { continue; }
    for (const model of models.slice(0, 2)) {
      const revised = revisionOf(await invokeJuror(() => runRouter(router, model, prompt, deps.router), model.family, `${router.spec.id}:${model.id}`));
      if (revised) return revised;
    }
  }
  const googleFn = deps.runGoogleFn ?? runGoogleJudge;
  const codexFn = deps.runCodexFn ?? runCodex;
  for (const run of [() => googleFn(prompt, "mostCapable"), () => codexFn(BIG_OPENAI, prompt)]) {
    const revised = revisionOf(await invokeJuror(run, "", ""));
    if (revised) return revised;
  }
  return null;
}

// ─── CLI argument parsing ───────────────────────────────────────────────────

function printUsageError(msg: string): never {
  process.stderr.write(
    `jury_panel.ts: ${msg}\n\n` +
      "Usage: bun run jury_panel.ts --rubric <slug> (--artifact <text> | --artifact-file <path>)\n" +
      "                                  [--rubric-text <text>] [--tiebreaker <model>]\n" +
      "                                  [--persona <name(s)>]\n" +
      "                                  [--silent]\n" +
      "                                  [--no-auto-fix] [--max-fix-rounds <1-5>] [--revised-out <path>]\n" +
      "\n" +
      "  --no-auto-fix    Fix-and-rejudge is ON by default: the judges' NON-meaning-changing required\n" +
      "                   fixes are applied and the jury re-runs (default 2 rounds, --max-fix-rounds,\n" +
      "                   1-5). A fix that would change meaning/thesis/framing is NEVER applied: it is\n" +
      "                   held for the owner and the CLI exits 4. This flag (or JURY_AUTOFIX=0) opts\n" +
      "                   out: judge the artifact exactly as submitted. Use it for gates.\n" +
      "  --revised-out    Write the final revised draft here (never overwrites --artifact-file).\n" +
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

/** Auto-fix is ON by default. Opt out with `--no-auto-fix` or JURY_AUTOFIX=0; the last CLI flag wins over env. */
export function resolveAutoFix(env: Record<string, string | undefined>, argv: readonly string[]): boolean {
  let on = env["JURY_AUTOFIX"] !== "0";
  for (const a of argv) {
    if (a === "--auto-fix") on = true;
    else if (a === "--no-auto-fix") on = false;
  }
  return on;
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
    autoFix: resolveAutoFix(process.env, argv),
    maxFixRounds: Number(process.env["JURY_AUTOFIX_MAX_ROUNDS"] ?? 2) || 2,
    revisedOut: null,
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
    } else if (a === "--auto-fix" || a === "--no-auto-fix") {
      i += 1; // resolved by resolveAutoFix (default ON; last flag wins)
    } else if (a === "--max-fix-rounds") {
      const n = Number(needsValue("--max-fix-rounds"));
      if (!Number.isInteger(n) || n < 1 || n > 5) printUsageError("--max-fix-rounds must be an integer 1-5");
      args.maxFixRounds = n;
    } else if (a === "--revised-out") {
      args.revisedOut = needsValue("--revised-out");
    } else if (a === "--silent") {
      args.silent = true;
      i += 1;
    } else if (a === "-h" || a === "--help") {
      printUsageError("help");
    } else {
      printUsageError(`unknown argument: ${a}`);
    }
  }

  if (args.revisedOut && args.artifactFile && resolve(args.revisedOut) === resolve(args.artifactFile)) {
    printUsageError("--revised-out must not be the --artifact-file: the owner's draft is never overwritten");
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
  let shadowPromise: Promise<void> | undefined;
  try {
    if (args.autoFix) {
      let shadowRounds = 0;
      const loop = await runFixLoop(artifact, {
        maxRounds: args.maxFixRounds,
        // Shadow comparison samples the draft as submitted (round 1) only; re-judges skip it.
        judge: (text) => runCascade(args.rubric, text, args.rubricText, args.tiebreaker, args.persona,
          args.artifactFile, undefined,
          shadowRounds++ === 0
            ? { requestFixes: true, onShadowPromise: (p) => { shadowPromise = p; } }
            : { requestFixes: true, shadowCompareRate: 0 }),
        fixer: (text, fixes) => defaultFixer(text, fixes),
      });
      result = { ...loop.result, fix_loop: loop.report };
      if (args.revisedOut && loop.report.revised_artifact !== artifact) {
        writeFileSync(args.revisedOut, loop.report.revised_artifact, "utf-8");
      }
    } else result = await runCascade(
      args.rubric,
      artifact,
      args.rubricText,
      args.tiebreaker,
      args.persona,
      args.artifactFile,
      undefined,
      {
        onShadowPromise: (p) => {
          shadowPromise = p;
        },
      },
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
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(json + "\n", (error) => error ? reject(error) : resolve());
  });

  const code = result.fix_loop?.status === "held_for_owner" ? EXIT_HELD_FOR_OWNER : exitCodeFor(result);
  if (code === EXIT_HELD_FOR_OWNER) {
    process.stderr.write(
      `jury: HELD FOR OWNER — ${result.fix_loop!.held_for_owner.length} required fix(es) would change meaning, thesis or framing ` +
        `and were NOT applied. See fix_loop.held_for_owner in the JSON above.\n`,
    );
  }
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
  if (shadowPromise) {
    await shadowPromise;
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
