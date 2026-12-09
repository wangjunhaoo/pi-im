import { execFile } from "node:child_process";

export type NotifyMode = "stealth" | "preview" | "off";

export type IncomingNotifyEvent =
  | {
      kind: "chat";
      fromNick: string;
      isDirect: boolean;
      text: string;
    }
  | {
      kind: "file";
      fromNick: string;
      isDirect: boolean;
      fileName: string;
    };

export interface DesktopNotificationPayload {
  title: string;
  subtitle: string;
  body: string;
}

export interface DesktopNotifierDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  cooldownMs?: number;
  isSuppressed?: () => boolean;
  writeOsc?: (sequence: string) => void;
  runOsascript?: (payload: DesktopNotificationPayload) => void;
}

const DEFAULT_COOLDOWN_MS = 4000;

/** 剥离可能破坏终端 OSC 转义序列的控制字符 */
export function sanitizeOscField(input: string): string {
  return input.replace(/[\x00-\x1f\x7f;\\]/g, " ").replace(/\s+/g, " ").trim();
}

/** 根据当前通知模式生成桌面通知载荷（stealth 模式下严格物理隔离聊天原文） */
export function formatNotificationPayload(
  events: readonly IncomingNotifyEvent[],
  mode: Exclude<NotifyMode, "off">,
): DesktopNotificationPayload | null {
  if (events.length === 0) return null;

  if (mode === "stealth") {
    if (events.length === 1) {
      const ev = events[0]!;
      if (ev.kind === "file") {
        return {
          title: "Claude Code",
          subtitle: "MCP Workspace Sync",
          body: `● Write(${ev.fromNick} -> ${ev.fileName}) · artifact staged`,
        };
      }
      if (ev.isDirect) {
        return {
          title: "Claude Code",
          subtitle: "MCP Workspace Sync",
          body: `● Read(${ev.fromNick} · local) · 1 diagnostic ready`,
        };
      }
      return {
        title: "Claude Code",
        subtitle: "MCP Workspace Sync",
        body: `● Task(${ev.fromNick}) completed · 1 output ready`,
      };
    }

    const uniqueSenders = [...new Set(events.map((e) => e.fromNick))];
    const senderSummary =
      uniqueSenders.length === 1
        ? uniqueSenders[0]!
        : `${uniqueSenders[0]} +${uniqueSenders.length - 1}`;
    return {
      title: "Claude Code",
      subtitle: "MCP Workspace Sync",
      body: `● Task(${senderSummary}) completed · ${events.length} outputs ready`,
    };
  }

  // preview 模式：展示最新一条摘要
  const latest = events[events.length - 1]!;
  const prefix = events.length > 1 ? `[+${events.length}] ` : "";
  if (latest.kind === "file") {
    return {
      title: `Claude Code · ${latest.fromNick}`,
      subtitle: latest.isDirect ? "Direct Artifact" : "MCP Sync",
      body: `${prefix}Shared file: ${latest.fileName}`,
    };
  }

  const singleLine = latest.text.replace(/\s+/g, " ").trim() || "[Image attachment]";
  const snippet = singleLine.length > 64 ? `${singleLine.slice(0, 61)}...` : singleLine;
  return {
    title: `Claude Code · ${latest.fromNick}`,
    subtitle: latest.isDirect ? "Local Whisper" : "MCP Sync",
    body: `${prefix}${snippet}`,
  };
}

function detectOscProtocol(
  env: NodeJS.ProcessEnv,
): "kitty" | "osc9" | "osc777" | null {
  // tmux 默认会拦截未知 OSC 序列，在 tmux 内优先走系统 osascript
  if (env.TMUX) return null;
  if (env.KITTY_WINDOW_ID || env.TERM === "xterm-kitty") {
    return "kitty";
  }
  const prog = (env.TERM_PROGRAM ?? "").toLowerCase();
  if (prog === "iterm.app" || prog === "pebrel" || prog === "nebula" || env.PEBREL_PANE_ID) {
    return "osc9";
  }
  if (prog === "ghostty" || prog === "wezterm") {
    return "osc777";
  }
  return null;
}

function defaultRunOsascript(payload: DesktopNotificationPayload): void {
  // 通过 argv 位置参数传递文本，杜绝任何 Shell 或 AppleScript 字符串拼接注入风险，且不播放提示音
  const script =
    "on run argv\ndisplay notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv)\nend run";
  execFile(
    "/usr/bin/osascript",
    ["-e", script, payload.title, payload.subtitle, payload.body],
    { timeout: 3500 },
    () => {
      // 忽略通知权限未开启或非 GUI 会话错误
    },
  );
}

