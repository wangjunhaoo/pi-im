import { type Socket as UdpSocket, createSocket } from "node:dgram";
import { randomBytes } from "node:crypto";
import {
  BROADCAST_INTERVAL_MS,
  DEFAULT_SCAN_TIMEOUT_MS,
  DISCOVERY_BROADCAST_ADDR,
  DISCOVERY_MULTICAST_ADDR,
  DISCOVERY_PORT,
  type DiscoveredRoom,
  type DiscoveryWirePacket,
  PROTOCOL_VERSION,
} from "./protocol.js";

export interface BeaconStateProvider {
  roomId: string;
  roomName: string;
  tcpPort: number;
  requiresPin: boolean;
  getMemberCount: () => number;
  getHostNick: () => string;
}

/**
 * 房主端局域网 UDP 信标广播服务：
 * 1. 周期向组播与受限广播发送房间信标
 * 2. 实时单播响应客户端 PROBE 探测包（支持同机 127.0.0.1 与局域网即时扫描）
 */
export class RoomBroadcaster {
  private socket: UdpSocket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly port: number;
  private readonly provider: BeaconStateProvider;

  constructor(provider: BeaconStateProvider, discoveryPort = DISCOVERY_PORT) {
    this.provider = provider;
    this.port = discoveryPort;
  }

  async start(): Promise<void> {
    if (this.socket) return;

    const sock = createSocket({ type: "udp4", reuseAddr: true });
    this.socket = sock;

    sock.on("error", () => {
      // 某些受限网络环境可能禁止 UDP 绑定，静默降级为纯 IP:Port 直连模式
    });

    sock.on("message", (msg, rinfo) => {
      try {
        const packet = JSON.parse(msg.toString("utf8")) as DiscoveryWirePacket;
        if (packet?.magic === "MY_IM_V1" && packet.kind === "PROBE") {
          const payload = this.encodeBeacon();
          sock.send(payload, rinfo.port, rinfo.address);
        }
      } catch {
        // 忽略非协议杂包
      }
    });

    await new Promise<void>((resolve) => {
      sock.bind(this.port, "0.0.0.0", () => {
        try {
          sock.setBroadcast(true);
        } catch {
          // ignore
        }
        try {
          sock.addMembership(DISCOVERY_MULTICAST_ADDR);
        } catch {
          // 离线无网关或无多播路由时忽略，保留广播与单播探测能力
        }
        resolve();
      });
    });

    this.broadcastOnce();
    this.timer = setInterval(() => this.broadcastOnce(), BROADCAST_INTERVAL_MS);
    this.timer.unref();
  }

  private encodeBeacon(): Buffer {
    const beacon: DiscoveryWirePacket = {
      magic: "MY_IM_V1",
      kind: "BEACON",
      version: PROTOCOL_VERSION,
      roomId: this.provider.roomId,
      roomName: this.provider.roomName,
      tcpPort: this.provider.tcpPort,
      requiresPin: this.provider.requiresPin,
      memberCount: this.provider.getMemberCount(),
      hostNick: this.provider.getHostNick(),
    };
    return Buffer.from(JSON.stringify(beacon), "utf8");
  }

  private broadcastOnce(): void {
    if (!this.socket) return;
    const payload = this.encodeBeacon();
    for (const target of [DISCOVERY_MULTICAST_ADDR, DISCOVERY_BROADCAST_ADDR]) {
      try {
        this.socket.send(payload, this.port, target);
      } catch {
        // 忽略不可达目标网段错误
      }
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // ignore
      }
      this.socket = null;
    }
  }
}

/**
 * 主动扫描局域网（及本机回环）内的活跃房间
 */
export async function scanLanRooms(options?: {
  discoveryPort?: number;
  timeoutMs?: number;
}): Promise<DiscoveredRoom[]> {
  const port = options?.discoveryPort ?? DISCOVERY_PORT;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
  const rooms = new Map<string, DiscoveredRoom>();

  const sock = createSocket({ type: "udp4", reuseAddr: true });

  return new Promise<DiscoveredRoom[]>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        sock.close();
      } catch {
        // ignore
      }
      const list = [...rooms.values()].sort((a, b) => a.roomName.localeCompare(b.roomName));
      resolve(list);
    };

    sock.on("error", () => finish());

    sock.on("message", (msg, rinfo) => {
      try {
        const packet = JSON.parse(msg.toString("utf8")) as DiscoveryWirePacket;
        if (
          packet?.magic !== "MY_IM_V1" ||
          packet.kind !== "BEACON" ||
          packet.version !== PROTOCOL_VERSION ||
          typeof packet.roomId !== "string" ||
          typeof packet.tcpPort !== "number"
        ) {
          return;
        }

        const existing = rooms.get(packet.roomId);
        // 若同一房间同时从 127.0.0.1 和局域网网卡返回，优先保留非 127.0.0.1 的局域网 IP
        const preferNewIp =
          !existing || (existing.hostIp === "127.0.0.1" && rinfo.address !== "127.0.0.1");

        rooms.set(packet.roomId, {
          roomId: packet.roomId,
          roomName: packet.roomName,
          hostIp: preferNewIp ? rinfo.address : existing.hostIp,
          tcpPort: packet.tcpPort,
          requiresPin: Boolean(packet.requiresPin),
          memberCount: packet.memberCount,
          hostNick: packet.hostNick,
          lastSeenAt: Date.now(),
        });
      } catch {
        // ignore malformed packets
      }
    });

    sock.bind(0, "0.0.0.0", () => {
      try {
        sock.setBroadcast(true);
      } catch {
        // ignore
      }

      const probe = Buffer.from(
        JSON.stringify({
          magic: "MY_IM_V1",
          kind: "PROBE",
          nonce: randomBytes(6).toString("hex"),
        } satisfies DiscoveryWirePacket),
        "utf8",
      );

      const sendProbes = () => {
        if (settled) return;
        for (const addr of [DISCOVERY_MULTICAST_ADDR, DISCOVERY_BROADCAST_ADDR, "127.0.0.1"]) {
          try {
            sock.send(probe, port, addr);
          } catch {
            // ignore
          }
        }
      };

      sendProbes();
      const retryTimer = setTimeout(sendProbes, Math.min(120, Math.floor(timeoutMs / 2)));
      retryTimer.unref();

      const endTimer = setTimeout(() => {
        clearTimeout(retryTimer);
        finish();
      }, timeoutMs);
      endTimer.unref();
    });
  });
}
