import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { ImController } from "./controller.js";
import type { DiscoveredRoom } from "./net/protocol.js";
import { parseHostCommandArgs, parseJoinCommandArgs, parseSendFileArgs } from "./router.js";
import type { NotifyMode } from "./ui/notifier.js";

export function registerImCommands(pi: ExtensionAPI, controller: ImController): void {
  const hostHandler = async (args: string, ctx: ExtensionCommandContext) => {
    const parsed = parseHostCommandArgs(args);
    try {
      const info = await controller.hostRoom({
        roomName: parsed.roomName,
        pin: parsed.pin,
        port: parsed.port,
      });
      ctx.ui.notify(
        `MCP host "${info.roomName}" listening on ${info.lanIp}:${info.port}`,
        "info",
      );
    } catch (err) {
      ctx.ui.notify(
        `Failed to start MCP host: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  pi.registerCommand("mcp-host", {
    description: "Start local MCP sync room host (usage: /mcp-host [room] [--pin code] [--port N])",
    handler: hostHandler,
  });
  pi.registerCommand("im-host", {
    description: "Alias for /mcp-host",
    handler: hostHandler,
  });

  const joinHandler = async (args: string, ctx: ExtensionCommandContext) => {
    const parsed = parseJoinCommandArgs(args);

    let host = parsed.endpoint?.host;
    let port = parsed.endpoint?.port;
    let requiresPin = Boolean(parsed.pin);
    let pin = parsed.pin;

    if (!host || !port) {
      const discovered = await controller.discoverRooms();
      let candidates: DiscoveredRoom[] = discovered;
      if (parsed.roomFilter) {
        const filterLower = parsed.roomFilter.toLowerCase();
        candidates = discovered.filter((r) =>
          r.roomName.toLowerCase().includes(filterLower),
        );
      }

      if (candidates.length === 0) {
        ctx.ui.notify(
          "No LAN MCP rooms discovered via UDP. Use /mcp-join <ip:port> [--pin code] for cross-subnet direct connect.",
          "warning",
        );
        return;
      }

      let chosen: DiscoveredRoom | undefined;
      if (candidates.length === 1 && parsed.roomFilter) {
        chosen = candidates[0];
      } else if (ctx.hasUI) {
        const labels = candidates.map(
          (r) =>
            `${r.roomName} ${r.requiresPin ? "[PIN]" : "[open]"} · ${r.hostIp}:${r.tcpPort} (${r.memberCount} active, host: ${r.hostNick})`,
        );
        const picked = await ctx.ui.select("Select LAN MCP transport:", labels);
        if (!picked) return;
        const idx = labels.indexOf(picked);
        chosen = idx >= 0 ? candidates[idx] : undefined;
      } else {
        chosen = candidates[0];
      }

      if (!chosen) return;
      host = chosen.hostIp;
      port = chosen.tcpPort;
      requiresPin = chosen.requiresPin;
    }

    if (requiresPin && !pin && ctx.hasUI) {
      const entered = await ctx.ui.input("Enter MCP transport PIN:", "passcode");
      if (!entered?.trim()) return;
      pin = entered.trim();
    }

    try {
      await controller.joinRoom({ host, port, pin });
      ctx.ui.notify(`Connected to MCP transport ${host}:${port}`, "info");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "PIN_REQUIRED" && ctx.hasUI) {
        const entered = await ctx.ui.input("Room requires PIN:", "passcode");
        if (!entered?.trim()) return;
        try {
          await controller.joinRoom({ host, port, pin: entered.trim() });
          ctx.ui.notify(`Connected to MCP transport ${host}:${port}`, "info");
          return;
        } catch (retryErr) {
          ctx.ui.notify(
            `Join failed: ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`,
            "error",
          );
          return;
        }
      }
      ctx.ui.notify(`Join failed: ${msg}`, "error");
    }
  };

  pi.registerCommand("mcp-join", {
    description: "Scan & join LAN MCP room, or connect directly via /mcp-join <ip:port> [--pin code]",
    handler: joinHandler,
  });
  pi.registerCommand("im-join", {
    description: "Alias for /mcp-join",
    handler: joinHandler,
  });

  const leaveHandler = async (_args: string, ctx: ExtensionCommandContext) => {
    const wasActive = controller.store.connected;
    await controller.leaveRoom(false);
    controller.store.setInputMode("agent");
    ctx.ui.notify(
      wasActive
        ? "Disconnected and wiped in-memory MCP transport history"
        : "In-memory transport cache cleared",
      "info",
    );
  };

  pi.registerCommand("mcp-leave", {
    description: "Disconnect from room and wipe all in-memory messages",
    handler: leaveHandler,
  });
  pi.registerCommand("im-leave", {
    description: "Alias for /mcp-leave",
    handler: leaveHandler,
  });

  pi.registerCommand("mcp-nick", {
    description: "Set display node handle (usage: /mcp-nick <name>)",
    handler: async (args, ctx) => {
      if (!args.trim()) {
        ctx.ui.notify(`Current node handle: ${controller.nickname}`, "info");
        return;
      }
      const next = controller.changeNickname(args);
      ctx.ui.notify(`Node handle updated to "${next}"`, "info");
    },
  });

  pi.registerCommand("mcp-peers", {
    description: "List connected nodes in the current room",
    handler: async (_args, ctx) => {
      if (!controller.store.connected) {
        ctx.ui.notify("No active MCP room connection", "warning");
        return;
      }
      const summary = controller.store.peers
        .map((p) => {
          const tags: string[] = [];
          if (p.isHost) tags.push("host");
          if (p.id === controller.store.selfId) tags.push("local");
          const suffix = tags.length > 0 ? ` (${tags.join(", ")})` : "";
          return `${p.nickname}${suffix}`;
        })
        .join(", ");
      controller.store.addSystemNotice(
        `Active nodes [${controller.store.peers.length}] on ${controller.store.endpoint}: ${summary}`,
        "info",
      );
    },
  });

  pi.registerCommand("send", {
    description: "Share encrypted file on LAN (usage: /send <filepath> [@peer])",
    getArgumentCompletions: (prefix): AutocompleteItem[] | null => {
      if (!controller.store.connected) return null;
      const trimmed = prefix.trimStart();
      if (!trimmed.includes("@")) return null;
      const atIdx = trimmed.lastIndexOf("@");
      const query = trimmed.slice(atIdx + 1).toLowerCase();
      const before = trimmed.slice(0, atIdx);
      const matches = controller.store.peers
        .filter((p) => p.id !== controller.store.selfId && p.nickname.toLowerCase().startsWith(query))
        .map((p) => ({
          value: `${before}@${p.nickname}`,
          label: `@${p.nickname}`,
          description: "direct recipient",
        }));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      const parsed = parseSendFileArgs(args);
      if (!parsed) {
        ctx.ui.notify("Usage: /send <filepath> [@peer]", "warning");
        return;
      }
      try {
        const offer = await controller.shareFile(ctx.cwd, parsed.filePath, parsed.toNick);
        ctx.ui.notify(
          `Staged artifact #${offer.transferId} (${offer.fileName})`,
          "info",
        );
      } catch (err) {
        ctx.ui.notify(
          `Send failed: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("accept", {
    description: "Accept and save incoming LAN file to ./downloads (usage: /accept [id])",
    handler: async (args, ctx) => {
      try {
        const offer = controller.acceptFile(ctx.cwd, args.trim() || undefined);
        ctx.ui.notify(`Receiving "${offer.fileName}" into ./downloads ...`, "info");
      } catch (err) {
        ctx.ui.notify(
          `Accept failed: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("im", {
    description: "Toggle input routing between AI Agent mode and LAN IM mode (shortcut: ctrl+r)",
    handler: async (_args, ctx) => {
      const mode = controller.store.toggleInputMode();
      ctx.ui.notify(
        mode === "im"
          ? "Routing: MCP Sync (Enter sends to LAN room)"
          : "Routing: Agent (Enter prompts AI; use ;msg or @peer for LAN)",
        "info",
      );
    },
  });

  pi.registerCommand("boss", {
    description: "Toggle zero-line stealth mode (shortcut: ctrl+\\)",
    handler: async () => {
      controller.toggleStealthMode();
    },
  });

  const recallHandler = async (args: string, ctx: ExtensionCommandContext) => {
    const rawCount = args.trim();
    let count = 1;
    if (rawCount) {
      const parsed = Number(rawCount);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
        ctx.ui.notify("Usage: /r [1..20]", "warning");
        return;
      }
      count = parsed;
    }

    try {
      const requested = controller.recallRecent(count);
      if (requested === 0) {
        ctx.ui.notify("No recent local step to revert", "warning");
      }
    } catch (err) {
      ctx.ui.notify(
        `Revert failed: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
  };

  pi.registerCommand("r", {
    description: "Silently recall your last message/file across all peers (usage: /r [count])",
    handler: recallHandler,
  });
  pi.registerCommand("recall", {
    description: "Alias for /r",
    handler: recallHandler,
  });

  const NOTIFY_SUBCOMMANDS = ["stealth", "preview", "off", "test"] as const;
  pi.registerCommand("notify", {
    description:
      "Configure macOS banner notifications (usage: /notify [stealth|preview|off|test])",
    getArgumentCompletions: (prefix): AutocompleteItem[] | null => {
      const q = prefix.trim().toLowerCase();
      const items = NOTIFY_SUBCOMMANDS.filter((c) => c.startsWith(q)).map((c) => ({
        value: c,
        label: c,
        description:
          c === "stealth"
            ? "Camouflaged tool completion banner (default)"
            : c === "preview"
              ? "Show sender & message snippet"
              : c === "off"
                ? "Disable desktop notifications"
                : "Send a test banner to macOS Notification Center",
      }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const sub = args.trim().toLowerCase();
      if (!sub) {
        ctx.ui.notify(
          `Desktop notification mode: ${controller.notifier.currentMode} (options: stealth | preview | off | test)`,
          "info",
        );
        return;
      }
      if (sub === "test") {
        controller.notifier.sendTestBanner();
        ctx.ui.notify(
          "Dispatched test banner (if hidden, check macOS System Settings -> Notifications for your terminal / Script Editor)",
          "info",
        );
        return;
      }
      if (sub === "stealth" || sub === "preview" || sub === "off") {
        controller.setNotifyMode(sub as NotifyMode);
        ctx.ui.notify(`Desktop notification mode set to "${sub}"`, "info");
        return;
      }
      ctx.ui.notify("Usage: /notify [stealth|preview|off|test]", "warning");
    },
  });

  const clearHandler = async (args: string, ctx: ExtensionCommandContext) => {
    const sub = args.trim().toLowerCase();
    if (!sub) {
      // 无痕清空本地聊天视口（不在主屏幕打印提示语，保持房间连接不断开）
      controller.clearLocalFeed();
      return;
    }
    if (sub === "all") {
      try {
        controller.clearRoomFeedForAll();
      } catch (err) {
        ctx.ui.notify(
          `Clear failed: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
      return;
    }
    ctx.ui.notify("Usage: /clear [all]", "warning");
  };

  const clearCompletions = (prefix: string): AutocompleteItem[] | null => {
    if (!controller.store.isHosting) return null;
    const q = prefix.trim().toLowerCase();
    if ("all".startsWith(q)) {
      return [
        {
          value: "all",
          label: "all",
          description: "Host only: clear chat feed & history for everyone in the room",
        },
      ];
    }
    return null;
  };

  pi.registerCommand("clear", {
    description: "Silently clear local chat feed while staying connected (host: /clear all)",
    getArgumentCompletions: clearCompletions,
    handler: clearHandler,
  });
  pi.registerCommand("mcp-clear", {
    description: "Alias for /clear",
    getArgumentCompletions: clearCompletions,
    handler: clearHandler,
  });

  pi.registerCommand("img", {
    description: "Send local image inline to room or @peer (usage: /img <image-path> [@peer])",
    handler: async (args, ctx) => {
      const parsed = parseSendFileArgs(args);
      if (!parsed) {
        ctx.ui.notify("Usage: /img <image-path> [@peer] (or just Cmd+V / Ctrl+V in input)", "warning");
        return;
      }
      try {
        await controller.sendInlineImageFile(ctx.cwd, parsed.filePath, parsed.toNick);
      } catch (err) {
        ctx.ui.notify(
          `Image send failed: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    },
  });

  pi.registerCommand("view", {
    description: "Zoom inline image in macOS QuickLook with auto-wipe on close (usage: /view [id])",
    getArgumentCompletions: (prefix): AutocompleteItem[] | null => {
      const q = prefix.trim().replace(/^#/, "");
      const images = controller.store.listStoredImages();
      if (images.length === 0) return null;
      const items = images
        .filter((im) => String(im.viewId).startsWith(q))
        .slice(0, 12)
        .map((im) => {
          const dims = im.widthPx && im.heightPx ? ` ${im.widthPx}×${im.heightPx}` : "";
          return {
            value: String(im.viewId),
            label: `#${im.viewId}`,
            description: `from ${im.fromNick}${dims}`,
          };
        });
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const raw = args.trim().replace(/^#/, "");
      let targetId: number | undefined;
      if (raw) {
        const num = Number(raw);
        if (!Number.isInteger(num) || num < 1) {
          ctx.ui.notify("Usage: /view [image-number]", "warning");
          return;
        }
        targetId = num;
      }
      try {
        controller.previewImageInQuickLook(targetId);
      } catch (err) {
        ctx.ui.notify(
          `Preview failed: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    },
  });

  const readsHandler = async (_args: string, ctx: ExtensionCommandContext) => {
    if (!controller.store.connected) {
      ctx.ui.notify("No active MCP room connection", "warning");
      return;
    }
    const receipts = controller.store.getRecentSelfReadReceipts(5);
    if (receipts.length === 0) {
      ctx.ui.notify("No recent outbound steps to inspect", "info");
      return;
    }
    for (const r of receipts) {
      const targetTag = r.toNick ? ` [-> ${r.toNick}]` : "";
      const ackStr = r.acked.length > 0 ? `✓ ${r.acked.join(", ")}` : "✓ none";
      const waitStr = r.pending.length > 0 ? ` · ○ ${r.pending.join(", ")}` : "";
      controller.store.addSystemNotice(
        `Step "${r.snippet}"${targetTag}: ${ackStr}${waitStr}`,
        "info",
      );
    }
  };

  pi.registerCommand("reads", {
    description: "Inspect who read or hasn't read your recent messages",
    handler: readsHandler,
  });
  pi.registerCommand("mcp-reads", {
    description: "Alias for /reads",
    handler: readsHandler,
  });
}

/**
 * 挂载 `@昵称` Tab 自动补全：支持行首 `@` 或 `;@` 实时补全在线同事，且不破坏原生 `@文件` 补全
 */
export function attachPeerMentionAutocomplete(
  ctx: ExtensionContext,
  controller: ImController,
): void {
  if (!ctx.hasUI) return;

  ctx.ui.addAutocompleteProvider((current) => ({
    triggerCharacters: ["@"],
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      if (!controller.store.connected) {
        return current.getSuggestions(lines, cursorLine, cursorCol, options);
      }

      const line = lines[cursorLine] ?? "";
      const beforeCursor = line.slice(0, cursorCol);
      const match = beforeCursor.match(/^;?\s*@([^\s@]*)$/);
      if (!match) {
        return current.getSuggestions(lines, cursorLine, cursorCol, options);
      }

      const query = (match[1] ?? "").toLowerCase();
      const peerItems: AutocompleteItem[] = controller.store.peers
        .filter(
          (p) =>
            p.id !== controller.store.selfId &&
            p.nickname.toLowerCase().startsWith(query),
        )
        .map((p) => ({
          value: `@${p.nickname} `,
          label: `@${p.nickname}`,
          description: p.isHost ? "mcp host (whisper)" : "mcp peer (whisper)",
        }));

      if (beforeCursor.startsWith(";")) {
        return peerItems.length > 0 ? { prefix: `@${match[1] ?? ""}`, items: peerItems } : null;
      }

      const base = await current.getSuggestions(lines, cursorLine, cursorCol, options);
      if (peerItems.length === 0) {
        return base;
      }
      const prefix = `@${match[1] ?? ""}`;
      const baseItems = base && base.prefix === prefix ? base.items : [];
      return {
        prefix,
        items: [...peerItems, ...baseItems],
      };
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
    },
    shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
      return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
    },
  }));
}
