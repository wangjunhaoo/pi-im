import {
  type WriteStream,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { type Socket, createConnection } from "node:net";
import { extname, join, resolve } from "node:path";
import { type Hash, createHash, randomBytes } from "node:crypto";
import {
  CipherChannel,
  computeEcdhSharedSecret,
  computeHandshakeTranscriptMac,
  createEphemeralHandshakeKeys,
  deriveDirectionalSessionKeys,
} from "./crypto.js";
import {
  type ChatImageAttachment,
  type ChatMessagePayload,
  FILE_CHUNK_BYTES,
  type FileOfferPayload,
  FrameDecoder,
  HANDSHAKE_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
  MAX_FILE_BYTES,
  PROTOCOL_VERSION,
  type PeerInfo,
  type RecallItemRef,
  type SecurePacket,
  type WireFrame,
  encodeWireFrame,
  sanitizeFileName,
  sanitizeNickname,
} from "./protocol.js";

export interface RoomClientEvents {
  onWelcome?: (info: {
    roomId: string;
    roomName: string;
    selfId: string;
    assignedNick: string;
    peers: PeerInfo[];
    history: ChatMessagePayload[];
  }) => void;
  onPeerJoined?: (peer: PeerInfo, peers: PeerInfo[]) => void;
  onPeerLeft?: (nickname: string, peers: PeerInfo[]) => void;
  onPeerRenamed?: (oldNick: string, newNick: string, peers: PeerInfo[], peerId: string) => void;
  onMessage?: (message: ChatMessagePayload) => void;
  onTyping?: (fromNick: string, active: boolean) => void;
  onFileOffer?: (offer: FileOfferPayload) => void;
  onFileProgress?: (transferId: string, receivedChunks: number, totalChunks: number) => void;
  onFileSaved?: (transferId: string, savedPath: string, fileSize: number) => void;
  onFileError?: (transferId: string, reason: string) => void;
  onRecalled?: (targets: RecallItemRef[]) => void;
  onReadSync?: (readerNick: string, messageIds: string[]) => void;
  onRoomCleared?: () => void;
  onError?: (code: string, message: string) => void;
  onDisconnect?: (reason: string) => void;
}

export interface ConnectOptions {
  host: string;
  port: number;
  nickname: string;
  pin?: string;
  events?: RoomClientEvents;
}

interface OutgoingFileEntry {
  filePath: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  totalChunks: number;
  toNick?: string;
}

interface IncomingDownloadState {
  offer: FileOfferPayload;
  tempPath: string;
  finalDir: string;
  stream: WriteStream;
  hash: Hash;
  expectedChunk: number;
}

/**
 * 加密房间客户端（房主自连与普通同事节点共用同一实现）
 */
export class RoomClient {
  private socket: Socket | null = null;
  private cipher: CipherChannel | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private events: RoomClientEvents = {};

  private _connected = false;
  private _selfId = "";
  private _nickname = "";
  private _roomName = "";
  private _roomId = "";
  private _rttMs: number | undefined;

  private readonly outgoingFiles = new Map<string, OutgoingFileEntry>();
  private readonly incomingOffers = new Map<string, FileOfferPayload>();
  private readonly activeDownloads = new Map<string, IncomingDownloadState>();

  get connected(): boolean {
    return this._connected;
  }

  get selfId(): string {
    return this._selfId;
  }

  get nickname(): string {
    return this._nickname;
  }

  get roomName(): string {
    return this._roomName;
  }

  get roomId(): string {
    return this._roomId;
  }

  get rttMs(): number | undefined {
    return this._rttMs;
  }

  async connect(options: ConnectOptions): Promise<void> {
    if (this.socket) {
      this.disconnect();
    }
    this.events = options.events ?? {};
    const requestedNick = sanitizeNickname(options.nickname);

    const sock = createConnection({ host: options.host, port: options.port });
    sock.setNoDelay(true);
    this.socket = sock;

    const decoder = new FrameDecoder();
    const clientEph = createEphemeralHandshakeKeys();

    await new Promise<void>((resolveReady, rejectReady) => {
      let stage: "WAIT_SERVER_HELLO" | "WAIT_WELCOME" | "READY" = "WAIT_SERVER_HELLO";
      let closingReason = "Connection closed";
      let settled = false;

      const failHandshake = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          sock.destroy();
          rejectReady(err);
        }
      };

      const timer = setTimeout(() => {
        failHandshake(new Error("Handshake timed out"));
      }, HANDSHAKE_TIMEOUT_MS);
      timer.unref();

      sock.once("connect", () => {
        sock.write(
          encodeWireFrame({
            kind: "CLIENT_HELLO",
            version: PROTOCOL_VERSION,
            clientPubKeyB64: clientEph.publicKeyB64,
            clientNonceB64: clientEph.nonceB64,
          }),
        );
      });

      sock.on("error", (err) => {
        if (!settled) {
          failHandshake(err);
        }
      });

      sock.on("close", () => {
        clearTimeout(timer);
        const wasConnected = this._connected;
        this.cleanupResources();
        if (!settled) {
          settled = true;
          rejectReady(
            new Error(
              stage === "WAIT_WELCOME"
                ? "Authentication failed (invalid room passcode or rejected)"
                : "Connection closed before handshake completed",
            ),
          );
          return;
        }
        if (wasConnected) {
          this.events.onDisconnect?.(closingReason);
        }
      });

      sock.on("data", (chunk: Buffer) => {
        let frames: WireFrame[];
        try {
          frames = decoder.push(chunk);
        } catch (err) {
          failHandshake(err instanceof Error ? err : new Error("Malformed wire frame"));
          sock.destroy();
          return;
        }

        for (const frame of frames) {
          try {
            if (stage === "WAIT_SERVER_HELLO") {
              if (frame.kind !== "SERVER_HELLO" || frame.version !== PROTOCOL_VERSION) {
                failHandshake(new Error("Incompatible protocol version"));
                return;
              }
              if (frame.requiresPin && !options.pin?.trim()) {
                failHandshake(new Error("PIN_REQUIRED"));
                return;
              }

              const sharedSecret = computeEcdhSharedSecret(
                clientEph.privateKey,
                frame.serverPubKeyB64,
              );
              const sessionKeys = deriveDirectionalSessionKeys({
                sharedSecret,
                clientNonceB64: clientEph.nonceB64,
                serverNonceB64: frame.serverNonceB64,
                roomId: frame.roomId,
                pin: frame.requiresPin ? options.pin : undefined,
              });

              this.cipher = new CipherChannel("client", sessionKeys);
              const transcriptMacB64 = computeHandshakeTranscriptMac(
                sessionKeys.transcriptKey,
                clientEph.publicKeyB64,
                frame.serverPubKeyB64,
                frame.roomId,
              );

              this.sendRawPacket({
                type: "AUTH_JOIN",
                nickname: requestedNick,
                transcriptMacB64,
              });
              stage = "WAIT_WELCOME";
              continue;
            }

            if (stage === "WAIT_WELCOME") {
              if (frame.kind !== "ENC" || !this.cipher) {
                failHandshake(new Error("Unexpected plaintext frame after handshake"));
                return;
              }
              const packet = this.cipher.decrypt(frame);
              if (packet.type !== "WELCOME") {
                failHandshake(new Error("Authentication rejected"));
                return;
              }

              clearTimeout(timer);
              this._connected = true;
              this._roomId = packet.roomId;
              this._roomName = packet.roomName;
              this._selfId = packet.selfId;
              this._nickname = packet.assignedNick;
              stage = "READY";
              settled = true;

              this.startHeartbeat();
              this.events.onWelcome?.({
                roomId: packet.roomId,
                roomName: packet.roomName,
                selfId: packet.selfId,
                assignedNick: packet.assignedNick,
                peers: packet.peers,
                history: packet.history,
              });
              resolveReady();
              continue;
            }

            if (stage === "READY" && this.cipher) {
              if (frame.kind !== "ENC") {
                sock.destroy();
                return;
              }
              const packet = this.cipher.decrypt(frame);
              if (packet.type === "ROOM_CLOSING") {
                closingReason = packet.reason;
              }
              this.handlePacket(packet);
            }
          } catch (err) {
            if (!settled) {
              failHandshake(
                err instanceof Error ? err : new Error("Failed to decrypt server packet"),
              );
            } else {
              sock.destroy();
            }
            return;
          }
        }
      });
    });
  }

  sendChat(text: string, toNick?: string, images?: ChatImageAttachment[]): void {
    if (!this._connected) {
      throw new Error("Not connected to any room");
    }
    this.sendRawPacket({
      type: "CHAT_SEND",
      text,
      toNick: toNick?.trim() || undefined,
      ...(images && images.length > 0 ? { images } : {}),
    });
  }

  sendTyping(active: boolean): void {
    if (!this._connected) return;
    this.sendRawPacket({
      type: "TYPING",
      fromNick: this._nickname,
      active,
    });
  }

  changeNickname(newNick: string): void {
    if (!this._connected) {
      throw new Error("Not connected to any room");
    }
    this.sendRawPacket({
      type: "NICK_CHANGE",
      newNick: sanitizeNickname(newNick),
    });
  }

  recallItems(targets: RecallItemRef[]): void {
    if (!this._connected) {
      throw new Error("Not connected to any room");
    }
    if (targets.length === 0) return;
    this.sendRawPacket({
      type: "RECALL_REQ",
      targets,
    });
  }

  requestRoomClear(): void {
    if (!this._connected) {
      throw new Error("Not connected to any room");
    }
    this.sendRawPacket({ type: "ROOM_CLEAR" });
  }

  sendReadAck(messageIds: string[]): void {
    if (!this._connected || messageIds.length === 0) return;
    this.sendRawPacket({
      type: "READ_ACK",
      messageIds,
    });
  }

  /**
   * 发起局域网加密文件分享（预计算 SHA-256 摘要，等待对端 /accept 后流式切片直传）
   */
  async offerFile(localFilePath: string, toNick?: string): Promise<FileOfferPayload> {
    if (!this._connected) {
      throw new Error("Not connected to any room");
    }
    const absPath = resolve(localFilePath);
    if (!existsSync(absPath)) {
      throw new Error(`File not found: ${absPath}`);
    }
    const st = statSync(absPath);
    if (!st.isFile()) {
      throw new Error(`Not a regular file: ${absPath}`);
    }
    if (st.size > MAX_FILE_BYTES) {
      throw new Error(`File exceeds 50MB limit (${st.size} bytes)`);
    }

    const sha256 = await computeFileSha256(absPath);
    const totalChunks = Math.max(1, Math.ceil(st.size / FILE_CHUNK_BYTES));
    const transferId = randomBytes(2).toString("hex");
    const fileName = sanitizeFileName(absPath);

    this.outgoingFiles.set(transferId, {
      filePath: absPath,
      fileName,
      fileSize: st.size,
      sha256,
      totalChunks,
      toNick: toNick?.trim() || undefined,
    });

    const offer: FileOfferPayload = {
      transferId,
      fromId: this._selfId,
      fromNick: this._nickname,
      toNick: toNick?.trim() || undefined,
      fileName,
      fileSize: st.size,
      sha256,
      totalChunks,
      timestamp: Date.now(),
    };

    this.sendRawPacket({ type: "FILE_OFFER", offer });
    return offer;
  }

  /**
   * 接收待处理文件并流式校验落盘
   */
  acceptFile(transferId: string, destinationDir: string): FileOfferPayload {
    if (!this._connected) {
      throw new Error("Not connected to any room");
    }
    const offer = this.incomingOffers.get(transferId);
    if (!offer) {
      throw new Error(`No pending artifact with id "${transferId}"`);
    }
    if (this.activeDownloads.has(transferId)) {
      throw new Error(`Artifact "${transferId}" is already downloading`);
    }

    const resolvedDir = resolve(destinationDir);
    mkdirSync(resolvedDir, { recursive: true });
    const tempPath = join(
      resolvedDir,
      `.pi-im-${transferId}-${randomBytes(4).toString("hex")}.part`,
    );
    const stream = createWriteStream(tempPath, { flags: "wx" });

    this.activeDownloads.set(transferId, {
      offer,
      tempPath,
      finalDir: resolvedDir,
      stream,
      hash: createHash("sha256"),
      expectedChunk: 0,
    });

    this.sendRawPacket({
      type: "FILE_ACCEPT",
      transferId,
    });

    return offer;
  }

  private handlePacket(packet: SecurePacket): void {
    switch (packet.type) {
      case "PING": {
        this.sendRawPacket({ type: "PONG", ts: packet.ts });
        break;
      }

      case "PONG": {
        this._rttMs = Math.max(0, Date.now() - packet.ts);
        break;
      }

      case "PEER_JOINED": {
        this.events.onPeerJoined?.(packet.peer, packet.peers);
        break;
      }

      case "PEER_LEFT": {
        this.events.onPeerLeft?.(packet.nickname, packet.peers);
        break;
      }

      case "PEER_RENAMED": {
        if (packet.peerId === this._selfId) {
          this._nickname = packet.newNick;
        }
        this.events.onPeerRenamed?.(packet.oldNick, packet.newNick, packet.peers, packet.peerId);
        break;
      }

      case "CHAT_MSG": {
        this.events.onMessage?.(packet.message);
        break;
      }

      case "TYPING": {
        this.events.onTyping?.(packet.fromNick, packet.active);
        break;
      }

      case "FILE_OFFER": {
        if (packet.offer.fromId !== this._selfId) {
          this.incomingOffers.set(packet.offer.transferId, packet.offer);
        }
        this.events.onFileOffer?.(packet.offer);
        break;
      }

      case "FILE_ACCEPT": {
        if (packet.requesterNick) {
          void this.streamOutgoingFile(packet.transferId, packet.requesterNick);
        }
        break;
      }

      case "FILE_CHUNK": {
        this.handleIncomingChunk(packet);
        break;
      }

      case "FILE_COMPLETE": {
        this.finalizeIncomingFile(packet.transferId, packet.sha256);
        break;
      }

      case "FILE_ABORT": {
        this.abortIncomingFile(packet.transferId, packet.reason);
        break;
      }

      case "RECALL_SYNC": {
        for (const ref of packet.targets) {
          if (ref.kind === "file") {
            this.incomingOffers.delete(ref.id);
            this.outgoingFiles.delete(ref.id);
            if (this.activeDownloads.has(ref.id)) {
              const dl = this.activeDownloads.get(ref.id)!;
              this.activeDownloads.delete(ref.id);
              dl.stream.destroy();
              safeUnlink(dl.tempPath);
            }
          }
        }
        this.events.onRecalled?.(packet.targets);
        break;
      }

      case "ROOM_CLEAR": {
        this.events.onRoomCleared?.();
        break;
      }

      case "READ_SYNC": {
        this.events.onReadSync?.(packet.readerNick, packet.messageIds);
        break;
      }

      case "ERROR": {
        this.events.onError?.(packet.code, packet.message);
        break;
      }

      case "ROOM_CLOSING": {
        this.socket?.end();
        break;
      }

      default:
        break;
    }
  }

  private async streamOutgoingFile(transferId: string, targetNick: string): Promise<void> {
    const entry = this.outgoingFiles.get(transferId);
    if (!entry || !this._connected || !this.socket) return;

    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = await open(entry.filePath, "r");
      const buf = Buffer.allocUnsafe(FILE_CHUNK_BYTES);

      if (entry.fileSize === 0) {
        await this.writePacketWithBackpressure({
          type: "FILE_CHUNK",
          transferId,
          targetNick,
          index: 0,
          totalChunks: 1,
          dataB64: "",
        });
      } else {
        let offset = 0;
        let index = 0;
        while (offset < entry.fileSize && this._connected) {
          const { bytesRead } = await fh.read(buf, 0, FILE_CHUNK_BYTES, offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
          await this.writePacketWithBackpressure({
            type: "FILE_CHUNK",
            transferId,
            targetNick,
            index,
            totalChunks: entry.totalChunks,
            dataB64: buf.subarray(0, bytesRead).toString("base64"),
          });
          index++;
          if (index % 4 === 0) {
            await new Promise<void>((r) => setImmediate(r));
          }
        }
      }

      if (this._connected) {
        await this.writePacketWithBackpressure({
          type: "FILE_COMPLETE",
          transferId,
          targetNick,
          sha256: entry.sha256,
        });
      }
    } catch (err) {
      if (this._connected) {
        this.sendRawPacket({
          type: "FILE_ABORT",
          transferId,
          targetNick,
          reason: err instanceof Error ? err.message : "Read failure on sender",
        });
      }
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  private handleIncomingChunk(
    packet: Extract<SecurePacket, { type: "FILE_CHUNK" }>,
  ): void {
    const dl = this.activeDownloads.get(packet.transferId);
    if (!dl) return;

    if (packet.index !== dl.expectedChunk) {
      this.abortIncomingFile(packet.transferId, "Chunk sequence mismatch");
      return;
    }

    const data = packet.dataB64 ? Buffer.from(packet.dataB64, "base64") : Buffer.alloc(0);
    dl.hash.update(data);
    dl.stream.write(data);
    dl.expectedChunk++;
    this.events.onFileProgress?.(packet.transferId, dl.expectedChunk, packet.totalChunks);
  }

  private finalizeIncomingFile(transferId: string, expectedSha256: string): void {
    const dl = this.activeDownloads.get(transferId);
    if (!dl) return;
    this.activeDownloads.delete(transferId);

    dl.stream.end(() => {
      try {
        const actualSha256 = dl.hash.digest("hex");
        if (actualSha256 !== expectedSha256 || actualSha256 !== dl.offer.sha256) {
          safeUnlink(dl.tempPath);
          this.events.onFileError?.(transferId, "SHA-256 integrity verification failed");
          return;
        }

        const safeName = sanitizeFileName(dl.offer.fileName);
        const finalPath = allocateNonConflictingFilePath(dl.finalDir, safeName);
        renameSync(dl.tempPath, finalPath);
        this.incomingOffers.delete(transferId);
        this.events.onFileSaved?.(transferId, finalPath, dl.offer.fileSize);
      } catch (err) {
        safeUnlink(dl.tempPath);
        this.events.onFileError?.(
          transferId,
          err instanceof Error ? err.message : "Failed to save artifact",
        );
      }
    });
  }

  private abortIncomingFile(transferId: string, reason: string): void {
    const dl = this.activeDownloads.get(transferId);
    if (!dl) return;
    this.activeDownloads.delete(transferId);
    dl.stream.destroy();
    safeUnlink(dl.tempPath);
    this.events.onFileError?.(transferId, reason);
  }

  private startHeartbeat(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this._connected) {
        this.sendRawPacket({ type: "PING", ts: Date.now() });
      }
    }, HEARTBEAT_INTERVAL_MS);
    this.pingTimer.unref();
  }

  private sendRawPacket(packet: SecurePacket): void {
    if (!this.socket || this.socket.destroyed || !this.cipher) return;
    const enc = this.cipher.encrypt(packet);
    this.socket.write(encodeWireFrame(enc));
  }

  private async writePacketWithBackpressure(packet: SecurePacket): Promise<void> {
    if (!this.socket || this.socket.destroyed || !this.cipher) return;
    const enc = this.cipher.encrypt(packet);
    const frame = encodeWireFrame(enc);
    const ok = this.socket.write(frame);
    if (!ok && this.socket && !this.socket.destroyed) {
      await new Promise<void>((resolveDrain) => {
        this.socket?.once("drain", () => resolveDrain());
        this.socket?.once("close", () => resolveDrain());
      });
    }
  }

  private cleanupResources(): void {
    this._connected = false;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const dl of this.activeDownloads.values()) {
      dl.stream.destroy();
      safeUnlink(dl.tempPath);
    }
    this.activeDownloads.clear();
    this.incomingOffers.clear();
    this.outgoingFiles.clear();
    this.cipher = null;
    this.socket = null;
  }

  disconnect(): void {
    const sock = this.socket;
    this.cleanupResources();
    if (sock && !sock.destroyed) {
      sock.destroy();
    }
  }
}

function safeUnlink(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // ignore
  }
}

/** 若目标目录已存在同名文件，自动生成 `name (1).ext` 防止覆盖本地源码 */
export function allocateNonConflictingFilePath(dir: string, safeFileName: string): string {
  const ext = extname(safeFileName);
  const stem = ext ? safeFileName.slice(0, -ext.length) : safeFileName;
  let candidate = join(dir, safeFileName);
  let counter = 1;
  while (existsSync(candidate)) {
    candidate = join(dir, `${stem} (${counter})${ext}`);
    counter++;
  }
  return candidate;
}

function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectHash);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}
