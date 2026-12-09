import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  getCapabilities,
  resetCapabilitiesCache,
  setCapabilityOverrides,
  type TUI,
} from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { RoomClient } from "../src/net/client.js";
import type { ChatMessagePayload } from "../src/net/protocol.js";
import { RoomServer } from "../src/net/server.js";
import { decideInputRoute } from "../src/router.js";
import { EphemeralImStore } from "../src/state/store.js";
import { CamouflageFeedComponent } from "../src/ui/camouflage-feed.js";
import {
  configureTerminalImageCapabilities,
  isPebrelTerminal,
  prepareOutgoingChatPayload,
} from "../src/ui/image-utils.js";

// 标准合法 1x1 透明 PNG
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("Pebrel OSC 1337 inline image rendering & Cmd+V / Ctrl+V paste pipeline", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    setCapabilityOverrides({});
    resetCapabilitiesCache();
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("detects Pebrel terminal and activates OSC 1337 (iterm2) inline graphics capability", () => {
    expect(isPebrelTerminal({ TERM_PROGRAM: "pebrel" })).toBe(true);
    expect(isPebrelTerminal({ PEBREL_PANE_ID: "4" })).toBe(true);
    expect(isPebrelTerminal({ TERM_PROGRAM: "Apple_Terminal" })).toBe(false);

    configureTerminalImageCapabilities({ TERM_PROGRAM: "pebrel" });
    expect(getCapabilities().images).toBe("iterm2");
  });

  it("extracts Pebrel Cmd+V pasted PNG path into inline image payload and cleans text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pebrel-paste-"));
    tempDirs.push(dir);
    const pastedPng = join(dir, "pebrel-paste-98765.png");
    writeFileSync(pastedPng, Buffer.from(TINY_PNG_B64, "base64"));

    const prepared = await prepareOutgoingChatPayload({
      text: `${pastedPng} 帮我看看这个报错截图`,
      cwd: dir,
    });

    expect(prepared.text).toBe("帮我看看这个报错截图");
    expect(prepared.images).toHaveLength(1);
    expect(prepared.images[0]?.mimeType).toMatch(/^image\//);
    expect(prepared.images[0]?.dataB64.length).toBeGreaterThan(10);
  });

  it("blocks offline Ctrl+V pure image paste in IM mode from leaking to cloud LLM", () => {
    const blocked = decideInputRoute("", {
      inputMode: "im",
      connected: false,
      onlinePeerNicks: [],
      hasAttachedImages: true,
    });
    expect(blocked.kind).toBe("blocked_offline");

    const allowedOnline = decideInputRoute("", {
      inputMode: "im",
      connected: true,
      onlinePeerNicks: [],
      hasAttachedImages: true,
    });
    expect(allowedOnline).toEqual({ kind: "send_chat", text: "" });
  });

  it("transmits encrypted pure-image messages and renders OSC 1337 sequence safely without viewport tearing", async () => {
    configureTerminalImageCapabilities({ TERM_PROGRAM: "pebrel" });
    initTheme("dark", false);

    const server = new RoomServer({ roomName: "img-room", enableDiscovery: false });
    const port = await server.start();
    const alice = new RoomClient();
    const bob = new RoomClient();

    try {
      let bobReceived: ChatMessagePayload | undefined;
      await alice.connect({ host: "127.0.0.1", port, nickname: "alice" });
      await bob.connect({
        host: "127.0.0.1",
        port,
        nickname: "bob",
        events: {
          onMessage: (m) => {
            bobReceived = m;
          },
        },
      });

      alice.sendChat("", undefined, [
        {
          mimeType: "image/png",
          dataB64: TINY_PNG_B64,
          widthPx: 320,
          heightPx: 180,
          fileName: "shot.png",
        },
      ]);

      await new Promise<void>((resolve, reject) => {
        const t0 = Date.now();
        const poll = () => {
          if (bobReceived) return resolve();
          if (Date.now() - t0 > 3000) return reject(new Error("Timeout"));
          setTimeout(poll, 20);
        };
        poll();
      });

      expect(bobReceived?.images).toHaveLength(1);

      const store = new EphemeralImStore();
      store.setSessionConnected({
        roomName: "img-room",
        endpoint: `127.0.0.1:${port}`,
        isHosting: false,
        selfId: bob.selfId,
        selfNick: "bob",
        peers: [],
        history: [],
      });
      store.addChatMessage(bobReceived!);

      expect(store.getImageByViewId(1)?.fileName).toBe("shot.png");
      expect(store.getImageByViewId()?.viewId).toBe(1);

      const stubTheme = {
        fg: (_c: string, t: string) => t,
        bg: (_c: string, t: string) => t,
        bold: (t: string) => t,
        italic: (t: string) => t,
        strikethrough: (t: string) => t,
        underline: (t: string) => t,
        style: (t: string) => t,
      } as unknown as Theme;

      const comp = new CamouflageFeedComponent({
        store,
        tui: { terminal: { rows: 40, cols: 90 }, requestRender: () => {} } as unknown as TUI,
        theme: stubTheme,
        cwd: process.cwd(),
        hasRealAgentMessages: () => true,
      });

      const lines = comp.render(80);
      const joined = lines.join("\n");
      expect(joined).toContain("Image #1 (320×180)");
      expect(joined).toContain("\x1b]1337;File=");

      // 追加大量普通消息触发视口滚动，使图片处于视口顶部边缘被半截裁切 -> 验证自动折叠防光标越界
      for (let i = 0; i < 16; i++) {
        store.addChatMessage({
          id: `fill-${i}`,
          seq: i + 10,
          fromId: "other",
          fromNick: "alice",
          text: `填充消息 line ${i}`,
          timestamp: Date.now(),
        });
      }
      // 向上滚动使图片恰好有一半落入视口边界
      store.scrollHistory(32);
      comp.invalidate();
      const scrolledLines = comp.render(80);
      // 无论落在何处，绝不允许只出现半截残缺的 \x1b[<N>A 而缺少前面足量的占位行
      for (let idx = 0; idx < scrolledLines.length; idx++) {
        const line = scrolledLines[idx] ?? "";
        const upMatch = line.match(/^\x1b\[(\d+)A\x1b\]1337;/);
        if (upMatch) {
          const jumpUp = Number(upMatch[1]);
          expect(idx).toBeGreaterThanOrEqual(jumpUp);
        }
      }

      comp.dispose();
    } finally {
      alice.disconnect();
      bob.disconnect();
      await server.stop();
    }
  });
});
