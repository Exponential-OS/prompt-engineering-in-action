process.env.JURY_OPENROUTER_RETRY_DELAY_MS = "1";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LANE_PRIORITY, DEFAULT_ROUTER_ORDER, laneOrder, enabledRouters, createSmallPanelRunner, createTiebreakerRunner,
  runCascade, type JurorResult,
} from "./jury_panel.ts";

const verdictJson = JSON.stringify({ verdict: "pass", confidence: 90, flags: [] });
const BASE = { CYBORG_WORKSPACE_ENV: "/nonexistent/.env" };

/** Router fixtures: each host serves two chat models from distinct families unless noted. */
const HOSTS: Record<string, string> = {
  cloudflare: "api.cloudflare.com", groq: "api.groq.com", cerebras: "api.cerebras.ai", nebius: "api.tokenfactory.nebius.com",
};
const env = (extra: Record<string, string> = {}): Record<string, string> => ({
  ...BASE,
  CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "acct", JURY_CLOUDFLARE_ZDR: "1",
  JURY_CLOUDFLARE_MODELS: "@cf/meta/llama-3.3-70b,@cf/mistralai/mistral-small,@cf/meta/llama-4-scout",
  GROQ_API_KEY: "g", JURY_GROQ_ZDR: "1", JURY_GROQ_MODELS: "qwen/qwen3-x,openai/gpt-oss-120b",
  CEREBRAS_API_KEY: "c", JURY_CEREBRAS_ZDR: "1", JURY_CEREBRAS_MODELS: "deepseek-r-1",
  NEBIUS_API_KEY: "n", JURY_NEBIUS_ZDR: "1", JURY_NEBIUS_MODELS: "moonshotai/kimi-x,zai-org/glm-x",
  ...extra,
});

function net(down: string[] = []) {
  const posts: { host: string; model: string }[] = [];
  const fetcher = async (url: string, init: RequestInit): Promise<Response> => {
    const host = new URL(url).host;
    const model = JSON.parse(String(init.body)).model as string;
    posts.push({ host, model });
    if (down.some((id) => HOSTS[id] === host)) return new Response("no", { status: 500 });
    return Response.json({ choices: [{ message: { content: verdictJson } }] });
  };
  return { fetcher, posts, hostsCalled: () => [...new Set(posts.map((p) => p.host))] };
}
const juror = (family: string, model: string, verdict: JurorResult["verdict"] = "pass"): JurorResult => ({
  model, family, verdict, confidence: 90, flags: [], tokens_in: 1, tokens_out: 1, latency_ms: 1, raw_response: "", error: null,
});
const localCalls: string[] = [];
const local = {
  runGoogleFn: async () => { localCalls.push("google"); return juror("google", "gemini"); },
  runCodexFn: async () => { localCalls.push("openai"); return juror("openai", "gpt"); },
};

describe("the encoded priority", () => {
  test("LANE_PRIORITY is exactly: free routers, paid routers, local, cascading escalation", () => {
    expect([...LANE_PRIORITY]).toEqual(["free-routers", "paid-routers", "local-cli", "cascading-escalation"]);
  });
  test("Cloudflare leads the default lane order; openrouter is a lane; omitted openrouter goes first", () => {
    expect(DEFAULT_ROUTER_ORDER.split(",")[0]).toBe("cloudflare");
    expect(laneOrder({ env: BASE, fileEnv: {} })).toEqual(["cloudflare", "openrouter", "groq", "cerebras", "nebius"]);
    expect(laneOrder({ env: { ...BASE, JURY_ROUTER_ORDER: "groq,nebius" }, fileEnv: {} })).toEqual(["openrouter", "groq", "nebius"]);
  });
  test("router tiers: Cloudflare, Groq, Cerebras are free; Nebius is paid; JURY_<ID>_TIER overrides", () => {
    const tiers = (e: Record<string, string>) => Object.fromEntries(enabledRouters({ env: e, fileEnv: {} }).map((r) => [r.spec.id, r.tier]));
    expect(tiers(env())).toEqual({ cloudflare: "free", groq: "free", cerebras: "free", nebius: "paid" });
    expect(tiers(env({ JURY_NEBIUS_TIER: "free", JURY_CLOUDFLARE_TIER: "paid" })).nebius).toBe("free");
    expect(tiers(env({ JURY_CLOUDFLARE_TIER: "paid" })).cloudflare).toBe("paid");
    expect(enabledRouters({ env: env(), fileEnv: {} }, "paid").map((r) => r.spec.id)).toEqual(["nebius"]);
  });
});

