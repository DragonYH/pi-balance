import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SelectList, truncateToWidth, type SelectItem } from "@earendil-works/pi-tui";
import { t } from "./i18n/index.js";

export interface LiveMenuOption extends SelectItem {
  tone?: "muted" | "current";
}

export interface LiveMenuController {
  getOptions(): LiveMenuOption[];
  onSelect(value: string): void;
  dispose?(): void;
}

/** Keep one component mounted; use stable values rather than colored labels as IDs. */
export async function openLiveMenu(
  ctx: ExtensionContext,
  title: string,
  create: (update: () => void) => LiveMenuController,
): Promise<void> {
  // RPC hosts implement select(), but custom() is a no-op. Do not lose their UI.
  if (ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
    const controller = create(() => {});
    try {
      while (true) {
        const options = controller.getOptions();
        const labels = options.map((option) => option.label);
        const choice = await ctx.ui.select(title, labels);
        const option = options[labels.indexOf(choice ?? "")];
        if (!option || option.value === "back") return;
        controller.onSelect(option.value);
      }
    } finally {
      controller.dispose?.();
    }
  }

  await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
    let list: SelectList | undefined;
    let selectedIndex = 0;
    let maxVisible = 0;
    let disposed = false;
    let listHeight = 0;
    const update = () => {
      if (disposed) return;
      rebuild();
      tui.requestRender();
    };
    const controller = create(update);
    const close = () => {
      if (disposed) return;
      disposed = true;
      controller.dispose?.();
      done();
    };
    function rebuild() {
      const previous = list?.getSelectedItem()?.value;
      const options = controller.getOptions();
      const index = options.findIndex((option) => option.value === previous);
      selectedIndex = index >= 0 ? index : Math.min(selectedIndex, options.length - 1);
      maxVisible = Math.max(1, Math.min(15, tui.terminal.rows - 6));
      list = new SelectList(options.map((option) => ({
        ...option,
        label: option.tone === "muted" ? theme.fg("dim", option.label)
          : option.tone === "current" ? theme.fg("warning", option.label) : option.label,
      })), maxVisible, {
        selectedPrefix: (text) => theme.fg("accent", text),
        selectedText: (text) => theme.fg("accent", text),
        description: (text) => theme.fg("muted", text),
        scrollInfo: (text) => theme.fg("muted", text),
        noMatch: (text) => theme.fg("muted", text),
      });
      list.setSelectedIndex(selectedIndex);
      list.onSelectionChange = (item) => {
        selectedIndex = options.findIndex((option) => option.value === item.value);
      };
      list.onSelect = (item) => {
        if (item.value === "back") close();
        else controller.onSelect(item.value);
      };
      list.onCancel = close;
    }
    rebuild();
    return {
      render(width) {
        if (maxVisible !== Math.max(1, Math.min(15, tui.terminal.rows - 6))) rebuild();
        const lines = list!.render(width);
        listHeight = lines.length;
        return [
          theme.fg("accent", theme.bold(title)), "", ...lines,
          "", theme.fg("dim", t("menu_hint")),
        ].map((line) => truncateToWidth(line, width, ""));
      },
      handleInput(data) {
        list!.handleInput(data);
        if (!disposed) tui.requestRender();
      },
      handleMouse(event) {
        if (event.y < 2 || event.y >= 2 + listHeight) return undefined;
        return list!.handleMouse({ ...event, y: event.y - 2 });
      },
      invalidate: rebuild,
      dispose() {
        if (!disposed) {
          disposed = true;
          controller.dispose?.();
        }
      },
    };
  });
}
