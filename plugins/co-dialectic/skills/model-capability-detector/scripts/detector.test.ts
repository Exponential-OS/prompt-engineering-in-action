import { describe, expect, test } from 'bun:test';
import {
  detectCapabilities, resolveModels, DEFAULT_FAMILIES, reportedCodexModel,
  parseGeminiModelCandidates, selectLatestGeminiModel, oauthOnlyEnv,
  normalizeCliVersion, cliVersion, logLane, compareModelVersions,
  balancedJsonObjects, compactPromptForAgy, highestAllowedReasoningEffort, codexReasoningRetry,
  type DetectorIO, type DetectOptions, type SpawnResult, type ListFamily,
} from './detector';

// Catalog order is strongest-first. Invented vocabulary deliberately avoids all known tiers.
const lineup = [
  'claude-opus-5-5-high\tClaude Opus (High)',
  'gemini-pro-orchestrator-high\tGemini Orchestrator (High)',
  'gemini-12-quartz-max\tGemini Quartz (Maximum)',
  'gemini-11-amber-standard\tGemini Amber (Standard)',
  'gemini-pro-orchestrator-low\tGemini Orchestrator (Low)',
  'claude-sonnet-5-5-low\tClaude Sonnet (Low)',
  'gemini-10-cobalt-tiny\tGemini Cobalt (Tiny)',
].join('\n');
const ok = (stdout: string): SpawnResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
const dead: SpawnResult = { exitCode: 127, stdout: '', stderr: 'Paradev: gemini not found in PATH', timedOut: false };
function fixture(config = '') {
  const calls: string[][] = [];
  const childEnvs: Record<string, string | undefined>[] = [];
  const writes: { path: string; content: string }[] = [];
  const responses: Record<string, SpawnResult | Error> = {
    agy: ok(lineup), codex: ok('OpenAI Codex\nmodel: gpt-99-account\nOK'),
  };
  let content = config;
  const io: DetectorIO = {
    async spawn(command, env) {
      calls.push(command); childEnvs.push(env);
      const response = responses[command[0]];
      if (response instanceof Error) throw response;
      if (!response) throw new Error(`unexpected binary: ${command[0]}`);
      return response;
    },
    async read() { return content || null; },
    async write(path, text) { writes.push({ path, content: text }); content = text; },
  };
  const opts: DetectOptions = { io, env: { HOME: '/fake', CO_DIALECTIC_ENV: '/fake/custom.env' } };
  return { io, opts, calls, childEnvs, writes, responses, content: () => content };
}

