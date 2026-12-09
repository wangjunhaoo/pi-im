import { networkInterfaces, userInfo } from "node:os";
import { resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { RoomClient } from "./net/client.js";
import { scanLanRooms } from "./net/discovery.js";
import {
  type ChatImageAttachment,
  type DiscoveredRoom,
  type FileOfferPayload,
  sanitizeNickname,
} from "./net/protocol.js";
import { RoomServer } from "./net/server.js";
import { EphemeralImStore } from "./state/store.js";
import {
  loadLocalImageAttachment,
  openEphemeralQuickLook,
  prepareOutgoingChatPayload,
} from "./ui/image-utils.js";
import { MacDesktopNotifier, type NotifyMode } from "./ui/notifier.js";

function resolveDefaultNickname(): string {
  try {
    return sanitizeNickname(userInfo().username);
  } catch {
    return "worker";
  }
}

export function getPrimaryLanIp(): string {
  const nets = networkInterfaces();
  for (const list of Object.values(nets)) {
    if (!list) continue;
    for (const iface of list) {
      if (iface.family === "IPv4" && !iface.internal) {
        return iface.address;
      }
    }
  }
  return "127.0.0.1";
}

/**
 * 房间与聊天生命周期总控器：
 * 封装对称的 Host（内置 RoomServer + 本地自连 RoomClient）与 Join 流程。
 */
export class ImController {
  readonly store = new EphemeralImStore();
  readonly notifier = new MacDesktopNotifier({
    isSuppressed: () => this.store.stealthMode,
  });

  private server: RoomServer | null = null;
  private client: RoomClient | null = null;
  private preferredNick: string = resolveDefaultNickname();
  private lastTypingSentAt = 0;

  get nickname(): string {
    return this.client?.nickname || this.preferredNick;
  }

  async hostRoom(options: {
    roomName: string;
    pin?: string;
    port?: number;
    discoveryPort?: number;
  }): Promise<{ port: number; lanIp: string; roomName: string }> {
    await this.leaveRoom(true);

    const srv = new RoomServer({
      roomName: options.roomName,
      port: options.port ?? 0,
      pin: options.pin,
      enableDiscovery: true,
      discoveryPort: options.discoveryPort,
    });

    const port = await srv.start();
    this.server = srv;
    const lanIp = getPrimaryLanIp();

    try {
      await this.connectClientInternal({
        host: "127.0.0.1",
        port,
        pin: options.pin,
        isHosting: true,
        displayEndpoint: `${lanIp}:${port}`,
      });
    } catch (err) {
      await srv.stop();
      this.server = null;
      throw err;
    }

    this.store.addSystemNotice(
      `Hosting "${srv.roomName}" on ${lanIp}:${port}${srv.requiresPin ? " [PIN protected]" : " [open LAN]"}`,
      "info",
    );

    return { port, lanIp, roomName: srv.roomName };
  }

  async joinRoom(options: {
    host: string;
    port: number;
    pin?: string;
  }): Promise<void> {
    await this.leaveRoom(true);
    await this.connectClientInternal({
      host: options.host,
      port: options.port,
      pin: options.pin,
      isHosting: false,
      displayEndpoint: `${options.host}:${options.port}`,
    });
  }

  async discoverRooms(timeoutMs?: number): Promise<DiscoveredRoom[]> {
    return scanLanRooms({ timeoutMs });
  }

  async leaveRoom(silent = false): Promise<void> {
    this.notifier.cancelPending();
    if (this.client) {
      this.client.disconnect();
      this.client = null;
    }
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await srv.stop();
    }
    if (silent) {
      this.store.setDisconnected();
    } else {
      this.store.wipeAllMemory();
    }
  }

  sendChat(text: string, toNick?: string, images?: ChatImageAttachment[]): void {
    if (!this.client || !this.client.connected) {
      throw new Error("Not connected to any MCP room");
    }
    this.lastTypingSentAt = 0;
    this.client.sendChat(text, toNick, images);
  }

  /** 解析文本中的 Pebrel Cmd+V 图片路径及 Ctrl+V 剪贴板图片并发送内联图文消息 */
  async sendRichChat(params: {
    text: string;
    toNick?: string;
    attachedImages?: readonly ImageContent[];
    cwd: string;
  }): Promise<void> {
    if (!this.client || !this.client.connected) {
      throw new Error("Not connected to any MCP room");
    }
    const prepared = await prepareOutgoingChatPayload({
      text: params.text,
      attachedImages: params.attachedImages,
      cwd: params.cwd,
    });
    if (!prepared.text && prepared.images.length === 0) {
      return;
    }
    this.sendChat(
      prepared.text,
      params.toNick,
      prepared.images.length > 0 ? prepared.images : undefined,
    );
  }

  async sendInlineImageFile(cwd: string, rawPath: string, toNick?: string): Promise<void> {
    if (!this.client || !this.client.connected) {
      throw new Error("Not connected to any MCP room");
    }
    const cleanPath = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
    const fullPath = resolve(cwd, cleanPath);
    const attachment = await loadLocalImageAttachment(fullPath);
    if (!attachment) {
      throw new Error(`Unsupported or unreadable image file: ${fullPath}`);
    }
    this.sendChat("", toNick, [attachment]);
  }

  previewImageInQuickLook(viewId?: number): number {
    const img = this.store.getImageByViewId(viewId);
    if (!img) {
      throw new Error(
        viewId !== undefined
          ? `Image #${viewId} not found in memory`
          : "No inline images in current session memory",
      );
    }
    openEphemeralQuickLook(img);
    return img.viewId;
  }

  changeNickname(newNick: string): string {
    const clean = sanitizeNickname(newNick);
    this.preferredNick = clean;
    if (this.client?.connected) {
      this.client.changeNickname(clean);
    }
    return clean;
  }

  async shareFile(cwd: string, rawPath: string, toNick?: string): Promise<FileOfferPayload> {
    if (!this.client || !this.client.connected) {
      throw new Error("Not connected to any MCP room");
    }
    const cleanPath = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
    const fullPath = resolve(cwd, cleanPath);
    return this.client.offerFile(fullPath, toNick);
  }

  acceptFile(cwd: string, transferId?: string): FileOfferPayload {
    if (!this.client || !this.client.connected) {
      throw new Error("Not connected to any MCP room");
    }
    const resolvedId = transferId?.trim() || this.store.getLatestPendingTransferId();
    if (!resolvedId) {
      throw new Error("No pending incoming artifacts to accept");
    }
    const offer = this.client.acceptFile(resolvedId, resolve(cwd, "downloads"));
    this.store.updateFileStatus(resolvedId, {
      status: "downloading",
      progressText: `0/${offer.totalChunks}`,
    });
    return offer;
  }

  /** 撤回本人最近发出的 count 条消息或文件（全员内存无痕抹除） */
  recallRecent(count = 1): number {
    if (!this.client || !this.client.connected) {
      throw new Error("Not connected to any MCP room");
    }
    const targets = this.store.collectRecentSelfItems(count);
    if (targets.length === 0) {
      return 0;
    }
    this.client.recallItems(targets);
    return targets.length;
  }

  setNotifyMode(mode: NotifyMode): void {
    this.notifier.setMode(mode);
  }

  toggleStealthMode(): boolean {
    const enabled = this.store.toggleStealthMode();
    if (enabled) {
      this.notifier.cancelPending();
    } else {
      // 关闭老板键恢复显示时，自动补发隐身期间积压消息的已读回执
      this.flushPendingReadAcks();
    }
    return enabled;
  }

  flushPendingReadAcks(): void {
    if (!this.client || !this.client.connected) return;
    const ackIds = this.store.drainVisiblePendingReadAcks();
    if (ackIds.length > 0) {
      this.client.sendReadAck(ackIds);
    }
  }

  /** 清空本地聊天视口内容（保持当前房间连接不断线） */
  clearLocalFeed(): void {
    this.notifier.cancelPending();
    this.store.clearFeedItems();
  }

  /** 房主清空全房间所有成员的聊天屏幕与历史缓冲 */
  clearRoomFeedForAll(): void {
    if (!this.client || !this.client.connected) {
      throw new Error("Not connected to any MCP room");
    }
    if (!this.store.isHosting) {
      throw new Error("Only the room host can run /clear all");
    }
    this.client.requestRoomClear();
  }

  notifyLocalKeystroke(currentEditorText: string): void {
    if (!this.client?.connected) return;
    const isChatting =
      this.store.inputMode === "im" ||
      currentEditorText.startsWith(";") ||
      currentEditorText.startsWith("@");
    if (!isChatting) return;

    const now = Date.now();
    if (now - this.lastTypingSentAt >= 1800) {
      this.lastTypingSentAt = now;
      this.client.sendTyping(true);
    }
  }

  private async connectClientInternal(params: {
    host: string;
    port: number;
    pin?: string;
    isHosting: boolean;
    displayEndpoint: string;
  }): Promise<void> {
    const cli = new RoomClient();
    this.client = cli;

    await cli.connect({
      host: params.host,
      port: params.port,
      nickname: this.preferredNick,
      pin: params.pin,
      events: {
        onWelcome: (welcome) => {
          this.preferredNick = welcome.assignedNick;
          this.store.setSessionConnected({
            roomName: welcome.roomName,
            endpoint: params.displayEndpoint,
            isHosting: params.isHosting,
            selfId: welcome.selfId,
            selfNick: welcome.assignedNick,
            peers: welcome.peers,
            history: welcome.history,
          });
          this.flushPendingReadAcks();
        },
        onPeerJoined: (peer, peers) => {
          this.store.updatePeers(
            peers,
            `MCP server "${peer.nickname}" connected (${peers.length} active)`,
          );
        },
        onPeerLeft: (nickname, peers) => {
          this.store.updatePeers(
            peers,
            `MCP server "${nickname}" disconnected (${peers.length} active)`,
          );
        },
        onPeerRenamed: (oldNick, newNick, peers) => {
          this.store.updatePeers(peers, `MCP server "${oldNick}" rebound as "${newNick}"`);
        },
        onMessage: (msg) => {
          this.store.addChatMessage(msg);
          if (msg.fromId !== this.store.selfId) {
            this.flushPendingReadAcks();
            this.notifier.notifyIncoming(
              {
                kind: "chat",
                fromNick: msg.fromNick,
                isDirect: Boolean(msg.toNick),
                text: msg.text,
              },
              { bossStealthActive: this.store.stealthMode },
            );
          }
        },
        onTyping: (fromNick, active) => {
          this.store.setPeerTyping(fromNick, active);
        },
        onFileOffer: (offer) => {
          this.store.addFileOffer(offer);
          if (offer.fromId !== this.store.selfId) {
            this.notifier.notifyIncoming(
              {
                kind: "file",
                fromNick: offer.fromNick,
                isDirect: Boolean(offer.toNick),
                fileName: offer.fileName,
              },
              { bossStealthActive: this.store.stealthMode },
            );
          }
        },
        onFileProgress: (transferId, received, total) => {
          this.store.updateFileStatus(transferId, {
            status: "downloading",
            progressText: `${received}/${total} chunks`,
          });
        },
        onFileSaved: (transferId, savedPath) => {
          this.store.updateFileStatus(transferId, {
            status: "saved",
            savedPath,
          });
        },
        onFileError: (transferId, reason) => {
          this.store.updateFileStatus(transferId, {
            status: "error",
            progressText: reason,
          });
        },
        onRecalled: (targets) => {
          this.store.removeRecalledItems(targets);
        },
        onReadSync: (readerNick, messageIds) => {
          this.store.applyReadSync(readerNick, messageIds);
        },
        onRoomCleared: () => {
          this.clearLocalFeed();
        },
        onError: (_code, message) => {
          this.store.addSystemNotice(message, "error");
        },
        onDisconnect: (reason) => {
          if (this.client === cli) {
            this.client = null;
          }
          this.store.setDisconnected(reason);
        },
      },
    });
  }
}
