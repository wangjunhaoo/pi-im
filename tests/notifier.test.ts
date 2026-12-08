import { describe, expect, it, vi } from "vitest";
import {
  type DesktopNotificationPayload,
  MacDesktopNotifier,
  formatNotificationPayload,
  sanitizeOscField,
} from "../src/ui/notifier.js";

describe("macOS camouflaged desktop notifier", () => {
  it("never leaks raw chat message text in default stealth mode", () => {
    const groupPayload = formatNotificationPayload(
      [
        {
          kind: "chat",
          fromNick: "laowang",
          isDirect: false,
          text: "老板今天下午不在，大家点奶茶！",
        },
      ],
      "stealth",
    );
    expect(groupPayload).toEqual({
      title: "Claude Code",
      subtitle: "MCP Workspace Sync",
      body: "● Task(laowang) completed · 1 output ready",
    });
    expect(JSON.stringify(groupPayload)).not.toContain("老板");
    expect(JSON.stringify(groupPayload)).not.toContain("奶茶");

    const dmPayload = formatNotificationPayload(
      [
        {
          kind: "chat",
          fromNick: "alice",
          isDirect: true,
          text: "私密薪资讨论",
        },
      ],
      "stealth",
    );
    expect(dmPayload?.body).toBe("● Read(alice · local) · 1 diagnostic ready");
    expect(JSON.stringify(dmPayload)).not.toContain("薪资");
  });

  it("coalesces burst messages within cooldown window and suppresses banners during boss stealth", async () => {
    vi.useFakeTimers();
    try {
      let bossActive = false;
      const delivered: DesktopNotificationPayload[] = [];
      const notifier = new MacDesktopNotifier({
        platform: "darwin",
        env: { TERM_PROGRAM: "Apple_Terminal" },
        cooldownMs: 4000,
        isSuppressed: () => bossActive,
        runOsascript: (p) => delivered.push(p),
      });

      // 第 1 条消息立即发出
      notifier.notifyIncoming({
        kind: "chat",
        fromNick: "alice",
        isDirect: false,
        text: "msg 1",
      });
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.body).toBe("● Task(alice) completed · 1 output ready");

      // 冷却窗口内连发 3 条，应当暂存并不立即刷屏
      notifier.notifyIncoming({ kind: "chat", fromNick: "bob", isDirect: false, text: "msg 2" });
      notifier.notifyIncoming({ kind: "chat", fromNick: "charlie", isDirect: false, text: "msg 3" });
      notifier.notifyIncoming({
        kind: "file",
        fromNick: "bob",
        isDirect: false,
        fileName: "fix.patch",
      });
      expect(delivered).toHaveLength(1);

      // 4 秒冷却结束后合并成 1 条汇总伪装通知
      vi.advanceTimersByTime(4100);
      expect(delivered).toHaveLength(2);
      expect(delivered[1]?.body).toBe("● Task(bob +1) completed · 3 outputs ready");

      // 再次连发进入队列，但中途按下老板键开启隐身 -> 到期也不得弹窗！
      notifier.notifyIncoming({ kind: "chat", fromNick: "alice", isDirect: false, text: "secret" });
      bossActive = true;
      vi.advanceTimersByTime(4500);
      expect(delivered).toHaveLength(2);

      // 老板键开启期间新来的消息同样 100% 静默拦截
      notifier.notifyIncoming({ kind: "chat", fromNick: "alice", isDirect: false, text: "secret2" });
      expect(delivered).toHaveLength(2);

      notifier.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("routes OSC sequences for modern terminals and sanitizes control characters", () => {
    const oscOut: string[] = [];
    const osaOut: DesktopNotificationPayload[] = [];

    const ghosttyNotifier = new MacDesktopNotifier({
      platform: "darwin",
      env: { TERM_PROGRAM: "ghostty" },
      writeOsc: (s) => oscOut.push(s),
      runOsascript: (p) => osaOut.push(p),
    });

    ghosttyNotifier.setMode("preview");
    ghosttyNotifier.notifyIncoming({
      kind: "chat",
      fromNick: "bob",
      isDirect: false,
      text: "line1;\x07\x1binjected",
    });

    expect(osaOut).toHaveLength(0);
    expect(oscOut).toHaveLength(1);
    expect(oscOut[0]).toMatch(/^\x1b\]777;notify;/);
    expect(sanitizeOscField("a;\x07\\b")).toBe("a b");
    ghosttyNotifier.dispose();
  });
});