describe('capability discovery', () => {
  test('unfamiliar vocabulary yields positional cheapest and strongest; mixed families and orchestrators excluded', async () => {
    const f = fixture();
    const report = await detectCapabilities(f.opts);
    expect(report.status).toBe('full');
    expect(report.downLanes).toEqual([]);
    expect(report.lanes[0].cheapest).toBe('gemini-10-cobalt-tiny');
    expect(report.lanes[0].mostCapable).toBe('gemini-12-quartz-max');
    expect(parseGeminiModelCandidates(lineup).map((x) => x.slug)).toEqual([
      'gemini-12-quartz-max', 'gemini-11-amber-standard', 'gemini-10-cobalt-tiny',
    ]);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]).toEqual(['agy', 'models']);
  });
  // XOS-476. INVERTED deliberately: this asserted that a stale override takes the lane DOWN.
  // That rule assumed an override is something an operator typed into a file they can edit.
  // The ones that bite are ghosts inherited in the process env at launch -- in no file,
  // invisible to a grep of every dotfile, unaffected by fixing the config. It cost four live
  // cross-family reviews, each time trading the entire point of the panel for a preference.
  // A stale override is now named and discarded. Discovery's pick is a slug the CLI just
  // listed -- that means it exists, NOT that its cost or capability was checked.
  test('stale override is ignored in favour of discovery, and the lane stays up', async () => {
    const f = fixture();
    f.opts.env!.GEMINI_CLI_DEFAULT_MODEL = 'gemini-3.1-flash-lite-preview';
    const report = await detectCapabilities(f.opts);
    expect(report.status).toBe('full');
    expect(report.downLanes).toHaveLength(0);
    const google = report.lanes.find((lane) => lane.family === 'google')!;
    expect(google.reachable).toBe(true);
    // discovery picked, not the stale pin
    expect(google.cheapest).not.toBe('gemini-3.1-flash-lite-preview');
    expect(parseGeminiModelCandidates(lineup).map((x) => x.slug)).toContain(google.cheapest!);
    // and it is NOT silent -- the operator has to be able to see their config is stale.
    // (The model here comes from discovery because this fixture's config file has no pin.)
    expect(google.ignoredOverrides?.join(' ')).toContain('gemini-3.1-flash-lite-preview');
    expect(google.ignoredOverrides?.join(' ')).toContain('GEMINI_CLI_DEFAULT_MODEL');
  });

  // XOS-476 round 2, found by the cross-family jury. `effectiveEnv` is
  // { ...parseEnv(file), ...processEnv }, so a stale PROCESS ghost SHADOWS a live pin the
  // operator wrote in the config file. Falling straight to discovery there silently
  // destroys their real choice while the CHANGELOG claims a valid override wins outright.
  test('a stale process ghost does not destroy a live pin in the config file', async () => {
    const f = fixture('GEMINI_CLI_DEFAULT_MODEL=gemini-11-amber-standard\n');
    f.opts.env!.GEMINI_CLI_DEFAULT_MODEL = 'gemini-3.1-flash-lite-preview';
    const google = (await detectCapabilities(f.opts)).lanes.find((lane) => lane.family === 'google')!;
    expect(google.cheapest).toBe('gemini-11-amber-standard');
    const note = google.ignoredOverrides?.join(' ') ?? '';
    expect(note).toContain('gemini-3.1-flash-lite-preview');
    expect(note).toContain("config file's");
    expect(note).toContain('gemini-11-amber-standard');
  });

  test('a stale ghost shadowing an equally stale file pin falls through to discovery', async () => {
    const f = fixture('GEMINI_CLI_DEFAULT_MODEL=gemini-also-obsolete\n');
    f.opts.env!.GEMINI_CLI_DEFAULT_MODEL = 'gemini-3.1-flash-lite-preview';
    const google = (await detectCapabilities(f.opts)).lanes.find((lane) => lane.family === 'google')!;
    expect(parseGeminiModelCandidates(lineup).map((x) => x.slug)).toContain(google.cheapest!);
    expect(google.ignoredOverrides?.join(' ')).toContain('ignored in favour of discovery');
  });

  // XOS-476 round 3, found by the cross-family jury. `KEY=""` is the shell idiom for clearing
  // a config-file pin for ONE invocation. Treating it as a stale override made the file rescue
  // resurrect the very pin the operator was clearing.
  test('an explicitly emptied override clears the file pin instead of resurrecting it', async () => {
    const f = fixture('GEMINI_CLI_DEFAULT_MODEL=gemini-11-amber-standard\n');
    f.opts.env!.GEMINI_CLI_DEFAULT_MODEL = '';
    const google = (await detectCapabilities(f.opts)).lanes.find((lane) => lane.family === 'google')!;
    expect(google.cheapest).not.toBe('gemini-11-amber-standard');
    expect(parseGeminiModelCandidates(lineup).map((x) => x.slug)).toContain(google.cheapest!);
    // an absent override is not a stale one: nothing to report
    expect(google.ignoredOverrides).toBeUndefined();
  });

  test('a whitespace-only override is absent too, not stale', async () => {
    const f = fixture('GEMINI_CLI_DEFAULT_MODEL=gemini-11-amber-standard\n');
    f.opts.env!.GEMINI_CLI_DEFAULT_MODEL = '   ';
    const google = (await detectCapabilities(f.opts)).lanes.find((lane) => lane.family === 'google')!;
    expect(google.cheapest).not.toBe('gemini-11-amber-standard');
    expect(google.ignoredOverrides).toBeUndefined();
  });

  // Discarding a stale override must not paper over a genuinely unresolvable family: with no
  // eligible models at all there is nothing to fall back TO, and that is still a named error.
  test('stale override plus empty discovery is still a named error, not a silent pick', async () => {
    const f = fixture();
    f.responses.agy = ok('claude-opus-5-5-high\tClaude Opus (High)');
    f.opts.env!.GEMINI_CLI_DEFAULT_MODEL = 'gemini-3.1-flash-lite-preview';
    const report = await detectCapabilities(f.opts);
    const google = report.lanes.find((lane) => lane.family === 'google')!;
    expect(google.reachable).toBe(false);
    expect(google.error?.name).toBe('MODEL_DISCOVERY_EMPTY');
    expect(report.downLanes.map((lane) => lane.family)).toContain('google');
  });

  test('a VALID override still wins outright and records nothing as ignored', async () => {
    const f = fixture();
    f.opts.env!.GEMINI_CLI_DEFAULT_MODEL = 'gemini-11-amber-standard';
    const report = await detectCapabilities(f.opts);
    const google = report.lanes.find((lane) => lane.family === 'google')!;
    expect(google.cheapest).toBe('gemini-11-amber-standard');
    expect(google.ignoredOverrides).toBeUndefined();
  });

  test('both tiers stale: both named, both fall back, lane still up', async () => {
    const f = fixture();
    f.opts.env!.GEMINI_CLI_DEFAULT_MODEL = 'gemini-3.1-flash-lite-preview';
    f.opts.env!.GEMINI_CLI_PREMIUM_MODEL = 'gemini-3.1-pro-preview';
    const report = await detectCapabilities(f.opts);
    expect(report.status).toBe('full');
    const google = report.lanes.find((lane) => lane.family === 'google')!;
    expect(google.ignoredOverrides).toHaveLength(2);
    expect(google.cheapest).not.toBe('gemini-3.1-flash-lite-preview');
    expect(google.mostCapable).not.toBe('gemini-3.1-pro-preview');
  });
  test('valid older operator overrides are honored for both tiers', async () => {
    const f = fixture();
    f.opts.env!.GEMINI_CLI_DEFAULT_MODEL = 'gemini-11-amber-standard';
    f.opts.env!.GEMINI_CLI_PREMIUM_MODEL = 'gemini-10-cobalt-tiny';
    const report = await detectCapabilities(f.opts);
    expect(report.lanes[0].cheapest).toBe('gemini-11-amber-standard');
    expect(report.lanes[0].mostCapable).toBe('gemini-10-cobalt-tiny');
  });
  test('unset env plus unavailable discovery never supplies a model', async () => {
    const f = fixture(); f.responses.agy = new Error('not installed');
    const report = await detectCapabilities(f.opts);
    expect(report.status).toBe('degraded');
    expect(report.lanes[0].error?.name).toBe('CLI_UNAVAILABLE');
    expect(report.lanes[0].cheapest).toBeUndefined();
  });
  test('present exit-127 shim cannot suppress the other lane', async () => {
    const f = fixture(); f.responses.agy = dead;
    const report = await detectCapabilities(f.opts);
    expect(report.status).toBe('degraded');
    expect(report.downLanes.map((x) => x.family)).toEqual(['google']);
    expect(report.lanes[1].cheapest).toBe('gpt-99-account');
    expect(f.calls).toHaveLength(2);
  });
  test('zero families returns named error with per-family remediation', async () => {
    const f = fixture(); f.responses.agy = dead; f.responses.codex = dead;
    const report = await detectCapabilities(f.opts);
    expect(report.status).toBe('error');
    expect(report.error?.name).toBe('NO_REACHABLE_FAMILIES');
    expect(report.error?.remediation).toContain('google:');
    expect(report.error?.remediation).toContain('openai:');
    expect(f.writes).toHaveLength(0);
  });
  test('exit zero without asserted output is unavailable; timeouts also fail', async () => {
    const f = fixture(); f.responses.agy = ok('Available models:'); f.responses.codex = ok('all good');
    const report = await detectCapabilities(f.opts);
    expect(report.status).toBe('error');
    expect(report.lanes.map((x) => x.error?.name)).toEqual(['MODEL_DISCOVERY_EMPTY', 'MODEL_NOT_REPORTED']);
    const timeout = fixture(); timeout.responses.agy = { ...ok(lineup), timedOut: true };
    expect((await detectCapabilities(timeout.opts)).downLanes[0].error?.name).toBe('CLI_UNAVAILABLE');
  });
  test('Codex uses account default, reads stderr preamble, and returns no model flags', async () => {
    const f = fixture(); f.responses.codex = { ...ok('OK'), stderr: 'model: gpt-101-account\n' };
    const lane = (await detectCapabilities(f.opts)).lanes[1];
    expect(lane.cheapest).toBe('gpt-101-account');
    expect(lane.modelArgs).toEqual({ cheapest: [], mostCapable: [] });
    expect(f.calls[1]).not.toContain('-m'); expect(f.calls[1]).not.toContain('--model');
    expect(f.calls[1]).not.toContain('models');
  });
  test('third family is added entirely as data', async () => {
    const f = fixture();
    const third: ListFamily = { family: 'example', bin: 'example-cli', strategy: 'list', slugPrefix: 'example-', order: 'cheap-first', listArgs: ['list'], remediation: 'Sign in to example-cli.' };
    f.opts.families = [...DEFAULT_FAMILIES, third];
    f.responses['example-cli'] = ok('example-one\tOne\nexample-two\tTwo');
    const report = await detectCapabilities(f.opts);
    expect(report.status).toBe('full');
    expect(report.lanes[2].cheapest).toBe('example-one');
    expect(report.lanes[2].mostCapable).toBe('example-two');
  });
});

