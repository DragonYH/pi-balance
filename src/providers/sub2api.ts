import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
  BalanceResult,
  BalanceConfig,
  FetchContext,
  ProviderSupport,
} from "../types.js";
import {
  isSub2ApiProviderEnabled,
  setSub2ApiProviderEnabled,
  isProviderEnabled,
  setProviderEnabled,
} from "../config.js";
import {
  getJson,
  asString,
  normalizeBaseUrl,
  getRecord,
  toNumber,
  hasHeader,
} from "../utils.js";
import { SUB2API_PROBE_CACHE_TTL_MS } from "../types.js";
import { readFile } from "node:fs/promises";
import { openLiveMenu, type LiveMenuOption } from "../menu-ui.js";
import * as path from "node:path";
import type { BalanceProvider } from "./types.js";
import { registry } from "./registry.js";
import { t } from "../i18n/index.js";

// ══════════════════════════════════════════════════════════════

// Sub2Api: extract remaining from usage response
// ══════════════════════════════════════════════════════════════

export function extractRemaining(value: unknown): number | undefined {
  const record = getRecord(value);
  if (!record) return undefined;
  return (
    toNumber(record.remaining) ??
    toNumber(getRecord(record.data)?.remaining) ??
    toNumber(getRecord(record.usage)?.remaining)
  );
}

/** Build URLs to try for Sub2Api usage */
export function getSub2ApiUsageUrls(baseUrl: string): string[] {
  const urls = [`${baseUrl}/usage`];
  if (/\/v1$/i.test(baseUrl)) {
    urls.push(`${baseUrl.replace(/\/v1$/i, "")}/usage`);
  } else {
    urls.push(`${baseUrl}/v1/usage`);
  }
  return [...new Set(urls)];
}

// ══════════════════════════════════════════════════════════════
// Sub2Api provider probe (cached auto-discovery)
// ══════════════════════════════════════════════════════════════

let _validatedSub2ApiProviders: string[] | null = null;
let _sub2ApiProbePromise: Promise<string[]> | null = null;
let _sub2ApiProbeCachedAt = 0;
let _sub2ApiProbeGeneration = 0;

