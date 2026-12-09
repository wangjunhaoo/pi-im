import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { formatSize, getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Image,
  Markdown,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { EphemeralImStore, FeedItem, StoredChatImage } from "../state/store.js";

const SPINNER_FRAMES = ["✻", "✶", "✳", "✢", "·"];
const IGNORED_COVER_ENTRIES = new Set([
  ".git",
  "node_modules",
  "dist",
  ".DS_Store",
  ".pi",
  "coverage",
]);

interface RenderedRow {
  line: string;
  /** 图片原子块 ID：若视口边界截断了同一原子块的部分行，自动折叠为单行安全提示，严防 OSC 1337 光标上移越界 */
  atomicImageId?: number;
  atomicImageTotalRows?: number;
  imageViewId?: number;
}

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
 * - 内联图片通过 pi-tui 原生 Image 组件渲染（在 Pebrel / iTerm2 / Ghostty / Kitty / Warp 中直接出高清原图）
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
  private readonly imageCache = new Map<string, Image>();
  private atomicSeq = 0;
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
    this.imageCache.clear();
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
      this.imageCache.clear();
      this.cachedWidth = width;
      this.cachedLines = [];
      return this.cachedLines;
    }

    let hasAnyImages = false;
    const allRows: RenderedRow[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item) continue;
      if (item.kind === "chat" && item.images && item.images.length > 0) {
        hasAnyImages = true;
      }
      if (allRows.length > 0 && item.kind !== "system") {
        allRows.push({ line: "" });
      }
      const rendered = this.renderFeedItem(item, width);
      allRows.push(...rendered);
    }

    if (typing.length > 0) {
      const frameChar = SPINNER_FRAMES[this.spinnerFrame] ?? "✻";
      const indicator =
        this.theme.fg("accent", ` ${frameChar} `) +
        this.theme.fg("muted", `Analyzing context (${typing.join(", ")})…`);
      allRows.push({ line: truncateToWidth(indicator, width) });
    }

    const termRows = this.tui.terminal?.rows ?? 32;
    const ratio = hasAnyImages ? 0.52 : 0.42;
    const maxCap = hasAnyImages ? 24 : 18;
    const minCap = hasAnyImages ? 12 : 6;
    const maxViewportLines = Math.max(minCap, Math.min(maxCap, Math.floor(termRows * ratio)));

    let finalLines: string[];
    if (allRows.length <= maxViewportLines) {
      finalLines = this.materializeSafeWindow(allRows, width);
    } else {
      const maxOffset = Math.max(0, allRows.length - (maxViewportLines - 1));
      const clampedOffset = Math.min(this.store.scrollLinesFromBottom, maxOffset);
      const windowSize = clampedOffset < maxOffset ? maxViewportLines - 1 : maxViewportLines;
      const endIndex = allRows.length - clampedOffset;
      const startIndex = Math.max(0, endIndex - windowSize);

      finalLines = [];
      if (startIndex > 0) {
        const foldedHint = this.theme.fg(
          "dim",
          `  ⋯ +${startIndex} earlier tool steps (ctrl+q/n to scroll)`,
        );
        finalLines.push(truncateToWidth(foldedHint, width));
      }
      finalLines.push(...this.materializeSafeWindow(allRows.slice(startIndex, endIndex), width));
    }

    this.cachedWidth = width;
    this.cachedLines = finalLines;
    return finalLines;
  }

  /**
   * 将窗口内的行具象化为终端输出字符串：
   * 若某张多行内联图像在视口边缘被截断（行数少于其完整高度），将其折叠为单行文字占位，防止 OSC 1337 光标回退越界。
   */
  private materializeSafeWindow(windowRows: readonly RenderedRow[], width: number): string[] {
    const counts = new Map<number, number>();
    for (const r of windowRows) {
      if (r.atomicImageId !== undefined) {
        counts.set(r.atomicImageId, (counts.get(r.atomicImageId) ?? 0) + 1);
      }
    }

    const out: string[] = [];
    const emittedClippedIds = new Set<number>();

    for (const r of windowRows) {
      if (r.atomicImageId === undefined) {
        out.push(r.line);
        continue;
      }
      const presentCount = counts.get(r.atomicImageId) ?? 0;
      const expectedCount = r.atomicImageTotalRows ?? presentCount;
      if (presentCount === expectedCount) {
        out.push(r.line);
      } else if (!emittedClippedIds.has(r.atomicImageId)) {
        emittedClippedIds.add(r.atomicImageId);
        const tag = r.imageViewId ? `#${r.imageViewId}` : "preview";
        out.push(
          truncateToWidth(
            `${this.theme.fg("dim", "   ⎿  ")}${this.theme.fg("muted", `[Image ${tag} clipped at viewport edge · ctrl+q/n or /view ${r.imageViewId ?? ""}]`)}`,
            width,
          ),
        );
      }
    }
    return out;
  }

  private renderFeedItem(item: FeedItem, width: number): RenderedRow[] {
    switch (item.kind) {
      case "system": {
        const tone =
          item.level === "error" ? "error" : item.level === "warn" ? "warning" : "muted";
        const prefix = this.theme.fg("dim", "  ⎿  ");
        const body = this.theme.fg(tone, item.text);
        return [{ line: truncateToWidth(`${prefix}${body}`, width) }];
      }

      case "chat": {
        if (item.isSelf) {
          return this.renderSelfPrompt(
            item.id,
            item.text,
            item.images,
            item.toNick,
            item.readBy,
            item.timestamp,
            width,
          );
        }
        return this.renderPeerToolStep(
          item.id,
          item.fromNick,
          item.text,
          item.images,
          item.toNick,
          item.timestamp,
          width,
        );
      }

      case "file": {
        return this.renderFileStep(item, width);
      }
    }
  }

  private renderSelfPrompt(
    msgId: string,
    text: string,
    images: readonly StoredChatImage[] | undefined,
    toNick: string | undefined,
    readBy: readonly string[],
    timestamp: number,
    width: number,
  ): RenderedRow[] {
    const innerWidth = Math.max(12, width - 4);
    const dmTag = toNick ? `[local -> ${toNick}] ` : "";
    const timeStr = formatHhMm(timestamp);
    const receiptBadge = this.formatReadReceiptBadge(toNick, readBy);
    const displayPrompt =
      text ||
      (images && images.length > 0
        ? `[Image ${images.map((im) => `#${im.viewId}`).join(", ")}]`
        : "");
    const rawLines = displayPrompt.split("\n");
    const out: RenderedRow[] = [];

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
          const rightMeta = receiptBadge
            ? `${receiptBadge} ${this.theme.fg("dim", `${timeStr} `)}`
            : this.theme.fg("dim", ` ${timeStr} `);
          const gap = width - visibleWidth(lineStr) - visibleWidth(rightMeta);
          if (gap >= 1) {
            lineStr += " ".repeat(gap) + rightMeta;
          }
        }
        const padRight = Math.max(0, width - visibleWidth(lineStr));
        out.push({
          line: truncateToWidth(
            this.theme.bg("userMessageBg", lineStr + " ".repeat(padRight)),
            width,
          ),
        });
      }
    }

    if (images && images.length > 0) {
      out.push(...this.renderInlineImages(msgId, images, width));
    }
    return out;
  }

  /**
   * 伪装风格已读/未读回执徽标：
   * - 私聊：未读 `○`，已读 `✓`
   * - 群聊：无人已读 `○ 0/N`，部分已读 `✓ R/N`，全员已读 `✓✓ N/N`
   */
  private formatReadReceiptBadge(
    toNick: string | undefined,
    readBy: readonly string[],
  ): string {
    if (toNick) {
      return readBy.length > 0
        ? this.theme.fg("success", "✓")
        : this.theme.fg("dim", "○");
    }

    const otherPeersCount = this.store.peers.filter(
      (p) => p.id !== this.store.selfId,
    ).length;
    const totalTargets = Math.max(otherPeersCount, readBy.length);
    if (totalTargets === 0) {
      return "";
    }
    if (readBy.length === 0) {
      return this.theme.fg("dim", `○ 0/${totalTargets}`);
    }
    if (readBy.length < totalTargets) {
      return this.theme.fg("accent", `✓ ${readBy.length}/${totalTargets}`);
    }
    return this.theme.fg("success", `✓✓ ${readBy.length}/${totalTargets}`);
  }

  private renderPeerToolStep(
    msgId: string,
    fromNick: string,
    text: string,
    images: readonly StoredChatImage[] | undefined,
    toNick: string | undefined,
    timestamp: number,
    width: number,
  ): RenderedRow[] {
    const hasImg = Boolean(images && images.length > 0);
    const toolName = toNick ? "Read" : hasImg && !text ? "Inspect" : "Task";
    const argLabel = toNick ? `${fromNick} · local` : fromNick;
    const header =
      " " +
      this.theme.fg("accent", "● ") +
      this.theme.fg("toolTitle", this.theme.bold(toolName)) +
      this.theme.fg("muted", `(${argLabel})`) +
      this.theme.fg("dim", ` · ${formatHhMm(timestamp)}`);

    const out: RenderedRow[] = [{ line: truncateToWidth(header, width) }];

    if (text) {
      const bodyWidth = Math.max(12, width - 6);
      const md = new Markdown(text, 0, 0, getMarkdownTheme(), {
        color: (s) => this.theme.fg("toolOutput", s),
      });
      const mdLines = [...md.render(bodyWidth)];

      while (mdLines.length > 0 && visibleWidth(mdLines[0] ?? "") === 0) {
        mdLines.shift();
      }
      while (mdLines.length > 0 && visibleWidth(mdLines[mdLines.length - 1] ?? "") === 0) {
        mdLines.pop();
      }
      if (mdLines.length === 0) {
        mdLines.push("");
      }

      const firstLead = this.theme.fg("dim", "   ⎿  ");
      const contLead = "      ";

      for (let i = 0; i < mdLines.length; i++) {
        const lead = i === 0 ? firstLead : contLead;
        out.push({ line: truncateToWidth(`${lead}${mdLines[i] ?? ""}`, width) });
      }
    }

    if (images && images.length > 0) {
      out.push(...this.renderInlineImages(msgId, images, width));
    }
    return out;
  }

  private renderInlineImages(
    msgId: string,
    images: readonly StoredChatImage[],
    width: number,
  ): RenderedRow[] {
    const rows: RenderedRow[] = [];

    for (const img of images) {
      const dimsLabel =
        img.widthPx && img.heightPx ? ` (${img.widthPx}×${img.heightPx})` : "";
      const metaLine =
        this.theme.fg("dim", "   ⎿  ") +
        this.theme.fg("muted", `Image #${img.viewId}${dimsLabel}`) +
        this.theme.fg("dim", ` · /view ${img.viewId} to zoom`);
      rows.push({ line: truncateToWidth(metaLine, width) });

      const cacheKey = `${msgId}:${img.viewId}`;
      let comp = this.imageCache.get(cacheKey);
      if (!comp) {
        comp = new Image(
          img.dataB64,
          img.mimeType,
          { fallbackColor: (s) => this.theme.fg("muted", `      ${s}`) },
          {
            maxWidthCells: Math.min(46, Math.max(16, width - 8)),
            maxHeightCells: 9,
            filename: img.fileName ?? `image-${img.viewId}.png`,
          },
          img.widthPx && img.heightPx
            ? { widthPx: img.widthPx, heightPx: img.heightPx }
            : undefined,
        );
        this.imageCache.set(cacheKey, comp);
        if (this.imageCache.size > 64) {
          const oldest = this.imageCache.keys().next().value;
          if (oldest !== undefined) this.imageCache.delete(oldest);
        }
      }

      const renderedImgLines = comp.render(Math.max(16, width - 4));
      const atomicId = ++this.atomicSeq;
      const total = renderedImgLines.length;
      for (const imgLine of renderedImgLines) {
        rows.push({
          line: imgLine,
          atomicImageId: atomicId,
          atomicImageTotalRows: total,
          imageViewId: img.viewId,
        });
      }
    }

    return rows;
  }

  private renderFileStep(
    item: Extract<FeedItem, { kind: "file" }>,
    width: number,
  ): RenderedRow[] {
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

    return [
      { line: truncateToWidth(header, width) },
      { line: truncateToWidth(`${lead}${detail}`, width) },
    ];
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