describe('session cache and config ownership', () => {
  test('concurrent consumers resolve once and persist to overridden path', async () => {
    const f = fixture();
    const [a, b] = await Promise.all([detectCapabilities(f.opts), resolveModels(f.opts)]);
    expect(a).toBe(b); expect(f.calls).toHaveLength(2); expect(f.writes).toHaveLength(1);
    expect(f.writes[0].path).toBe('/fake/custom.env');
    expect(f.content()).toContain('CO_DIALECTIC_CACHE_GOOGLE_CHEAPEST=');
    expect(f.content()).not.toContain('GEMINI_CLI_DEFAULT_MODEL=');
  });
  test('stale persisted cache and unavailable discovery returns errors, never cached values', async () => {
    const f = fixture('CO_DIALECTIC_CACHE_GOOGLE_CHEAPEST="gemini-stale"\nCO_DIALECTIC_CACHE_OPENAI_CHEAPEST="gpt-stale"\n');
    f.responses.agy = dead; f.responses.codex = dead;
    const report = await detectCapabilities(f.opts);
    expect(report.status).toBe('error');
    expect(report.lanes.every((x) => x.cheapest === undefined)).toBe(true);
  });
  // XOS-476: the first assertion here also inverted. A stale override is non-fatal whichever
  // surface it came from -- file or process env -- because either way it is a preference and
  // killing cross-family review over last quarter's model name is the same bad trade.
  //
  // My original note here said distinguishing the two "needs provenance threaded through the
  // merged env map". Round 2 then threaded exactly that (resolveSession passes fileEnv into
  // detectLane), so the claim is obsolete and the jury caught it still sitting here. What
  // provenance actually buys is NOT a fatal/non-fatal split: it is the file-pin rescue, so a
  // stale process ghost cannot destroy a live pin the operator wrote down. Neither surface is
  // fatal; provenance decides which live pin wins.
  test('stale file override is ignored too; process override still takes precedence', async () => {
    const f = fixture('GEMINI_CLI_DEFAULT_MODEL=gemini-obsolete\n');
    const stale = await detectCapabilities(f.opts);
    expect(stale.downLanes).toHaveLength(0);
    expect(stale.lanes[0].cheapest).not.toBe('gemini-obsolete');
    expect(stale.lanes[0].ignoredOverrides?.join(' ')).toContain('gemini-obsolete');
    const fresh = { ...f.opts, env: { ...f.opts.env, GEMINI_CLI_DEFAULT_MODEL: 'gemini-11-amber-standard' } };
    expect((await detectCapabilities(fresh)).lanes[0].cheapest).toBe('gemini-11-amber-standard');
    // the detector still never rewrites an operator's own line
    expect(f.content()).toContain('GEMINI_CLI_DEFAULT_MODEL=gemini-obsolete');
  });
  test('write-back preserves operator assignments, comments and hand-edited cache keys', async () => {
    const initial = '# operator notes\nGEMINI_CLI_DEFAULT_MODEL="gemini-11-amber-standard"\nSECRET=keep\nCO_DIALECTIC_CACHE_GOOGLE_CHEAPEST="manual" # model-capability-detector:"old"\n';
    const f = fixture(initial);
    await detectCapabilities(f.opts);
    expect(f.content().startsWith(initial)).toBe(true);
    const first = f.content();
    f.responses.agy = ok('gemini-new-a\tNew A\ngemini-11-amber-standard\tAmber');
    await detectCapabilities({ ...f.opts });
    expect(f.content()).toContain('CO_DIALECTIC_CACHE_GOOGLE_MOST_CAPABLE="gemini-new-a"');
    expect(f.content()).toContain('CO_DIALECTIC_CACHE_GOOGLE_CHEAPEST="manual"');
    expect(f.content()).not.toBe(first);
  });
  test('config read errors are explicit; write errors preserve successful lanes', async () => {
    const f = fixture(); f.io.read = async () => { throw new Error('denied'); };
    expect((await detectCapabilities(f.opts)).error?.name).toBe('CONFIG_READ_FAILED');
    const g = fixture(); g.io.write = async () => { throw new Error('denied'); };
    const report = await detectCapabilities(g.opts);
    expect(report.status).toBe('full'); expect(report.persistenceError?.name).toBe('CONFIG_WRITE_FAILED');
  });
  test('operator edits during discovery survive write-back; API keys never reach probes', async () => {
    const f = fixture();
    f.opts.env!.VENDOR_API_KEY = 'do-not-forward';
    let reads = 0;
    f.io.read = async () => ++reads === 1 ? null : '# added during probe\nOPERATOR_VALUE=keep\n';
    await detectCapabilities(f.opts);
    expect(f.content()).toContain('# added during probe\nOPERATOR_VALUE=keep\n');
    expect(f.childEnvs.every((env) => env.VENDOR_API_KEY === undefined)).toBe(true);
  });
  test('stale cache is ignored even with successful discovery; default path is supported', async () => {
    const f = fixture('CO_DIALECTIC_CACHE_GOOGLE_CHEAPEST="gemini-stale" # model-capability-detector:"gemini-stale"\n');
    delete f.opts.env!.CO_DIALECTIC_ENV;
    const report = await detectCapabilities(f.opts);
    expect(report.lanes[0].cheapest).toBe('gemini-10-cobalt-tiny');
    expect(f.content()).not.toContain('gemini-stale');
    expect(f.writes[0].path).toBe('/fake/.co-dialectic/.env');
  });
});

