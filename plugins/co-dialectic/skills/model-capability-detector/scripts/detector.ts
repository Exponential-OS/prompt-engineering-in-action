// Shared panel helpers lifted from jury_panel.ts; discovery below replaces its stale-pin policy.

export function balancedJsonObjects(raw: string): string[] {
  const objects: string[] = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (char === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        objects.push(raw.slice(start, i + 1));
        start = -1;
      }
    }
  }

  return objects.sort((a, b) => b.length - a.length);
}

export function oauthOnlyEnv(env: Environment = process.env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!/(?:^|_)API_KEY$/i.test(k)) out[k] = v;
  }
  return out;
}

export function normalizeCliVersion(label: string, stdout: string): string {
  const firstLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return `${label} unknown`;
  const compact = firstLine.replace(/\s+/g, " ");
  return compact.toLowerCase().startsWith(label.toLowerCase())
    ? compact
    : `${label} ${compact}`;
}

export function logLane(family: string, version: string, model: string, write: (text: string) => void = (text) => { process.stderr.write(text); }): void {
  write(`[jury] ${family}: ${version} / ${model}\n`);
}

export function compareModelVersions(a: number[], b: number[]): number {
  const width = Math.max(a.length, b.length);
  for (let i = 0; i < width; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function compactPromptForAgy(prompt: string): string {
  if (prompt.length <= AGY_PROMPT_CHAR_LIMIT) return prompt;

  const artifactMarker = "ARTIFACT:\n```\n";
  const responseMarker =
    "\n```\n\nReturn ONLY a single JSON object on one line.";
  const artifactStart = prompt.indexOf(artifactMarker);
  const responseStart = prompt.lastIndexOf(responseMarker);
  const omission =
    "\n\n[... middle of oversized artifact omitted by jury harness ...]\n\n";

  if (artifactStart >= 0 && responseStart > artifactStart) {
    const contentStart = artifactStart + artifactMarker.length;
    const prefix = prompt.slice(0, contentStart);
    const suffix = prompt.slice(responseStart);
    const artifact = prompt.slice(contentStart, responseStart);
    const artifactBudget = AGY_PROMPT_CHAR_LIMIT - prefix.length - suffix.length - omission.length;
    if (artifactBudget > 1_000) {
      const headLength = Math.ceil(artifactBudget * 0.65);
      const tailLength = artifactBudget - headLength;
      return `${prefix}${artifact.slice(0, headLength)}${omission}${artifact.slice(-tailLength)}${suffix}`;
    }
  }

  const fallbackBudget = AGY_PROMPT_CHAR_LIMIT - omission.length;
  const headLength = Math.ceil(fallbackBudget * 0.65);
  return `${prompt.slice(0, headLength)}${omission}${prompt.slice(-(fallbackBudget - headLength))}`;
}

export function highestAllowedReasoningEffort(output: string): string | null {
  const supported = output.match(/Supported values are\s*:?\s*([^\r\n]+)/i);
  if (!supported) return null;
  const segment = supported[1];
  let values = Array.from(
    segment.matchAll(/['"`]([a-z][a-z0-9_-]*)['"`]/gi),
    (match) => match[1].toLowerCase(),
  );
  if (values.length === 0) {
    values = Array.from(
      segment.matchAll(/\b(none|minimal|low|medium|high|xhigh)\b/gi),
      (match) => match[1].toLowerCase(),
    );
  }
  values = [...new Set(values)];
  if (values.length === 0) return null;

  const rank = ["none", "minimal", "low", "medium", "high", "xhigh"];
  return values.sort((a, b) => rank.indexOf(b) - rank.indexOf(a))[0];
}

export function codexReasoningRetry(result: SpawnResult): string | null {
  if (result.exitCode === 0 || result.timedOut) return null;
  const output = `${result.stderr}\n${result.stdout}`;
  if (!/\b400\b/.test(output) || !/Supported values are/i.test(output)) {
    return null;
  }
  return highestAllowedReasoningEffort(output);
}

const AGY_PROMPT_CHAR_LIMIT = 24_000;

import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

export type Environment = Record<string, string | undefined>;
export interface SpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}
/** All effects are injectable. read returns null ONLY for an absent file. */
export interface DetectorIO {
  spawn(command: string[], env: Environment, timeoutMs: number): Promise<SpawnResult>;
  read(path: string): Promise<string | null>;
  write(path: string, content: string): Promise<void>;
}
interface FamilyBase {
  family: string;
  bin: string;
  remediation: string;
}
export interface ListFamily extends FamilyBase {
  strategy: 'list';
  slugPrefix: string;
  exclude?: RegExp[];
  /** CLI order is authoritative; no inference from model vocabulary or versions. */
  order: 'capable-first' | 'cheap-first';
  listArgs: string[];
  overrideKeys?: { cheapest: string; mostCapable: string };
}
export interface AccountFamily extends FamilyBase {
  strategy: 'account-default';
  probeArgs: string[];
  /** Capture group 1 identifies the model in a successful run's preamble. */
  modelPattern: RegExp;
}
export type FamilyDefinition = ListFamily | AccountFamily;
export const DEFAULT_FAMILIES: readonly FamilyDefinition[] = [
  {
    family: 'google', bin: 'agy', strategy: 'list', slugPrefix: 'gemini-',
    exclude: [/^gemini-pro-orchestrator/], order: 'capable-first', listArgs: ['models'],
    overrideKeys: { cheapest: 'GEMINI_CLI_DEFAULT_MODEL', mostCapable: 'GEMINI_CLI_PREMIUM_MODEL' },
    remediation: 'Authenticate agy, run agy models, and set overrides to listed slugs or unset them.',
  },
  {
    family: 'openai', bin: 'codex', strategy: 'account-default',
    probeArgs: ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', 'Reply OK. Do not use tools.'],
    modelPattern: /^model:\s*(\S+)\s*$/m,
    remediation: 'Run codex login, then codex exec with no model flag; verify its model preamble.',
  },
];
export interface DetectionError {
  name: string;
  message: string;
  remediation: string;
}
export interface Lane {
  family: string;
  bin: string;
  strategy: FamilyDefinition['strategy'];
  reachable: boolean;
  cheapest?: string;
  mostCapable?: string;
  /** Empty for account-default: callers MUST NOT turn the read-back into a model flag. */
  modelArgs?: { cheapest: string[]; mostCapable: string[] };
  error?: DetectionError;
  /** Overrides that named a model the CLI no longer offers. The lane stays REACHABLE; the
   * model comes from the config file's own pin when that one is live, otherwise from
   * discovery. Each entry says which. Recorded so the operator can see their config is
   * stale without the review being the thing that pays for it. */
  ignoredOverrides?: string[];
}
export interface CapabilityReport {
  status: 'full' | 'degraded' | 'error';
  lanes: Lane[];
  downLanes: Lane[];
  error?: DetectionError;
  persistenceError?: DetectionError;
}
export interface DetectOptions {
  families?: readonly FamilyDefinition[];
  env?: Environment;
  envPath?: string;
  io?: DetectorIO;
  timeoutMs?: number;
}

const realIO: DetectorIO = {
  async spawn(command, env, timeoutMs) {
    const child = Bun.spawn(command, { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      return { stdout, stderr, exitCode, timedOut };
    } finally { clearTimeout(timer); }
  },
  async read(path) {
    try { return await readFile(path, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  },
  async write(path, content) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${crypto.randomUUID()}.tmp`;
    try {
      await writeFile(temp, content, { mode: 0o600, flag: 'wx' });
      await rename(temp, path);
    } finally { await unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error; }); }
  },
};

/**
 * codex prints `model: <id>` in its startup preamble. When the lane is unpinned
 * that line is the only record of who actually reviewed.
 * Absence is now explicit, never a fictitious default model.
 */
export function reportedCodexModel(stdout: string): string | null {
  const m = stdout.match(/^model:\s*(\S+)\s*$/m);
  return m ? m[1] : null;
}
export interface ModelCandidate { slug: string; displayName: string }
/** Retains the donor export name, but parses TAB rows without tier vocabulary. */
export function parseGeminiModelCandidates(output: string, family: ListFamily = DEFAULT_FAMILIES[0] as ListFamily): ModelCandidate[] {
  const candidates: ModelCandidate[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [slug, ...display] = line.trim().split('\t');
    const displayName = display.join('\t').trim();
    if (!slug || !displayName || !slug.startsWith(family.slugPrefix)) continue;
    if (family.exclude?.some((pattern) => new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')).test(slug))) continue;
    if (!candidates.some((candidate) => candidate.slug === slug)) candidates.push({ slug, displayName });
  }
  return candidates;
}
/** Positional endpoints, not a price/benchmark claim. Default catalog order: most capable first. */
export function selectLatestGeminiModel(candidates: ModelCandidate[], tier: 'cheapest' | 'mostCapable', order: ListFamily['order'] = 'capable-first'): string | null {
  const first = (tier === 'mostCapable') === (order === 'capable-first');
  return (first ? candidates[0] : candidates.at(-1))?.slug ?? null;
}

const versionCaches = new WeakMap<DetectorIO, Map<string, Promise<string>>>();
export function cliVersion(cacheKey: string, label: string, attempts: string[][], io: DetectorIO = realIO, env: Environment = process.env): Promise<string> {
  let cache = versionCaches.get(io);
  if (!cache) { cache = new Map(); versionCaches.set(io, cache); }
  const cached = cache.get(cacheKey);
  if (cached) return cached;
  const pending = (async () => {
    for (const command of attempts) {
      try {
        const result = await io.spawn(command, oauthOnlyEnv(env), 5_000);
        if (!result.timedOut && result.exitCode === 0 && result.stdout.trim()) return normalizeCliVersion(label, result.stdout);
      } catch {
        // Try the next version command.
      }
    }
    return `${label} unknown`;
  })();
  cache.set(cacheKey, pending);
  return pending;
}

function parseEnv(text: string): Environment {
  const env: Environment = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][\w]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const value = match[2].trim();
    env[match[1]] = value.match(/^(['"])(.*?)\1(?:\s*#.*)?$/)?.[2] ?? value.replace(/\s+#.*$/, '').trim();
  }
  return env;
}
function failure(name: string, message: string, remediation: string): DetectionError { return { name, message, remediation }; }

async function detectLane(family: FamilyDefinition, io: DetectorIO, env: Environment, timeout: number,
    fileEnv: Environment = {}): Promise<Lane> {
  const lane: Lane = { family: family.family, bin: family.bin, strategy: family.strategy, reachable: false };
  const down = (name: string, message: string): Lane => ({ ...lane, error: failure(name, `${family.family}: ${message}`, family.remediation) });
  try {
    const args = family.strategy === 'list' ? family.listArgs : family.probeArgs;
    const result = await io.spawn([family.bin, ...args], oauthOnlyEnv(env), timeout);
    if (result.timedOut || result.exitCode !== 0) {
      return down('CLI_UNAVAILABLE', `${family.bin} ${result.timedOut ? 'timed out' : `exited ${result.exitCode}`}: ${(result.stderr || result.stdout).trim()}`);
    }
    if (family.strategy === 'account-default') {
      const output = `${result.stdout}\n${result.stderr}`;
      const model = output.match(new RegExp(family.modelPattern.source, family.modelPattern.flags.replace(/[gy]/g, '')))?.[1];
      if (!model) return down('MODEL_NOT_REPORTED', 'successful CLI exit contained no model preamble');
      return { ...lane, reachable: true, cheapest: model, mostCapable: model, modelArgs: { cheapest: [], mostCapable: [] } };
    }
    const candidates = parseGeminiModelCandidates(result.stdout, family);
    const available = candidates.map((candidate) => candidate.slug);
    // A VALID override is deliberate operator intent and still wins outright.
    //
    // A STALE one is not intent, and treating it as intent cost four live cross-family
    // reviews (XOS-476). The original rule assumed an override is something an operator
    // typed into a file they can edit. The ones that actually bite are ghosts inherited in
    // the PROCESS environment at launch: present in no file, invisible to a grep of every
    // dotfile, and unaffected by correcting the config -- so the operator fixes it, the
    // audit says clean, and the lane keeps dying. Meanwhile the override was only ever an
    // optimization over the model discovery picks from the CLI's own live list, so taking
    // the lane down for it trades the whole point (cross-family verification) for a
    // preference. Discovery's pick is a slug the CLI just listed -- it exists and is
    // offered. That is weaker than "validated": nothing here checks its cost, quota tier
    // or capability, so an operator pinning a model for COST or POLICY reasons loses that
    // guarantee when their pin goes stale. The stderr + JSON notice is what makes that
    // recoverable; see the CHANGELOG for why the alternative (dying) was worse.
    //
    // So: name it, discard it, and let discovery pick. The lane stays reachable, which
    // means it does NOT set `degraded` -- a stale preference must not read as a dead lane.
    const picks: Record<string, string> = {};
    const ignoredOverrides: string[] = [];
    for (const tier of ['cheapest', 'mostCapable'] as const) {
      const key = family.overrideKeys?.[tier];
      let override = key ? env[key] : undefined;
      // `KEY=""` is the shell idiom for clearing a config-file pin for ONE invocation. It is
      // an absent override, not a stale one: it must not be reported as stale and must not
      // trigger the file rescue below, which would resurrect the very pin it was clearing.
      if (override !== undefined && override.trim() === '') override = undefined;
      if (override !== undefined && !available.includes(override)) {
        // The process env outranks the config file in `effectiveEnv`, so a stale ghost
        // SHADOWS a perfectly good pin the operator wrote in the file. Falling straight to
        // discovery there would silently discard their valid choice and contradict "a valid
        // override wins outright". Prefer the file's pin when it is live.
        const fromFile = key ? fileEnv[key] : undefined;
        const rescued = fromFile !== undefined && fromFile !== override && available.includes(fromFile) ? fromFile : undefined;
        ignoredOverrides.push(
          `${key}=${override} is not in the live ${family.bin} lineup; ` +
          (rescued ? `using the config file's ${key}=${rescued} instead` : `ignored in favour of discovery`));
        override = rescued;
      }
      const pick = override ?? selectLatestGeminiModel(candidates, tier, family.order);
      if (!pick) return down('MODEL_DISCOVERY_EMPTY', `no eligible TAB-separated models from ${family.bin}. Available: (none)`);
      picks[tier] = pick;
    }
    return { ...lane, reachable: true, cheapest: picks.cheapest, mostCapable: picks.mostCapable,
      modelArgs: { cheapest: ['--model', picks.cheapest], mostCapable: ['--model', picks.mostCapable] },
      ignoredOverrides: ignoredOverrides.length > 0 ? ignoredOverrides : undefined };
  } catch (error) { return down('CLI_UNAVAILABLE', String(error)); }
}

/** Cache keys never share the operator override namespace and are NEVER read as selections.
 * The marker records the last value we wrote. Hand-edited/unmarked assignments are preserved.
 */
function persistChoices(text: string, lanes: Lane[]): string {
  const lines = text ? text.replace(/\n$/, '').split('\n') : [];
  for (const lane of lanes.filter((item) => item.reachable)) {
    for (const [tier, value] of [['CHEAPEST', lane.cheapest], ['MOST_CAPABLE', lane.mostCapable]]) {
      if (!value) continue;
      const key = `CO_DIALECTIC_CACHE_${lane.family.replace(/[^a-z0-9]/gi, '_').toUpperCase()}_${tier}`;
      const replacement = `${key}=${JSON.stringify(value)} # model-capability-detector:${JSON.stringify(value)}`;
      const indexes = lines.flatMap((line, index) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`).test(line) ? [index] : []);
      if (!indexes.length) { lines.push(replacement); continue; }
      if (indexes.length !== 1) continue;
      const index = indexes[0];
      const marker = lines[index].match(/ # model-capability-detector:(".*")$/);
      if (marker && JSON.stringify(parseEnv(lines[index])[key]) === marker[1]) lines[index] = replacement;
    }
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

const defaultOptions: DetectOptions = {};
const sessionCache = new WeakMap<DetectOptions, Promise<CapabilityReport>>();
/** Shared jury/judge-panel entrypoint. Returns all lane failures; never throws for discovery.
 * No arguments resolves once per process. With injection, reuse the same options object for
 * one session; a new options object explicitly starts a fresh discovery session.
 * Account-default modelArgs stay empty even after read-back. Persisted choices are diagnostic
 * caches only; unmarked override variables in the env file remain operator configuration.
 */
export async function detectCapabilities(opts: DetectOptions = defaultOptions): Promise<CapabilityReport> {
  const cached = sessionCache.get(opts);
  if (cached) return cached;
  const pending = resolveSession(opts);
  sessionCache.set(opts, pending);
  return pending;
}
/** Replacement for the donor resolver, sharing the same session cache and report contract. */
export async function resolveModels(opts?: DetectOptions): Promise<CapabilityReport> { return detectCapabilities(opts); }

async function resolveSession(opts: DetectOptions): Promise<CapabilityReport> {
  const io = opts.io ?? realIO;
  const env = opts.env ?? process.env;
  const path = opts.envPath ?? env.CO_DIALECTIC_ENV ?? join(env.HOME ?? homedir(), '.co-dialectic', '.env');
  const families = opts.families ?? DEFAULT_FAMILIES;
  let config: string;
  try { config = await io.read(path) ?? ''; }
  catch (error) {
    const problem = failure('CONFIG_READ_FAILED', String(error), `Restore read access to ${path}; operator overrides must be readable.`);
    const lanes = families.map((family) => ({ family: family.family, bin: family.bin, strategy: family.strategy, reachable: false, error: problem }));
    return { status: 'error', lanes, downLanes: lanes, error: problem };
  }
  const effectiveEnv = { ...parseEnv(config), ...Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined)) };
  const lanes = await Promise.all(families.map((family) => detectLane(family, io, effectiveEnv, opts.timeoutMs ?? 30_000, parseEnv(config))));
  const count = new Set(lanes.filter((lane) => lane.reachable).map((lane) => lane.family)).size;
  const report: CapabilityReport = { status: count >= 2 ? 'full' : count === 1 ? 'degraded' : 'error', lanes, downLanes: lanes.filter((lane) => !lane.reachable) };
  if (!count) report.error = failure('NO_REACHABLE_FAMILIES', report.downLanes.map((lane) => `${lane.family}: ${lane.error?.name}: ${lane.error?.message}`).join('; '), report.downLanes.map((lane) => `${lane.family}: ${lane.error?.remediation}`).join('; '));
  if (count) {
    try {
      // Re-read before surgical write-back so operator changes during discovery survive.
      const current = await io.read(path) ?? '';
      const updated = persistChoices(current, lanes);
      if (updated !== current) await io.write(path, updated);
    } catch (error) { report.persistenceError = failure('CONFIG_WRITE_FAILED', String(error), `Restore write access to ${path}. Resolved lanes remain usable.`); }
  }
  return report;
}

if (import.meta.main) {
  const report = await detectCapabilities();
  console.log(JSON.stringify(report, null, 2));
  if (report.status === 'error' || report.persistenceError) process.exitCode = 1;
}
