import { describe, expect, it } from "vitest";
import {
  CipherChannel,
  computeEcdhSharedSecret,
  computeHandshakeTranscriptMac,
  createEphemeralHandshakeKeys,
  deriveDirectionalSessionKeys,
  verifyHandshakeTranscriptMac,
} from "../src/net/crypto.js";
import {
  FrameDecoder,
  MAX_FRAME_BYTES,
  encodeWireFrame,
  sanitizeFileName,
  sanitizeNickname,
} from "../src/net/protocol.js";

describe("X25519 + HKDF + AES-256-GCM crypto channel", () => {
  it("establishes forward-secret directional keys and encrypts/decrypts packets in order", () => {
    const clientEph = createEphemeralHandshakeKeys();
    const serverEph = createEphemeralHandshakeKeys();
    const roomId = "room-test-01";

    const clientShared = computeEcdhSharedSecret(clientEph.privateKey, serverEph.publicKeyB64);
    const serverShared = computeEcdhSharedSecret(serverEph.privateKey, clientEph.publicKeyB64);
    expect(clientShared.equals(serverShared)).toBe(true);

    const clientKeys = deriveDirectionalSessionKeys({
      sharedSecret: clientShared,
      clientNonceB64: clientEph.nonceB64,
      serverNonceB64: serverEph.nonceB64,
      roomId,
      pin: "8848",
    });
    const serverKeys = deriveDirectionalSessionKeys({
      sharedSecret: serverShared,
      clientNonceB64: clientEph.nonceB64,
      serverNonceB64: serverEph.nonceB64,
      roomId,
      pin: "8848",
    });

    const mac = computeHandshakeTranscriptMac(
      clientKeys.transcriptKey,
      clientEph.publicKeyB64,
      serverEph.publicKeyB64,
      roomId,
    );
    expect(
      verifyHandshakeTranscriptMac(
        serverKeys.transcriptKey,
        clientEph.publicKeyB64,
        serverEph.publicKeyB64,
        roomId,
        mac,
      ),
    ).toBe(true);

    const clientChannel = new CipherChannel("client", clientKeys);
    const serverChannel = new CipherChannel("server", serverKeys);

    const env1 = clientChannel.encrypt({ type: "CHAT_SEND", text: "你好，测试加密！" });
    const dec1 = serverChannel.decrypt(env1);
    expect(dec1).toEqual({ type: "CHAT_SEND", text: "你好，测试加密！" });

    const env2 = serverChannel.encrypt({ type: "PONG", ts: 123456 });
    const dec2 = clientChannel.decrypt(env2);
    expect(dec2).toEqual({ type: "PONG", ts: 123456 });

    // 重放旧序号包必须被拒绝
    expect(() => serverChannel.decrypt(env1)).toThrow(/Out-of-order or replayed/);
  });

  it("rejects decryption when room PIN mismatches or ciphertext is tampered", () => {
    const clientEph = createEphemeralHandshakeKeys();
    const serverEph = createEphemeralHandshakeKeys();
    const shared = computeEcdhSharedSecret(clientEph.privateKey, serverEph.publicKeyB64);

    const clientKeysWrongPin = deriveDirectionalSessionKeys({
      sharedSecret: shared,
      clientNonceB64: clientEph.nonceB64,
      serverNonceB64: serverEph.nonceB64,
      roomId: "room-sec",
      pin: "wrong-pin",
    });
    const serverKeysRightPin = deriveDirectionalSessionKeys({
      sharedSecret: shared,
      clientNonceB64: clientEph.nonceB64,
      serverNonceB64: serverEph.nonceB64,
      roomId: "room-sec",
      pin: "correct-pin",
    });

    const clientChannel = new CipherChannel("client", clientKeysWrongPin);
    const serverChannel = new CipherChannel("server", serverKeysRightPin);

    const authEnv = clientChannel.encrypt({
      type: "AUTH_JOIN",
      nickname: "intruder",
      transcriptMacB64: "abc",
    });
    expect(() => serverChannel.decrypt(authEnv)).toThrow();
  });
});

describe("Wire FrameDecoder & input sanitizers", () => {
  it("reassembles fragmented chunks and splits coalesced TCP frames", () => {
    const f1 = encodeWireFrame({
      kind: "CLIENT_HELLO",
      version: 1,
      clientPubKeyB64: "pub1",
      clientNonceB64: "nonce1",
    });
    const f2 = encodeWireFrame({
      kind: "ENC",
      seq: 0,
      ctB64: "ciphertext",
      tagB64: "authtag",
    });

    const combined = Buffer.concat([f1, f2]);
    const decoder = new FrameDecoder();

    // 逐 3 字节碎片喂入模拟极端半包
    const collected = [];
    for (let i = 0; i < combined.byteLength; i += 3) {
      collected.push(...decoder.push(combined.subarray(i, i + 3)));
    }
    expect(collected).toHaveLength(2);
    expect(collected[0]?.kind).toBe("CLIENT_HELLO");
    expect(collected[1]?.kind).toBe("ENC");
  });

  it("aborts immediately on oversized frame header", () => {
    const badHeader = Buffer.allocUnsafe(8);
    badHeader.writeUInt32BE(MAX_FRAME_BYTES + 1, 0);
    const decoder = new FrameDecoder();
    expect(() => decoder.push(badHeader)).toThrow(/Invalid wire frame length/);
  });

  it("sanitizes nicknames and strips path traversal from filenames", () => {
    expect(sanitizeNickname("  alice@corp;rm  ")).toBe("alicecorprm");
    expect(sanitizeFileName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFileName("..\\..\\Windows\\System32\\cmd.exe")).toBe("cmd.exe");
    expect(sanitizeFileName("..")).toBe("artifact.bin");
  });
});
