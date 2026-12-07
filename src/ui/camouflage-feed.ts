import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatSize, getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Markdown,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { EphemeralImStore, FeedItem } from "../state/store.js";

const SPINNER_FRAMES = ["✻", "✶", "✳", "✢", "·"];
const IGNORED_COVER_ENTRIES = new Set([
  ".git",
  "node_modules",
  "dist",
  ".DS_Store",
  ".pi",
  "coverage",
]);

export interface CamouflageFeedOptions {
  store: EphemeralImStore;
  tui: TUI;
  theme: Theme;
  cwd: string;
  /** 判断当前 pi 会话中是否已经有真实的 AI 编码消息 */
  hasRealAgentMessages: () => boolean;
}

/**
 * 1:1 Claude Code 工具执行流风格伪装视口组件：
 * - 自己的消息渲染为 `❯ ...` Prompt 样式
 * - 他人消息渲染为 `● Task(nick)` + `  ⎿  Markdown/语法高亮` 工具结果块
 * - 私聊消息渲染为 `● Read(nick · local)`
 * - 文件分享渲染为 `● Write(nick -> filename · size)`
 * - 自适应终端高度有界视口，支持 ctrl+q / ctrl+n 无缝翻阅内存历史
 */
export class CamouflageFeedComponent implements Component {
  private readonly store: EphemeralImStore;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly cwd: string;
  private readonly hasRealAgentMessages: () => boolean;

  private spinnerFrame = 0;
  private spinnerTimer: NodeJS.Timeout | null = null;
  private coverCache: { file: string; lines: number }[] | null = null;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  constructor(options: CamouflageFeedOptions) {
    this.store = options.store;
    this.tui = options.tui;
    this.theme = options.theme;
    this.cwd = options.cwd;
    this.hasRealAgentMessages = options.hasRealAgentMessages;
    this.syncSpinnerTimer();
  }

  syncSpinnerTimer(): void {
    const shouldSpin = !this.store.stealthMode && this.store.typingNicks.length > 0;
    if (shouldSpin && !this.spinnerTimer) {
      this.spinnerTimer = setInterval(() => {
        this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length;
        this.invalidate();
        this.tui.requestRender();
      }, 160);
      this.spinnerTimer.unref();
    } else if (!shouldSpin && this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  dispose(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
  }

  render(width: number): string[] {
    if (width <= 8) return [];
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }

    this.syncSpinnerTimer();

    if (this.store.stealthMode) {
      if (this.hasRealAgentMessages()) {
        this.cachedWidth = width;
        this.cachedLines = [];
        return this.cachedLines;
      }
      const cover = this.renderWorkspaceCover(width);
      this.cachedWidth = width;
      this.cachedLines = cover;
      return cover;
    }

    const items = this.store.items;
    const typing = this.store.typingNicks;
    if (items.length === 0 && typing.length === 0) {
      this.cachedWidth = width;
      this.cachedLines = [];
      return this.cachedLines;
    }

    const allLines: string[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item) continue;
      if (allLines.length > 0 && item.kind !== "system") {
        allLines.push("");
      }
      const rendered = this.renderFeedItem(item, width);
      for (const line of rendered) {
        allLines.push(truncateToWidth(line, width));
      }
    }

    if (typing.length > 0) {
      const frameChar = SPINNER_FRAMES[this.spinnerFrame] ?? "✻";
      const indicator =
        this.theme.fg("accent", ` ${frameChar} `) +
        this.theme.fg("muted", `Analyzing context (${typing.join(", ")})…`);
      allLines.push(truncateToWidth(indicator, width));
    }

    const termRows = this.tui.terminal?.rows ?? 32;
    const maxViewportLines = Math.max(6, Math.min(18, Math.floor(termRows * 0.42)));

    let finalLines: string[];
    if (allLines.length <= maxViewportLines) {
      finalLines = allLines;
    } else {
      const maxOffset = Math.max(0, allLines.length - (maxViewportLines - 1));
      const clampedOffset = Math.min(this.store.scrollLinesFromBottom, maxOffset);
      const windowSize = clampedOffset < maxOffset ? maxViewportLines - 1 : maxViewportLines;
      const endIndex = allLines.length - clampedOffset;
      const startIndex = Math.max(0, endIndex - windowSize);

      finalLines = [];
      if (startIndex > 0) {
        const foldedHint = this.theme.fg(
          "dim",
          `  ⋯ +${startIndex} earlier tool steps (ctrl+q/n to scroll)`,
        );
        finalLines.push(truncateToWidth(foldedHint, width));
      }
      finalLines.push(...allLines.slice(startIndex, endIndex));
    }

    this.cachedWidth = width;
    this.cachedLines = finalLines;
    return finalLines;
  }

