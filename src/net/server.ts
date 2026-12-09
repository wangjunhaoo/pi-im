import { type Server, type Socket, createServer } from "node:net";
import { randomBytes } from "node:crypto";
import {
  CipherChannel,
  computeEcdhSharedSecret,
  createEphemeralHandshakeKeys,
  deriveDirectionalSessionKeys,
  verifyHandshakeTranscriptMac,
} from "./crypto.js";
import { RoomBroadcaster } from "./discovery.js";
import {
  type ChatImageAttachment,
  type ChatMessagePayload,
  DISCOVERY_PORT,
  type FileOfferPayload,
  FrameDecoder,
  HANDSHAKE_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_FILE_BYTES,
  MAX_HISTORY_IMAGE_MESSAGES,
  MAX_HISTORY_MESSAGES,
  MAX_IMAGES_PER_MESSAGE,
  PROTOCOL_VERSION,
  type PeerInfo,
  type RecallItemRef,
  type SecurePacket,
  type WireFrame,
  encodeWireFrame,
  sanitizeFileName,
  sanitizeNickname,
} from "./protocol.js";

export interface RoomServerOptions {
  roomName: string;
  host?: string;
  port?: number;
  pin?: string;
  enableDiscovery?: boolean;
  discoveryPort?: number;
}

interface ConnectedPeer {
  id: string;
  nickname: string;
  isHost: boolean;
  joinedAt: number;
  rttMs?: number;
  socket: Socket;
  cipher: CipherChannel;
  lastActiveAt: number;
}

interface ActiveTransferMeta {
  transferId: string;
  senderId: string;
  senderNick: string;
  toNick?: string;
  createdAt: number;
}

interface OwnershipMeta {
  ownerId: string;
  kind: "chat" | "file";
  toNick?: string;
  readBy?: Set<string>;
}

const MAX_OWNERSHIP_ENTRIES = 1000;
const MAX_RECALL_BATCH = 20;
const MAX_READ_ACK_BATCH = 60;

/**
 * 房主权威中转服务端：
 * - X25519 + scrypt(PIN) + AES-256-GCM 握手认证
 * - 全局单调序号群聊广播 + 最近 100 条群聊内存环形同步
 * - 私聊与文件流精确路由（零磁盘残留、零文件内容驻留）
 */
export class RoomServer {
  readonly roomId: string;
  readonly roomName: string;
  private readonly bindHost: string;
  private readonly requestedPort: number;
  private readonly pin?: string;
  private readonly enableDiscovery: boolean;
  private readonly discoveryPort: number;

  private server: Server | null = null;
  private broadcaster: RoomBroadcaster | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private actualPort = 0;
  private hostClaimed = false;
  private msgSeq = 0;

  private readonly peers = new Map<string, ConnectedPeer>();
  private readonly history: ChatMessagePayload[] = [];
  private readonly transfers = new Map<string, ActiveTransferMeta>();
  private readonly ownership = new Map<string, OwnershipMeta>();

  constructor(options: RoomServerOptions) {
    this.roomId = randomBytes(8).toString("hex");
    this.roomName = options.roomName.trim().slice(0, 36) || "workspace-sync";
    this.bindHost = options.host ?? "0.0.0.0";
    this.requestedPort = options.port ?? 0;
    this.pin = options.pin?.trim() || undefined;
    this.enableDiscovery = options.enableDiscovery ?? true;
    this.discoveryPort = options.discoveryPort ?? DISCOVERY_PORT;
  }

  get port(): number {
    return this.actualPort;
  }

  get requiresPin(): boolean {
    return Boolean(this.pin);
  }

  get memberCount(): number {
    return this.peers.size;
  }