async function probeSub2ApiProviders(ctx: ExtensionContext, signal?: AbortSignal): Promise<string[]> {
  // Only load the runtime SDK when discovery is actually requested.
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  if (signal?.aborted) return [];
  const modelsJsonPath = path.join(getAgentDir(), "models.json");
  const valid: string[] = [];

  let modelsConfig: unknown;
  try {
    modelsConfig = JSON.parse(await readFile(modelsJsonPath, "utf-8"));
  } catch {
    return [];
  }

  const modelsCfg = getRecord(modelsConfig);
  const userProviders = modelsCfg?.providers;
  if (!userProviders || typeof userProviders !== "object") return [];

  const allModels = ctx.modelRegistry.getAll();

  const entries = Object.entries(userProviders);
  // Bound concurrency instead of waiting up to 2 × 8s for every provider in turn.
  const worker = async () => {
    while (entries.length && !signal?.aborted) {
      const [providerName, providerConfig] = entries.shift()!;
      const baseUrl = normalizeBaseUrl(asString(getRecord(providerConfig)?.baseUrl));
      const model = allModels.find((item) => item.provider === providerName);
      if (!baseUrl || !model) continue;
      try {
        const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
        if (!auth.ok || signal?.aborted) continue;
        const headers: Record<string, string> = {
          Accept: "application/json", ...(model.headers ?? {}), ...(auth.headers ?? {}),
        };
        if (auth.apiKey && !hasHeader(headers, "authorization")) {
          headers.Authorization = `Bearer ${auth.apiKey}`;
        }
        for (const url of getSub2ApiUsageUrls(baseUrl)) {
          if (signal?.aborted) break;
          const data = await getJson(url, headers, signal);
          if (extractRemaining(data) !== undefined) {
            valid.push(providerName);
            break;
          }
        }
      } catch {
        // One unavailable credential must not prevent discovering other providers.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, entries.length) }, worker));

  return valid.sort((a, b) => a.localeCompare(b));
}

export async function getSub2ApiProviderCandidates(ctx: ExtensionContext, signal?: AbortSignal): Promise<string[]> {
  if (signal?.aborted) return [];
  const now = Date.now();
  if (
    _validatedSub2ApiProviders !== null &&
    now - _sub2ApiProbeCachedAt < SUB2API_PROBE_CACHE_TTL_MS
  ) {
    return _validatedSub2ApiProviders;
  }

  const generation = _sub2ApiProbeGeneration;
  // A menu owns its cancellable scan; do not let closing it abort other callers.
  let pending = signal ? probeSub2ApiProviders(ctx, signal) : _sub2ApiProbePromise;
  if (!pending) {
    pending = probeSub2ApiProviders(ctx);
    _sub2ApiProbePromise = pending;
    void pending.finally(() => {
      if (_sub2ApiProbePromise === pending) _sub2ApiProbePromise = null;
    }).catch(() => {});
  }
  const result = await pending;
  if (!signal?.aborted && generation === _sub2ApiProbeGeneration) {
    _validatedSub2ApiProviders = result;
    _sub2ApiProbeCachedAt = Date.now();
  }
  return result;
}

export function resetSub2ApiProbeCache(): void {
  _sub2ApiProbeGeneration++;
  _validatedSub2ApiProviders = null;
  _sub2ApiProbeCachedAt = 0;
  _sub2ApiProbePromise = null;
}

// ══════════════════════════════════════════════════════════════
// Sub2Api nested menu helpers
// ══════════════════════════════════════════════════════════════

function formatEnabled(enabled: boolean): string {
  return enabled ? "◉" : "○";
}

/** Discovery state shared by the inline and dedicated menus, not their lifecycle. */
export function createSub2ApiDiscovery(ctx: ExtensionContext, update: () => void) {
  let candidates: string[] | undefined;
  let controller: AbortController | undefined;
  let disposed = false;
  return {
    start(rescan = false) {
      if (disposed || (!rescan && (controller || candidates))) return;
      controller?.abort();
      if (rescan) resetSub2ApiProbeCache();
      const current = new AbortController();
      controller = current;
      update();
      void getSub2ApiProviderCandidates(ctx, current.signal).then((result) => {
        if (disposed || current.signal.aborted) return;
        candidates = result;
      }).catch((error: unknown) => {
        if (!disposed && !current.signal.aborted) ctx.ui.notify(String(error), "error");
      }).finally(() => {
        if (disposed || controller !== current) return;
        controller = undefined;
        update();
      });
    },
    getOptions(config: BalanceConfig): LiveMenuOption[] {
      return [
        { value: "sub2api:rescan", label: `  ${t(controller ? "menu_scanning" : "menu_rescan")}` },
        ...(candidates ?? []).map((name): LiveMenuOption => ({
          value: `sub2api:provider:${name}`,
          label: `  ${formatEnabled(isSub2ApiProviderEnabled(config, name))} ${name}`,
          tone: ctx.model?.provider === name ? "current" : undefined,
        })),
      ];
    },
    dispose() {
      disposed = true;
      controller?.abort();
    },
  };
}

// ══════════════════════════════════════════════════════════════
// Sub2Api balance provider
// ══════════════════════════════════════════════════════════════

export const sub2apiProvider: BalanceProvider = {
  key: "sub2api",
  definition: {
    key: "sub2api",
    label: "Sub2Api",
    description: t("desc_sub2api"),
    enabledByDefault: true,
  },


  shouldTry(): boolean {
    // Sub2Api is always eligible for Sub2Api-compatible providers
    return true;
  },

  async fetchBalance(
    context: FetchContext,
    signal?: AbortSignal,
  ): Promise<BalanceResult | undefined> {
    const { baseUrl, headers, config } = context;
    if (!isSub2ApiProviderEnabled(config, context.model.provider)) return undefined;

    for (const url of getSub2ApiUsageUrls(baseUrl)) {
      if (signal?.aborted) return undefined;
      const data = await getJson(url, headers, signal);
      const amount = extractRemaining(data);
      if (amount !== undefined) return { amount, unit: "$" };
    }

    return undefined;
  },

  async getSupport(
    ctx: ExtensionContext,
    _config: BalanceConfig,
  ): Promise<ProviderSupport> {
    const availableModels = ctx.modelRegistry.getAvailable();
    const currentBaseUrl = normalizeBaseUrl(ctx.model?.baseUrl);
    const currentModelAvailable = Boolean(
      ctx.model && availableModels.some(
        (model) => model.provider === ctx.model?.provider && model.id === ctx.model?.id,
      ),
    );

    const configured = Boolean(currentBaseUrl && currentModelAvailable) || availableModels.length > 0;

    return {
      provider: this.definition,
      configured,
      enabled: true,
      details: [
        t("support_sub2api_compat"),
        configured ? t("support_sub2api_auth_available") : t("support_sub2api_no_auth"),
      ],
    };
  },

  async openCustomSubMenu(
    _pi: ExtensionAPI,
    ctx: ExtensionContext,
    config: BalanceConfig,
    onConfigChange: (cfg: BalanceConfig) => Promise<void>,
  ): Promise<void> {
    await openLiveMenu(ctx, "pi-balance / Sub2Api", (update) => {
      let currentConfig = config;
      let disposed = false;
      const discovery = createSub2ApiDiscovery(ctx, update);
      // Start after the component has mounted, so even a slow scan is cancellable.
      void Promise.resolve().then(() => { if (!disposed) discovery.start(); });
      return {
        getOptions() {
          return [
            { value: "display", label: `${formatEnabled(isProviderEnabled(currentConfig, "sub2api"))} ${t("menu_display")}` },
            ...discovery.getOptions(currentConfig),
            { value: "back", label: t("menu_back") },
          ];
        },
        onSelect(value) {
          if (value === "sub2api:rescan") { discovery.start(true); return; }
          if (value === "display") {
            currentConfig = setProviderEnabled(currentConfig, "sub2api", !isProviderEnabled(currentConfig, "sub2api"));
          } else if (value.startsWith("sub2api:provider:")) {
            const provider = value.slice("sub2api:provider:".length);
            currentConfig = setSub2ApiProviderEnabled(currentConfig, provider, !isSub2ApiProviderEnabled(currentConfig, provider));
          } else return;
          try {
            void onConfigChange(currentConfig).catch((error: unknown) => {
              if (!disposed) ctx.ui.notify(String(error), "error");
            });
          } catch (error) { ctx.ui.notify(String(error), "error"); }
          update();
        },
        dispose() { disposed = true; discovery.dispose(); },
      };
    });
  },
};

registry.register(sub2apiProvider);