describe("small panel: free, then paid, then local", () => {
  test("a healthy preferred free router fills the panel; nothing else is touched", async () => {
    localCalls.length = 0;
    const n = net();
    const panel = await createSmallPanelRunner({ key: "", ...local, router: { env: env(), fileEnv: {}, fetch: n.fetcher } })("p");
    expect(panel.map((j) => j.family).sort()).toEqual(["meta-llama", "mistralai"]);
    expect(n.hostsCalled()).toEqual([HOSTS.cloudflare!]);
    expect(localCalls).toEqual([]);
  });

  test("free routers are exhausted in order before ANY paid router is tried", async () => {
    localCalls.length = 0;
    const n = net(["cloudflare", "groq", "cerebras"]);
    const panel = await createSmallPanelRunner({ key: "", ...local, router: { env: env(), fileEnv: {}, fetch: n.fetcher } })("p");
    const order = [...new Set(n.posts.map((p) => p.host))];
    expect(order).toEqual([HOSTS.cloudflare!, HOSTS.groq!, HOSTS.cerebras!, HOSTS.nebius!]);
    expect(panel.map((j) => j.model.split(":")[0]).sort()).toEqual(["nebius", "nebius"]);
    expect(localCalls).toEqual([]);
  });

  test("tier beats lane order: a paid router listed FIRST is still tried after the free ones", async () => {
    const n = net();
    await createSmallPanelRunner({
      key: "", ...local, router: { env: env({ JURY_ROUTER_ORDER: "nebius,groq" }), fileEnv: {}, fetch: n.fetcher },
    })("p");
    expect(n.hostsCalled()).toEqual([HOSTS.groq!]);
  });

  test("a free OpenRouter family plus a free router fill the panel before any paid lane", async () => {
    const n = net();
    const orCalls: string[] = [];
    const panel = await createSmallPanelRunner({
      key: "or", ...local,
      discover: async () => ({ reachable: true, excluded: [], byFamily: { "z-ai": [{ id: "z-ai/glm:free" }] }, paidByFamily: { anthropic: [{ id: "anthropic/haiku" }] } }),
      runOpenRouterFn: async (m) => { const id = typeof m === "string" ? m : m.id; orCalls.push(id); return juror("z-ai", id); },
      router: { env: env({ JURY_ROUTER_ORDER: "openrouter,groq,nebius" }), fileEnv: {}, fetch: n.fetcher },
    })("p");
    expect(orCalls).toEqual(["z-ai/glm:free"]);
    expect(n.hostsCalled()).toEqual([HOSTS.groq!]);
    expect(panel.map((j) => j.family).sort()).toEqual(["openai", "z-ai"].sort().map((f) => f === "openai" ? "qwen" : f).sort());
  });

  test("paid OpenRouter is used only after the free lanes fail, and it is costed", async () => {
    const orCalls: string[] = [];
    const run = createSmallPanelRunner({
      key: "or", ...local,
      discover: async () => ({ reachable: true, excluded: [], byFamily: {}, paidByFamily: {
        anthropic: [{ id: "anthropic/haiku", pricing: { prompt: "0.000001", completion: "0.000005" } }],
        google: [{ id: "google/gemma", pricing: { prompt: "0.000001", completion: "0.000005" } }],
      } }),
      runOpenRouterFn: async (m) => { const id = typeof m === "string" ? m : m.id; orCalls.push(id);
        return { ...juror(id.split("/")[0]!, id), tokens_in: 1000, tokens_out: 100 }; },
      router: { env: { ...BASE }, fileEnv: {} },
    });
    const panel = await run("p");
    expect(orCalls).toEqual(["anthropic/haiku", "google/gemma"]);
    expect(panel).toHaveLength(2);
  });

  test("local CLIs run only when no router lane (free or paid) can fill the panel", async () => {
    localCalls.length = 0;
    const n = net(["cloudflare", "groq", "cerebras", "nebius"]);
    const panel = await createSmallPanelRunner({ key: "", ...local, router: { env: env(), fileEnv: {}, fetch: n.fetcher } })("p");
    expect(n.hostsCalled()).toEqual([HOSTS.cloudflare!, HOSTS.groq!, HOSTS.cerebras!, HOSTS.nebius!]);
    expect(localCalls.sort()).toEqual(["google", "openai"]);
    expect(panel.map((j) => j.family).sort()).toEqual(["google", "openai"]);
  });
});

