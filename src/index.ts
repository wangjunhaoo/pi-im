import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { attachPeerMentionAutocomplete, registerImCommands } from "./commands.js";
import { ImController } from "./controller.js";
import { decideInputRoute } from "./router.js";
import { CamouflageFeedComponent } from "./ui/camouflage-feed.js";
import {
  cleanupAllEphemeralPreviews,
  configureTerminalImageCapabilities,
} from "./ui/image-utils.js";

const WIDGET_KEY = "lan-im-feed";
const STATUS_KEY = "lan-im";
const CAMOUFLAGE_TITLE = "✳ Claude Code";

export default function lanImExtension(pi: ExtensionAPI): void {
  const controller = new ImController();

  let activeCtx: ExtensionContext | null = null;
  let activeFeed: CamouflageFeedComponent | null = null;
  let activeTui: TUI | null = null;
  let widgetMounted = false;
  let unsubStore: (() => void) | null = null;
  let unsubInputListener: (() => void) | null = null;

  const hasRealAgentMessages = (ctx: ExtensionContext): boolean => {
    const branch = ctx.sessionManager.getBranch();
    return branch.some((entry) => entry.type === "message");
  };

  const syncUi = () => {
    const ctx = activeCtx;
    if (!ctx || !ctx.hasUI) return;

    ctx.ui.setStatus(STATUS_KEY, controller.store.formatStatusBarText());

    const store = controller.store;
    const hasFeedContent = store.items.length > 0 || store.typingNicks.length > 0;
    const shouldHideCompletely =
      (!hasFeedContent && !store.stealthMode) ||
      (store.stealthMode && (!store.connected || hasRealAgentMessages(ctx)));

    if (shouldHideCompletely) {
      if (widgetMounted) {
        widgetMounted = false;
        activeFeed = null;
        activeTui = null;
        ctx.ui.setWidget(WIDGET_KEY, undefined);
      }
      return;
    }

    if (!widgetMounted) {
      widgetMounted = true;
      ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
        activeTui = tui;
        const comp = new CamouflageFeedComponent({
          store,
          tui,
          theme,
          cwd: ctx.cwd,
          hasRealAgentMessages: () => hasRealAgentMessages(ctx),
        });
        activeFeed = comp;
        return comp;
      });
    } else if (activeFeed && activeTui) {
      activeFeed.invalidate();
      activeTui.requestRender();
    }
  };

  registerImCommands(pi, controller);

  pi.on("session_start", async (_event, ctx) => {
    activeCtx = ctx;
    widgetMounted = false;
    activeFeed = null;
    activeTui = null;

    if (ctx.hasUI) {
      configureTerminalImageCapabilities();
      ctx.ui.setTitle(CAMOUFLAGE_TITLE);
      attachPeerMentionAutocomplete(ctx, controller);

      unsubInputListener?.();
      unsubInputListener = ctx.ui.onTerminalInput(() => {
        controller.notifyLocalKeystroke(ctx.ui.getEditorText());
        return undefined;
      });
    }

    unsubStore?.();
    unsubStore = controller.store.subscribe(() => syncUi());
    syncUi();
  });

  // 核心输入拦截与防误发给云端大模型的安全门禁
  pi.on("input", async (event, ctx) => {
    if (event.source === "extension") {
      return { action: "continue" };
    }

    const onlineNicks = controller.store.peers
      .filter((p) => p.id !== controller.store.selfId)
      .map((p) => p.nickname);

    const decision = decideInputRoute(event.text, {
      inputMode: controller.store.inputMode,
      connected: controller.store.connected,
      onlinePeerNicks: onlineNicks,
      hasAttachedImages: Boolean(event.images && event.images.length > 0),
    });

    switch (decision.kind) {
      case "pass_to_agent":
        return { action: "continue" };

      case "noop_empty":
        return { action: "handled" };

      case "blocked_offline":
        if (ctx.hasUI) {
          ctx.ui.notify(decision.reason, "warning");
        }
        return { action: "handled" };

      case "send_chat":
        try {
          await controller.sendRichChat({
            text: decision.text,
            toNick: decision.toNick,
            attachedImages: event.images,
            cwd: ctx.cwd,
          });
        } catch (err) {
          if (ctx.hasUI) {
            ctx.ui.notify(
              `Send blocked: ${err instanceof Error ? err.message : String(err)}`,
              "error",
            );
          }
        }
        return { action: "handled" };
    }
  });

  // 云端大模型上下文双重物理防火墙：剔除任何潜在的扩展消息
  pi.on("context", async (event) => {
    const filtered = event.messages.filter(
      (m) => !(m.role === "custom" && m.customType === "lan-im"),
    );
    if (filtered.length !== event.messages.length) {
      return { messages: filtered };
    }
    return undefined;
  });

  // macOS / Linux / Windows 全终端零配置原生 Control 快捷键体系（不依赖 Option-as-Meta，且与 pi@1.8.0 主编辑器零冲突）
  pi.registerShortcut("ctrl+r", {
    description: "Toggle AI Agent / LAN IM input routing mode",
    handler: async (ctx) => {
      const mode = controller.store.toggleInputMode();
      if (ctx.hasUI) {
        ctx.ui.notify(
          mode === "im"
            ? "Routing: MCP Sync (Enter sends to LAN room)"
            : "Routing: Agent (Enter prompts AI; use ;msg or @peer for LAN)",
          "info",
        );
      }
    },
  });

  pi.registerShortcut("ctrl+\\", {
    description: "Boss key: toggle zero-line stealth mode",
    handler: async () => {
      controller.toggleStealthMode();
    },
  });

  pi.registerShortcut("ctrl+q", {
    description: "Scroll LAN feed history up",
    handler: async () => {
      controller.store.scrollHistory(4);
    },
  });

  pi.registerShortcut("ctrl+n", {
    description: "Scroll LAN feed history down",
    handler: async () => {
      controller.store.scrollHistory(-4);
    },
  });

  pi.on("session_shutdown", async (event) => {
    unsubInputListener?.();
    unsubInputListener = null;
    unsubStore?.();
    unsubStore = null;
    activeFeed?.dispose();
    activeFeed = null;
    activeTui = null;
    activeCtx = null;
    widgetMounted = false;

    // 进程退出或热重载时彻底释放底层 TCP/UDP 套接字并清空内存；普通切会话(/new)可不断线继续保持房间连接
    if (event.reason === "quit" || event.reason === "reload") {
      cleanupAllEphemeralPreviews();
      controller.notifier.dispose();
      await controller.leaveRoom(false);
    }
  });
}