  async start(): Promise<number> {
    if (this.server) return this.actualPort;

    const srv = createServer((socket) => this.handleConnection(socket));
    this.server = srv;

    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(this.requestedPort, this.bindHost, () => {
        srv.removeListener("error", reject);
        const addr = srv.address();
        if (addr && typeof addr === "object") {
          this.actualPort = addr.port;
        }
        resolve();
      });
    });

    if (this.enableDiscovery) {
      this.broadcaster = new RoomBroadcaster(
        {
          roomId: this.roomId,
          roomName: this.roomName,
          tcpPort: this.actualPort,
          requiresPin: this.requiresPin,
          getMemberCount: () => this.peers.size,
          getHostNick: () => this.findHostNick(),
        },
        this.discoveryPort,
      );
      await this.broadcaster.start();
    }

    this.sweepTimer = setInterval(() => this.sweepStalePeers(), HEARTBEAT_INTERVAL_MS);
    this.sweepTimer.unref();

    return this.actualPort;
  }

  private findHostNick(): string {
    for (const peer of this.peers.values()) {
      if (peer.isHost) return peer.nickname;
    }
    return "host";
  }

  private handleConnection(socket: Socket): void {
    socket.setNoDelay(true);
    const decoder = new FrameDecoder();

    let stage: "WAIT_CLIENT_HELLO" | "WAIT_AUTH_JOIN" | "READY" = "WAIT_CLIENT_HELLO";
    let clientPubKeyB64 = "";
    let serverPubKeyB64 = "";
    let transcriptKey: Buffer | null = null;
    let cipher: CipherChannel | null = null;
    let peer: ConnectedPeer | null = null;

    const handshakeTimer = setTimeout(() => {
      if (stage !== "READY") {
        socket.destroy();
      }
    }, HANDSHAKE_TIMEOUT_MS);
    handshakeTimer.unref();

    const cleanup = () => {
      clearTimeout(handshakeTimer);
      decoder.reset();
      if (peer && this.peers.has(peer.id)) {
        const departed = peer;
        peer = null;
        this.peers.delete(departed.id);
        for (const [tid, meta] of this.transfers) {
          if (meta.senderId === departed.id) {
            this.transfers.delete(tid);
          }
        }
        const snapshot = this.getPeerInfoList();
        this.broadcastPacket({
          type: "PEER_LEFT",
          peerId: departed.id,
          nickname: departed.nickname,
          peers: snapshot,
        });
      }
    };

    socket.on("error", () => cleanup());
    socket.on("close", () => cleanup());

    socket.on("data", (chunk: Buffer) => {
      let frames: WireFrame[];
      try {
        frames = decoder.push(chunk);
      } catch {
        socket.destroy();
        return;
      }

      for (const frame of frames) {
        try {
          if (stage === "WAIT_CLIENT_HELLO") {
            if (frame.kind !== "CLIENT_HELLO" || frame.version !== PROTOCOL_VERSION) {
              socket.destroy();
              return;
            }
            clientPubKeyB64 = frame.clientPubKeyB64;
            const serverEph = createEphemeralHandshakeKeys();
            serverPubKeyB64 = serverEph.publicKeyB64;

            const sharedSecret = computeEcdhSharedSecret(serverEph.privateKey, clientPubKeyB64);
            const derived = deriveDirectionalSessionKeys({
              sharedSecret,
              clientNonceB64: frame.clientNonceB64,
              serverNonceB64: serverEph.nonceB64,
              roomId: this.roomId,
              pin: this.pin,
            });
            transcriptKey = derived.transcriptKey;
            cipher = new CipherChannel("server", derived);

            socket.write(
              encodeWireFrame({
                kind: "SERVER_HELLO",
                version: PROTOCOL_VERSION,
                roomId: this.roomId,
                roomName: this.roomName,
                requiresPin: this.requiresPin,
                serverPubKeyB64,
                serverNonceB64: serverEph.nonceB64,
              }),
            );
            stage = "WAIT_AUTH_JOIN";
            continue;
          }

          if (stage === "WAIT_AUTH_JOIN") {
            if (frame.kind !== "ENC" || !cipher || !transcriptKey) {
              socket.destroy();
              return;
            }
            // 口令错误将在此处直接触发 AES-GCM AuthTag 异常并断开
            const packet = cipher.decrypt(frame);
            if (
              packet.type !== "AUTH_JOIN" ||
              !verifyHandshakeTranscriptMac(
                transcriptKey,
                clientPubKeyB64,
                serverPubKeyB64,
                this.roomId,
                packet.transcriptMacB64,
              )
            ) {
              socket.destroy();
              return;
            }

            clearTimeout(handshakeTimer);
            const peerId = randomBytes(6).toString("hex");
            const assignedNick = this.allocateUniqueNickname(packet.nickname);
            const isLocal =
              socket.remoteAddress === "127.0.0.1" ||
              socket.remoteAddress === "::1" ||
              socket.remoteAddress === "::ffff:127.0.0.1";
            const isHost = !this.hostClaimed && isLocal;
            if (isHost) {
              this.hostClaimed = true;
            }

            peer = {
              id: peerId,
              nickname: assignedNick,
              isHost,
              joinedAt: Date.now(),
              socket,
              cipher,
              lastActiveAt: Date.now(),
            };
            this.peers.set(peerId, peer);
            stage = "READY";

            const peerList = this.getPeerInfoList();
            this.sendToPeer(peer, {
              type: "WELCOME",
              roomId: this.roomId,
              roomName: this.roomName,
              selfId: peerId,
              assignedNick,
              peers: peerList,
              history: [...this.history],
            });

            this.broadcastPacket(
              {
                type: "PEER_JOINED",
                peer: this.toPeerInfo(peer),
                peers: peerList,
              },
              peerId,
            );
            continue;
          }

          if (stage === "READY" && peer && cipher) {
            if (frame.kind !== "ENC") {
              socket.destroy();
              return;
            }
            peer.lastActiveAt = Date.now();
            const packet = cipher.decrypt(frame);
            this.handlePeerPacket(peer, packet);
          }
        } catch {
          socket.destroy();
          return;
        }
      }
    });
  }

  private handlePeerPacket(sender: ConnectedPeer, packet: SecurePacket): void {
    switch (packet.type) {
      case "PING": {
        this.sendToPeer(sender, { type: "PONG", ts: packet.ts });
        break;
      }

      case "PONG": {
        sender.rttMs = Math.max(0, Date.now() - packet.ts);
        break;
      }

      case "NICK_CHANGE": {
        const clean = sanitizeNickname(packet.newNick);
        if (clean === sender.nickname) return;
        const assigned = this.allocateUniqueNickname(clean, sender.id);
        const oldNick = sender.nickname;
        sender.nickname = assigned;
        this.broadcastPacket({
          type: "PEER_RENAMED",
          peerId: sender.id,
          oldNick,
          newNick: assigned,
          peers: this.getPeerInfoList(),
        });
        break;
      }

      case "TYPING": {
        this.broadcastPacket(
          {
            type: "TYPING",
            fromNick: sender.nickname,
            active: Boolean(packet.active),
          },
          sender.id,
        );
        break;
      }

      case "CHAT_SEND": {
        const text = packet.text.trimEnd();
        const validImages: ChatImageAttachment[] | undefined =
          Array.isArray(packet.images) && packet.images.length > 0
            ? packet.images
                .slice(0, MAX_IMAGES_PER_MESSAGE)
                .filter(
                  (img) =>
                    img &&
                    typeof img.dataB64 === "string" &&
                    img.dataB64.length > 0 &&
                    typeof img.mimeType === "string" &&
                    img.mimeType.startsWith("image/"),
                )
                .map((img) => ({
                  mimeType: img.mimeType,
                  dataB64: img.dataB64,
                  widthPx: img.widthPx,
                  heightPx: img.heightPx,
                  fileName: img.fileName ? sanitizeFileName(img.fileName) : undefined,
                }))
            : undefined;

        const hasImages = Boolean(validImages && validImages.length > 0);
        if (!text && !hasImages) return;

        if (packet.toNick) {
          const target = this.findPeerByNick(packet.toNick);
          if (!target) {
            this.sendToPeer(sender, {
              type: "ERROR",
              code: "PEER_NOT_FOUND",
              message: `MCP node "${packet.toNick}" is not connected`,
            });
            return;
          }
          const dmPayload: ChatMessagePayload = {
            id: randomBytes(6).toString("hex"),
            seq: ++this.msgSeq,
            fromId: sender.id,
            fromNick: sender.nickname,
            toNick: target.nickname,
            text,
            ...(hasImages ? { images: validImages } : {}),
            timestamp: Date.now(),
          };
          // 私聊绝不写入群聊环形历史，仅精确投递收发双方
          this.recordOwnership(dmPayload.id, {
            ownerId: sender.id,
            kind: "chat",
            toNick: target.nickname,
            readBy: new Set(),
          });
          this.sendToPeer(target, { type: "CHAT_MSG", message: dmPayload });
          if (target.id !== sender.id) {
            this.sendToPeer(sender, { type: "CHAT_MSG", message: dmPayload });
          }
          return;
        }

        const msgPayload: ChatMessagePayload = {
          id: randomBytes(6).toString("hex"),
          seq: ++this.msgSeq,
          fromId: sender.id,
          fromNick: sender.nickname,
          text,
          ...(hasImages ? { images: validImages } : {}),
          readBy: [],
          timestamp: Date.now(),
        };
        this.recordOwnership(msgPayload.id, {
          ownerId: sender.id,
          kind: "chat",
          readBy: new Set(),
        });
        this.history.push(msgPayload);
        if (this.history.length > MAX_HISTORY_MESSAGES) {
          this.history.shift();
        }
        this.pruneExcessHistoryImages();
        this.broadcastPacket({ type: "CHAT_MSG", message: msgPayload });
        break;
      }

      case "FILE_OFFER": {
        const rawOffer = packet.offer;
        if (!rawOffer || rawOffer.fileSize < 0 || rawOffer.fileSize > MAX_FILE_BYTES) {
          this.sendToPeer(sender, {
            type: "ERROR",
            code: "INVALID_FILE",
            message: "File size out of allowed bounds (max 50MB)",
          });
          return;
        }

        let targetPeer: ConnectedPeer | undefined;
        if (rawOffer.toNick) {
          targetPeer = this.findPeerByNick(rawOffer.toNick);
          if (!targetPeer) {
            this.sendToPeer(sender, {
              type: "ERROR",
              code: "PEER_NOT_FOUND",
              message: `MCP node "${rawOffer.toNick}" is not connected`,
            });
            return;
          }
        }

        const safeOffer: FileOfferPayload = {
          transferId: rawOffer.transferId.slice(0, 24),
          fromId: sender.id,
          fromNick: sender.nickname,
          toNick: targetPeer?.nickname,
          fileName: sanitizeFileName(rawOffer.fileName),
          fileSize: rawOffer.fileSize,
          sha256: rawOffer.sha256,
          totalChunks: rawOffer.totalChunks,
          timestamp: Date.now(),
        };

        this.transfers.set(safeOffer.transferId, {
          transferId: safeOffer.transferId,
          senderId: sender.id,
          senderNick: sender.nickname,
          toNick: safeOffer.toNick,
          createdAt: Date.now(),
        });
        this.recordOwnership(safeOffer.transferId, {
          ownerId: sender.id,
          kind: "file",
          toNick: safeOffer.toNick,
        });
        // 清理超过 30 分钟的陈旧传输元数据
        this.pruneOldTransfers();

        if (targetPeer) {
          this.sendToPeer(targetPeer, { type: "FILE_OFFER", offer: safeOffer });
          if (targetPeer.id !== sender.id) {
            this.sendToPeer(sender, { type: "FILE_OFFER", offer: safeOffer });
          }
        } else {
          this.broadcastPacket({ type: "FILE_OFFER", offer: safeOffer });
        }
        break;
      }

      case "FILE_ACCEPT": {
        const meta = this.transfers.get(packet.transferId);
        if (!meta) {
          this.sendToPeer(sender, {
            type: "ERROR",
            code: "TRANSFER_EXPIRED",
            message: `Artifact #${packet.transferId} is no longer available`,
          });
          return;
        }
        // 权限校验：私发文件严禁非目标节点冒领
        if (meta.toNick && meta.toNick.toLowerCase() !== sender.nickname.toLowerCase()) {
          this.sendToPeer(sender, {
            type: "ERROR",
            code: "FORBIDDEN",
            message: `Artifact #${packet.transferId} is restricted`,
          });
          return;
        }
        const originSender = this.peers.get(meta.senderId);
        if (!originSender) {
          this.sendToPeer(sender, {
            type: "ERROR",
            code: "SENDER_OFFLINE",
            message: `Origin node "${meta.senderNick}" disconnected`,
          });
          return;
        }
        this.sendToPeer(originSender, {
          type: "FILE_ACCEPT",
          transferId: meta.transferId,
          requesterNick: sender.nickname,
        });
        break;
      }

      case "FILE_CHUNK":
      case "FILE_COMPLETE":
      case "FILE_ABORT": {
        const meta = this.transfers.get(packet.transferId);
        if (!meta || meta.senderId !== sender.id) return;
        if (!packet.targetNick) return;
        const receiver = this.findPeerByNick(packet.targetNick);
        if (receiver) {
          this.sendToPeer(receiver, packet);
        }
        break;
      }

      case "RECALL_REQ": {
        if (!Array.isArray(packet.targets) || packet.targets.length === 0) return;
        const broadcastTargets: RecallItemRef[] = [];
        const directTargetsByNick = new Map<string, RecallItemRef[]>();

        for (const ref of packet.targets.slice(0, MAX_RECALL_BATCH)) {
          if (!ref || (ref.kind !== "chat" && ref.kind !== "file") || typeof ref.id !== "string") {
            continue;
          }
          const key = `${ref.kind}:${ref.id}`;
          const meta = this.ownership.get(key);
          // 严格权限校验：仅允许消息/文件原发送者本人撤回
          if (!meta || meta.ownerId !== sender.id) {
            continue;
          }
          this.ownership.delete(key);

          if (ref.kind === "chat") {
            const idx = this.history.findIndex((m) => m.id === ref.id);
            if (idx !== -1) {
              this.history.splice(idx, 1);
            }
          } else {
            this.transfers.delete(ref.id);
          }

          if (meta.toNick) {
            const list = directTargetsByNick.get(meta.toNick) ?? [];
            list.push(ref);
            directTargetsByNick.set(meta.toNick, list);
          } else {
            broadcastTargets.push(ref);
          }
        }

        if (broadcastTargets.length > 0) {
          this.broadcastPacket({ type: "RECALL_SYNC", targets: broadcastTargets });
        }

        for (const [toNick, refs] of directTargetsByNick) {
          const targetPeer = this.findPeerByNick(toNick);
          if (targetPeer && targetPeer.id !== sender.id) {
            this.sendToPeer(targetPeer, { type: "RECALL_SYNC", targets: refs });
          }
          this.sendToPeer(sender, { type: "RECALL_SYNC", targets: refs });
        }
        break;
      }

      case "ROOM_CLEAR": {
        if (!sender.isHost) {
          this.sendToPeer(sender, {
            type: "ERROR",
            code: "FORBIDDEN",
            message: "Only room host can clear room-wide history",
          });
          return;
        }
        this.history.length = 0;
        this.ownership.clear();
        this.broadcastPacket({ type: "ROOM_CLEAR" });
        break;
      }

      case "READ_ACK": {
        if (!Array.isArray(packet.messageIds) || packet.messageIds.length === 0) return;
        const groupAcked: string[] = [];
        const directAckedByOwner = new Map<string, string[]>();

        for (const rawId of packet.messageIds.slice(0, MAX_READ_ACK_BATCH)) {
          if (typeof rawId !== "string" || !rawId) continue;
          const meta = this.ownership.get(`chat:${rawId}`);
          if (!meta || meta.kind !== "chat" || meta.ownerId === sender.id) {
            continue;
          }
          // 私聊消息仅目标接收人本人有权产生已读回执
          if (meta.toNick && meta.toNick.toLowerCase() !== sender.nickname.toLowerCase()) {
            continue;
          }
          meta.readBy ??= new Set();
          if (meta.readBy.has(sender.nickname)) {
            continue;
          }
          meta.readBy.add(sender.nickname);

          if (!meta.toNick) {
            const histEntry = this.history.find((m) => m.id === rawId);
            if (histEntry) {
              histEntry.readBy = [...meta.readBy];
            }
            groupAcked.push(rawId);
          } else {
            const list = directAckedByOwner.get(meta.ownerId) ?? [];
            list.push(rawId);
            directAckedByOwner.set(meta.ownerId, list);
          }
        }

        if (groupAcked.length > 0) {
          this.broadcastPacket({
            type: "READ_SYNC",
            readerNick: sender.nickname,
            messageIds: groupAcked,
          });
        }

        for (const [ownerId, ids] of directAckedByOwner) {
          const ownerPeer = this.peers.get(ownerId);
          if (ownerPeer) {
            this.sendToPeer(ownerPeer, {
              type: "READ_SYNC",
              readerNick: sender.nickname,
              messageIds: ids,
            });
          }
        }
        break;
      }

      default:
        break;
    }
  }

  private pruneExcessHistoryImages(): void {
    let imageMsgCount = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const entry = this.history[i];
      if (entry?.images && entry.images.length > 0) {
        imageMsgCount++;
        if (imageMsgCount > MAX_HISTORY_IMAGE_MESSAGES) {
          this.history[i] = {
            ...entry,
            text: entry.text || "[archived inline image]",
            images: undefined,
          };
        }
      }
    }
  }

  private recordOwnership(id: string, meta: OwnershipMeta): void {
    const key = `${meta.kind}:${id}`;
    this.ownership.set(key, meta);
    if (this.ownership.size > MAX_OWNERSHIP_ENTRIES) {
      const oldestKey = this.ownership.keys().next().value;
      if (oldestKey !== undefined) {
        this.ownership.delete(oldestKey);
      }
    }
  }

  private pruneOldTransfers(): void {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [tid, meta] of this.transfers) {
      if (meta.createdAt < cutoff) {
        this.transfers.delete(tid);
      }
    }
  }

  private sweepStalePeers(): void {
    const now = Date.now();
    for (const peer of this.peers.values()) {
      if (now - peer.lastActiveAt > HEARTBEAT_TIMEOUT_MS) {
        peer.socket.destroy();
      } else {
        this.sendToPeer(peer, { type: "PING", ts: now });
      }
    }
  }

  private allocateUniqueNickname(raw: string, excludePeerId?: string): string {
    const base = sanitizeNickname(raw);
    const taken = new Set<string>();
    for (const peer of this.peers.values()) {
      if (peer.id !== excludePeerId) {
        taken.add(peer.nickname.toLowerCase());
      }
    }
    if (!taken.has(base.toLowerCase())) return base;
    let suffix = 2;
    while (taken.has(`${base}-${suffix}`.toLowerCase())) {
      suffix++;
    }
    return `${base}-${suffix}`;
  }

  private findPeerByNick(nick: string): ConnectedPeer | undefined {
    const target = nick.trim().toLowerCase();
    for (const peer of this.peers.values()) {
      if (peer.nickname.toLowerCase() === target) {
        return peer;
      }
    }
    return undefined;
  }

  private toPeerInfo(peer: ConnectedPeer): PeerInfo {
    return {
      id: peer.id,
      nickname: peer.nickname,
      isHost: peer.isHost,
      joinedAt: peer.joinedAt,
      rttMs: peer.rttMs,
    };
  }

  private getPeerInfoList(): PeerInfo[] {
    return [...this.peers.values()].map((p) => this.toPeerInfo(p));
  }

  private sendToPeer(peer: ConnectedPeer, packet: SecurePacket): void {
    if (peer.socket.destroyed) return;
    try {
      const encrypted = peer.cipher.encrypt(packet);
      peer.socket.write(encodeWireFrame(encrypted));
    } catch {
      peer.socket.destroy();
    }
  }

  private broadcastPacket(packet: SecurePacket, excludePeerId?: string): void {
    for (const peer of this.peers.values()) {
      if (peer.id === excludePeerId) continue;
      this.sendToPeer(peer, packet);
    }
  }

  async stop(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.broadcaster) {
      this.broadcaster.stop();
      this.broadcaster = null;
    }

    this.broadcastPacket({
      type: "ROOM_CLOSING",
      reason: "Host closed the workspace session",
    });

    for (const peer of this.peers.values()) {
      peer.socket.destroy();
    }
    this.peers.clear();
    this.history.length = 0;
    this.transfers.clear();
    this.ownership.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
  }
}