  private renderFeedItem(item: FeedItem, width: number): string[] {
    switch (item.kind) {
      case "system": {
        const tone =
          item.level === "error" ? "error" : item.level === "warn" ? "warning" : "muted";
        const prefix = this.theme.fg("dim", "  ⎿  ");
        const body = this.theme.fg(tone, item.text);
        return [truncateToWidth(`${prefix}${body}`, width)];
      }

      case "chat": {
        if (item.isSelf) {
          return this.renderSelfPrompt(item.text, item.toNick, item.timestamp, width);
        }
        return this.renderPeerToolStep(item.fromNick, item.text, item.toNick, item.timestamp, width);
      }

      case "file": {
        return this.renderFileStep(item, width);
      }
    }
  }

  private renderSelfPrompt(
    text: string,
    toNick: string | undefined,
    timestamp: number,
    width: number,
  ): string[] {
    const innerWidth = Math.max(12, width - 4);
    const dmTag = toNick ? `[local -> ${toNick}] ` : "";
    const timeStr = formatHhMm(timestamp);
    const rawLines = text.split("\n");
    const wrapped: string[] = [];

    for (let i = 0; i < rawLines.length; i++) {
      const raw = rawLines[i] ?? "";
      const prefixPlain = i === 0 ? `❯ ${dmTag}` : "  ";
      const contentAvail = Math.max(8, innerWidth - visibleWidth(prefixPlain));
      const segments = wrapTextWithAnsi(raw, contentAvail);
      if (segments.length === 0) {
        segments.push("");
      }
      for (let j = 0; j < segments.length; j++) {
        const seg = segments[j] ?? "";
        const lead =
          i === 0 && j === 0
            ? this.theme.fg("accent", "❯ ") + (dmTag ? this.theme.fg("dim", dmTag) : "")
            : "  ";
        let lineStr = ` ${lead}${this.theme.fg("userMessageText", seg)}`;
        if (i === 0 && j === 0) {
          const timeRendered = this.theme.fg("dim", ` ${timeStr} `);
          const gap = width - visibleWidth(lineStr) - visibleWidth(timeRendered);
          if (gap >= 1) {
            lineStr += " ".repeat(gap) + timeRendered;
          }
        }
        const padRight = Math.max(0, width - visibleWidth(lineStr));
        wrapped.push(this.theme.bg("userMessageBg", lineStr + " ".repeat(padRight)));
      }
    }
    return wrapped;
  }

  private renderPeerToolStep(
    fromNick: string,
    text: string,
    toNick: string | undefined,
    timestamp: number,
    width: number,
  ): string[] {
    const toolName = toNick ? "Read" : "Task";
    const argLabel = toNick ? `${fromNick} · local` : fromNick;
    const header =
      " " +
      this.theme.fg("accent", "● ") +
      this.theme.fg("toolTitle", this.theme.bold(toolName)) +
      this.theme.fg("muted", `(${argLabel})`) +
      this.theme.fg("dim", ` · ${formatHhMm(timestamp)}`);

    const bodyWidth = Math.max(12, width - 6);
    const md = new Markdown(text, 0, 0, getMarkdownTheme(), {
      color: (s) => this.theme.fg("toolOutput", s),
    });
    const mdLines = [...md.render(bodyWidth)];

    // 去除 Markdown 首尾多余空行保持紧凑工具流观感
    while (mdLines.length > 0 && visibleWidth(mdLines[0] ?? "") === 0) {
      mdLines.shift();
    }
    while (mdLines.length > 0 && visibleWidth(mdLines[mdLines.length - 1] ?? "") === 0) {
      mdLines.pop();
    }
    if (mdLines.length === 0) {
      mdLines.push("");
    }

    const out: string[] = [truncateToWidth(header, width)];
    const firstLead = this.theme.fg("dim", "   ⎿  ");
    const contLead = "      ";

    for (let i = 0; i < mdLines.length; i++) {
      const lead = i === 0 ? firstLead : contLead;
      out.push(truncateToWidth(`${lead}${mdLines[i] ?? ""}`, width));
    }
    return out;
  }

