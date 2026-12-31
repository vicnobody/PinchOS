import type { Envelope, Transport } from '@pinch-os/shared';

export class WsTransport implements Transport {
  readonly localId: string;
  private _status: Transport['status'] = 'idle';
  private _lastError = '';
  private ws: WebSocket | null = null;
  private messageHandlers = new Set<(msg: Envelope) => void>();
  private statusHandlers = new Set<(status: Transport['status']) => void>();
  private reconnectTimer: number | null = null;
  private connectTimeoutTimer: number | null = null;
  private shouldReconnect = false;
  private lastRoomId = '';
  private lastEndpoint = '';

  constructor(localId: string) {
    this.localId = localId;
  }

  get status(): Transport['status'] {
    return this._status;
  }

  get lastError(): string {
    return this._lastError;
  }

  private setStatus(next: Transport['status']): void {
    if (this._status === next) return;
    this._status = next;
    for (const h of this.statusHandlers) {
      h(next);
    }
  }

  connect(roomId: string, endpoint: string): Promise<void> {
    this.lastRoomId = roomId;
    this.lastEndpoint = endpoint;
    this.shouldReconnect = true;
    return this.openSocket();
  }

  retryNow(): void {
    if (!this.lastEndpoint || !this.lastRoomId) return;
    this.shouldReconnect = true;
    this.openSocket().catch(() => {});
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connectTimeoutTimer !== null) {
      window.clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = null;
    }
  }

  private openSocket(): Promise<void> {
    this.clearTimers();
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close();
      } catch {
        // ignore
      }
    }

    this._lastError = '';
    this.setStatus('connecting');

    return new Promise((resolve, reject) => {
      const sep = this.lastEndpoint.includes('?') ? '&' : '?';
      const url = `${this.lastEndpoint}${sep}room=${encodeURIComponent(this.lastRoomId)}&deviceId=${encodeURIComponent(this.localId)}`;

      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch (err) {
        this._lastError = err instanceof Error ? err.message : 'WebSocket 建立失敗';
        this.setStatus('closed');
        reject(err);
        return;
      }
      this.ws = ws;

      let settled = false;

      // Guard against mobile Safari/Chrome hanging indefinitely in CONNECTING state
      this.connectTimeoutTimer = window.setTimeout(() => {
        if (this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
          this._lastError = '連線逾時';
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
      }, 5000);

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        this.clearTimers();
        this._lastError = '';
        this.setStatus('open');
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      ws.addEventListener('message', (ev) => {
        if (this.ws !== ws) return;
        try {
          const parsed = JSON.parse(String(ev.data)) as Envelope;
          if (parsed && parsed.v === 1 && typeof parsed.type === 'string') {
            for (const h of this.messageHandlers) {
              h(parsed);
            }
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws) return;
        this._lastError = `無法連上 ${this.lastEndpoint}`;
        if (!settled) {
          settled = true;
          reject(new Error(this._lastError));
        }
      });

      ws.addEventListener('close', (ev) => {
        if (this.ws !== ws) return;
        this.clearTimers();
        this.ws = null;
        if (!this._lastError && ev.code !== 1000) {
          this._lastError = `中斷 (${ev.code})`;
        }
        this.setStatus('closed');
        if (this.shouldReconnect) {
          this.reconnectTimer = window.setTimeout(() => {
            this.openSocket().catch(() => {
              // retry will re-trigger on close
            });
          }, 1500);
        }
      });
    });
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.clearTimers();
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close(1000, 'client_disconnect');
      } catch {
        // ignore
      }
    }
    this.setStatus('closed');
  }

  send(msg: Envelope, opts?: { reliable?: boolean; targetId?: string }): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const payload = opts?.targetId ? { ...msg, targetId: opts.targetId } : msg;
    this.ws.send(JSON.stringify(payload));
  }

  onMessage(handler: (msg: Envelope) => void): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onStatus(handler: (status: Transport['status']) => void): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }
}

export function buildWsEndpoint(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}
