import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { RoomClient } from "../src/net/client.js";
import { scanLanRooms } from "../src/net/discovery.js";
import type { ChatMessagePayload, FileOfferPayload } from "../src/net/protocol.js";
import { RoomServer } from "../src/net/server.js";

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 4000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error("Timed out waiting for condition"));
        return;
      }
      setTimeout(check, 20);
    };
    check();
  });
}

describe("RoomServer, RoomClient, UDP discovery & encrypted file transfer", () => {
  const servers: RoomServer[] = [];
  const clients: RoomClient[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) {
      c.disconnect();
    }
    for (const s of servers.splice(0)) {
      await s.stop();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers hosted room via UDP probe and enforces PIN authentication", async () => {
    const testDiscoveryPort = 43900 + Math.floor(Math.random() * 500);
    const server = new RoomServer({
      roomName: "alpha-core",
      pin: "9527",
      enableDiscovery: true,
      discoveryPort: testDiscoveryPort,
    });
    servers.push(server);
    const tcpPort = await server.start();

    const found = await scanLanRooms({
      discoveryPort: testDiscoveryPort,
      timeoutMs: 300,
    });
    const match = found.find((r) => r.roomId === server.roomId);
    expect(match).toBeDefined();
    expect(match?.roomName).toBe("alpha-core");
    expect(match?.tcpPort).toBe(tcpPort);
    expect(match?.requiresPin).toBe(true);

    // 不传 PIN 应报 PIN_REQUIRED
    const badNoPin = new RoomClient();
    clients.push(badNoPin);
    await expect(
      badNoPin.connect({ host: "127.0.0.1", port: tcpPort, nickname: "bob" }),
    ).rejects.toThrow("PIN_REQUIRED");

    // 错误 PIN 应认证失败断开
    const badWrongPin = new RoomClient();
    clients.push(badWrongPin);
    await expect(
      badWrongPin.connect({
        host: "127.0.0.1",
        port: tcpPort,
        nickname: "bob",
        pin: "0000",
      }),
    ).rejects.toThrow(/Authentication failed/);

    // 正确 PIN 成功进房
    const goodClient = new RoomClient();
    clients.push(goodClient);
    await goodClient.connect({
      host: "127.0.0.1",
      port: tcpPort,
      nickname: "bob",
      pin: "9527",
    });
    expect(goodClient.connected).toBe(true);
    expect(goodClient.nickname).toBe("bob");
  });

  it("routes group chats, deduplicates nicknames, isolates DMs, and syncs bounded history", async () => {
    const server = new RoomServer({
      roomName: "backend-sync",
      enableDiscovery: false,
    });
    servers.push(server);
    const port = await server.start();

    const aliceMsgs: ChatMessagePayload[] = [];
    const alice2Msgs: ChatMessagePayload[] = [];
    const charlieMsgs: ChatMessagePayload[] = [];

    const alice = new RoomClient();
    const aliceDup = new RoomClient();
    const charlie = new RoomClient();
    clients.push(alice, aliceDup, charlie);

    await alice.connect({
      host: "127.0.0.1",
      port,
      nickname: "alice",
      events: { onMessage: (m) => aliceMsgs.push(m) },
    });
    await aliceDup.connect({
      host: "127.0.0.1",
      port,
      nickname: "alice",
      events: { onMessage: (m) => alice2Msgs.push(m) },
    });
    await charlie.connect({
      host: "127.0.0.1",
      port,
      nickname: "charlie",
      events: { onMessage: (m) => charlieMsgs.push(m) },
    });

    // 重名自动分配 alice-2
    expect(alice.nickname).toBe("alice");
    expect(aliceDup.nickname).toBe("alice-2");

    // 群聊消息全员可见
    alice.sendChat("中午点咖啡吗？");
    await waitForCondition(() => charlieMsgs.length === 1 && alice2Msgs.length === 1);
    expect(charlieMsgs[0]?.text).toBe("中午点咖啡吗？");

    // 私聊消息（alice -> charlie）绝不泄露给 alice-2
    alice.sendChat("别告诉别人，下午四点发版", "charlie");
    await waitForCondition(() => charlieMsgs.length === 2 && aliceMsgs.length === 2);
    expect(charlieMsgs[1]?.toNick).toBe("charlie");
    expect(alice2Msgs).toHaveLength(1);

    // 新进房的 dave 只能同步到公开群聊历史，绝不能在历史记录里看到之前 alice 给 charlie 的私聊
    let daveHistory: ChatMessagePayload[] = [];
    const dave = new RoomClient();
    clients.push(dave);
    await dave.connect({
      host: "127.0.0.1",
      port,
      nickname: "dave",
      events: {
        onWelcome: (info) => {
          daveHistory = info.history;
        },
      },
    });
    expect(daveHistory).toHaveLength(1);
    expect(daveHistory[0]?.text).toBe("中午点咖啡吗？");
  });

  it("streams multi-chunk binary files with SHA-256 verification and blocks unauthorized DM file claim", async () => {
    const server = new RoomServer({
      roomName: "artifact-transfer",
      enableDiscovery: false,
    });
    servers.push(server);
    const port = await server.start();

    const dirSender = mkdtempSync(join(tmpdir(), "my-im-sender-"));
    const dirReceiver = mkdtempSync(join(tmpdir(), "my-im-recv-"));
    tempDirs.push(dirSender, dirReceiver);

    // 构造 165KB 随机二进制文件（跨 3 个 64KB 分块）
    const originalData = randomBytes(165 * 1024);
    const expectedSha = createHash("sha256").update(originalData).digest("hex");
    const srcPath = join(dirSender, "hotfix.patch");
    writeFileSync(srcPath, originalData);

    // 在接收目录预置一个同名文件以验证防覆盖自动重命名 `hotfix (1).patch`
    writeFileSync(join(dirReceiver, "hotfix.patch"), "existing-local-file");

    let bobOffer: FileOfferPayload | undefined;
    let bobSavedPath: string | undefined;
    let eveErrors: string[] = [];

    const alice = new RoomClient();
    const bob = new RoomClient();
    const eve = new RoomClient();
    clients.push(alice, bob, eve);

    await alice.connect({ host: "127.0.0.1", port, nickname: "alice" });
    await bob.connect({
      host: "127.0.0.1",
      port,
      nickname: "bob",
      events: {
        onFileOffer: (offer) => {
          bobOffer = offer;
        },
        onFileSaved: (_id, savedPath) => {
          bobSavedPath = savedPath;
        },
      },
    });
    await eve.connect({
      host: "127.0.0.1",
      port,
      nickname: "eve",
      events: {
        onError: (code) => eveErrors.push(code),
      },
    });

    // Alice 私发文件给 Bob
    const sentOffer = await alice.offerFile(srcPath, "bob");
    await waitForCondition(() => bobOffer !== undefined);
    expect(bobOffer?.transferId).toBe(sentOffer.transferId);

    // 模拟第三方 Eve 试图非法构造或冒领私发文件（通过手动塞入 offer 测试服务端 FORBIDDEN 校验）
    (eve as unknown as { incomingOffers: Map<string, FileOfferPayload> }).incomingOffers.set(
      sentOffer.transferId,
      sentOffer,
    );
    eve.acceptFile(sentOffer.transferId, dirReceiver);
    await waitForCondition(() => eveErrors.includes("FORBIDDEN"));

    // Bob 合法接收文件
    bob.acceptFile(sentOffer.transferId, dirReceiver);
    await waitForCondition(() => bobSavedPath !== undefined);

    expect(bobSavedPath).toBe(join(dirReceiver, "hotfix (1).patch"));
    const receivedBytes = readFileSync(bobSavedPath!);
    const actualSha = createHash("sha256").update(receivedBytes).digest("hex");
    expect(actualSha).toBe(expectedSha);
    // 确认原同名文件未被破坏
    expect(readFileSync(join(dirReceiver, "hotfix.patch"), "utf8")).toBe("existing-local-file");
  });
});