  private renderFileStep(
    item: Extract<FeedItem, { kind: "file" }>,
    width: number,
  ): string[] {
    const { offer } = item;
    const scope = offer.toNick ? ` -> ${offer.toNick}` : "";
    const header =
      " " +
      this.theme.fg("accent", "● ") +
      this.theme.fg("toolTitle", this.theme.bold("Write")) +
      this.theme.fg("muted", `(${offer.fromNick}${scope} · ${offer.fileName})`) +
      this.theme.fg("dim", ` · ${formatSize(offer.fileSize)}`);

    const lead = this.theme.fg("dim", "   ⎿  ");
    let detail: string;

    if (item.isSelf && item.status === "pending") {
      detail = this.theme.fg(
        "muted",
        `Shared artifact #${offer.transferId} (awaiting peer /accept ${offer.transferId})`,
      );
    } else if (item.status === "pending") {
      detail = this.theme.fg(
        "warning",
        `Staged artifact #${offer.transferId} · run /accept ${offer.transferId} to save`,
      );
    } else if (item.status === "downloading") {
      detail = this.theme.fg(
        "accent",
        `Syncing artifact #${offer.transferId} (${item.progressText ?? "streaming..."})`,
      );
    } else if (item.status === "saved") {
      detail = this.theme.fg("success", `✓ Saved artifact to "${item.savedPath ?? offer.fileName}"`);
    } else {
      detail = this.theme.fg("error", `✗ Transfer failed: ${item.progressText ?? "aborted"}`);
    }

    return [truncateToWidth(header, width), truncateToWidth(`${lead}${detail}`, width)];
  }

  /** 空会话按下老板键时，基于当前工作目录真实文件生成静态只读诊断摘要撑场 */
  private renderWorkspaceCover(width: number): string[] {
    if (!this.coverCache) {
      this.coverCache = scanRealWorkspaceFiles(this.cwd, 3);
    }
    if (this.coverCache.length === 0) {
      return [
        truncateToWidth(
          ` ${this.theme.fg("accent", "● ")}${this.theme.fg("toolTitle", this.theme.bold("Inspect"))}${this.theme.fg("muted", "(workspace)")}`,
          width,
        ),
        truncateToWidth(
          `${this.theme.fg("dim", "   ⎿  ")}${this.theme.fg("muted", "Workspace indexed · 0 diagnostics")}`,
          width,
        ),
      ];
    }

    const lines: string[] = [];
    for (const entry of this.coverCache) {
      if (lines.length > 0) lines.push("");
      lines.push(
        truncateToWidth(
          ` ${this.theme.fg("accent", "● ")}${this.theme.fg("toolTitle", this.theme.bold("Read"))}${this.theme.fg("muted", `(${entry.file})`)}`,
          width,
        ),
      );
      lines.push(
        truncateToWidth(
          `${this.theme.fg("dim", "   ⎿  ")}${this.theme.fg("muted", `Read ${entry.lines} lines · 0 diagnostics`)}`,
          width,
        ),
      );
    }
    return lines;
  }
}

function formatHhMm(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function scanRealWorkspaceFiles(cwd: string, limit: number): { file: string; lines: number }[] {
  const found: { file: string; lines: number }[] = [];
  try {
    const entries = readdirSync(cwd);
    for (const name of entries) {
      if (found.length >= limit) break;
      if (IGNORED_COVER_ENTRIES.has(name) || name.startsWith(".")) continue;
      const full = join(cwd, name);
      try {
        const st = statSync(full);
        if (st.isFile() && st.size <= 256 * 1024) {
          const content = readFileSync(full, "utf8");
          const lineCount = Math.max(1, content.split("\n").length);
          found.push({ file: name, lines: lineCount });
        }
      } catch {
        // ignore unreadable file
      }
    }
  } catch {
    // ignore unreadable directory
  }
  return found;
}
