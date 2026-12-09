import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  detectSupportedImageMimeTypeFromFile,
  resizeImage,
} from "@earendil-works/pi-coding-agent";
import {
  getCapabilities,
  getImageDimensions,
  setCapabilityOverrides,
  setImageTranscoder,
} from "@earendil-works/pi-tui";
import {
  type ChatImageAttachment,
  MAX_IMAGES_PER_MESSAGE,
  MAX_INLINE_IMAGE_BYTES,
  sanitizeFileName,
} from "../net/protocol.js";

const IMAGE_EXT_REGEX = /\.(png|jpe?g|gif|webp)$/i;
const activeTempFiles = new Set<string>();

/** 检测当前终端是否为 Pebrel（原 Nebula）GPUI 终端 */
export function isPebrelTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
  const prog = (env.TERM_PROGRAM ?? "").toLowerCase();
  return Boolean(
    prog === "pebrel" ||
      prog === "nebula" ||
      env.PEBREL_PANE_ID ||
      env.NEBULA_PANE_ID,
  );
}

/**
 * 激活终端内联高清图像渲染能力：
 * - Pebrel 原生支持 OSC 1337 (iTerm2) 内联图片、滚屏锚定与擦除防重影，显式注入 capability override
 * - Kitty 协议终端异步按需加载宿主 PNG 转码器以支持 JPEG/WebP
 */
export function configureTerminalImageCapabilities(
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (isPebrelTerminal(env) && !env.TMUX) {
    setCapabilityOverrides({
      images: "iterm2",
      trueColor: true,
      hyperlinks: true,
    });
    return;
  }

  const caps = getCapabilities();
  if (caps.images === "kitty") {
    import("@earendil-works/pi-coding-agent")
      .then((mod) => {
        const loader = (
          mod as unknown as {
            loadPngTranscoder?: () => Promise<
              ((b64: string, mime: string) => string | null) | undefined
            >;
          }
        ).loadPngTranscoder;
        return loader?.();
      })
      .then((transcoder) => {
        if (transcoder) {
          setImageTranscoder(transcoder);
        }
      })
      .catch(() => {
        // ignore optional transcoder failure
      });
  }
}

/** 将单张图片字节压缩/标准化为适合局域网内联实时传输的尺寸（<= 1.5MB） */
export async function encodeInlineImageBytes(
  rawBytes: Uint8Array,
  mimeType: string,
  fileName?: string,
): Promise<ChatImageAttachment> {
  const safeName = fileName ? sanitizeFileName(fileName) : undefined;

  try {
    const resized = await resizeImage(rawBytes, mimeType, {
      maxWidth: 1440,
      maxHeight: 1440,
      maxBytes: 1_100_000,
      jpegQuality: 85,
    });
    if (resized) {
      return {
        mimeType: resized.mimeType,
        dataB64: resized.data,
        widthPx: resized.width,
        heightPx: resized.height,
        fileName: safeName,
      };
    }
  } catch {
    // 若 worker 在特定环境下不可用，回退至原图体积检查
  }

  if (rawBytes.byteLength > MAX_INLINE_IMAGE_BYTES) {
    throw new Error(
      `Image exceeds inline limit (${Math.round(rawBytes.byteLength / 1024)}KB > ${Math.round(MAX_INLINE_IMAGE_BYTES / 1024)}KB); use /send for large raw files`,
    );
  }

  const dataB64 = Buffer.from(rawBytes).toString("base64");
  const dims = getImageDimensions(dataB64, mimeType);
  return {
    mimeType,
    dataB64,
    widthPx: dims?.widthPx,
    heightPx: dims?.heightPx,
    fileName: safeName,
  };
}

export async function loadLocalImageAttachment(
  filePath: string,
): Promise<ChatImageAttachment | null> {
  try {
    if (!existsSync(filePath)) return null;
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > 25 * 1024 * 1024) return null;
    const detectedMime = await detectSupportedImageMimeTypeFromFile(filePath);
    if (!detectedMime) return null;
    const bytes = readFileSync(filePath);
    return await encodeInlineImageBytes(bytes, detectedMime, basename(filePath));
  } catch {
    return null;
  }
}

function resolveCandidatePath(rawToken: string, cwd: string): string {
  const unescaped = rawToken.replace(/\\ /g, " ");
  if (unescaped.startsWith("~/")) {
    return join(homedir(), unescaped.slice(2));
  }
  return resolve(cwd, unescaped);
}

