import type { InputRoutingMode } from "./state/store.js";

export type RouteDecision =
  | { kind: "pass_to_agent" }
  | { kind: "send_chat"; text: string; toNick?: string }
  | { kind: "blocked_offline"; reason: string }
  | { kind: "noop_empty" };

export interface RouteContext {
  inputMode: InputRoutingMode;
  connected: boolean;
  onlinePeerNicks: readonly string[];
  hasAttachedImages?: boolean;
}

/**
 * 核心输入分流与断线防泄密门禁（SSOT）：
 * 1. 斜杠命令由 pi 先行处理；若漏入（未知斜杠），在 IM 模式下同样拦截防误发给 LLM。
 * 2. AI 模式下：
 *    - `;消息` 或 `;@nick 消息` 强制走 IM（未连接时拦截报错，绝不漏往云端 LLM）
 *    - `@nick 消息` 若命中当前在线成员昵称则走私聊；若未命中（如 `@src/index.ts`）则放行给 pi 原生文件引用
 * 3. IM 模式下：
 *    - 一切输入均归属 IM（支持 `@nick 消息` 私聊与普通群聊），掉线状态下 100% 物理拦截不漏给 LLM
 */
export function decideInputRoute(rawText: string, ctx: RouteContext): RouteDecision {
  const trimmed = rawText.trim();
  const hasImg = Boolean(ctx.hasAttachedImages);

  if (!trimmed) {
    if (ctx.inputMode === "im") {
      if (!hasImg) return { kind: "noop_empty" };
      if (!ctx.connected) {
        return {
          kind: "blocked_offline",
          reason: "IM mode is active while offline — image blocked (press ctrl+r for AI mode)",
        };
      }
      return { kind: "send_chat", text: "" };
    }
    return { kind: "pass_to_agent" };
  }

  // 1. 显式分号前缀 `;...`（在任何模式下都代表 IM 消息）
  if (rawText.startsWith(";")) {
    const body = rawText.slice(1);
    if (!body.trim() && !hasImg) {
      return { kind: "noop_empty" };
    }
    if (!ctx.connected) {
      return {
        kind: "blocked_offline",
        reason: "MCP transport disconnected — chat message blocked from reaching LLM",
      };
    }
    const dm = parseLeadingMention(body.trimStart(), hasImg);
    if (dm) {
      return { kind: "send_chat", toNick: dm.toNick, text: dm.text };
    }
    return { kind: "send_chat", text: body.trimStart() };
  }

  // 2. IM 聊天模式：全量劫持，严禁任何文本或粘贴图片漏往云端大模型
  if (ctx.inputMode === "im") {
    if (!ctx.connected) {
      return {
        kind: "blocked_offline",
        reason: "IM mode is active while offline — message blocked (press ctrl+r for AI mode)",
      };
    }
    const dm = parseLeadingMention(trimmed, hasImg);
    if (dm) {
      return { kind: "send_chat", toNick: dm.toNick, text: dm.text };
    }
    return { kind: "send_chat", text: rawText.trimEnd() };
  }

  // 3. AI 干活模式下的 `@nick 消息` 快捷私聊（仅当 token 精确命中在线成员昵称时拦截，避免误拦 `@src/file.ts`）
  if (ctx.connected && trimmed.startsWith("@")) {
    const dm = parseLeadingMention(trimmed, hasImg);
    if (dm) {
      const targetLower = dm.toNick.toLowerCase();
      const matched = ctx.onlinePeerNicks.find((n) => n.toLowerCase() === targetLower);
      if (matched) {
        return { kind: "send_chat", toNick: matched, text: dm.text };
      }
    }
  }

  return { kind: "pass_to_agent" };
}

function parseLeadingMention(
  text: string,
  allowEmptyBody = false,
): { toNick: string; text: string } | null {
  const match = text.match(/^@([^\s@;/\\]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const toNick = match[1]?.trim();
  const body = (match[2] ?? "").trimEnd();
  if (!toNick) return null;
  if (!body && !allowEmptyBody) return null;
  return { toNick, text: body };
}

export interface ParsedHostArgs {
  roomName: string;
  pin?: string;
  port?: number;
}

export function parseHostCommandArgs(rawArgs: string): ParsedHostArgs {
  const tokens = tokenizeArgs(rawArgs);
  let roomName = "workspace-sync";
  let pin: string | undefined;
  let port: number | undefined;
  const positional: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if ((tok === "--pin" || tok === "-p") && tokens[i + 1]) {
      pin = tokens[++i];
    } else if (tok === "--port" && tokens[i + 1]) {
      const parsed = Number(tokens[++i]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        port = parsed;
      }
    } else if (!tok.startsWith("-")) {
      positional.push(tok);
    }
  }

  if (positional[0]) {
    roomName = positional[0];
  }
  return { roomName, pin, port };
}

export interface ParsedJoinArgs {
  endpoint?: { host: string; port: number };
  roomFilter?: string;
  pin?: string;
}

export function parseJoinCommandArgs(rawArgs: string): ParsedJoinArgs {
  const tokens = tokenizeArgs(rawArgs);
  let pin: string | undefined;
  let target: string | undefined;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if ((tok === "--pin" || tok === "-p") && tokens[i + 1]) {
      pin = tokens[++i];
    } else if (!tok.startsWith("-") && !target) {
      target = tok;
    }
  }

  if (!target) {
    return { pin };
  }

  // 支持 `:42991` / `192.168.1.5:42991` / `localhost:42991`
  const hostPortMatch = target.match(/^([^:]*):(\d{2,5})$/);
  if (hostPortMatch) {
    const host = hostPortMatch[1]?.trim() || "127.0.0.1";
    const port = Number(hostPortMatch[2]);
    if (port > 0 && port <= 65535) {
      return { endpoint: { host, port }, pin };
    }
  }

  return { roomFilter: target, pin };
}

export interface ParsedSendFileArgs {
  filePath: string;
  toNick?: string;
}

export function parseSendFileArgs(rawArgs: string): ParsedSendFileArgs | null {
  const tokens = tokenizeArgs(rawArgs);
  if (tokens.length === 0) return null;

  let toNick: string | undefined;
  const fileTokens: string[] = [];

  for (const tok of tokens) {
    if (tok.startsWith("@") && tok.length > 1 && !toNick) {
      toNick = tok.slice(1);
    } else {
      fileTokens.push(tok);
    }
  }

  const filePath = fileTokens.join(" ").trim();
  if (!filePath) return null;
  return { filePath, toNick };
}

function tokenizeArgs(raw: string): string[] {
  const result: string[] = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    result.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return result;
}
