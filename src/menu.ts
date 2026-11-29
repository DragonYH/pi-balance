import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BalanceConfig, ProviderSupport } from "./types.js";
import { CODEX_PROVIDER_ID } from "./types.js";
import {
  isProviderEnabled, setProviderEnabled,
  isSub2ApiProviderEnabled, setSub2ApiProviderEnabled,
} from "./config.js";
import type { BalanceProvider, ExtraMenuAction } from "./providers/types.js";
import { registry } from "./providers/registry.js";
import { createSub2ApiDiscovery } from "./providers/sub2api.js";
import { openLiveMenu, type LiveMenuOption } from "./menu-ui.js";
import { t } from "./i18n/index.js";

function providerMatchesModel(provider: BalanceProvider, ctx: ExtensionContext): boolean {
  const model = ctx.model;
  if (!model) return false;
  if (provider.key === "codex") return model.provider === CODEX_PROVIDER_ID;
  if (model.provider === provider.key) return true;
  if (provider.key === "sub2api") return false;
  return provider.shouldTry(model, model.baseUrl ?? "");
}

/** A single mounted menu: expansion and toggles never wait for network IO. */
export async function openBalanceMenu(
  _pi: ExtensionAPI,
  ctx: ExtensionContext,
  initialConfig: BalanceConfig,
  onConfigChange: (cfg: BalanceConfig) => Promise<void>,
): Promise<void> {
  await openLiveMenu(ctx, "pi-balance", (update) => {
    const providers = registry.getAll();
    const expanded = new Set<string>();
    const extraActions = new Map<string, ExtraMenuAction>();
    let config = initialConfig;
    let supports: ProviderSupport[] | undefined;
    let disposed = false;
    let supportVersion = 0;
    const discovery = createSub2ApiDiscovery(ctx, update);
    const reportError = (error: unknown) => {
      if (!disposed) ctx.ui.notify(String(error), "error");
    };
    const loadSupports = () => {
      const version = ++supportVersion;
      void Promise.resolve().then(() => disposed ? [] : getAllSupports(ctx, config)).then((result) => {
        if (disposed || version !== supportVersion) return;
        supports = result;
        update();
      }).catch(reportError);
    };
    const apply = (next: BalanceConfig) => {
      config = next;
      // Persistence happens immediately; balance requests must not block input.
      try { void onConfigChange(config).catch(reportError); }
      catch (error) { reportError(error); }
      update();
    };
    loadSupports();
    return {
      getOptions() {
        const options: LiveMenuOption[] = [{ value: "refresh", label: t("menu_refresh") }];
        extraActions.clear();
        for (const provider of providers) {
          const support = supports?.find((item) => item.provider.key === provider.key);
          const tone = support?.configured
            ? providerMatchesModel(provider, ctx) ? "current" as const : undefined
            : "muted" as const;
          const suffix = !supports ? ` (${t("menu_checking")})`
            : !support?.configured ? ` (${t("status_not_ready")})` : "";
          options.push({
            value: `expand:${provider.key}`,
            label: `${expanded.has(provider.key) ? "▼" : "▶"} ${provider.definition.label}${suffix}`,
            tone,
          });
          if (!expanded.has(provider.key)) continue;
          const enabled = isProviderEnabled(config, provider.key);
          options.push({
            value: `display:${provider.key}`,
            label: `  ${enabled ? "◉" : "○"} ${t("menu_display")} - ${provider.definition.label}`,
            tone: support?.configured ? undefined : "muted",
          });
          for (const action of provider.getExtraMenuActions?.(config, support ?? {
            provider: provider.definition, configured: false, enabled, details: [],
          }) ?? []) {
            const value = `extra:${provider.key}:${action.id}`;
            extraActions.set(value, action);
            options.push({ value, label: action.getLabel(config), tone });
          }
          if (provider.key === "sub2api") options.push(...discovery.getOptions(config));
        }
        options.push({ value: "back", label: t("menu_back") });
        return options;
      },
      onSelect(value) {
        if (value === "refresh") {
          loadSupports();
          if (expanded.has("sub2api")) discovery.start(true);
          apply(config);
        } else if (value === "sub2api:rescan") {
          discovery.start(true);
        } else if (value.startsWith("sub2api:provider:")) {
          const name = value.slice("sub2api:provider:".length);
          apply(setSub2ApiProviderEnabled(config, name, !isSub2ApiProviderEnabled(config, name)));
        } else if (extraActions.has(value)) {
          apply(extraActions.get(value)!.onToggle(config));
        } else {
          const provider = providers.find((item) => value.endsWith(`:${item.key}`));
          if (!provider) return;
          if (value.startsWith("expand:")) {
            if (expanded.has(provider.key)) expanded.delete(provider.key);
            else {
              expanded.add(provider.key);
              if (provider.key === "sub2api") discovery.start();
            }
            update();
          } else if (value.startsWith("display:")) {
            apply(setProviderEnabled(config, provider.key, !isProviderEnabled(config, provider.key)));
          }
        }
      },
      dispose() {
        disposed = true;
        discovery.dispose();
      },
    };
  });
}

// Support checks share a registry snapshot and run once on open / explicit refresh.
export async function getAllSupports(
  ctx: ExtensionContext,
  config: BalanceConfig,
): Promise<ProviderSupport[]> {
  const models = ctx.modelRegistry.getAll();
  const available = ctx.modelRegistry.getAvailable();
  const modelRegistry = new Proxy(ctx.modelRegistry, {
    get(target, property) {
      if (property === "getAll") return () => models;
      if (property === "getAvailable") return () => available;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const supportCtx = { ...ctx, modelRegistry };
  return Promise.all(registry.getAll().map(async (provider) => {
    try {
      const support = await provider.getSupport(supportCtx, config);
      return { ...support, enabled: isProviderEnabled(config, provider.key) };
    } catch (error) {
      return {
        provider: provider.definition, configured: false,
        enabled: isProviderEnabled(config, provider.key), details: [String(error)],
      };
    }
  }));
}

export async function buildSupportReport(ctx: ExtensionContext, config: BalanceConfig): Promise<string> {
  return (await getAllSupports(ctx, config)).map((support) => {
    const enabled = support.enabled ? t("status_enabled") : t("status_disabled");
    const configured = support.configured ? t("status_available") : t("status_not_ready");
    return `${support.provider.label}: ${enabled} / ${configured}\n  ${support.details.join("；")}`;
  }).join("\n\n");
}
