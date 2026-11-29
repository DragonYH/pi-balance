import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  createSub2ApiDiscovery, getSub2ApiProviderCandidates, resetSub2ApiProbeCache,
} from "../src/providers/sub2api.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await setTimeout(5);
  }
  assert.fail("Timed out waiting for mocked discovery");
}

async function setup(t: TestContext, names: string[]) {
  const directory = await mkdtemp(join(tmpdir(), "pi-balance-discovery-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  resetSub2ApiProbeCache();
  t.after(async () => {
    resetSub2ApiProbeCache();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const configure = async (providers: string[]) => {
    await writeFile(join(directory, "models.json"), JSON.stringify({ providers: Object.fromEntries(
      providers.map((name) => [name, { baseUrl: `https://${name}.example/v1` }]),
    ) }));
  };
  await configure(names);
  const models = names.map((provider) => ({ provider, id: "test", baseUrl: `https://${provider}.example/v1` }));
  const ctx = {
    model: models[0],
    modelRegistry: {
      getAll: () => models,
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "mock-key" }),
    },
    ui: { notify: t.mock.fn() },
  } as unknown as ExtensionContext;
  const requests: { url: string; signal: AbortSignal; respond: (data: unknown, status?: number) => void }[] = [];
  t.mock.method(globalThis, "fetch", (input: unknown, init: RequestInit) => {
    const signal = init.signal!;
    return new Promise<Response>((resolve, reject) => {
      const abort = () => reject(new DOMException("Aborted", "AbortError"));
      signal.addEventListener("abort", abort, { once: true });
      requests.push({
        url: String(input), signal,
        respond(data, status = 200) {
          signal.removeEventListener("abort", abort);
          resolve(Response.json(data, { status }));
        },
      });
    });
  });
  return { ctx, configure, requests };
}

test("Sub2Api scans up to three providers concurrently and retains remaining=0", async (t) => {
  const h = await setup(t, ["a", "b", "c", "d"]);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const scan = getSub2ApiProviderCandidates(h.ctx, controller.signal);
  await waitFor(() => h.requests.length === 3);
  await setTimeout(10);
  assert.equal(h.requests.length, 3, "bound concurrent network requests");
  h.requests[0].respond({ remaining: 0 });
  await waitFor(() => h.requests.length === 4);
  h.requests[1].respond({ data: { remaining: 2 } });
  h.requests[2].respond({ remaining: 3 });
  h.requests[3].respond({ remaining: 4 });
  assert.deepEqual(await scan, ["a", "b", "c", "d"]);
  assert.deepEqual(await getSub2ApiProviderCandidates(h.ctx), ["a", "b", "c", "d"]);
  assert.equal(h.requests.length, 4, "reuse successful discovery cache");
});

test("discovery is non-blocking and closing it cancels requests without caching partial results", async (t) => {
  const h = await setup(t, ["a"]);
  let updates = 0;
  const discovery = createSub2ApiDiscovery(h.ctx, () => { updates++; });
  t.after(() => discovery.dispose());
  discovery.start();
  assert.match(discovery.getOptions(DEFAULT_CONFIG)[0].label, /Scanning/);
  await waitFor(() => h.requests.length === 1);
  discovery.dispose();
  assert.equal(h.requests[0].signal.aborted, true);
  const count = updates;
  await setTimeout(10);
  assert.equal(updates, count, "no redraw after disposal");
  const controller = new AbortController();
  t.after(() => controller.abort());
  const scan = getSub2ApiProviderCandidates(h.ctx, controller.signal);
  await waitFor(() => h.requests.length === 2);
  h.requests[1].respond({ remaining: 1 });
  assert.deepEqual(await scan, ["a"]);
});

test("reset prevents an older in-flight discovery from overwriting the new cache", async (t) => {
  const h = await setup(t, ["a", "b"]);
  await h.configure(["a"]);
  const oldController = new AbortController();
  const newController = new AbortController();
  t.after(() => { oldController.abort(); newController.abort(); });
  const oldScan = getSub2ApiProviderCandidates(h.ctx, oldController.signal);
  await waitFor(() => h.requests.length === 1);
  await h.configure(["b"]);
  resetSub2ApiProbeCache();
  const newScan = getSub2ApiProviderCandidates(h.ctx, newController.signal);
  await waitFor(() => h.requests.length === 2);
  h.requests[1].respond({ remaining: 2 });
  assert.deepEqual(await newScan, ["b"]);
  h.requests[0].respond({ remaining: 1 });
  assert.deepEqual(await oldScan, ["a"]);
  assert.deepEqual(await getSub2ApiProviderCandidates(h.ctx), ["b"]);
  assert.equal(h.requests.length, 2);
});

test("discovery falls back to root /usage and isolates credential errors", async (t) => {
  const h = await setup(t, ["a", "b"]);
  t.mock.method(h.ctx.modelRegistry, "getApiKeyAndHeaders", async (model) => {
    if (model.provider === "a") throw new Error("credential command failed");
    return { ok: true, apiKey: "mock-key" };
  });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const scan = getSub2ApiProviderCandidates(h.ctx, controller.signal);
  await waitFor(() => h.requests.length === 1);
  assert.equal(h.requests[0].url, "https://b.example/v1/usage");
  h.requests[0].respond({}, 404);
  await waitFor(() => h.requests.length === 2);
  assert.equal(h.requests[1].url, "https://b.example/usage");
  h.requests[1].respond({ usage: { remaining: 5 } });
  assert.deepEqual(await scan, ["b"]);
});
