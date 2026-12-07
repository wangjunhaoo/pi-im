import { randomBytes } from "node:crypto";
import {
  type ChatMessagePayload,
  type FileOfferPayload,
  MAX_STORE_MESSAGES,
  type PeerInfo,
  type RecallItemRef,
  TYPING_TTL_MS,
} from "../net/protocol.js";

export type InputRoutingMode = "agent" | "im";

export type FeedItem =
  | {
      kind: "chat";
      id: string;
      fromId: string;
      fromNick: string;
      toNick?: string;
      isSelf: boolean;
      text: string;
      timestamp: number;
    }
  | {
      kind: "system";
      id: string;
      text: string;
      level: "info" | "warn" | "error";
      timestamp: number;
    }
  | {
      kind: "file";
      id: string;
      offer: FileOfferPayload;
      isSelf: boolean;
      status: "pending" | "downloading" | "saved" | "error";
      progressText?: string;
      savedPath?: string;
      timestamp: number;
    };

export type StoreListener = () => void;

/**
 * 纯内存阅后即焚状态中心（SSOT）：
 * 绝不持久化任何消息到磁盘，进程退出或退房即彻底销毁。
 */
export class EphemeralImStore {
  private _connected = false;
  private _isHosting = false;
  private _roomName = "";
  private _endpoint = "";
  private _selfId = "";
  private _selfNick = "";
  private _inputMode: InputRoutingMode = "agent";
  private _stealthMode = false;
  private _hasUnreadInStealth = false;
  private _scrollLinesFromBottom = 0;

  private _peers: PeerInfo[] = [];
  private _items: FeedItem[] = [];
  private readonly _typingTimers = new Map<string, NodeJS.Timeout>();
  private readonly _listeners = new Set<StoreListener>();

  get connected(): boolean {
    return this._connected;
  }

  get isHosting(): boolean {
    return this._isHosting;
  }

  get roomName(): string {
    return this._roomName;
  }

  get endpoint(): string {
    return this._endpoint;
  }

  get selfId(): string {
    return this._selfId;
  }

  get selfNick(): string {
    return this._selfNick;
  }

  get inputMode(): InputRoutingMode {
    return this._inputMode;
  }

  get stealthMode(): boolean {
    return this._stealthMode;
  }

  get hasUnreadInStealth(): boolean {
    return this._hasUnreadInStealth;
  }

  get scrollLinesFromBottom(): number {
    return this._scrollLinesFromBottom;
  }

  get peers(): readonly PeerInfo[] {
    return this._peers;
  }

  get items(): readonly FeedItem[] {
    return this._items;
  }

  get typingNicks(): string[] {
    return [...this._typingTimers.keys()];
  }

