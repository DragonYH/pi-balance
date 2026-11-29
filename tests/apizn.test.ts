import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import { apiznProvider } from "../src/providers/apizn.ts";
import { registry } from "../src/providers/registry.ts";
import { isProviderEnabled, loadConfig, setProviderEnabled } from "../src/config.ts";
import { CONFIG_ENTRY_TYPE, DEFAULT_CONFIG, type FetchContext } from "../src/types.ts";

const STATUS = "/api/status";
const TOKEN = "/api/usage/token/";
const SUBSCRIPTION = "/v1/dashboard/billing/subscription";
const USAGE = "/v1/dashboard/billing/usage";
const siteStatus = { success: true, data: { quota_per_unit: 500_000, quota_display_type: "USD" } };

function context(provider = "custom", baseUrl = "https://ai.apizn.com/v1"): FetchContext {
  return {
    model: { provider, id: "test-model", baseUrl },
    baseUrl,
    headers: { Authorization: "Bearer test-key", "X-Custom": "kept" },
    config: { ...DEFAULT_CONFIG },
  } as FetchContext;
}

function mockResponses(t: TestContext, responses: Record<string, unknown> = {}, prefix = "") {
  const requests: { url: string; headers: Headers; signal?: AbortSignal | null }[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, headers: new Headers(init?.headers), signal: init?.signal });
    const path = new URL(url).pathname.slice(prefix.length);
    const value = path in responses ? responses[path] : path === STATUS ? siteStatus : undefined;
    return value instanceof Response ? value : value === undefined
      ? new Response(null, { status: 404 }) : Response.json(value);
  });
  return requests;
}

function token(data: Record<string, unknown>) {
  return { code: true, message: "ok", data };
}

for (const [provider, baseUrl, expected] of [
  ["apizn", "https://gateway.example/v1", true],
  ["apizn-custom", "https://gateway.example/v1", true],
  ["zn", "https://gateway.example/v1", true],
  ["custom", "https://ai.apizn.com/v1", true],
  ["custom", "https://APIZN.COM/v1", true],
  ["custom", "https://api.apizn.com/proxy/v1beta", true],
  ["apiznx", "https://gateway.example/v1", false],
  ["custom", "https://apizn.com.example/v1", false],
  ["custom", "https://notapizn.com/v1", false],
  ["custom", "https://example.com/apizn.com/v1", false],
  ["custom", "invalid-url", false],
] as const) {
  test(`APIZN detection and support agree for ${provider} at ${baseUrl}`, () => {
    const fetchContext = context(provider, baseUrl);
    assert.equal(apiznProvider.shouldTry(fetchContext.model, baseUrl), expected);
    const ctx = { modelRegistry: {
      getAll: () => [fetchContext.model], getAvailable: () => [fetchContext.model],
    } } as unknown as ExtensionContext;
    assert.equal(apiznProvider.getSupport(ctx, DEFAULT_CONFIG).configured, expected);
  });
}

test("APIZN is registered for the menu and its display toggle survives config reload", () => {
  assert.equal(registry.findByFuzzyName("apizn"), apiznProvider);
  const disabled = setProviderEnabled(DEFAULT_CONFIG, "apizn", false);
  const ctx = { sessionManager: { getEntries: () => [{
    type: "custom", customType: CONFIG_ENTRY_TYPE, data: disabled,
  }] } } as unknown as ExtensionContext;
  assert.equal(isProviderEnabled(loadConfig(ctx), "apizn"), false);
  assert.equal(isProviderEnabled(setProviderEnabled(loadConfig(ctx), "apizn", true), "apizn"), true);
});

test("APIZN prefers account quota and uses public status to convert raw units", async (t) => {
  const requests = mockResponses(t, { [TOKEN]: token({
    total_available: 500_000, user_quota: { total_available: "6250000" }, unlimited_quota: false,
  }) });
  assert.deepEqual(await apiznProvider.fetchBalance(context()), { amount: 12.5, unit: "$" });
  assert.deepEqual(requests.map(({ url }) => url), [
    "https://ai.apizn.com/api/status", "https://ai.apizn.com/api/usage/token/",
  ]);
  assert.equal(requests[0].headers.get("authorization"), null);
  assert.equal(requests[1].headers.get("authorization"), "Bearer test-key");
  assert.equal(requests[1].headers.get("x-custom"), "kept");
});

