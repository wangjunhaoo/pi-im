import { initTheme, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, type KeyId, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import lanImExtension from "../src/index.js";
import {
  decideInputRoute,
  parseHostCommandArgs,
  parseJoinCommandArgs,
  parseSendFileArgs,
} from "../src/router.js";
import { EphemeralImStore } from "../src/state/store.js";
import { CamouflageFeedComponent } from "../src/ui/camouflage-feed.js";

describe("Input routing & LLM leak-prevention guardrails", () => {
  it("routes normal text to AI in agent mode, but intercepts ; prefix and online @peer whispers", () => {
    const ctx = {
      inputMode: "agent" as const,
      connected: true,
      onlinePeerNicks: ["alice", "bob-2"],
    };

    expect(decideInputRoute("帮我重构 src/index.ts", ctx)).toEqual({
      kind: "pass_to_agent",
    });

    // 原生 `@文件路径` 未命中在线成员昵称时必须正常放行给 pi Agent！
    expect(decideInputRoute("@src/index.ts 检查类型错误", ctx)).toEqual({
      kind: "pass_to_agent",
    });

    // `@在线同事` 精准路由为私聊
    expect(decideInputRoute("@Bob-2 接口部署好了", ctx)).toEqual({
      kind: "send_chat",
      toNick: "bob-2",
      text: "接口部署好了",
    });

    // `;` 前缀发送群聊与私聊
    expect(decideInputRoute(";大家下午茶喝什么", ctx)).toEqual({
      kind: "send_chat",
      text: "大家下午茶喝什么",
    });
    expect(decideInputRoute(";@alice 看看这条日志", ctx)).toEqual({
      kind: "send_chat",
      toNick: "alice",
      text: "看看这条日志",
    });
  });

  it("strictly blocks chat messages from leaking to LLM when disconnected", () => {
    // 场景 1：处于 IM 模式下意外掉线，敲回车吐槽绝不能漏给云端大模型
    expect(
      decideInputRoute("老板今天怎么还没走", {
        inputMode: "im",
        connected: false,
        onlinePeerNicks: [],
      }),
    ).toEqual({
      kind: "blocked_offline",
      reason: expect.stringContaining("message blocked"),
    });

    // 场景 2：处于 AI 模式下用 `;` 前缀发聊天但未连入房间，同样强制拦截不漏给大模型
    expect(
      decideInputRoute(";有人在吗", {
        inputMode: "agent",
        connected: false,
        onlinePeerNicks: [],
      }),
    ).toEqual({
      kind: "blocked_offline",
      reason: expect.stringContaining("blocked from reaching LLM"),
    });
  });

  it("parses slash command arguments cleanly", () => {
    expect(parseHostCommandArgs("dev-room --pin 1357 --port 42999")).toEqual({
      roomName: "dev-room",
      pin: "1357",
      port: 42999,
    });
    expect(parseJoinCommandArgs("192.168.3.18:42991 -p secret")).toEqual({
      endpoint: { host: "192.168.3.18", port: 42991 },
      pin: "secret",
    });
    expect(parseJoinCommandArgs(":42991")).toEqual({
      endpoint: { host: "127.0.0.1", port: 42991 },
      pin: undefined,
    });
    expect(parseSendFileArgs("./patches/fix.diff @alice")).toEqual({
      filePath: "./patches/fix.diff",
      toNick: "alice",
    });
  });
});

describe("EphemeralImStore & CamouflageFeedComponent TUI rendering", () => {
  it("tracks stealth unread indicator and renders tool-camouflaged lines within terminal width", () => {
    initTheme("dark", false);
    const stubTheme = {
      fg: (_color: string, text: string) => text,
      bg: (_color: string, text: string) => text,
      bold: (text: string) => text,
      italic: (text: string) => text,
      strikethrough: (text: string) => text,
      underline: (text: string) => text,
      style: (text: string) => text,
    } as unknown as Theme;
    const store = new EphemeralImStore();
    store.setSessionConnected({
      roomName: "core-dev",
      endpoint: "127.0.0.1:42991",
      isHosting: true,
      selfId: "p1",
      selfNick: "junhao",
      peers: [
        { id: "p1", nickname: "junhao", isHost: true, joinedAt: Date.now() },
        { id: "p2", nickname: "zhangsan", isHost: false, joinedAt: Date.now() },
      ],
      history: [],
    });

    expect(store.formatStatusBarText()).toBe("mcp: 2 connected");
    store.toggleInputMode();
    expect(store.formatStatusBarText()).toBe("mcp: 2 synced · auto");

    // 开启老板键隐身期间收到他人消息，底栏仅显示暗语星号 `*`，且暂不吐出已读回执 ID
    store.setStealthMode(true);
    expect(store.formatStatusBarText()).toBe("mcp: 2");
    store.addChatMessage({
      id: "m1",
      seq: 1,
      fromId: "p2",
      fromNick: "zhangsan",
      text: "看看这段代码：\n```ts\nconst x: number = 42;\n```",
      timestamp: Date.now(),
    });
    expect(store.formatStatusBarText()).toBe("mcp: 2*");
    expect(store.drainVisiblePendingReadAcks()).toEqual([]);

    const fakeTui = {
      terminal: { rows: 36, cols: 80 },
      requestRender: () => {},
    } as unknown as TUI;

    // 当已有真实 AI 会话记录时，隐身态下渲染行数必须严格为 0
    const compWithRealSession = new CamouflageFeedComponent({
      store,
      tui: fakeTui,
      theme: stubTheme,
      cwd: process.cwd(),
      hasRealAgentMessages: () => true,
    });
    expect(compWithRealSession.render(72)).toEqual([]);

    // 解除老板键后恢复显示，暗语星号清除，且此时才吐出积压的已读回执 ID
    store.setStealthMode(false);
    expect(store.formatStatusBarText()).toBe("mcp: 2 synced · auto");
    expect(store.drainVisiblePendingReadAcks()).toEqual(["m1"]);
    // 幂等清空：再次获取为空
    expect(store.drainVisiblePendingReadAcks()).toEqual([]);

    // 本人发一条群聊消息，验证从 `○ 0/1` -> `✓✓ 1/1` 的已读徽标渲染与 /reads 明细
    store.addChatMessage({
      id: "self-m2",
      seq: 2,
      fromId: "p1",
      fromNick: "junhao",
      text: "收到，马上改",
      timestamp: Date.now(),
    });
    compWithRealSession.invalidate();
    expect(compWithRealSession.render(72).join("\n")).toContain("○ 0/1");

    store.applyReadSync("zhangsan", ["self-m2"]);
    expect(store.getRecentSelfReadReceipts(1)).toEqual([
      {
        snippet: "收到，马上改",
        toNick: undefined,
        acked: ["zhangsan"],
        pending: [],
      },
    ]);

    compWithRealSession.invalidate();
    const lines = compWithRealSession.render(72);
    expect(lines.length).toBeGreaterThan(2);
    const plainJoined = lines.join("\n");
    expect(plainJoined).toContain("✓✓ 1/1");
    expect(plainJoined).toContain("Task");
    expect(plainJoined).toContain("zhangsan");
    for (const line of lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(72);
    }

    // 仅清空聊天流但保持房间连接与在线人数不变（/clear 行为）
    store.clearFeedItems();
    expect(store.items).toHaveLength(0);
    expect(store.connected).toBe(true);
    expect(store.peers).toHaveLength(2);
    expect(store.hasUnreadInStealth).toBe(false);

    // 退房抹除内存
    store.wipeAllMemory();
    expect(store.items).toHaveLength(0);
    expect(store.connected).toBe(false);
    compWithRealSession.dispose();
  });

  it("registers macOS-native raw Control shortcuts without relying on Option-as-Meta", () => {
    const shortcuts = new Map<KeyId, () => Promise<void> | void>();
    const stubPi = {
      on: () => () => {},
      registerCommand: () => {},
      registerShortcut: (key: KeyId, opts: { handler: () => Promise<void> | void }) => {
        shortcuts.set(key, opts.handler);
      },
    } as unknown as ExtensionAPI;

    lanImExtension(stubPi);

    // 确认不再残留任何 macOS 默认终端失效的 alt+* 键位
    for (const key of shortcuts.keys()) {
      expect(key.startsWith("alt+")).toBe(false);
    }

    // 验证标准 macOS 终端 Control 单字节 ASCII 控制码 100% 命中注册键位
    expect(shortcuts.has("ctrl+r")).toBe(true);
    expect(shortcuts.has("ctrl+\\")).toBe(true);
    expect(shortcuts.has("ctrl+q")).toBe(true);
    expect(shortcuts.has("ctrl+n")).toBe(true);

    expect(matchesKey("\x12", "ctrl+r")).toBe(true);
    expect(matchesKey("\x1c", "ctrl+\\")).toBe(true);
    expect(matchesKey("\x11", "ctrl+q")).toBe(true);
    expect(matchesKey("\x0e", "ctrl+n")).toBe(true);
  });
});