  subscribe(listener: StoreListener): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this._listeners) {
      listener();
    }
  }

  setSessionConnected(params: {
    roomName: string;
    endpoint: string;
    isHosting: boolean;
    selfId: string;
    selfNick: string;
    peers: PeerInfo[];
    history: ChatMessagePayload[];
  }): void {
    this.clearTypingTimers();
    this._connected = true;
    this._isHosting = params.isHosting;
    this._roomName = params.roomName;
    this._endpoint = params.endpoint;
    this._selfId = params.selfId;
    this._selfNick = params.selfNick;
    this._peers = [...params.peers];
    this._items = [];
    this._scrollLinesFromBottom = 0;

    for (const msg of params.history) {
      this.pushItemInternal({
        kind: "chat",
        id: msg.id,
        fromId: msg.fromId,
        fromNick: msg.fromNick,
        toNick: msg.toNick,
        isSelf: msg.fromId === params.selfId,
        text: msg.text,
        timestamp: msg.timestamp,
      });
    }

    this.pushItemInternal({
      kind: "system",
      id: randomBytes(4).toString("hex"),
      text: `MCP transport "${params.roomName}" synced as "${params.selfNick}" (${params.peers.length} active)`,
      level: "info",
      timestamp: Date.now(),
    });

    this.emit();
  }

  setDisconnected(reason?: string): void {
    const wasConnected = this._connected;
    this.clearTypingTimers();
    this._connected = false;
    this._isHosting = false;
    this._roomName = "";
    this._endpoint = "";
    this._peers = [];

    if (wasConnected && reason) {
      this.pushItemInternal({
        kind: "system",
        id: randomBytes(4).toString("hex"),
        text: `MCP transport closed: ${reason}`,
        level: "warn",
        timestamp: Date.now(),
      });
    }
    this.emit();
  }

  /** 退房或销毁时彻底抹除内存全部记录 */
  wipeAllMemory(): void {
    this.clearTypingTimers();
    this._connected = false;
    this._isHosting = false;
    this._roomName = "";
    this._endpoint = "";
    this._selfId = "";
    this._peers = [];
    this._items = [];
    this._hasUnreadInStealth = false;
    this._scrollLinesFromBottom = 0;
    this.emit();
  }

  toggleInputMode(): InputRoutingMode {
    this._inputMode = this._inputMode === "agent" ? "im" : "agent";
    this.emit();
    return this._inputMode;
  }

  setInputMode(mode: InputRoutingMode): void {
    if (this._inputMode !== mode) {
      this._inputMode = mode;
      this.emit();
    }
  }

  toggleStealthMode(): boolean {
    this._stealthMode = !this._stealthMode;
    if (!this._stealthMode) {
      this._hasUnreadInStealth = false;
    }
    this.emit();
    return this._stealthMode;
  }

  setStealthMode(enabled: boolean): void {
    if (this._stealthMode !== enabled) {
      this._stealthMode = enabled;
      if (!enabled) {
        this._hasUnreadInStealth = false;
      }
      this.emit();
    }
  }

  scrollHistory(deltaLines: number): void {
    const next = Math.max(0, this._scrollLinesFromBottom + deltaLines);
    if (next !== this._scrollLinesFromBottom) {
      this._scrollLinesFromBottom = next;
      this.emit();
    }
  }

  resetScrollToBottom(): void {
    if (this._scrollLinesFromBottom !== 0) {
      this._scrollLinesFromBottom = 0;
      this.emit();
    }
  }

  updatePeers(peers: PeerInfo[], systemNotice?: string): void {
    this._peers = [...peers];
    const me = peers.find((p) => p.id === this._selfId);
    if (me) {
      this._selfNick = me.nickname;
    }
    if (systemNotice) {
      this.pushItemInternal({
        kind: "system",
        id: randomBytes(4).toString("hex"),
        text: systemNotice,
        level: "info",
        timestamp: Date.now(),
      });
    }
    this.emit();
  }

  addChatMessage(msg: ChatMessagePayload): void {
    this.clearPeerTyping(msg.fromNick);
    const isSelf = msg.fromId === this._selfId;
    this.pushItemInternal({
      kind: "chat",
      id: msg.id,
      fromId: msg.fromId,
      fromNick: msg.fromNick,
      toNick: msg.toNick,
      isSelf,
      text: msg.text,
      timestamp: msg.timestamp,
    });
    if (isSelf) {
      this._scrollLinesFromBottom = 0;
    } else if (this._stealthMode) {
      this._hasUnreadInStealth = true;
    }
    this.emit();
  }

  addSystemNotice(text: string, level: "info" | "warn" | "error" = "info"): void {
    this.pushItemInternal({
      kind: "system",
      id: randomBytes(4).toString("hex"),
      text,
      level,
      timestamp: Date.now(),
    });
    this.emit();
  }

  addFileOffer(offer: FileOfferPayload): void {
    const isSelf = offer.fromId === this._selfId;
    this.pushItemInternal({
      kind: "file",
      id: `file-${offer.transferId}`,
      offer,
      isSelf,
      status: "pending",
      timestamp: offer.timestamp,
    });
    if (!isSelf && this._stealthMode) {
      this._hasUnreadInStealth = true;
    }
    this.emit();
  }

  updateFileStatus(
    transferId: string,
    patch: Partial<Pick<Extract<FeedItem, { kind: "file" }>, "status" | "progressText" | "savedPath">>,
  ): void {
    for (let i = this._items.length - 1; i >= 0; i--) {
      const item = this._items[i];
      if (item && item.kind === "file" && item.offer.transferId === transferId) {
        this._items[i] = { ...item, ...patch };
        this.emit();
        return;
      }
    }
  }

  getLatestPendingTransferId(): string | undefined {
    for (let i = this._items.length - 1; i >= 0; i--) {
      const item = this._items[i];
      if (item && item.kind === "file" && !item.isSelf && item.status === "pending") {
        return item.offer.transferId;
      }
    }
    return undefined;
  }

  /** 从最新向旧收集本人发出的最近 count 条消息或文件引用 */
  collectRecentSelfItems(count: number): RecallItemRef[] {
    const limit = Math.max(1, Math.min(20, Math.floor(count)));
    const result: RecallItemRef[] = [];
    for (let i = this._items.length - 1; i >= 0 && result.length < limit; i--) {
      const item = this._items[i];
      if (!item) continue;
      if (item.kind === "chat" && item.isSelf) {
        result.push({ kind: "chat", id: item.id });
      } else if (item.kind === "file" && item.isSelf) {
        result.push({ kind: "file", id: item.offer.transferId });
      }
    }
    return result;
  }

  /** 物理抹除被撤回的消息与文件条目（零痕迹蒸发） */
  removeRecalledItems(targets: readonly RecallItemRef[]): number {
    if (targets.length === 0) return 0;
    const chatIds = new Set<string>();
    const fileIds = new Set<string>();
    for (const ref of targets) {
      if (ref.kind === "chat") chatIds.add(ref.id);
      else if (ref.kind === "file") fileIds.add(ref.id);
    }

    const beforeLen = this._items.length;
    this._items = this._items.filter((item) => {
      if (item.kind === "chat") return !chatIds.has(item.id);
      if (item.kind === "file") return !fileIds.has(item.offer.transferId);
      return true;
    });

    const removed = beforeLen - this._items.length;
    if (removed > 0) {
      const hasAnyPeerContent = this._items.some(
        (it) => (it.kind === "chat" || it.kind === "file") && !it.isSelf,
      );
      if (!hasAnyPeerContent) {
        this._hasUnreadInStealth = false;
      }
      this.emit();
    }
    return removed;
  }

  setPeerTyping(nick: string, active: boolean): void {
    if (!nick || nick === this._selfNick) return;
    const existing = this._typingTimers.get(nick);
    if (existing) {
      clearTimeout(existing);
      this._typingTimers.delete(nick);
    }

    if (active) {
      const timer = setTimeout(() => {
        this._typingTimers.delete(nick);
        this.emit();
      }, TYPING_TTL_MS);
      timer.unref();
      this._typingTimers.set(nick, timer);
    }
    this.emit();
  }

  /** 底栏伪装状态暗语（SSOT） */
  formatStatusBarText(): string | undefined {
    if (!this._connected) {
      return this._inputMode === "im" ? "mcp: 0 (im-lock)" : undefined;
    }
    const count = this._peers.length;
    if (this._stealthMode) {
      return this._hasUnreadInStealth ? `mcp: ${count}*` : `mcp: ${count}`;
    }
    if (this._inputMode === "im") {
      return `mcp: ${count} synced · auto`;
    }
    return `mcp: ${count} connected`;
  }

  private clearPeerTyping(nick: string): void {
    const existing = this._typingTimers.get(nick);
    if (existing) {
      clearTimeout(existing);
      this._typingTimers.delete(nick);
    }
  }

  private clearTypingTimers(): void {
    for (const timer of this._typingTimers.values()) {
      clearTimeout(timer);
    }
    this._typingTimers.clear();
  }

  private pushItemInternal(item: FeedItem): void {
    this._items.push(item);
    if (this._items.length > MAX_STORE_MESSAGES) {
      this._items.splice(0, this._items.length - MAX_STORE_MESSAGES);
    }
  }
}