for (const value of [0, -250_000]) {
  test(`APIZN retains zero/debt account quota ${value}`, async (t) => {
    const requests = mockResponses(t, { [TOKEN]: token({ user_quota: { total_available: value } }) });
    assert.deepEqual(await apiznProvider.fetchBalance(context()), { amount: value / 500_000, unit: "$" });
    assert.equal(requests.length, 2);
  });
}

test("APIZN honors the site's quota unit and CNY exchange rate", async (t) => {
  mockResponses(t, {
    [STATUS]: { success: true, data: { quota_per_unit: "1000", quota_display_type: "CNY", usd_exchange_rate: "7.3" } },
    [TOKEN]: token({ user_quota: { total_available: "2000" } }),
  });
  assert.deepEqual(await apiznProvider.fetchBalance(context()), { amount: 14.6, unit: "¥" });
});

test("APIZN displays token units without pretending they are dollars", async (t) => {
  mockResponses(t, {
    [STATUS]: { success: true, data: { quota_display_type: "TOKENS" } },
    [TOKEN]: token({ user_quota: { total_available: 1000 } }),
  });
  assert.deepEqual(await apiznProvider.fetchBalance(context()), { amount: 1000, unit: "tokens " });
});

for (const suffix of ["", "/", "/v1", "/v1/", "/v1/messages", "/v1/responses", "/v1/chat/completions", "/v1beta"]) {
  test(`APIZN keeps the configured host and path prefix with suffix '${suffix}'`, async (t) => {
    const requests = mockResponses(t, { [TOKEN]: token({ user_quota: { total_available: 500_000 } }) }, "/gateway");
    assert.deepEqual(await apiznProvider.fetchBalance(context("apizn", `https://gateway.example/gateway${suffix}`)),
      { amount: 1, unit: "$" });
    assert.deepEqual(requests.map(({ url }) => url), [
      "https://gateway.example/gateway/api/status", "https://gateway.example/gateway/api/usage/token/",
    ]);
  });
}

test("APIZN falls back to billing for account balance and converts usage cents once", async (t) => {
  const requests = mockResponses(t, {
    [TOKEN]: token({ unlimited_quota: true, total_available: 0 }),
    [SUBSCRIPTION]: { hard_limit_usd: "20" }, [USAGE]: { total_usage: "750" },
  });
  assert.deepEqual(await apiznProvider.fetchBalance(context()), { amount: 12.5, unit: "$" });
  assert.deepEqual(requests.slice(2).map(({ url }) => new URL(url).pathname), [SUBSCRIPTION, USAGE]);
  for (const request of requests.slice(2)) {
    assert.equal(request.headers.get("authorization"), "Bearer test-key");
    assert.equal(request.headers.get("x-custom"), "kept");
  }
});

test("APIZN labels billing as key quota when the site advertises token-stat mode", async (t) => {
  mockResponses(t, {
    [STATUS]: { success: true, data: { ...siteStatus.data, display_token_stat_enabled: true } },
    [SUBSCRIPTION]: { hard_limit_usd: 20 }, [USAGE]: { total_usage: 750 },
  });
  assert.deepEqual(await apiznProvider.fetchBalance(context()), { text: "APIZN Key: $12.50" });
});

test("APIZN billing CNY values are not converted a second time", async (t) => {
  mockResponses(t, {
    [STATUS]: { success: true, data: { quota_display_type: "CNY", quota_per_unit: 500_000, usd_exchange_rate: 7.3 } },
    [SUBSCRIPTION]: { hard_limit_usd: 20 }, [USAGE]: { total_usage: 750 },
  });
  assert.deepEqual(await apiznProvider.fetchBalance(context()), { amount: 12.5, unit: "¥" });
});

for (const [total, used, expected] of [[0, 0, 0], [10, 1200, -2]] as const) {
  test(`APIZN billing retains zero/debt ${expected}`, async (t) => {
    mockResponses(t, { [SUBSCRIPTION]: { hard_limit_usd: total }, [USAGE]: { total_usage: used } });
    assert.deepEqual(await apiznProvider.fetchBalance(context()), { amount: expected, unit: "$" });
  });
}

test("APIZN labels a key-only quota when account/billing access is unavailable", async (t) => {
  mockResponses(t, { [TOKEN]: token({ total_available: 625_000, unlimited_quota: false }) });
  assert.deepEqual(await apiznProvider.fetchBalance(context()), { text: "APIZN Key: $1.25" });
});

