process.env.JURY_OPENROUTER_RETRY_DELAY_MS = "1";
import { describe, expect, test } from "bun:test";
import {
  routerFamily, enabledRouters, collectRouterJurors, createSmallPanelRunner, createTiebreakerRunner,
  type CrossFamilyDownLane, type JurorResult,
} from "./jury_panel.ts";

const BASE_ENV = { CYBORG_WORKSPACE_ENV: "/nonexistent/.env" };
const verdictJson = JSON.stringify({ verdict: "pass", confidence: 90, flags: [] });

/** Fake fetch: GET /models lists `models[host]`; POST completions fails for hosts in `broken`. */
function fakeFetch(models: Record<string, string[]>, broken: string[] = []) {
  const calls: string[] = [];
  const fetcher = async (url: string, init: RequestInit): Promise<Response> => {
    const host = new URL(url).host;
    calls.push(`${init.method ?? "GET"} ${host}`);
    if (broken.includes(host)) return new Response("no", { status: 500 });
    if (init.method === "POST") {
      return Response.json({ choices: [{ message: { content: verdictJson } }], usage: { prompt_tokens: 5, completion_tokens: 5 } });
    }
    return Response.json({ data: (models[host] ?? []).map((id) => ({ id })) });
  };
  return { fetcher, calls };
}

const allOn = {
  ...BASE_ENV,
  GROQ_API_KEY: "g", JURY_GROQ_ZDR: "1",
  CEREBRAS_API_KEY: "c", JURY_CEREBRAS_ZDR: "1",
  CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "acct", JURY_CLOUDFLARE_ZDR: "1",
};

describe("routerFamily", () => {
  test("maps model ids to OpenRouter-style author families and drops non-chat models", () => {
    expect(routerFamily("openai/gpt-oss-120b")).toBe("openai");
    expect(routerFamily("@cf/zai-org/glm-9")).toBe("z-ai");
    expect(routerFamily("qwen/qwen-x")).toBe("qwen");
    expect(routerFamily("whisper-large")).toBeNull();
    expect(routerFamily("llama-guard-4")).toBeNull();
    expect(routerFamily("totally-unknown")).toBeNull();
  });
});

describe("enabledRouters", () => {
  test("requires key AND strict-ZDR attestation AND required settings", () => {
    expect(enabledRouters({ env: { ...BASE_ENV, GROQ_API_KEY: "g" }, fileEnv: {} })).toEqual([]);
    expect(enabledRouters({ env: { ...BASE_ENV, JURY_GROQ_ZDR: "1" }, fileEnv: {} })).toEqual([]);
    expect(enabledRouters({ env: { ...BASE_ENV, CLOUDFLARE_API_TOKEN: "t", JURY_CLOUDFLARE_ZDR: "1" }, fileEnv: {} })).toEqual([]);
    expect(enabledRouters({ env: allOn, fileEnv: {} }).map((r) => r.spec.id)).toEqual(["cloudflare", "groq", "cerebras"]);
  });
  test("JURY_ROUTER_ORDER controls cascade order", () => {
    const ids = enabledRouters({ env: { ...allOn, JURY_ROUTER_ORDER: "cerebras,groq" }, fileEnv: {} }).map((r) => r.spec.id);
    expect(ids).toEqual(["cerebras", "groq"]);
  });
});

describe("router request body", () => {
  test("sends max_tokens (default 4096, JURY_ROUTER_MAX_TOKENS overrides)", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetcher = async (_u: string, init: RequestInit): Promise<Response> => {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({ choices: [{ message: { content: verdictJson } }] });
    };
    for (const extra of [{}, { JURY_ROUTER_MAX_TOKENS: "1234" }]) {
      await collectRouterJurors("p", 1, [], [], {
        env: { ...allOn, ...extra, JURY_ROUTER_ORDER: "cloudflare", JURY_CLOUDFLARE_MODELS: "@cf/qwen/qwen-a" }, fileEnv: {}, fetch: fetcher });
    }
    expect(bodies.map((b) => b.max_tokens)).toEqual([4096, 1234]);
  });
});

describe("collectRouterJurors", () => {
  test("cascades past a dead router and skips excluded families", async () => {
    const { fetcher } = fakeFetch({
      "api.groq.com": ["openai/gpt-oss-120b"], "api.cerebras.ai": ["gpt-oss-120b", "qwen-3"],
    }, ["api.groq.com"]);
    const down: CrossFamilyDownLane[] = [];
    const out = await collectRouterJurors("p", 2, ["z-ai"], down,
      { env: { ...allOn, JURY_ROUTER_ORDER: "groq,cerebras" }, fileEnv: {}, fetch: fetcher });
    expect(out.map((j) => j.family).sort()).toEqual(["openai", "qwen"]);
    expect(down.some((d) => d.family === "openai" || d.reason.includes("groq"))).toBe(true);
  });
  test("operator model list bypasses /models discovery", async () => {
    const { fetcher, calls } = fakeFetch({});
    const out = await collectRouterJurors("p", 1, [], [],
      { env: { ...allOn, JURY_ROUTER_ORDER: "cloudflare", JURY_CLOUDFLARE_MODELS: "@cf/qwen/qwen-a" }, fileEnv: {}, fetch: fetcher });
    expect(out[0]?.family).toBe("qwen");
    expect(calls.every((c) => c.startsWith("POST"))).toBe(true);
  });
  test("no attested router → nothing runs, no network", async () => {
    const { fetcher, calls } = fakeFetch({});
    expect(await collectRouterJurors("p", 2, [], [], { env: BASE_ENV, fileEnv: {}, fetch: fetcher })).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("panel + tiebreaker integration", () => {
  const router = (models: Record<string, string[]>, broken: string[] = []) =>
    ({ env: allOn, fileEnv: {}, fetch: fakeFetch(models, broken).fetcher });
  const noCli = async (): Promise<JurorResult> => { throw new Error("CLI lane must not run"); };

  test("no OpenRouter key: two router families form the panel, agy/codex never spawn", async () => {
    const run = createSmallPanelRunner({
      key: "", runGoogleFn: noCli, runCodexFn: noCli,
      router: router({ "api.groq.com": ["openai/gpt-oss-120b"], "api.cerebras.ai": ["qwen-3"] }),
    });
    const panel = await run("p");
    expect(panel.map((j) => j.family).sort()).toEqual(["openai", "qwen"]);
  });

  test("tiebreaker uses a router lane in a family not already judged", async () => {
    const tb = createTiebreakerRunner({
      key: "", runGoogleFn: noCli, runCodexFn: noCli, cliReachable: async () => ({ reachable: false, reason: "down" }),
      router: router({ "api.groq.com": ["openai/gpt-oss-120b", "qwen-3"] }),
    });
    const juror = await tb("p", undefined, { excludeFamilies: ["openai"] });
    expect(juror.family).toBe("qwen");
    expect(juror.verdict).toBe("pass");
  });
});

describe("no default workspace path", () => {
  test("without CYBORG_WORKSPACE_ENV nothing outside the env and ~/.co-dialectic/.env is read", async () => {
    const { resolveOpenRouterKey } = await import("./jury_panel.ts");
    expect(resolveOpenRouterKey({}, {})).toBeUndefined();
    expect(enabledRouters({ env: { GROQ_API_KEY: "g", JURY_GROQ_ZDR: "1" }, fileEnv: {} }).map((r) => r.spec.id)).toEqual(["groq"]);
  });
  test("the shipped source names no user-specific path", async () => {
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(new URL("./jury_panel.ts", import.meta.url), "utf-8")).not.toMatch(/~\/anand/);
  });
});