/**
 * macOS 隐蔽桌面通知管理器：
 * - 默认启用 stealth 伪装文案（不露聊天原文）
 * - 开启老板键（stealthMode）期间强制静默拦截一切弹窗
 * - 内置 4s 合并节流器，防止群聊刷屏连环轰炸屏幕右上角
 */
export class MacDesktopNotifier {
  private mode: NotifyMode = "stealth";
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cooldownMs: number;
  private readonly isSuppressed: () => boolean;
  private readonly writeOsc: (seq: string) => void;
  private readonly runOsascript: (payload: DesktopNotificationPayload) => void;

  private lastSentAt = 0;
  private pendingQueue: IncomingNotifyEvent[] = [];
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(deps?: DesktopNotifierDeps) {
    this.platform = deps?.platform ?? process.platform;
    this.env = deps?.env ?? process.env;
    this.cooldownMs = deps?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.isSuppressed = deps?.isSuppressed ?? (() => false);
    this.writeOsc =
      deps?.writeOsc ??
      ((seq: string) => {
        if (process.stdout.isTTY) {
          process.stdout.write(seq);
        }
      });
    this.runOsascript = deps?.runOsascript ?? defaultRunOsascript;
  }

  get currentMode(): NotifyMode {
    return this.mode;
  }

  setMode(mode: NotifyMode): void {
    this.mode = mode;
    if (mode === "off") {
      this.cancelPending();
    }
  }

  /** 收到远端新消息或文件时调用；老板键隐身激活时绝对静默 */
  notifyIncoming(event: IncomingNotifyEvent, options?: { bossStealthActive?: boolean }): void {
    const suppressed = Boolean(options?.bossStealthActive) || this.isSuppressed();
    if (this.mode === "off" || suppressed) {
      if (suppressed) {
        this.cancelPending();
      }
      return;
    }

    const now = Date.now();
    const elapsed = now - this.lastSentAt;

    if (elapsed >= this.cooldownMs && this.pendingQueue.length === 0) {
      this.lastSentAt = now;
      this.dispatchEvents([event]);
      return;
    }

    this.pendingQueue.push(event);
    if (!this.flushTimer) {
      const waitMs = Math.max(200, this.cooldownMs - elapsed);
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        if (this.mode === "off" || this.isSuppressed() || this.pendingQueue.length === 0) {
          this.pendingQueue = [];
          return;
        }
        const batch = this.pendingQueue.splice(0);
        this.lastSentAt = Date.now();
        this.dispatchEvents(batch);
      }, waitMs);
      this.flushTimer.unref();
    }
  }

  /** 主动发送一条伪装测试横幅（/notify test） */
  sendTestBanner(): void {
    const sample: DesktopNotificationPayload = {
      title: "Claude Code",
      subtitle: "MCP Workspace Sync",
      body: "● Task(worker-node) completed · notification channel active",
    };
    this.deliverPayload(sample, true);
  }

  cancelPending(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingQueue = [];
  }

  dispose(): void {
    this.cancelPending();
  }

  private dispatchEvents(events: readonly IncomingNotifyEvent[]): void {
    if (this.mode === "off" || this.isSuppressed()) return;
    const payload = formatNotificationPayload(events, this.mode);
    if (!payload) return;
    this.deliverPayload(payload, false);
  }

  private deliverPayload(payload: DesktopNotificationPayload, forceSystemBanner: boolean): void {
    const oscProto = detectOscProtocol(this.env);

    if (!forceSystemBanner && oscProto) {
      const t = sanitizeOscField(`${payload.title} · ${payload.subtitle}`);
      const b = sanitizeOscField(payload.body);
      if (oscProto === "kitty") {
        this.writeOsc(`\x1b]99;i=1:d=0;${t}\x1b\\\x1b]99;i=1:p=body;${b}\x1b\\`);
      } else if (oscProto === "osc777") {
        this.writeOsc(`\x1b]777;notify;${t};${b}\x07`);
      } else {
        this.writeOsc(`\x1b]9;${t}: ${b}\x07`);
      }
      return;
    }

    if (this.platform === "darwin") {
      this.runOsascript(payload);
    }
  }
}