/**
 * 解析将要发往聊天室的文本与图片附件：
 * 1. 收集来自 `ctrl+v` 的 `ImageContent[]`
 * 2. 自动识别文本中由 Pebrel `Cmd+V` 插入的本地图片路径（如 `.../pebrel-paste-*.png` 或拖入的本地图片路径），
 *    将其编码为内联图片并从聊天正文中剥离临时路径字符串
 */
export async function prepareOutgoingChatPayload(params: {
  text: string;
  attachedImages?: readonly ImageContent[];
  cwd: string;
}): Promise<{ text: string; images: ChatImageAttachment[] }> {
  const images: ChatImageAttachment[] = [];

  if (params.attachedImages && params.attachedImages.length > 0) {
    for (const img of params.attachedImages) {
      if (images.length >= MAX_IMAGES_PER_MESSAGE) break;
      if (img.type === "image" && img.data && img.mimeType) {
        const rawBytes = Buffer.from(img.data, "base64");
        const encoded = await encodeInlineImageBytes(rawBytes, img.mimeType);
        images.push(encoded);
      }
    }
  }

  let workingText = params.text;
  // 匹配引号包裹路径、转义空格路径或普通路径中包含图片扩展名的片段
  const tokenRegex = /"([^"\r\n]+\.(?:png|jpe?g|gif|webp))"|'([^'\r\n]+\.(?:png|jpe?g|gif|webp))'|((?:~\/|\/|\.\.?\/)[^\s"'`]+(?:\\ [^\s"'`]+)*\.(?:png|jpe?g|gif|webp))|([^\s"'`]+\.(?:png|jpe?g|gif|webp))/gi;

  const matches = [...workingText.matchAll(tokenRegex)];
  if (matches.length > 0) {
    const removals: { start: number; end: number }[] = [];

    for (const m of matches) {
      if (images.length >= MAX_IMAGES_PER_MESSAGE) break;
      const rawToken = m[1] ?? m[2] ?? m[3] ?? m[4];
      if (!rawToken || !IMAGE_EXT_REGEX.test(rawToken)) continue;
      // 排除 http(s) URL
      if (/^https?:\/\//i.test(rawToken)) continue;

      const resolved = resolveCandidatePath(rawToken, params.cwd);
      const attachment = await loadLocalImageAttachment(resolved);
      if (attachment && m.index !== undefined) {
        images.push(attachment);
        removals.push({ start: m.index, end: m.index + m[0].length });
      }
    }

    if (removals.length > 0) {
      let rebuilt = "";
      let cursor = 0;
      for (const rem of removals) {
        rebuilt += workingText.slice(cursor, rem.start);
        cursor = rem.end;
      }
      rebuilt += workingText.slice(cursor);
      workingText = rebuilt.replace(/[ \t]{2,}/g, " ").trim();
    }
  }

  return { text: workingText, images };
}

function extFromMime(mimeType: string, fallbackName?: string): string {
  if (fallbackName) {
    const ext = extname(fallbackName);
    if (ext) return ext;
  }
  switch (mimeType) {
    case "image/jpeg":
      return ".jpg";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    default:
      return ".png";
  }
}

/**
 * 唤起 macOS QuickLook 浮窗（空格预览）放大查看高清大图，关闭预览窗或退出进程时自动物理擦除临时文件
 */
export function openEphemeralQuickLook(image: ChatImageAttachment): void {
  const ext = extFromMime(image.mimeType, image.fileName);
  const tmpPath = join(
    tmpdir(),
    `.pi-im-preview-${randomBytes(6).toString("hex")}${ext}`,
  );
  writeFileSync(tmpPath, Buffer.from(image.dataB64, "base64"), { mode: 0o600 });
  activeTempFiles.add(tmpPath);

  const cleanup = () => {
    if (!activeTempFiles.has(tmpPath)) return;
    activeTempFiles.delete(tmpPath);
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  };

  if (process.platform === "darwin") {
    const child = spawn("/usr/bin/qlmanage", ["-p", tmpPath], {
      stdio: "ignore",
      detached: false,
    });
    child.on("error", () => cleanup());
    child.on("exit", () => cleanup());
    child.unref();
    return;
  }

  const opener = process.platform === "win32" ? "explorer" : "xdg-open";
  const child = spawn(opener, [tmpPath], { stdio: "ignore", detached: false });
  child.on("error", () => cleanup());
  // xdg-open / explorer 可能立即返回，延迟 30s 自动擦除临时预览文件
  const timer = setTimeout(cleanup, 30_000);
  timer.unref();
  child.unref();
}

export function cleanupAllEphemeralPreviews(): void {
  for (const tmpPath of [...activeTempFiles]) {
    activeTempFiles.delete(tmpPath);
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}