for (const billingAvailable of [true, false]) {
  test(`APIZN never treats an unlimited key as an infinite wallet (billing=${billingAvailable})`, async (t) => {
    mockResponses(t, {
      [TOKEN]: token({ total_available: 0, unlimited_quota: true }),
      ...(billingAvailable ? { [SUBSCRIPTION]: { hard_limit_usd: 100_000_000 }, [USAGE]: { total_usage: 0 } } : {}),
    });
    assert.deepEqual(await apiznProvider.fetchBalance(context()), { text: "APIZN Key: ∞" });
  });
}

test("APIZN account quota wins even when the key itself is unlimited", async (t) => {
  mockResponses(t, { [TOKEN]: token({ unlimited_quota: true, user_quota: { total_available: 1_000_000 } }) });
  assert.deepEqual(await apiznProvider.fetchBalance(context()), { amount: 2, unit: "$" });
});

for (const invalid of [null, "", " ", true, "NaN", "Infinity", {}, []]) {
  test(`APIZN ignores malformed quota/billing numbers ${JSON.stringify(invalid)}`, async (t) => {
    mockResponses(t, {
      [TOKEN]: token({ total_available: invalid, user_quota: { total_available: invalid } }),
      [SUBSCRIPTION]: { hard_limit_usd: invalid }, [USAGE]: { total_usage: 0 },
    });
    assert.equal(await apiznProvider.fetchBalance(context()), undefined);
  });
}

for (const status of [
  new Response("bad JSON"), new Response(null, { status: 503 }),
  { success: false, data: siteStatus.data },
  { success: true, data: { quota_per_unit: 0, quota_display_type: "USD" } },
  { success: true, data: { quota_per_unit: 500_000, quota_display_type: "CNY", usd_exchange_rate: -1 } },
  { success: true, data: { quota_per_unit: 500_000, quota_display_type: "unknown" } },
]) {
  test(`APIZN does not invent units when public status is unavailable/invalid ${JSON.stringify(status)}`, async (t) => {
    const requests = mockResponses(t, { [STATUS]: status, [TOKEN]: token({ user_quota: { total_available: 1_000_000 } }) });
    assert.equal(await apiznProvider.fetchBalance(context()), undefined);
    assert.equal(requests.length, 2);
  });
}

test("APIZN keeps public status server_address from redirecting credentials", async (t) => {
  const requests = mockResponses(t, {
    [STATUS]: { success: true, data: { ...siteStatus.data, server_address: "https://other.example" } },
    [TOKEN]: token({ user_quota: { total_available: 500_000 } }),
  });
  assert.deepEqual(await apiznProvider.fetchBalance(context()), { amount: 1, unit: "$" });
  assert.ok(requests.every(({ url }) => new URL(url).origin === "https://ai.apizn.com"));
});

test("APIZN rejects overflowing currency conversions", async (t) => {
  mockResponses(t, {
    [STATUS]: { success: true, data: { quota_per_unit: 1, quota_display_type: "CNY", usd_exchange_rate: 100 } },
    [TOKEN]: token({ total_available: 1e308, user_quota: { total_available: 1e308 } }),
  });
  assert.equal(await apiznProvider.fetchBalance(context()), undefined);
});

test("APIZN rejects failed billing envelopes", async (t) => {
  mockResponses(t, {
    [SUBSCRIPTION]: { success: false, hard_limit_usd: 10 }, [USAGE]: { total_usage: 0 },
  });
  assert.equal(await apiznProvider.fetchBalance(context()), undefined);
});

test("APIZN rejects API error envelopes even if they contain balance-looking fields", async (t) => {
  mockResponses(t, {
    [TOKEN]: { success: false, data: { user_quota: { total_available: 1_000_000 } } },
    [SUBSCRIPTION]: { error: { message: "unauthorized" }, hard_limit_usd: 10 }, [USAGE]: { total_usage: 0 },
  });
  assert.equal(await apiznProvider.fetchBalance(context()), undefined);
});

test("APIZN makes no requests with an already aborted signal", async (t) => {
  const requests = mockResponses(t);
  assert.equal(await apiznProvider.fetchBalance(context(), AbortSignal.abort()), undefined);
  assert.equal(requests.length, 0);
});

test("APIZN cancellation propagates to pending requests and prevents billing fallback", async (t) => {
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, "fetch", (_input: unknown, init?: RequestInit) => {
    const signal = init?.signal;
    assert.ok(signal);
    signals.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  });
  const pending = apiznProvider.fetchBalance(context(), controller.signal);
  controller.abort();
  assert.equal(await pending, undefined);
  assert.equal(signals.length, 2);
  assert.ok(signals.every((signal) => signal.aborted));
});
