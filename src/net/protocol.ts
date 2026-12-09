import { basename } from "node:path";

/** 全局协议与边界常量（SSOT） */
export const PROTOCOL_VERSION = 1;
export const DISCOVERY_MULTICAST_ADDR = "239.255.42.99";
export const DISCOVERY_BROADCAST_ADDR = "255.255.255.255";
export const DISCOVERY_PORT = 42990;
export const DEFAULT_SCAN_TIMEOUT_MS = 380;
export const BROADCAST_INTERVAL_MS = 2000;
export const HEARTBEAT_INTERVAL_MS = 15000;
export const HEARTBEAT_TIMEOUT_MS = 42000;
export const HANDSHAKE_TIMEOUT_MS = 8000;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_INLINE_IMAGE_BYTES = 1536 * 1024;
export const MAX_IMAGES_PER_MESSAGE = 4;
export const MAX_HISTORY_IMAGE_MESSAGES = 15;
export const FILE_CHUNK_BYTES = 64 * 1024;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_HISTORY_MESSAGES = 100;
export const MAX_STORE_MESSAGES = 300;
export const MAX_NICKNAME_LEN = 24;
export const TYPING_TTL_MS = 3200;

export interface PeerInfo {
  id: string;
  nickname: string;
  isHost: boolean;
  joinedAt: number;
  rttMs?: number;
}

export interface ChatImageAttachment {
  mimeType: string;
  dataB64: string;
  widthPx?: number;
  heightPx?: number;
  fileName?: string;
}

export interface ChatMessagePayload {
  id: string;
  seq: number;
  fromId: string;
  fromNick: string;
  /** 若存在则为点对点私聊目标昵称，群聊为 undefined */
  toNick?: string;
  text: string;
  images?: ChatImageAttachment[];
  /** 已读该消息的成员昵称列表（不含发送者本人） */
  readBy?: string[];
  timestamp: number;
}

export interface FileOfferPayload {
  transferId: string;
  fromId: string;
  fromNick: string;
  /** 若存在则为私发目标昵称，否则全房间可接收 */
  toNick?: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  totalChunks: number;
  timestamp: number;
}

export interface RecallItemRef {
  kind: "chat" | "file";
  id: string;
}

export interface DiscoveredRoom {
  roomId: string;
  roomName: string;
  hostIp: string;
  tcpPort: number;
  requiresPin: boolean;
  memberCount: number;
  hostNick: string;
  lastSeenAt: number;
}

/** UDP 发现报文 */
export type DiscoveryWirePacket =
  | {
      magic: "MY_IM_V1";
      kind: "PROBE";
      nonce: string;
    }
  | {
      magic: "MY_IM_V1";
      kind: "BEACON";
      version: number;
      roomId: string;
      roomName: string;
      tcpPort: number;
      requiresPin: boolean;
      memberCount: number;
      hostNick: string;
    };

/** TCP 线路层顶层帧（仅握手前 2 帧明文，后续全为 ENC 密文帧） */
export type WireFrame =
  | {
      kind: "CLIENT_HELLO";
      version: number;
      clientPubKeyB64: string;
      clientNonceB64: string;
    }
  | {
      kind: "SERVER_HELLO";
      version: number;
      roomId: string;
      roomName: string;
      requiresPin: boolean;
      serverPubKeyB64: string;
      serverNonceB64: string;
    }
  | {
      kind: "ENC";
      seq: number;
      ctB64: string;
      tagB64: string;
    };

/** AES-256-GCM 解密后的安全业务载荷 */
export type SecurePacket =
  | { type: "AUTH_JOIN"; nickname: string; transcriptMacB64: string }
  | {
      type: "WELCOME";
      roomId: string;
      roomName: string;
      selfId: string;
      assignedNick: string;
      peers: PeerInfo[];
      history: ChatMessagePayload[];
    }
  | { type: "PEER_JOINED"; peer: PeerInfo; peers: PeerInfo[] }
  | { type: "PEER_LEFT"; peerId: string; nickname: string; peers: PeerInfo[] }
  | { type: "PEER_RENAMED"; peerId: string; oldNick: string; newNick: string; peers: PeerInfo[] }
  | { type: "NICK_CHANGE"; newNick: string }
  | { type: "CHAT_SEND"; text: string; toNick?: string; images?: ChatImageAttachment[] }
  | { type: "CHAT_MSG"; message: ChatMessagePayload }
  | { type: "TYPING"; fromNick: string; active: boolean }
  | { type: "FILE_OFFER"; offer: FileOfferPayload }
  | { type: "FILE_ACCEPT"; transferId: string; requesterNick?: string }
  | {
      type: "FILE_CHUNK";
      transferId: string;
      targetNick: string;
      index: number;
      totalChunks: number;
      dataB64: string;
    }
  | { type: "FILE_COMPLETE"; transferId: string; targetNick: string; sha256: string }
  | { type: "FILE_ABORT"; transferId: string; reason: string; targetNick?: string }
  | { type: "RECALL_REQ"; targets: RecallItemRef[] }
  | { type: "RECALL_SYNC"; targets: RecallItemRef[] }
  | { type: "READ_ACK"; messageIds: string[] }
  | { type: "READ_SYNC"; readerNick: string; messageIds: string[] }
  | { type: "ROOM_CLEAR" }
  | { type: "PING"; ts: number }
  | { type: "PONG"; ts: number }
  | { type: "ROOM_CLOSING"; reason: string }
  | { type: "ERROR"; code: string; message: string };

/** 净化昵称：剔除空白与特殊控制字符，限制长度 */
export function sanitizeNickname(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\r\n\t\0/@;\\]/g, "")
    .replace(/\s+/g, "-")
    .slice(0, MAX_NICKNAME_LEN);
  return cleaned || "node";
}

/** 净化接收文件名：严格剥离一切目录路径组件，防止路径穿越覆盖本地源码 */
export function sanitizeFileName(raw: string): string {
  const normalized = raw.replace(/\\/g, "/");
  const base = basename(normalized)
    .replace(/[\0\r\n]/g, "")
    .trim();
  if (!base || base === "." || base === "..") {
    return "artifact.bin";
  }
  return base.slice(0, 128);
}

/** 将 WireFrame 编码为 4-byte UInt32BE 长度前缀二进制帧 */
export function encodeWireFrame(frame: WireFrame): Buffer {
  const payload = Buffer.from(JSON.stringify(frame), "utf8");
  if (payload.byteLength > MAX_FRAME_BYTES) {
    throw new Error(`Wire frame exceeds max size (${payload.byteLength} > ${MAX_FRAME_BYTES})`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.byteLength, 0);
  return Buffer.concat([header, payload]);
}

/** TCP 流式长度前缀拆包器（处理粘包与半包，含单帧上限熔断保护） */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): WireFrame[] {
    this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: WireFrame[] = [];

    while (this.buffer.byteLength >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length <= 0 || length > MAX_FRAME_BYTES) {
        this.buffer = Buffer.alloc(0);
        throw new Error(`Invalid wire frame length: ${length}`);
      }
      if (this.buffer.byteLength < 4 + length) {
        break;
      }
      const slice = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      const parsed = JSON.parse(slice.toString("utf8")) as WireFrame;
      frames.push(parsed);
    }

    return frames;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}