describe('lifted helpers and structural contract', () => {
  test('OAuth filtering, version handling, logging and version comparison retain behavior', async () => {
    expect(oauthOnlyEnv({ API_KEY: 'secret', MY_API_KEY: 'secret', PATH: '/fake' })).toEqual({ PATH: '/fake' });
    expect(normalizeCliVersion('agy', '\n 1.2.3  \n')).toBe('agy 1.2.3');
    expect(compareModelVersions([2], [1, 9])).toBeGreaterThan(0);
    const lines: string[] = []; logLane('google', 'cli', 'resolved', (text) => lines.push(text));
    expect(lines[0]).toBe('[jury] google: cli / resolved\n');
    const f = fixture(); f.responses.agy = ok('agy 1.2');
    expect(await cliVersion('google', 'agy', [['agy', 'version']], f.io, {})).toBe('agy 1.2');
    await cliVersion('google', 'agy', [['agy', 'version']], f.io, {});
    expect(f.calls).toHaveLength(1);
  });
  test('balanced JSON, prompt compaction and reasoning retry retain behavior', () => {
    expect(balancedJsonObjects('noise {"text":"}\\\"", "nested":{}} end {}')).toEqual(['{"text":"}\\\"", "nested":{}}', '{}']);
    expect(compactPromptForAgy('short')).toBe('short');
    expect(compactPromptForAgy('a'.repeat(30_000))).toHaveLength(24_000);
    const prompt = `prefix ARTIFACT:\n\`\`\`\n${'x'.repeat(30_000)}\n\`\`\`\n\nReturn ONLY a single JSON object on one line.`;
    expect(compactPromptForAgy(prompt)).toHaveLength(24_000);
    expect(highestAllowedReasoningEffort("Supported values are 'low', 'high'")).toBe('high');
    expect(codexReasoningRetry({ ...dead, stderr: '400 Supported values are low, medium' })).toBe('medium');
    expect(codexReasoningRetry(ok('400 Supported values are high'))).toBeNull();
    expect(reportedCodexModel('model: gpt-live\n')).toBe('gpt-live');
    expect(reportedCodexModel('no preamble')).toBeNull();
    expect(selectLatestGeminiModel([], 'cheapest')).toBeNull();
  });
  test('no pinned model literals, CLI existence probes, or import-time execution', async () => {
    // Source inspection is the only real file read; all detector effects are injected above.
    const source = await Bun.file(new URL('./detector.ts', import.meta.url)).text();
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/['"`](?:gpt|gemini|claude|o[134])[-\d][\w.-]+['"`]/);
    expect(code).not.toMatch(/FALLBACK_(?:SMALL|BIG)_GEMINI|command\s+-v|cliInstalled/);
    expect(code).toContain('if (import.meta.main)');
  });
});