/** Stage 1 disagrees (forces escalation) between two Cloudflare families; the tiebreaker is the real runner. */
async function escalate(netw: ReturnType<typeof net>, extra: Record<string, unknown> = {}, e = env()) {
  const small = async () => [
    juror("meta-llama", "cloudflare:@cf/meta/llama-3.3-70b", "pass"),
    juror("mistralai", "cloudflare:@cf/mistralai/mistral-small", "fail"),
  ];
  const tiebreaker = createTiebreakerRunner({ key: "", ...local, ...extra, router: { env: e, fileEnv: {}, fetch: netw.fetcher } });
  const opts = { qualityLogPath: join(mkdtempSync(join(tmpdir(), "lp-")), "q.jsonl"), shadowCompareRate: 0, env: {} };
  return runCascade("custom", "draft", "rubric", null, null, null, { small, tiebreaker }, opts);
}

describe("tiebreaker: free, paid, local, then cascading escalation", () => {
  test("a free router in a THIRD family is used; the paid router is never called", async () => {
    localCalls.length = 0;
    const n = net();
    const r = await escalate(n);
    expect(r.cascade.stage_2_tiebreaker?.family).toBe("qwen");
    expect(r.cascade.tiebreaker_tier).toBe("router-cascade");
    expect(n.hostsCalled()).toEqual([HOSTS.groq!]);
    expect(localCalls).toEqual([]);
  });

  test("when every free router is down the paid router is used, still before local", async () => {
    localCalls.length = 0;
    const n = net(["groq", "cerebras"]);
    const r = await escalate(n);
    expect(r.cascade.stage_2_tiebreaker?.model).toContain("nebius:");
    expect([...new Set(n.posts.map((p) => p.host))]).toEqual([HOSTS.groq!, HOSTS.cerebras!, HOSTS.nebius!]);
    expect(localCalls).toEqual([]);
  });

  test("local CLI is next when no router can supply a third family", async () => {
    localCalls.length = 0;
    const n = net(["groq", "cerebras", "nebius"]);
    const r = await escalate(n);
    expect(r.cascade.tiebreaker_tier).toBe("agy-codex-fallback");
    expect(r.cascade.stage_2_tiebreaker?.family).toBe("google");
    expect(localCalls).toEqual(["google"]);
  });

  test("with only two families anywhere, it escalates INSIDE a judged family to a DIFFERENT model, and says so", async () => {
    localCalls.length = 0;
    const onlyCloudflare = env({
      GROQ_API_KEY: "", CEREBRAS_API_KEY: "", NEBIUS_API_KEY: "", JURY_ROUTER_ORDER: "cloudflare",
    });
    const n = net();
    const r = await escalate(n, { cliReachable: async () => ({ reachable: false, reason: "down" }) }, onlyCloudflare);
    expect(r.cascade.tiebreaker_tier).toBe("cascading-escalation");
    const used = r.cascade.stage_2_tiebreaker!;
    expect(["meta-llama", "mistralai"]).toContain(used.family);
    expect(used.model).toBe("cloudflare:@cf/meta/llama-4-scout");
    expect(r.all_flags).toContain("TIEBREAKER_TIER:cascading-escalation");
    expect(r.all_flags).toContain(`TIEBREAKER_SAME_FAMILY:${used.family}`);
    expect(localCalls).toEqual([]);
  });

  test("escalation is the LAST resort: it is not used while a distinct local family is available", async () => {
    localCalls.length = 0;
    const onlyCloudflare = env({ GROQ_API_KEY: "", CEREBRAS_API_KEY: "", NEBIUS_API_KEY: "", JURY_ROUTER_ORDER: "cloudflare" });
    const n = net();
    const r = await escalate(n, {}, onlyCloudflare);
    expect(r.cascade.tiebreaker_tier).toBe("agy-codex-fallback");
    expect(localCalls).toEqual(["google"]);
  });

  test("two local families only (agy + codex judged): escalates to the most capable model of one", async () => {
    localCalls.length = 0;
    const tb = createTiebreakerRunner({ key: "", ...local, cliReachable: async () => ({ reachable: true }), router: { env: BASE, fileEnv: {} } });
    const res = await tb("p", undefined, { excludeFamilies: ["google", "openai"], excludeModels: ["gemini-small"] });
    expect(res.verdict).toBe("pass");
    expect(localCalls).toEqual(["google"]);
  });

  test("nothing works anywhere: a clear error, never a silent pass", async () => {
    const tb = createTiebreakerRunner({
      key: "", runGoogleFn: async () => ({ ...juror("google", "g", "error"), error: "dead" }),
      runCodexFn: async () => ({ ...juror("openai", "o", "error"), error: "dead" }),
      cliReachable: async () => ({ reachable: true }), router: { env: BASE, fileEnv: {} },
    });
    const res = await tb("p", undefined, { excludeFamilies: ["google", "openai"] });
    expect(res.verdict).toBe("error");
  });
});
