import {
  type KeyObject,
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type { SecurePacket, WireFrame } from "./protocol.js";

export type EncryptedEnvelope = Extract<WireFrame, { kind: "ENC" }>;

export interface EphemeralHandshakeKeys {
  privateKey: KeyObject;
  publicKeyB64: string;
  nonce: Buffer;
  nonceB64: string;
}

export interface DerivedSessionKeys {
  c2sKey: Buffer;
  s2cKey: Buffer;
  transcriptKey: Buffer;
}

const C2S_IV_PREFIX = 0x43325300; // "C2S\0"
const S2C_IV_PREFIX = 0x53324300; // "S2C\0"

/** 生成单次连接独立的 X25519 临时密钥对与随机 Nonce（前向安全） */
export function createEphemeralHandshakeKeys(): EphemeralHandshakeKeys {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const nonce = randomBytes(16);
  return {
    privateKey,
    publicKeyB64: spkiDer.toString("base64"),
    nonce,
    nonceB64: nonce.toString("base64"),
  };
}

/** 计算 X25519 共享密钥 */
export function computeEcdhSharedSecret(
  localPrivateKey: KeyObject,
  remotePublicKeyB64: string,
): Buffer {
  const remoteDer = Buffer.from(remotePublicKeyB64, "base64");
  const remotePubKey = createPublicKey({
    key: remoteDer,
    format: "der",
    type: "spki",
  });
  return diffieHellman({
    privateKey: localPrivateKey,
    publicKey: remotePubKey,
  });
}

/**
 * 基于 X25519 共享密钥 + 双方随机 Nonce + 可选房间口令派生双向会话密钥。
 * 若房间带口令，通过 scrypt 将口令混入 HKDF Salt，使口令本身与口令哈希均不在网络中传输。
 */
export function deriveDirectionalSessionKeys(params: {
  sharedSecret: Buffer;
  clientNonceB64: string;
  serverNonceB64: string;
  roomId: string;
  pin?: string;
}): DerivedSessionKeys {
  const clientNonce = Buffer.from(params.clientNonceB64, "base64");
  const serverNonce = Buffer.from(params.serverNonceB64, "base64");
  if (clientNonce.byteLength !== 16 || serverNonce.byteLength !== 16) {
    throw new Error("Invalid handshake nonce length");
  }

  const normalizedPin = params.pin?.trim() ?? "";
  const pinSecret = normalizedPin
    ? scryptSync(normalizedPin, `my-im-pin:${params.roomId}`, 32)
    : Buffer.alloc(32, 0);

  const salt = Buffer.concat([clientNonce, serverNonce, pinSecret]);
  const c2sKey = Buffer.from(
    hkdfSync("sha256", params.sharedSecret, salt, `my-im:c2s:${params.roomId}`, 32),
  );
  const s2cKey = Buffer.from(
    hkdfSync("sha256", params.sharedSecret, salt, `my-im:s2c:${params.roomId}`, 32),
  );
  const transcriptKey = Buffer.from(
    hkdfSync("sha256", params.sharedSecret, salt, `my-im:transcript:${params.roomId}`, 32),
  );

  return { c2sKey, s2cKey, transcriptKey };
}

/** 计算握手转录认证码，绑定双方公钥与房间标识防中间人降级 */
export function computeHandshakeTranscriptMac(
  transcriptKey: Buffer,
  clientPubKeyB64: string,
  serverPubKeyB64: string,
  roomId: string,
): string {
  return createHmac("sha256", transcriptKey)
    .update(`${roomId}|${clientPubKeyB64}|${serverPubKeyB64}`, "utf8")
    .digest("base64");
}

export function verifyHandshakeTranscriptMac(
  transcriptKey: Buffer,
  clientPubKeyB64: string,
  serverPubKeyB64: string,
  roomId: string,
  receivedMacB64: string,
): boolean {
  const expected = Buffer.from(
    computeHandshakeTranscriptMac(transcriptKey, clientPubKeyB64, serverPubKeyB64, roomId),
    "base64",
  );
  const actual = Buffer.from(receivedMacB64, "base64");
  if (expected.byteLength !== actual.byteLength) return false;
  return timingSafeEqual(expected, actual);
}

function buildIv(prefix: number, seq: number): Buffer {
  const iv = Buffer.allocUnsafe(12);
  iv.writeUInt32BE(prefix, 0);
  iv.writeBigUInt64BE(BigInt(seq), 4);
  return iv;
}

function buildAad(prefix: number, seq: number): Buffer {
  const aad = Buffer.allocUnsafe(12);
  aad.writeUInt32BE(prefix, 0);
  aad.writeBigUInt64BE(BigInt(seq), 4);
  return aad;
}

/**
 * 有状态双向 AES-256-GCM 加密通道。
 * 强制校验严格单调递增序号，杜绝重放、丢帧与跨方向反射攻击。
 */
export class CipherChannel {
  private sendSeq = 0;
  private recvSeq = 0;
  private readonly sendKey: Buffer;
  private readonly recvKey: Buffer;
  private readonly sendPrefix: number;
  private readonly recvPrefix: number;

  constructor(role: "client" | "server", keys: DerivedSessionKeys) {
    if (role === "client") {
      this.sendKey = keys.c2sKey;
      this.recvKey = keys.s2cKey;
      this.sendPrefix = C2S_IV_PREFIX;
      this.recvPrefix = S2C_IV_PREFIX;
    } else {
      this.sendKey = keys.s2cKey;
      this.recvKey = keys.c2sKey;
      this.sendPrefix = S2C_IV_PREFIX;
      this.recvPrefix = C2S_IV_PREFIX;
    }
  }

  encrypt(packet: SecurePacket): EncryptedEnvelope {
    const seq = this.sendSeq++;
    const iv = buildIv(this.sendPrefix, seq);
    const aad = buildAad(this.sendPrefix, seq);
    const cipher = createCipheriv("aes-256-gcm", this.sendKey, iv);
    cipher.setAAD(aad);

    const plaintext = Buffer.from(JSON.stringify(packet), "utf8");
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
      kind: "ENC",
      seq,
      ctB64: encrypted.toString("base64"),
      tagB64: tag.toString("base64"),
    };
  }

  decrypt(envelope: EncryptedEnvelope): SecurePacket {
    if (envelope.seq !== this.recvSeq) {
      throw new Error(`Out-of-order or replayed packet seq: expected ${this.recvSeq}, got ${envelope.seq}`);
    }
    const seq = this.recvSeq;
    const iv = buildIv(this.recvPrefix, seq);
    const aad = buildAad(this.recvPrefix, seq);
    const tag = Buffer.from(envelope.tagB64, "base64");
    if (tag.byteLength !== 16) {
      throw new Error("Invalid GCM auth tag length");
    }

    const decipher = createDecipheriv("aes-256-gcm", this.recvKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);

    const ciphertext = Buffer.from(envelope.ctB64, "base64");
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    // 仅在 GCM 认证通过后推进接收序号
    this.recvSeq++;
    return JSON.parse(decrypted.toString("utf8")) as SecurePacket;
  }
}
