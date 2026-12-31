import {
  BALL_COUNT,
  BallsSimulation,
  NtpClockSync,
  PinchPairBuffer,
  PoseGraph,
  SPRITE_COUNT,
  SpritesSimulation,
  buildClosedFieldWalls,
  clampDesktopCardMove,
  clampPaddlePosition,
  createInitialPongState,
  cssPxPerMmFromPpi,
  getBallMeta,
  getSpriteMeta,
  localCssToWorld,
  localPortalSpan,
  stepPongState,
  syncPongToTopology,
  worldToLocalCss,
  type AppId,
  type BallsAppState,
  type BezelMode,
  type CursorState,
  type DesktopAppState,
  type Edge,
  type EdgePinchPayload,
  type Envelope,
  type HelloPayload,
  type MessageBusPayload,
  type PingPayload,
  type Platform,
  type PongAppState,
  type PongImpactEvent,
  type PongPayload,
  type Portal,
  type RoomStatePayload,
  type ScreenMetrics,
  type SpritesAppState,
  type StitchDeviceSpec,
  type StitchMatchPayload,
  type TopologyNode,
  type TopologyUpdatePayload,
  type TouchFieldInput,
  type UnstitchPayload,
  type Vec2,
  type WorldSnapshotPayload,
} from '@pinch-os/shared';
import { WsTransport, buildWsEndpoint } from '../transport/wsTransport';
import { soundEngine } from './audio';
import { measureViewportScreen, openCalibrationModal } from './calibration';

export interface PinchShellOptions {
  container: HTMLElement;
  roomId: string;
  deviceId: string;
  deviceName: string;
  roleHint?: 'host' | 'peer' | 'auto';
  embedded?: boolean;
  simulatedScreenMm?: { widthMm: number; heightMm: number; bezelMm?: number };
  onExit?: () => void;
  onShowQr?: (roomId: string) => void;
  onStatusChange?: (info: ShellStatusSnapshot) => void;
}

export interface ShellStatusSnapshot {
  wsStatus: string;
  isHost: boolean;
  peerCount: number;
  stitched: boolean;
  rttMs: number;
  offsetMs: number;
  activeAppId: AppId;
  bezelMode: BezelMode;
  topology: TopologyUpdatePayload;
}

interface SparkParticle {
  xMm: number;
  yMm: number;
  vxMm: number;
  vyMm: number;
  life: number;
  maxLife: number;
  color: string;
  sizeMm: number;
}

interface ActiveStitchMemory {
  deviceA: string;
  deviceB: string;
  edgeA: Edge;
  edgeB: Edge;
  offsetA: number;
  offsetB: number;
  portalId: string;
}

interface BufferedSnapshot {
  hostTimeMs: number;
  receivedAtLocalMs: number;
  snapshot: WorldSnapshotPayload;
}

const EDGE_STRIP_MM = 12;
const SIM_HZ = 60;
const SNAPSHOT_MS = 40; // 25 Hz
const INTERP_DELAY_MS = 60;
const MAX_EXTRAP_MS = 50;

function detectPlatform(): Platform {
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'ios';
  // iPadOS Safari reports Macintosh UA with multi-touch support
  if (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return 'web';
}

function randomId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}`;
}

export class PinchShellClient {
  private readonly opts: PinchShellOptions;
  private readonly transport: WsTransport;
  private readonly ntp = new NtpClockSync();
  private readonly pairBuffer = new PinchPairBuffer({ maxDeltaMs: 400, ttlMs: 500 });

  private rootEl!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private ctx!: CanvasRenderingContext2D;
  private toastEl!: HTMLElement;
  private statusDotEl!: HTMLElement;
  private statusTextEl!: HTMLElement;
  private dockEl!: HTMLElement;

  private seq = 1;
  private impactSeq = 1;
  private screen: ScreenMetrics;
  private hostId: string;
  private peers: RoomStatePayload['peers'] = [];
  private poseGraph: PoseGraph;

  private bezelMode: BezelMode = 'physical';
  private activeAppId: AppId = 'balls';
  private topology: TopologyUpdatePayload;

  // Authoritative Host state
  private simTick = 0;
  private desktopState: DesktopAppState;
  private pongState: PongAppState;
  private ballsSim: BallsSimulation;
  private spritesSim: SpritesSimulation;
  private cursors: Record<string, CursorState> = {};
  private paddleInputs: Record<string, number> = {};
  private lastSnapshotSentMs = 0;
  private lastKeyframeSentMs = 0;

  // Peer interpolation state
  private snapshotBuffer: BufferedSnapshot[] = [];
  private localPaddlePosMm: number | null = null;
  private localTouchField: TouchFieldInput | null = null;
  private lastPaddleSendMs = 0;
  private lastCursorSendMs = 0;
  private lastNudgeSendMs = 0;
  private lastTouchFieldSendMs = 0;

  // Local pointer & pinch visual state
  private activePointerId: number | null = null;
  private pointerMode: 'none' | 'pinch' | 'nudge' | 'paddle' | 'card' | 'field' = 'none';
  private activePinchVisual: {
    pinchId: string;
    edge: Edge;
    offsetMm: number;
    startedAtMs: number;
    timedOut: boolean;
  } | null = null;
  private nudgeStartOffsetMm = 0;
  private nudgeEdge: Edge | null = null;
  private lastSeamTapMs = 0;

  // Visual FX
  private sparks: SparkParticle[] = [];
  private ballTrail: Array<{ xMm: number; yMm: number; atMs: number }> = [];
  private seenImpactIds = new Set<number>();
  private seamFlashUntilMs = 0;
  private toastTimer: number | null = null;

  // Timers & cleanup
  private rafId: number | null = null;
  private simTimer: number | null = null;
  private pingTimer: number | null = null;
  private burstTimers: number[] = [];
  private lastRenderMs = performance.now();
  private lastSimMs = performance.now();
  private destroyed = false;
  private wakeLock: { release?: () => Promise<void> } | null = null;
  private unsubTransport: Array<() => void> = [];
  private cleanupListeners: Array<() => void> = [];

  constructor(opts: PinchShellOptions) {
    this.opts = opts;
    this.hostId = opts.deviceId;
    this.transport = new WsTransport(opts.deviceId);

    this.buildDom();
    this.screen = measureViewportScreen(this.rootEl, opts.simulatedScreenMm);

    const mySpec = this.buildLocalSpec();
    this.poseGraph = new PoseGraph(mySpec, this.bezelMode);
    this.topology = this.poseGraph.buildTopology();
    this.desktopState = this.createDefaultDesktopState(this.topology);
    this.pongState = createInitialPongState(this.topology);
    this.ballsSim = new BallsSimulation(this.topology, BALL_COUNT);
    this.spritesSim = new SpritesSimulation(this.topology, SPRITE_COUNT);

    this.renderDock();
    this.bindInputListeners();
    this.bindLifecycleListeners();
    this.bindTransport();
    this.resizeCanvas();
    this.startLoops();
    this.connect();
  }

  get deviceId(): string {
    return this.opts.deviceId;
  }

  get isHost(): boolean {
    return this.hostId === this.opts.deviceId;
  }

  get isInTopology(): boolean {
    return Boolean(this.topology?.nodes.some((n) => n.deviceId === this.opts.deviceId));
  }

  get isStitched(): boolean {
    return Boolean(
      this.topology &&
        this.topology.portals.length > 0 &&
        this.topology.nodes.length >= 2 &&
        this.isInTopology
    );
  }

  syncedNow(): number {
    return this.ntp.syncedNow(Date.now());
  }

  private buildLocalSpec(): StitchDeviceSpec {
    return {
      deviceId: this.opts.deviceId,
      deviceName: this.opts.deviceName,
      platform: detectPlatform(),
      widthMm: this.screen.widthMm,
      heightMm: this.screen.heightMm,
      rotationDeg: 0,
      bezelMm: { ...this.screen.bezelMm },
      safeAreaMm: { ...this.screen.safeAreaMm },
    };
  }

  private createDefaultDesktopState(topo: TopologyUpdatePayload): DesktopAppState {
    const n = topo.nodes[0];
    return {
      card: {
        xMm: n.originMm.x + n.widthMm / 2,
        yMm: n.originMm.y + n.heightMm / 2,
        widthMm: 26,
        heightMm: 18,
        color: '#22d3ee',
        label: 'PINCH CARD',
      },
    };
  }

  private buildDom(): void {
    const root = document.createElement('div');
    root.className = `shell-root ${this.opts.embedded ? 'embedded' : 'fullscreen-device'}`;

    root.innerHTML = `
      <canvas class="shell-canvas"></canvas>
      <div class="shell-hud-top">
        <div class="hud-pill" id="hud-status">
          <span class="status-dot"></span>
          <span class="status-label">連線中...</span>
        </div>
        <div style="display:flex;gap:6px;pointer-events:auto;">
          ${
            !this.opts.embedded && this.opts.onShowQr
              ? `<button type="button" class="hud-pill" id="btn-qr" style="cursor:pointer;">QR 房號</button>`
              : ''
          }
          ${
            !this.opts.embedded
              ? `<button type="button" class="hud-pill" id="btn-cal" style="cursor:pointer;">校準</button>`
              : ''
          }
          ${
            !this.opts.embedded && this.opts.onExit
              ? `<button type="button" class="hud-pill" id="btn-exit" style="cursor:pointer;">離開</button>`
              : ''
          }
        </div>
      </div>
      <div class="shell-toast" id="shell-toast"></div>
      <div class="shell-dock" id="shell-dock"></div>
    `;

    this.opts.container.innerHTML = '';
    this.opts.container.appendChild(root);

    this.rootEl = root;
    this.canvas = root.querySelector('.shell-canvas') as HTMLCanvasElement;
    this.ctx = this.canvas.getContext('2d')!;
    this.toastEl = root.querySelector('#shell-toast') as HTMLElement;
    this.statusDotEl = root.querySelector('.status-dot') as HTMLElement;
    this.statusTextEl = root.querySelector('.status-label') as HTMLElement;
    this.dockEl = root.querySelector('#shell-dock') as HTMLElement;

    root.querySelector('#hud-status')?.addEventListener('click', () => {
      if (this.transport.status !== 'open') {
        this.showToast('正在重新連線...');
        this.transport.retryNow();
      }
    });

    root.querySelector('#btn-qr')?.addEventListener('click', () => {
      soundEngine.unlock();
      this.opts.onShowQr?.(this.opts.roomId);
    });

    root.querySelector('#btn-cal')?.addEventListener('click', () => {
      soundEngine.unlock();
      openCalibrationModal(this.screen, () => {
        this.screen = measureViewportScreen(this.rootEl, this.opts.simulatedScreenMm);
        this.poseGraph.upsertSpec(this.buildLocalSpec());
        this.sendHello();
        if (this.isHost) {
          this.hostPublishGraphTopology();
        }
        this.showToast('實體尺寸校準已更新');
      });
    });

    root.querySelector('#btn-exit')?.addEventListener('click', () => {
      this.destroy();
      this.opts.onExit?.();
    });
  }

  private renderDock(): void {
    const isBalls = this.activeAppId === 'balls';
    const isSprites = this.activeAppId === 'sprites';
    const isPong = this.activeAppId === 'pong';
    const isDesktop = this.activeAppId === 'desktop';
    const bezelLabel = this.bezelMode === 'physical' ? '實體邊框' : '無縫邊框';
    const stitched = this.isStitched;

    this.dockEl.innerHTML = `
      <button type="button" class="dock-btn ${isBalls ? 'active' : ''}" data-action="app_balls">🫧 100球</button>
      <button type="button" class="dock-btn ${isSprites ? 'active' : ''}" data-action="app_sprites">👾 100精靈</button>
      <button type="button" class="dock-btn ${isPong ? 'active' : ''}" data-action="app_pong">🏓 Pong</button>
      <button type="button" class="dock-btn ${isDesktop ? 'active' : ''}" data-action="app_desktop">🃏 卡片</button>
      ${
        stitched && isPong
          ? `<button type="button" class="dock-btn" data-action="pong_reset">↻</button>`
          : ''
      }
      ${
        stitched
          ? `<button type="button" class="dock-btn" data-action="toggle_bezel">${bezelLabel}</button>`
          : ''
      }
      ${
        stitched
          ? `<button type="button" class="dock-btn danger" data-action="unstitch">✕ 解除</button>`
          : ''
      }
    `;

    this.dockEl.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        soundEngine.unlock();
        const action = btn.dataset.action;
        if (action === 'app_balls') this.requestSwitchApp('balls');
        if (action === 'app_sprites') this.requestSwitchApp('sprites');
        if (action === 'app_pong') this.requestSwitchApp('pong');
        if (action === 'app_desktop') this.requestSwitchApp('desktop');
        if (action === 'pong_reset') this.requestResetPong();
        if (action === 'toggle_bezel') this.requestToggleBezelMode();
        if (action === 'unstitch') this.requestUnstitch('user');
      });
    });
  }

  private updateHudStatus(): void {
    const ws = this.transport.status;
    const stitched = this.isStitched;
    this.statusDotEl.className = `status-dot ${stitched ? 'stitched' : ws === 'open' ? 'open' : ''}`;

    const roleTag = this.isHost ? '主機' : '對端';
    const rttText = this.ntp.sampleCount() > 0 ? ` · ${Math.round(this.ntp.getRttMs())}ms` : '';
    const stitchedCount = this.topology?.nodes.length ?? 1;
    const totalPeers = Math.max(stitchedCount, this.peers.length);
    if (ws !== 'open') {
      const errSuffix = this.transport.lastError ? ` (${this.transport.lastError})` : '';
      this.statusTextEl.textContent = ws === 'connecting' ? '連線中...' : `重連中${errSuffix}`;
    } else if (this.isStitched) {
      this.statusTextEl.textContent = `${this.opts.roomId} · 已拼 ${stitchedCount}/${totalPeers}台 (${roleTag})${rttText}`;
    } else {
      this.statusTextEl.textContent = `${this.opts.roomId} · ${totalPeers}台 (${roleTag})${rttText}`;
    }

    this.opts.onStatusChange?.({
      wsStatus: ws,
      isHost: this.isHost,
      peerCount: this.peers.length,
      stitched,
      rttMs: this.ntp.getRttMs(),
      offsetMs: this.ntp.getOffsetMs(),
      activeAppId: this.activeAppId,
      bezelMode: this.bezelMode,
      topology: this.topology,
    });
  }

  private showToast(msg: string, isError = false, durationMs = 2600): void {
    this.toastEl.textContent = msg;
    this.toastEl.className = `shell-toast visible ${isError ? 'error' : ''}`;
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('visible');
    }, durationMs);
  }

  private makeEnvelope<T extends string, P>(type: T, payload: P): Envelope<T, P> {
    return {
      v: 1,
      type,
      roomId: this.opts.roomId,
      senderId: this.opts.deviceId,
      seq: this.seq++,
      sentAtMs: this.syncedNow(),
      payload,
    };
  }

  private send<T extends string, P>(
    type: T,
    payload: P,
    opts?: { reliable?: boolean; targetId?: string }
  ): void {
    this.transport.send(this.makeEnvelope(type, payload), opts);
  }

  private sendBus(topic: string, body: Record<string, unknown>, toDeviceId?: string): void {
    const payload: MessageBusPayload = {
      topic,
      fromDeviceId: this.opts.deviceId,
      toDeviceId,
      body,
    };
    this.send('message_bus', payload, { reliable: true, targetId: toDeviceId });
  }

  private connect(): void {
    this.transport.connect(this.opts.roomId, buildWsEndpoint()).catch(() => {
      this.updateHudStatus();
    });
  }

  private bindTransport(): void {
    this.unsubTransport.push(
      this.transport.onStatus((status) => {
        if (status === 'open') {
          this.startNtpSync();
          this.sendHello();
        }
        this.updateHudStatus();
      })
    );

    this.unsubTransport.push(
      this.transport.onMessage((msg) => {
        this.handleEnvelope(msg);
      })
    );
  }

  private startNtpSync(): void {
    this.stopNtpTimers();
    const sendPing = () => {
      const payload: PingPayload = { clientT0Ms: Date.now() };
      this.send('ping', payload);
    };
    // Spec §2: Burst 5 probes (100 ms apart) on join, then 1 every 5 s
    for (let i = 0; i < 5; i++) {
      const id = window.setTimeout(sendPing, i * 100);
      this.burstTimers.push(id);
    }
    this.pingTimer = window.setInterval(sendPing, 5000);
  }

  private stopNtpTimers(): void {
    for (const id of this.burstTimers) {
      window.clearTimeout(id);
    }
    this.burstTimers = [];
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private sendHello(): void {
    const payload: HelloPayload = {
      deviceName: this.opts.deviceName,
      platform: detectPlatform(),
      roleHint: this.opts.roleHint ?? 'auto',
      screen: this.screen,
      protocolCaps: ['haptics'],
    };
    this.send('hello', payload, { reliable: true });
  }

  private handleEnvelope(msg: Envelope): void {
    switch (msg.type) {
      case 'pong': {
        const p = msg.payload as PongPayload;
        this.ntp.record({
          clientT0Ms: p.clientT0Ms,
          serverT1Ms: p.serverT1Ms,
          serverT2Ms: p.serverT2Ms,
          clientT3Ms: Date.now(),
        });
        this.updateHudStatus();
        break;
      }

      case 'room_state': {
        const rs = msg.payload as RoomStatePayload;
        const wasHost = this.isHost;
        this.hostId = rs.hostId;
        this.peers = rs.peers;
        if (this.isHost && !wasHost) {
          this.rebuildSoloTopology();
        }
        this.updateHudStatus();
        break;
      }

      case 'hello': {
        const h = msg.payload as HelloPayload;
        const spec: StitchDeviceSpec = {
          deviceId: msg.senderId,
          deviceName: h.deviceName,
          platform: h.platform,
          widthMm: h.screen.widthMm,
          heightMm: h.screen.heightMm,
          rotationDeg: 0,
          bezelMm: { ...h.screen.bezelMm },
          safeAreaMm: { ...h.screen.safeAreaMm },
        };
        this.poseGraph.upsertSpec(spec);
        if (this.isHost) {
          this.send('topology_update', this.topology, { reliable: true, targetId: msg.senderId });
          this.broadcastSnapshot(true);
        }
        break;
      }

      case 'edge_pinch': {
        const pinch = msg.payload as EdgePinchPayload;
        if (this.isHost) {
          this.hostHandleEdgePinch(msg.senderId, pinch);
        }
        break;
      }

      case 'stitch_match': {
        const match = msg.payload as StitchMatchPayload;
        this.onStitchMatchReceived(match);
        break;
      }

      case 'unstitch': {
        const u = msg.payload as UnstitchPayload;
        if (this.isHost) {
          this.hostUnstitch(u);
        } else {
          this.localPaddlePosMm = null;
          this.showToast(u.reason === 'disconnect' ? '有裝置離線，拓撲已更新' : '已解除拼接');
        }
        break;
      }

      case 'topology_update': {
        const topo = msg.payload as TopologyUpdatePayload;
        this.applyTopology(topo);
        break;
      }

      case 'world_snapshot': {
        if (!this.isHost) {
          const snap = msg.payload as WorldSnapshotPayload;
          this.onPeerSnapshot(snap);
        }
        break;
      }

      case 'message_bus': {
        const bus = msg.payload as MessageBusPayload;
        this.handleBusMessage(bus);
        break;
      }
    }
  }

  private handleBusMessage(bus: MessageBusPayload): void {
    if (!this.isHost) return;

    switch (bus.topic) {
      case 'input.paddle': {
        const posMm = Number(bus.body.posMm);
        if (Number.isFinite(posMm)) {
          this.paddleInputs[bus.fromDeviceId] = posMm;
        }
        break;
      }
      case 'input.cursor': {
        const xMm = Number(bus.body.xMm);
        const yMm = Number(bus.body.yMm);
        const pressed = Boolean(bus.body.pressed);
        if (Number.isFinite(xMm) && Number.isFinite(yMm)) {
          this.cursors[bus.fromDeviceId] = { xMm, yMm, pressed };
          if (this.activeAppId === 'desktop') {
            this.hostHandleCardDrag(bus.fromDeviceId, xMm, yMm, pressed);
          }
        }
        break;
      }
      case 'input.field': {
        const xMm = Number(bus.body.xMm);
        const yMm = Number(bus.body.yMm);
        const active = Boolean(bus.body.active);
        if (Number.isFinite(xMm) && Number.isFinite(yMm)) {
          this.ballsSim.setForce(bus.fromDeviceId, { xMm, yMm, active });
          this.spritesSim.setLure(bus.fromDeviceId, { xMm, yMm, active });
        }
        break;
      }
      case 'shell.switch_app': {
        const appId = bus.body.appId as AppId;
        if (appId === 'balls' || appId === 'sprites' || appId === 'pong' || appId === 'desktop') {
          this.hostSetActiveApp(appId);
        }
        break;
      }
      case 'shell.toggle_bezel': {
        this.hostToggleBezelMode();
        break;
      }
      case 'pong.reset': {
        this.hostResetPong();
        break;
      }
    }
  }

  // =========================================================================
  // Host Pairing, Topology & Simulation
  // =========================================================================

  private hostPublishGraphTopology(topo?: TopologyUpdatePayload): void {
    const nextTopo = topo ?? this.poseGraph.buildTopology();
    this.applyTopology(nextTopo);
    this.send('topology_update', nextTopo, { reliable: true });
    this.pongState = syncPongToTopology(this.pongState, nextTopo);
    this.ballsSim.syncTopology(nextTopo);
    this.spritesSim.syncTopology(nextTopo);
    this.broadcastSnapshot(true);
  }

  private hostHandleEdgePinch(senderId: string, pinch: EdgePinchPayload): void {
    if (pinch.intent === 'stitch' && pinch.phase === 'down') {
      const outcome = this.pairBuffer.submitToGraph(senderId, pinch, this.poseGraph);

      if (outcome.status === 'matched') {
        const effectAtMs = this.syncedNow() + 60;
        const matchPayload: StitchMatchPayload = {
          status: 'matched',
          portalId: outcome.portalId,
          pinchIds: [outcome.pinchA.pinchId, outcome.pinchB.pinchId],
          devices: [outcome.deviceA, outcome.deviceB],
          deltaMs: Math.round(outcome.deltaMs),
          effectAtMs,
        };
        this.send('stitch_match', matchPayload, { reliable: true });
        this.onStitchMatchReceived(matchPayload);

        this.applyTopology(outcome.topology);
        this.send('topology_update', outcome.topology, { reliable: true });
        this.pongState = createInitialPongState(outcome.topology);
        this.ballsSim.syncTopology(outcome.topology);
        this.spritesSim.syncTopology(outcome.topology);
        this.broadcastSnapshot(true);
      } else if (outcome.status === 'rejected') {
        const rejectPayload: StitchMatchPayload = {
          status: 'rejected',
          pinchIds: outcome.pinchIds,
          devices: outcome.devices,
          deltaMs: outcome.deltaMs,
          reason: outcome.reason,
        };
        this.send('stitch_match', rejectPayload, { reliable: true });
        this.onStitchMatchReceived(rejectPayload);
      }
      return;
    }

    if (pinch.intent === 'nudge' && pinch.phase === 'move') {
      const updated = this.poseGraph.nudgeEdge(senderId, pinch.edge, pinch.offsetMm);
      if (updated) {
        this.hostPublishGraphTopology(updated);
      }
    }
  }

  private rebuildSoloTopology(): void {
    this.pairBuffer.clear();
    const mySpec = this.buildLocalSpec();
    const solo = this.poseGraph.setHost(mySpec);
    this.applyTopology(solo);
    this.pongState = createInitialPongState(solo);
    this.desktopState = this.createDefaultDesktopState(solo);
    this.ballsSim.syncTopology(solo);
    this.spritesSim.syncTopology(solo);
    this.send('topology_update', solo, { reliable: true });
    this.broadcastSnapshot(true);
  }

  private hostUnstitch(u: UnstitchPayload): void {
    if (u.portalId) {
      const topo = this.poseGraph.removePortal(u.portalId);
      this.hostPublishGraphTopology(topo);
      this.showToast('已解除該接縫傳送門');
      return;
    }
    if (u.deviceId && u.deviceId !== this.opts.deviceId) {
      const topo = this.poseGraph.removeDevice(u.deviceId);
      this.ballsSim.setForce(u.deviceId, { xMm: 0, yMm: 0, active: false });
      this.spritesSim.setLure(u.deviceId, { xMm: 0, yMm: 0, active: false });
      this.hostPublishGraphTopology(topo);
      this.showToast(
        u.reason === 'disconnect'
          ? `裝置離線，目前維持 ${topo.nodes.length} 台拼接`
          : `已移出裝置，目前維持 ${topo.nodes.length} 台`
      );
      return;
    }
    const solo = this.poseGraph.resetToSolo();
    this.pairBuffer.clear();
    this.hostPublishGraphTopology(solo);
    this.showToast('已解除全部拼接');
  }

  private hostSetActiveApp(appId: AppId): void {
    this.activeAppId = appId;
    if (appId === 'pong' && this.isStitched && this.pongState.phase === 'waiting_stitch') {
      this.pongState = createInitialPongState(this.topology);
    }
    this.renderDock();
    this.updateHudStatus();
    this.broadcastSnapshot(true);
  }

  private hostToggleBezelMode(): void {
    this.bezelMode = this.bezelMode === 'physical' ? 'collapse' : 'physical';
    const topo = this.poseGraph.setBezelMode(this.bezelMode);
    this.hostPublishGraphTopology(topo);
    this.showToast(
      this.bezelMode === 'physical' ? '邊框模式：實體間隙（真實物理穿越）' : '邊框模式：無縫合併（零間隙）'
    );
  }

  private hostResetPong(): void {
    this.pongState = createInitialPongState(this.topology);
    this.ballTrail = [];
    this.broadcastSnapshot(true);
  }

  private hostHandleCardDrag(deviceId: string, xMm: number, yMm: number, pressed: boolean): void {
    const card = this.desktopState.card;
    if (!pressed) {
      if (card.draggingBy === deviceId) {
        card.draggingBy = undefined;
      }
      return;
    }
    if (!card.draggingBy) {
      const hitX = Math.abs(xMm - card.xMm) <= card.widthMm / 2 + 8;
      const hitY = Math.abs(yMm - card.yMm) <= card.heightMm / 2 + 8;
      if (hitX && hitY) {
        card.draggingBy = deviceId;
      }
    }
    if (card.draggingBy === deviceId) {
      const next = clampDesktopCardMove(card, xMm, yMm, this.topology);
      card.xMm = next.x;
      card.yMm = next.y;
    }
  }

  // =========================================================================
  // Shared Requests (Host executes locally; Peer forwards to Host)
  // =========================================================================

  requestSwitchApp(appId: 'balls' | 'sprites' | 'pong' | 'desktop'): void {
    if (this.isHost) {
      this.hostSetActiveApp(appId);
    } else {
      this.sendBus('shell.switch_app', { appId }, this.hostId);
    }
  }

  requestToggleBezelMode(): void {
    if (this.isHost) {
      this.hostToggleBezelMode();
    } else {
      this.sendBus('shell.toggle_bezel', {}, this.hostId);
    }
  }

  requestResetPong(): void {
    if (this.isHost) {
      this.hostResetPong();
    } else {
      this.sendBus('pong.reset', {}, this.hostId);
    }
  }

  requestUnstitch(reason: UnstitchPayload['reason'] = 'user', portalId?: string): void {
    const payload: UnstitchPayload = {
      deviceId: portalId ? undefined : this.opts.deviceId,
      portalId,
      reason,
    };
    this.send('unstitch', payload, { reliable: true });
    if (this.isHost) {
      this.hostUnstitch(payload);
    }
  }

  /**
   * Public helper used by /sim harness (and manual pinch) to emit an exact edge_pinch down event.
   */
  triggerPinchDown(edge: Edge, offsetMm: number): void {
    soundEngine.playPinchHold();
    const spanLen = edge === 'L' || edge === 'R' ? this.screen.heightMm : this.screen.widthMm;
    const clampedOffset = Math.max(0, Math.min(spanLen, offsetMm));
    const pinchId = randomId('pinch');
    const syncedAtMs = this.syncedNow();

    this.activePinchVisual = {
      pinchId,
      edge,
      offsetMm: clampedOffset,
      startedAtMs: performance.now(),
      timedOut: false,
    };

    const payload: EdgePinchPayload = {
      pinchId,
      edge,
      offsetMm: clampedOffset,
      offsetNorm: spanLen > 0 ? clampedOffset / spanLen : 0.5,
      syncedAtMs,
      phase: 'down',
      intent: 'stitch',
    };

    if (this.isHost) {
      this.hostHandleEdgePinch(this.opts.deviceId, payload);
    } else {
      this.send('edge_pinch', payload, { reliable: true, targetId: this.hostId });
    }
  }

  /**
   * Keyboard/external paddle control (used by /sim W/S & Arrow keys).
   */
  nudgePaddleByMm(deltaMm: number): void {
    if (!this.isStitched || this.activeAppId !== 'pong') return;
    const myNode = this.getLocalNode();
    const state = this.getRenderPongState();
    const paddle = state.paddles[this.opts.deviceId];
    if (!myNode || !paddle) return;
    const current = this.localPaddlePosMm ?? paddle.posMm;
    const next = clampPaddlePosition(paddle, current + deltaMm, myNode);
    this.setLocalPaddlePosition(next);
  }

  private setLocalPaddlePosition(posMm: number): void {
    this.localPaddlePosMm = posMm;
    if (this.isHost) {
      this.paddleInputs[this.opts.deviceId] = posMm;
    } else {
      const now = performance.now();
      if (now - this.lastPaddleSendMs >= 14) {
        this.lastPaddleSendMs = now;
        this.sendBus('input.paddle', { posMm }, this.hostId);
      }
    }
  }

  // =========================================================================
  // Topology, Snapshot & Effect Handlers
  // =========================================================================

  private applyTopology(topo: TopologyUpdatePayload): void {
    this.topology = topo;
    this.bezelMode = topo.bezelMode;
    this.localPaddlePosMm = null;
    this.ballTrail = [];
    this.renderDock();
    this.updateHudStatus();
  }

  private onStitchMatchReceived(match: StitchMatchPayload): void {
    this.activePinchVisual = null;
    if (match.status === 'matched') {
      const delayMs = Math.max(0, (match.effectAtMs ?? this.syncedNow()) - this.syncedNow());
      soundEngine.playStitchMatch(delayMs);
      window.setTimeout(() => {
        this.seamFlashUntilMs = performance.now() + 900;
        this.spawnPortalSeamBurst(match.portalId);
      }, delayMs);
      const deltaLabel = match.deltaMs !== undefined ? `時間差 ${match.deltaMs} ms` : '';
      this.showToast(`✨ Pinch 拼接成功！${deltaLabel}`);
    } else {
      soundEngine.playStitchReject();
      const reasonMap: Record<string, string> = {
        non_complementary: '邊緣方向未互補（請左對右或上對下）',
        portal_too_small: '重疊傳送門小於 12 mm，請增加重疊範圍',
        overlap_conflict: '位置與既有螢幕重疊超過 3 mm，請改貼另一側自由邊緣',
        loop_residual: '閉合迴路對齊誤差超過 10 mm',
        timeout: '超過 400 ms 同步視窗，請同時按住兩台邊緣',
        disconnected_pair: '至少需有一台已加入主機拼接圖的裝置',
        duplicate: '該邊緣已經拼接過了',
      };
      this.showToast(reasonMap[match.reason ?? ''] ?? `拼接失敗：${match.reason}`, true);
    }
  }

  private onPeerSnapshot(snap: WorldSnapshotPayload): void {
    if (snap.activeAppId !== this.activeAppId) {
      this.activeAppId = snap.activeAppId;
      this.renderDock();
      this.updateHudStatus();
    }

    // Consume impact events immediately for responsive audio/sparks
    if (snap.activeAppId === 'pong') {
      const ps = snap.appState as unknown as PongAppState;
      if (Array.isArray(ps?.impacts)) {
        this.processImpactEvents(ps.impacts);
      }
    }

    this.snapshotBuffer.push({
      hostTimeMs: snap.hostTimeMs,
      receivedAtLocalMs: Date.now(),
      snapshot: snap,
    });
    if (this.snapshotBuffer.length > 20) {
      this.snapshotBuffer.shift();
    }
  }

  private processImpactEvents(impacts: PongImpactEvent[]): void {
    for (const ev of impacts) {
      if (this.seenImpactIds.has(ev.id)) continue;
      this.seenImpactIds.add(ev.id);
      if (this.seenImpactIds.size > 200) {
        const first = this.seenImpactIds.values().next().value;
        if (first !== undefined) this.seenImpactIds.delete(first);
      }

      const color =
        ev.kind === 'paddle'
          ? '#22d3ee'
          : ev.kind === 'portal'
            ? '#34d399'
            : ev.kind === 'goal'
              ? '#f43f5e'
              : '#fbbf24';
      const count = ev.kind === 'goal' ? 28 : ev.kind === 'paddle' ? 14 : 10;
      this.spawnSparks(ev.xMm, ev.yMm, color, count);

      if (ev.kind === 'paddle') soundEngine.playPaddleHit();
      else if (ev.kind === 'wall') soundEngine.playWallBounce();
      else if (ev.kind === 'portal') soundEngine.playPortalCross();
      else if (ev.kind === 'goal') soundEngine.playGoal();
    }
  }

  private spawnSparks(xMm: number, yMm: number, color: string, count: number): void {
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 20 + Math.random() * 65;
      this.sparks.push({
        xMm,
        yMm,
        vxMm: Math.cos(angle) * speed,
        vyMm: Math.sin(angle) * speed,
        life: 0,
        maxLife: 0.25 + Math.random() * 0.35,
        color,
        sizeMm: 0.9 + Math.random() * 1.4,
      });
    }
  }

  private spawnPortalSeamBurst(portalId?: string): void {
    const portals = portalId
      ? this.topology.portals.filter((p) => p.portalId === portalId)
      : this.topology.portals;
    const targets = portals.length > 0 ? portals : this.topology.portals;
    for (const portal of targets) {
      const count = 30;
      for (let i = 0; i < count; i++) {
        const t = i / Math.max(1, count - 1);
        const along = portal.rangeMm[0] + (portal.rangeMm[1] - portal.rangeMm[0]) * t;
        const xMm = portal.spanAxis === 'y' ? portal.seamMm : along;
        const yMm = portal.spanAxis === 'y' ? along : portal.seamMm;
        const angle = Math.random() * Math.PI * 2;
        const speed = 18 + Math.random() * 75;
        this.sparks.push({
          xMm,
          yMm,
          vxMm: Math.cos(angle) * speed,
          vyMm: Math.sin(angle) * speed,
          life: 0,
          maxLife: 0.4 + Math.random() * 0.45,
          color: i % 2 === 0 ? '#22d3ee' : '#a855f7',
          sizeMm: 1.1 + Math.random() * 1.6,
        });
      }
    }
  }

  // =========================================================================
  // Loops: 60 Hz Host Sim, 25 Hz Snapshot Broadcast, Native 60/120 Hz Render
  // =========================================================================

  private startLoops(): void {
    this.lastSimMs = performance.now();
    this.simTimer = window.setInterval(() => {
      if (this.destroyed) return;
      const now = performance.now();
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastSimMs) / 1000));
      this.lastSimMs = now;

      if (this.isHost) {
        this.stepHostSimulation(dt);
      }
    }, Math.round(1000 / SIM_HZ));

    const frame = (now: number) => {
      if (this.destroyed) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastRenderMs) / 1000));
      this.lastRenderMs = now;
      this.updateParticles(dt);
      this.renderFrame(now);
      this.rafId = window.requestAnimationFrame(frame);
    };
    this.rafId = window.requestAnimationFrame(frame);
  }

  private stepHostSimulation(dtSec: number): void {
    this.simTick += 1;
    const syncedNow = this.syncedNow();

    if (this.activeAppId === 'balls') {
      this.ballsSim.step(dtSec, this.topology);
    } else if (this.activeAppId === 'sprites') {
      this.spritesSim.step(dtSec, this.topology);
    } else if (this.activeAppId === 'pong') {
      this.pongState = stepPongState(this.pongState, {
        dtSec,
        nowMs: syncedNow,
        topology: this.topology,
        paddleInputs: this.paddleInputs,
        nextImpactId: () => this.impactSeq++,
      });
      this.processImpactEvents(this.pongState.impacts);
    }

    const nowPerf = performance.now();
    if (nowPerf - this.lastSnapshotSentMs >= SNAPSHOT_MS) {
      const isKeyframe = nowPerf - this.lastKeyframeSentMs >= 1000;
      this.broadcastSnapshot(isKeyframe);
    }
  }

  private broadcastSnapshot(isKeyframe: boolean): void {
    if (!this.isHost || this.peers.length < 2) return;
    const nowPerf = performance.now();
    this.lastSnapshotSentMs = nowPerf;
    if (isKeyframe) this.lastKeyframeSentMs = nowPerf;

    let appState: Record<string, unknown>;
    if (this.activeAppId === 'balls') {
      appState = this.ballsSim.toSnapshot() as unknown as Record<string, unknown>;
    } else if (this.activeAppId === 'sprites') {
      appState = this.spritesSim.toSnapshot() as unknown as Record<string, unknown>;
    } else if (this.activeAppId === 'pong') {
      appState = this.pongState as unknown as Record<string, unknown>;
    } else {
      appState = this.desktopState as unknown as Record<string, unknown>;
    }

    const payload: WorldSnapshotPayload = {
      tick: this.simTick,
      topologyVersion: this.topology.topologyVersion,
      hostTimeMs: this.syncedNow(),
      activeAppId: this.activeAppId,
      isKeyframe,
      appState,
      cursors: this.cursors,
    };

    this.send('world_snapshot', payload, { reliable: false });
  }

  // =========================================================================
  // Pointer & Mobile Edge-Gesture Guards (Spec §5.3)
  // =========================================================================

  private bindInputListeners(): void {
    const canvas = this.canvas;

    // Spec §5.3: { passive: false } touchstart & touchmove calling preventDefault()
    // blocks iOS Safari edge-swipe-back & Android Chrome overscroll
    const preventTouch = (e: TouchEvent) => {
      e.preventDefault();
    };
    const preventGesture = (e: Event) => {
      e.preventDefault();
    };
    canvas.addEventListener('touchstart', preventTouch, { passive: false });
    canvas.addEventListener('touchmove', preventTouch, { passive: false });
    canvas.addEventListener('gesturestart', preventGesture, { passive: false });
    canvas.addEventListener('gesturechange', preventGesture, { passive: false });

    const onPointerDown = (e: PointerEvent) => {
      soundEngine.unlock();
      if (this.activePointerId !== null) return;
      this.activePointerId = e.pointerId;
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }

      const localCss = this.eventToLocalCss(e);
      const pxPerMm = cssPxPerMmFromPpi(this.screen.ppi, this.screen.dpr);
      const localMm = { x: localCss.x / pxPerMm, y: localCss.y / pxPerMm };
      const myNode = this.getLocalNode();
      const worldMm = myNode ? localCssToWorld(localCss, myNode, this.screen) : localMm;

      // 1) Check free edge strip for Pinch-to-Stitch (works both unstitched AND for adding 3rd/4th+ devices!)
      const myPortals = this.getMyPortals();
      const occupiedEdges = new Set<Edge>(myPortals.map((entry) => entry.edge));
      const hasUnstitchedPeers = this.peers.length > this.topology.nodes.length;
      const canPinchFreeEdge =
        !this.isStitched ||
        (hasUnstitchedPeers && this.activeAppId !== 'pong');

      if (canPinchFreeEdge) {
        const edgeHit = this.detectEdgeStrip(localMm, occupiedEdges);
        if (edgeHit) {
          this.pointerMode = 'pinch';
          this.triggerPinchDown(edgeHit.edge, edgeHit.offsetMm);
          return;
        }
      }

      // 2) If stitched: check any active portal seam for double-tap unstitch or desktop nudge
      if (this.isStitched && myNode) {
        for (const { edge: seamEdge, portal } of myPortals) {
          const distToSeam = this.distanceToEdgeMm(localMm, seamEdge);
          if (distToSeam <= 9) {
            const now = performance.now();
            if (now - this.lastSeamTapMs < 320) {
              this.lastSeamTapMs = 0;
              this.requestUnstitch('user', portal.portalId);
              this.pointerMode = 'none';
              return;
            }
            this.lastSeamTapMs = now;
            if (this.activeAppId === 'desktop') {
              this.pointerMode = 'nudge';
              this.nudgeEdge = seamEdge;
              this.nudgeStartOffsetMm =
                seamEdge === 'L' || seamEdge === 'R' ? localMm.y : localMm.x;
              return;
            }
          }
        }
      }

      // 3) App interaction
      if (this.activeAppId === 'balls' || this.activeAppId === 'sprites') {
        if (this.isStitched || this.isHost) {
          this.pointerMode = 'field';
          this.emitTouchField(worldMm, true);
        }
      } else if (this.activeAppId === 'pong' && this.isStitched && myNode) {
        this.pointerMode = 'paddle';
        this.handlePaddlePointer(worldMm, myNode);
      } else if (this.activeAppId === 'desktop') {
        this.pointerMode = 'card';
        this.emitCursor(worldMm, true);
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerId !== this.activePointerId) return;
      const localCss = this.eventToLocalCss(e);
      const pxPerMm = cssPxPerMmFromPpi(this.screen.ppi, this.screen.dpr);
      const localMm = { x: localCss.x / pxPerMm, y: localCss.y / pxPerMm };
      const myNode = this.getLocalNode();
      const worldMm = myNode ? localCssToWorld(localCss, myNode, this.screen) : localMm;

      if (this.pointerMode === 'field') {
        this.emitTouchField(worldMm, true);
      } else if (this.pointerMode === 'paddle' && myNode) {
        this.handlePaddlePointer(worldMm, myNode);
      } else if (this.pointerMode === 'card') {
        this.emitCursor(worldMm, true);
      } else if (this.pointerMode === 'nudge' && this.nudgeEdge) {
        const now = performance.now();
        if (now - this.lastNudgeSendMs >= 24) {
          this.lastNudgeSendMs = now;
          const offsetMm =
            this.nudgeEdge === 'L' || this.nudgeEdge === 'R' ? localMm.y : localMm.x;
          const spanLen =
            this.nudgeEdge === 'L' || this.nudgeEdge === 'R'
              ? this.screen.heightMm
              : this.screen.widthMm;
          const pinch: EdgePinchPayload = {
            pinchId: 'nudge',
            edge: this.nudgeEdge,
            offsetMm: Math.max(0, Math.min(spanLen, offsetMm)),
            offsetNorm: spanLen > 0 ? offsetMm / spanLen : 0.5,
            syncedAtMs: this.syncedNow(),
            phase: 'move',
            intent: 'nudge',
          };
          if (this.isHost) {
            this.hostHandleEdgePinch(this.opts.deviceId, pinch);
          } else {
            this.send('edge_pinch', pinch, { reliable: false, targetId: this.hostId });
          }
        }
      }
    };

    const onPointerEnd = (e: PointerEvent) => {
      if (e.pointerId !== this.activePointerId) return;
      const localCss = this.eventToLocalCss(e);
      const myNode = this.getLocalNode();
      const worldMm = myNode ? localCssToWorld(localCss, myNode, this.screen) : { x: 0, y: 0 };

      if (this.pointerMode === 'field') {
        this.emitTouchField(worldMm, false);
      }
      if (this.pointerMode === 'card') {
        this.emitCursor(worldMm, false);
      }
      if (this.pointerMode === 'pinch') {
        this.activePinchVisual = null;
      }

      this.activePointerId = null;
      this.pointerMode = 'none';
      this.nudgeEdge = null;
    };

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerEnd);
    canvas.addEventListener('pointercancel', onPointerEnd);

    this.cleanupListeners.push(() => {
      canvas.removeEventListener('touchstart', preventTouch);
      canvas.removeEventListener('touchmove', preventTouch);
      canvas.removeEventListener('gesturestart', preventGesture);
      canvas.removeEventListener('gesturechange', preventGesture);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerEnd);
      canvas.removeEventListener('pointercancel', onPointerEnd);
    });
  }

  private handlePaddlePointer(worldMm: Vec2, myNode: TopologyNode): void {
    const state = this.getRenderPongState();
    const paddle = state.paddles[this.opts.deviceId];
    if (!paddle) return;
    const axisVal = paddle.side === 'L' || paddle.side === 'R' ? worldMm.y : worldMm.x;
    const clamped = clampPaddlePosition(paddle, axisVal, myNode);
    this.setLocalPaddlePosition(clamped);
  }

  private emitTouchField(worldMm: Vec2, active: boolean): void {
    this.localTouchField = active ? { xMm: worldMm.x, yMm: worldMm.y, active: true } : null;
    const now = performance.now();
    if (active && now - this.lastTouchFieldSendMs < 20) return;
    this.lastTouchFieldSendMs = now;
    if (this.isHost) {
      this.ballsSim.setForce(this.opts.deviceId, { xMm: worldMm.x, yMm: worldMm.y, active });
      this.spritesSim.setLure(this.opts.deviceId, { xMm: worldMm.x, yMm: worldMm.y, active });
    } else {
      this.sendBus('input.field', { xMm: worldMm.x, yMm: worldMm.y, active }, this.hostId);
    }
  }

  private emitCursor(worldMm: Vec2, pressed: boolean): void {
    const now = performance.now();
    if (pressed && now - this.lastCursorSendMs < 16) return;
    this.lastCursorSendMs = now;
    if (this.isHost) {
      this.cursors[this.opts.deviceId] = { xMm: worldMm.x, yMm: worldMm.y, pressed };
      this.hostHandleCardDrag(this.opts.deviceId, worldMm.x, worldMm.y, pressed);
    } else {
      this.sendBus('input.cursor', { xMm: worldMm.x, yMm: worldMm.y, pressed }, this.hostId);
    }
  }

  private eventToLocalCss(e: PointerEvent): Vec2 {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  }

  private detectEdgeStrip(
    localMm: Vec2,
    excludeEdges?: Set<Edge>
  ): { edge: Edge; offsetMm: number } | null {
    const allCandidates: Array<{ edge: Edge; dist: number; offsetMm: number }> = [
      { edge: 'L', dist: localMm.x, offsetMm: localMm.y },
      { edge: 'R', dist: this.screen.widthMm - localMm.x, offsetMm: localMm.y },
      { edge: 'T', dist: localMm.y, offsetMm: localMm.x },
      { edge: 'B', dist: this.screen.heightMm - localMm.y, offsetMm: localMm.x },
    ];
    const candidates = allCandidates.filter((c) => !excludeEdges?.has(c.edge));
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.dist - b.dist);
    const best = candidates[0];
    if (best.dist <= EDGE_STRIP_MM) {
      return { edge: best.edge, offsetMm: best.offsetMm };
    }
    return null;
  }

  private distanceToEdgeMm(localMm: Vec2, edge: Edge): number {
    switch (edge) {
      case 'L':
        return localMm.x;
      case 'R':
        return this.screen.widthMm - localMm.x;
      case 'T':
        return localMm.y;
      case 'B':
        return this.screen.heightMm - localMm.y;
    }
  }

  private getMyPortals(): Array<{ portal: Portal; edge: Edge }> {
    const result: Array<{ portal: Portal; edge: Edge }> = [];
    for (const p of this.topology.portals) {
      if (p.deviceA === this.opts.deviceId) {
        result.push({ portal: p, edge: p.edgeA });
      } else if (p.deviceB === this.opts.deviceId) {
        result.push({ portal: p, edge: p.edgeB });
      }
    }
    return result;
  }

  private bindLifecycleListeners(): void {
    const onResize = () => {
      const prevW = this.screen.cssWidth;
      const prevH = this.screen.cssHeight;
      this.resizeCanvas();
      this.screen = measureViewportScreen(this.rootEl, this.opts.simulatedScreenMm);
      this.poseGraph.upsertSpec(this.buildLocalSpec());

      const rotated = (prevW > prevH) !== (this.screen.cssWidth > this.screen.cssHeight);
      if (rotated && this.isStitched) {
        this.requestUnstitch('reset');
      }
      this.sendHello();
      if (this.isHost) {
        this.hostPublishGraphTopology();
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        this.acquireWakeLock();
      }
    };

    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', onVisibility);
    this.acquireWakeLock();

    this.cleanupListeners.push(() => {
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', onVisibility);
    });
  }

  private acquireWakeLock(): void {
    if (this.opts.embedded) return;
    try {
      const nav = navigator as unknown as { wakeLock?: { request: (t: string) => Promise<{ release: () => Promise<void> }> } };
      if (nav.wakeLock) {
        nav.wakeLock
          .request('screen')
          .then((lock) => {
            this.wakeLock = lock;
          })
          .catch(() => {
            // Safari standalone / HTTP non-secure context safely ignored per Spec §5.4
          });
      }
    } catch {
      // ignore
    }
  }

  private resizeCanvas(): void {
    const rect = this.rootEl.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(120, Math.round(rect.width));
    const h = Math.max(160, Math.round(rect.height));
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // =========================================================================
  // Interpolated State Accessors
  // =========================================================================

  private getLocalNode(): TopologyNode | undefined {
    const found = this.topology.nodes.find((n) => n.deviceId === this.opts.deviceId);
    if (found) return found;
    // Fallback solo node when peer isn't stitched into host graph yet
    return {
      deviceId: this.opts.deviceId,
      deviceName: this.opts.deviceName,
      platform: detectPlatform(),
      originMm: { x: 0, y: 0 },
      widthMm: this.screen.widthMm,
      heightMm: this.screen.heightMm,
      rotationDeg: 0,
      bezelMm: { ...this.screen.bezelMm },
      safeAreaMm: { ...this.screen.safeAreaMm },
    };
  }

  private getInterpolatedSnapshot(): { a: WorldSnapshotPayload; b: WorldSnapshotPayload; t: number; extrapSec: number } | null {
    if (this.snapshotBuffer.length === 0) return null;
    const renderHostMs = this.syncedNow() - INTERP_DELAY_MS;
    const buf = this.snapshotBuffer;

    if (buf.length === 1 || renderHostMs <= buf[0].hostTimeMs) {
      return { a: buf[0].snapshot, b: buf[0].snapshot, t: 0, extrapSec: 0 };
    }

    const latest = buf[buf.length - 1];
    if (renderHostMs >= latest.hostTimeMs) {
      const extrapMs = Math.min(MAX_EXTRAP_MS, renderHostMs - latest.hostTimeMs);
      return { a: latest.snapshot, b: latest.snapshot, t: 1, extrapSec: extrapMs / 1000 };
    }

    for (let i = buf.length - 2; i >= 0; i--) {
      if (buf[i].hostTimeMs <= renderHostMs) {
        const s0 = buf[i];
        const s1 = buf[i + 1];
        const span = Math.max(1, s1.hostTimeMs - s0.hostTimeMs);
        const t = Math.max(0, Math.min(1, (renderHostMs - s0.hostTimeMs) / span));
        return { a: s0.snapshot, b: s1.snapshot, t, extrapSec: 0 };
      }
    }

    return { a: latest.snapshot, b: latest.snapshot, t: 1, extrapSec: 0 };
  }

  private getRenderPongState(): PongAppState {
    if (this.isHost) {
      return this.pongState;
    }
    const pair = this.getInterpolatedSnapshot();
    if (!pair || pair.b.activeAppId !== 'pong') {
      return this.pongState;
    }
    const a = pair.a.appState as unknown as PongAppState;
    const b = pair.b.appState as unknown as PongAppState;
    if (!a?.ball || !b?.ball) return this.pongState;

    const ballX = lerp(a.ball.xMm, b.ball.xMm, pair.t) + b.ball.vxMm * pair.extrapSec;
    const ballY = lerp(a.ball.yMm, b.ball.yMm, pair.t) + b.ball.vyMm * pair.extrapSec;

    const paddles: PongAppState['paddles'] = {};
    for (const [id, pb] of Object.entries(b.paddles)) {
      const pa = a.paddles[id] ?? pb;
      let posMm = lerp(pa.posMm, pb.posMm, pair.t);
      // Local prediction for own paddle!
      if (id === this.opts.deviceId && this.localPaddlePosMm !== null) {
        posMm = this.localPaddlePosMm;
      }
      paddles[id] = { ...pb, posMm };
    }

    return {
      ...b,
      ball: { ...b.ball, xMm: ballX, yMm: ballY },
      paddles,
    };
  }

  private getRenderBallsState(): BallsAppState | null {
    if (this.isHost) {
      return this.ballsSim.toSnapshot();
    }
    const pair = this.getInterpolatedSnapshot();
    if (!pair || pair.b.activeAppId !== 'balls') return null;
    const a = pair.a.appState as unknown as BallsAppState;
    const b = pair.b.appState as unknown as BallsAppState;
    if (!Array.isArray(b?.xy)) return null;

    const count = b.count;
    const xy = new Array<number>(count * 2);
    const hasA = Array.isArray(a?.xy) && a.xy.length === b.xy.length;
    const hasV = Array.isArray(b.vxy) && b.vxy.length === b.xy.length;
    for (let i = 0; i < count * 2; i++) {
      const base = hasA ? lerp(a.xy[i], b.xy[i], pair.t) : b.xy[i];
      const extrap = hasV ? b.vxy[i] * pair.extrapSec : 0;
      xy[i] = base + extrap;
    }

    const forces: Record<string, TouchFieldInput> = { ...(b.forces ?? {}) };
    if (this.localTouchField?.active) {
      forces[this.opts.deviceId] = this.localTouchField;
    }
    return { count, xy, vxy: b.vxy ?? [], forces };
  }

  private getRenderSpritesState(): SpritesAppState | null {
    if (this.isHost) {
      return this.spritesSim.toSnapshot();
    }
    const pair = this.getInterpolatedSnapshot();
    if (!pair || pair.b.activeAppId !== 'sprites') return null;
    const a = pair.a.appState as unknown as SpritesAppState;
    const b = pair.b.appState as unknown as SpritesAppState;
    if (!Array.isArray(b?.xy)) return null;

    const count = b.count;
    const xy = new Array<number>(count * 2);
    const hasA = Array.isArray(a?.xy) && a.xy.length === b.xy.length;
    const hasV = Array.isArray(b.vxy) && b.vxy.length === b.xy.length;
    for (let i = 0; i < count * 2; i++) {
      const base = hasA ? lerp(a.xy[i], b.xy[i], pair.t) : b.xy[i];
      const extrap = hasV ? b.vxy[i] * pair.extrapSec : 0;
      xy[i] = base + extrap;
    }

    const lures: Record<string, TouchFieldInput> = { ...(b.lures ?? {}) };
    if (this.localTouchField?.active) {
      lures[this.opts.deviceId] = this.localTouchField;
    }
    return { count, xy, vxy: b.vxy ?? [], mood: b.mood ?? [], lures };
  }

  private getRenderDesktopState(): { state: DesktopAppState; cursors: Record<string, CursorState> } {
    if (this.isHost) {
      return { state: this.desktopState, cursors: this.cursors };
    }
    const pair = this.getInterpolatedSnapshot();
    if (!pair || pair.b.activeAppId !== 'desktop') {
      return { state: this.desktopState, cursors: {} };
    }
    const a = pair.a.appState as unknown as DesktopAppState;
    const b = pair.b.appState as unknown as DesktopAppState;
    if (!a?.card || !b?.card) {
      return { state: this.desktopState, cursors: pair.b.cursors ?? {} };
    }
    return {
      state: {
        card: {
          ...b.card,
          xMm: lerp(a.card.xMm, b.card.xMm, pair.t),
          yMm: lerp(a.card.yMm, b.card.yMm, pair.t),
        },
      },
      cursors: pair.b.cursors ?? {},
    };
  }

  // =========================================================================
  // Canvas Rendering (World-mm -> Local Viewport CSS Projection)
  // =========================================================================

  private updateParticles(dtSec: number): void {
    for (let i = this.sparks.length - 1; i >= 0; i--) {
      const p = this.sparks[i];
      p.life += dtSec;
      if (p.life >= p.maxLife) {
        this.sparks.splice(i, 1);
        continue;
      }
      p.xMm += p.vxMm * dtSec;
      p.yMm += p.vyMm * dtSec;
      p.vxMm *= 0.94;
      p.vyMm *= 0.94;
    }
  }

  private renderFrame(nowPerf: number): void {
    const ctx = this.ctx;
    const w = this.screen.cssWidth;
    const h = this.screen.cssHeight;
    const pxPerMm = cssPxPerMmFromPpi(this.screen.ppi, this.screen.dpr);
    const myNode = this.getLocalNode()!;

    // 1) Deep OLED background
    ctx.clearRect(0, 0, w, h);
    const bgGrad = ctx.createRadialGradient(w * 0.5, h * 0.45, 10, w * 0.5, h * 0.5, Math.max(w, h) * 0.8);
    bgGrad.addColorStop(0, '#0b1222');
    bgGrad.addColorStop(1, '#04060c');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // 2) World-mm physical grid (visually proves 1:1 mm alignment across phones!)
    this.drawWorldGrid(ctx, myNode, pxPerMm);

    // 3) Stitched solid walls & glowing portal seams (supports N >= 3 multiple portals!)
    if (this.isStitched) {
      this.drawStitchedWallsAndPortal(ctx, myNode, pxPerMm, nowPerf);
    }

    // 4) Active L4 Mini-App rendering (Host always renders live; Peer renders once stitched into topology)
    const canRenderWorld = this.isHost || this.isInTopology;
    if (canRenderWorld) {
      if (this.activeAppId === 'balls') {
        this.drawBalls(ctx, myNode, pxPerMm, nowPerf);
      } else if (this.activeAppId === 'sprites') {
        this.drawSprites(ctx, myNode, pxPerMm, nowPerf);
      } else if (this.activeAppId === 'pong') {
        this.drawPinchPong(ctx, myNode, pxPerMm, nowPerf);
      } else {
        this.drawDesktopCard(ctx, myNode, pxPerMm);
      }
    }

    // 5) Pinch guide rails on free edges (unstitched OR when 3rd/4th device is waiting to be stitched!)
    const hasUnstitchedPeers = this.peers.length > this.topology.nodes.length;
    if (!this.isStitched || (hasUnstitchedPeers && this.activeAppId !== 'pong')) {
      this.drawUnstitchedPinchGuide(ctx, w, h, pxPerMm, nowPerf);
    }

    // 6) Active pinch finger beacon
    if (this.activePinchVisual) {
      this.drawActivePinchBeacon(ctx, pxPerMm, nowPerf);
    }

    // 7) Spark particles (projected from world-mm)
    for (const sp of this.sparks) {
      const pt = worldToLocalCss({ x: sp.xMm, y: sp.yMm }, myNode, this.screen);
      const alpha = Math.max(0, 1 - sp.life / sp.maxLife);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = sp.color;
      ctx.shadowColor = sp.color;
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, sp.sizeMm * pxPerMm, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  private drawWorldGrid(ctx: CanvasRenderingContext2D, myNode: TopologyNode, pxPerMm: number): void {
    const minorStep = 10; // 10 mm = 1 cm
    const majorStep = 50; // 50 mm = 5 cm

    const startX = Math.floor(myNode.originMm.x / minorStep) * minorStep;
    const endX = myNode.originMm.x + myNode.widthMm;
    const startY = Math.floor(myNode.originMm.y / minorStep) * minorStep;
    const endY = myNode.originMm.y + myNode.heightMm;

    ctx.save();
    for (let x = startX; x <= endX; x += minorStep) {
      const isMajor = Math.abs(x % majorStep) < 0.01;
      const cssX = (x - myNode.originMm.x) * pxPerMm;
      ctx.strokeStyle = isMajor ? 'rgba(56, 189, 248, 0.13)' : 'rgba(148, 163, 184, 0.05)';
      ctx.lineWidth = isMajor ? 1 : 0.75;
      ctx.beginPath();
      ctx.moveTo(cssX, 0);
      ctx.lineTo(cssX, this.screen.cssHeight);
      ctx.stroke();
    }
    for (let y = startY; y <= endY; y += minorStep) {
      const isMajor = Math.abs(y % majorStep) < 0.01;
      const cssY = (y - myNode.originMm.y) * pxPerMm;
      ctx.strokeStyle = isMajor ? 'rgba(56, 189, 248, 0.13)' : 'rgba(148, 163, 184, 0.05)';
      ctx.lineWidth = isMajor ? 1 : 0.75;
      ctx.beginPath();
      ctx.moveTo(0, cssY);
      ctx.lineTo(this.screen.cssWidth, cssY);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawUnstitchedPinchGuide(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    pxPerMm: number,
    nowPerf: number
  ): void {
    const stripPx = EDGE_STRIP_MM * pxPerMm;
    const pulse = 0.28 + 0.18 * Math.sin(nowPerf * 0.004);
    const occupied = new Set<Edge>(this.getMyPortals().map((e) => e.edge));
    const inset = stripPx * 0.5;

    ctx.save();
    // Draw glowing dashed pinch guide along each FREE edge
    ctx.strokeStyle = `rgba(34, 211, 238, ${pulse})`;
    ctx.lineWidth = 2;
    ctx.setLineDash([7, 7]);
    if (!occupied.has('L')) {
      ctx.beginPath();
      ctx.moveTo(inset, inset);
      ctx.lineTo(inset, h - inset);
      ctx.stroke();
    }
    if (!occupied.has('R')) {
      ctx.beginPath();
      ctx.moveTo(w - inset, inset);
      ctx.lineTo(w - inset, h - inset);
      ctx.stroke();
    }
    if (!occupied.has('T')) {
      ctx.beginPath();
      ctx.moveTo(inset, inset);
      ctx.lineTo(w - inset, inset);
      ctx.stroke();
    }
    if (!occupied.has('B')) {
      ctx.beginPath();
      ctx.moveTo(inset, h - inset);
      ctx.lineTo(w - inset, h - inset);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Compact non-obstructive banner when host is already displaying live balls/sprites,
    // or full center card when waiting on an unstitched peer / Pong
    const showingLiveSwarm =
      (this.isHost || this.isInTopology) &&
      (this.activeAppId === 'balls' || this.activeAppId === 'sprites');

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (showingLiveSwarm) {
      const hasWaitingPeer = this.peers.length > this.topology.nodes.length;
      const msg = hasWaitingPeer
        ? `有 ${this.peers.length - this.topology.nodes.length} 台新裝置待拼接 · 按住兩台相對虛線邊緣`
        : this.isStitched
          ? ''
          : `房號 ${this.opts.roomId} · 讓第 2/3 台加入後雙指捏合邊緣拼接`;
      if (msg) {
        const y = this.opts.embedded ? 44 : 74;
        const fontSize = this.opts.embedded ? 9.5 : 12;
        ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
        const textW = Math.min(w - 28, ctx.measureText(msg).width + 22);
        ctx.fillStyle = 'rgba(9, 13, 24, 0.76)';
        ctx.strokeStyle = 'rgba(34, 211, 238, 0.35)';
        ctx.lineWidth = 1;
        roundRect(ctx, (w - textW) / 2, y - 14, textW, 28, 999);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#e0f2fe';
        ctx.fillText(msg, w / 2, y);
      }
      ctx.restore();
      return;
    }

    const cx = w / 2;
    const cy = h / 2;
    if (this.peers.length < 2) {
      ctx.fillStyle = '#e2e8f0';
      ctx.font = `700 ${this.opts.embedded ? 13 : 17}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.fillText('等待其他手機／平板加入房間', cx, cy - 22);
      ctx.fillStyle = '#94a3b8';
      ctx.font = `500 ${this.opts.embedded ? 10 : 13}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.fillText(`房間代碼：${this.opts.roomId}`, cx, cy + 4);
      ctx.fillText('支援 2 台、3 台以上同時拼接', cx, cy + 26);
    } else {
      ctx.fillStyle = '#67e8f9';
      ctx.font = `700 ${this.opts.embedded ? 13 : 18}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.fillText(
        `已連入房間（已拼 ${this.topology.nodes.length}/${this.peers.length} 台）`,
        cx,
        cy - 28
      );
      ctx.fillStyle = '#cbd5e1';
      ctx.font = `500 ${this.opts.embedded ? 10 : 13}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.fillText('將本機靠在任一台已拼接螢幕旁', cx, cy);
      ctx.fillText('雙指同時按住兩台相對的虛線邊緣', cx, cy + 22);
      ctx.fillStyle = '#94a3b8';
      ctx.font = `500 ${this.opts.embedded ? 9 : 11}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.fillText('（400 ms 時間同步 · 支援 3+ 台自由拼接）', cx, cy + 44);
    }
    ctx.restore();
  }

  private drawStitchedWallsAndPortal(
    ctx: CanvasRenderingContext2D,
    myNode: TopologyNode,
    pxPerMm: number,
    nowPerf: number
  ): void {
    const myPortals = this.getMyPortals();
    if (myPortals.length === 0) return;

    const allWalls = buildClosedFieldWalls(this.topology);

    // 1) Draw solid non-portal seam walls on EVERY seam edge of this node (amber neon)
    ctx.save();
    for (const seg of allWalls) {
      if (seg.kind !== 'seam_wall') continue;
      // Only draw seam walls belonging to this node's edges
      const onLeft =
        Math.abs(seg.ax - myNode.originMm.x) < 0.2 && Math.abs(seg.bx - myNode.originMm.x) < 0.2;
      const onRight =
        Math.abs(seg.ax - (myNode.originMm.x + myNode.widthMm)) < 0.2 &&
        Math.abs(seg.bx - (myNode.originMm.x + myNode.widthMm)) < 0.2;
      const onTop =
        Math.abs(seg.ay - myNode.originMm.y) < 0.2 && Math.abs(seg.by - myNode.originMm.y) < 0.2;
      const onBottom =
        Math.abs(seg.ay - (myNode.originMm.y + myNode.heightMm)) < 0.2 &&
        Math.abs(seg.by - (myNode.originMm.y + myNode.heightMm)) < 0.2;
      if (!onLeft && !onRight && !onTop && !onBottom) continue;

      const p1 = worldToLocalCss({ x: seg.ax, y: seg.ay }, myNode, this.screen);
      const p2 = worldToLocalCss({ x: seg.bx, y: seg.by }, myNode, this.screen);
      const nudgeX = onRight ? -2 : onLeft ? 2 : 0;
      const nudgeY = onBottom ? -2 : onTop ? 2 : 0;

      ctx.strokeStyle = '#f59e0b';
      ctx.shadowColor = '#f59e0b';
      ctx.shadowBlur = 10;
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(p1.x + nudgeX, p1.y + nudgeY);
      ctx.lineTo(p2.x + nudgeX, p2.y + nudgeY);
      ctx.stroke();
    }
    ctx.restore();

    // 2) Draw EVERY active portal seam attached to this node (supports 2, 3, 4+ devices!)
    const flashBoost = nowPerf < this.seamFlashUntilMs ? (this.seamFlashUntilMs - nowPerf) / 900 : 0;
    const glowWidth = (10 + 18 * flashBoost) * (pxPerMm / 5);
    const pulse = 0.78 + 0.22 * Math.sin(nowPerf * 0.008);

    for (const { portal, edge: myEdge } of myPortals) {
      const [span0, span1] = localPortalSpan(portal, myNode);
      ctx.save();
      let x1 = 0;
      let y1 = 0;
      let x2 = 0;
      let y2 = 0;
      let inwardX = 0;
      let inwardY = 0;

      if (myEdge === 'R') {
        x1 = x2 = this.screen.cssWidth;
        y1 = span0 * pxPerMm;
        y2 = span1 * pxPerMm;
        inwardX = -1;
      } else if (myEdge === 'L') {
        x1 = x2 = 0;
        y1 = span0 * pxPerMm;
        y2 = span1 * pxPerMm;
        inwardX = 1;
      } else if (myEdge === 'B') {
        y1 = y2 = this.screen.cssHeight;
        x1 = span0 * pxPerMm;
        x2 = span1 * pxPerMm;
        inwardY = -1;
      } else {
        y1 = y2 = 0;
        x1 = span0 * pxPerMm;
        x2 = span1 * pxPerMm;
        inwardY = 1;
      }

      const isImplicit = portal.kind === 'implicit';
      const primaryRgb = isImplicit ? '52, 211, 153' : '34, 211, 238';
      const grad = ctx.createLinearGradient(
        x1,
        y1,
        x1 + inwardX * glowWidth * 2.2,
        y1 + inwardY * glowWidth * 2.2
      );
      grad.addColorStop(0, `rgba(${primaryRgb}, ${0.55 + 0.4 * flashBoost})`);
      grad.addColorStop(0.5, `rgba(168, 85, 247, ${0.18 + 0.25 * flashBoost})`);
      grad.addColorStop(1, `rgba(${primaryRgb}, 0)`);

      ctx.fillStyle = grad;
      if (myEdge === 'L' || myEdge === 'R') {
        const rx = myEdge === 'R' ? x1 - glowWidth * 2.2 : 0;
        ctx.fillRect(rx, y1, glowWidth * 2.2, Math.max(0, y2 - y1));
      } else {
        const ry = myEdge === 'B' ? y1 - glowWidth * 2.2 : 0;
        ctx.fillRect(x1, ry, Math.max(0, x2 - x1), glowWidth * 2.2);
      }

      ctx.strokeStyle = isImplicit
        ? `rgba(110, 231, 183, ${Math.min(1, pulse + flashBoost)})`
        : `rgba(103, 232, 249, ${Math.min(1, pulse + flashBoost)})`;
      ctx.shadowColor = isImplicit ? '#34d399' : '#22d3ee';
      ctx.shadowBlur = 14 + 14 * flashBoost;
      ctx.lineWidth = 4 + 3 * flashBoost;
      ctx.beginPath();
      ctx.moveTo(x1 + inwardX * 2, y1 + inwardY * 2);
      ctx.lineTo(x2 + inwardX * 2, y2 + inwardY * 2);
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(x1 + inwardX * 2, y1 + inwardY * 2, 3.2, 0, Math.PI * 2);
      ctx.arc(x2 + inwardX * 2, y2 + inwardY * 2, 3.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  private drawBalls(
    ctx: CanvasRenderingContext2D,
    myNode: TopologyNode,
    pxPerMm: number,
    nowPerf: number
  ): void {
    const state = this.getRenderBallsState();
    if (!state) return;

    const w = this.screen.cssWidth;
    const h = this.screen.cssHeight;
    let visibleOnScreen = 0;

    // Interactive touch force field ripples
    for (const force of Object.values(state.forces)) {
      if (!force.active) continue;
      const pt = worldToLocalCss({ x: force.xMm, y: force.yMm }, myNode, this.screen);
      const rPx = 28 * pxPerMm;
      if (pt.x < -rPx || pt.x > w + rPx || pt.y < -rPx || pt.y > h + rPx) continue;
      const pulse = 0.72 + 0.28 * Math.sin(nowPerf * 0.012);
      ctx.save();
      const grad = ctx.createRadialGradient(pt.x, pt.y, 2, pt.x, pt.y, rPx);
      grad.addColorStop(0, 'rgba(34, 211, 238, 0.34)');
      grad.addColorStop(0.6, 'rgba(168, 85, 247, 0.14)');
      grad.addColorStop(1, 'rgba(34, 211, 238, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, rPx, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = `rgba(103, 232, 249, ${0.55 * pulse})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, rPx * (0.45 + 0.45 * ((nowPerf % 600) / 600)), 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // 100 glossy colorful colliding balls (zero shadowBlur for locked 120 fps on iOS Safari!)
    ctx.save();
    for (let i = 0; i < state.count; i++) {
      const wx = state.xy[i * 2];
      const wy = state.xy[i * 2 + 1];
      const meta = getBallMeta(i);
      const pt = worldToLocalCss({ x: wx, y: wy }, myNode, this.screen);
      const rPx = meta.radiusMm * pxPerMm;

      if (pt.x >= 0 && pt.x <= w && pt.y >= 0 && pt.y <= h) {
        visibleOnScreen += 1;
      }
      if (pt.x < -rPx * 2 || pt.x > w + rPx * 2 || pt.y < -rPx * 2 || pt.y > h + rPx * 2) {
        continue;
      }

      // Soft outer halo
      ctx.globalAlpha = 0.22;
      ctx.fillStyle = meta.color;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, rPx * 1.48, 0, Math.PI * 2);
      ctx.fill();

      // Solid colorful sphere
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, rPx, 0, Math.PI * 2);
      ctx.fill();

      // Glossy specular dot
      ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
      ctx.beginPath();
      ctx.arc(pt.x - rPx * 0.3, pt.y - rPx * 0.3, rPx * 0.28, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Subtle live ball count watermark on screen
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(226, 232, 240, 0.16)';
    ctx.font = `800 ${this.opts.embedded ? 36 : 56}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.fillText(String(visibleOnScreen), w / 2, h / 2 - 6);
    ctx.fillStyle = 'rgba(148, 163, 184, 0.48)';
    ctx.font = `600 ${this.opts.embedded ? 9.5 : 12}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.fillText(
      `本機 ${visibleOnScreen} / ${state.count} 顆彩球 · 拖曳可推球穿過傳送門`,
      w / 2,
      h / 2 + (this.opts.embedded ? 22 : 34)
    );
    ctx.restore();
  }

  private drawSprites(
    ctx: CanvasRenderingContext2D,
    myNode: TopologyNode,
    pxPerMm: number,
    nowPerf: number
  ): void {
    const state = this.getRenderSpritesState();
    if (!state) return;

    const w = this.screen.cssWidth;
    const h = this.screen.cssHeight;
    let visibleOnScreen = 0;

    // Interactive finger lure beacons
    for (const lure of Object.values(state.lures)) {
      if (!lure.active) continue;
      const pt = worldToLocalCss({ x: lure.xMm, y: lure.yMm }, myNode, this.screen);
      const rPx = 22 * pxPerMm;
      if (pt.x < -rPx || pt.x > w + rPx || pt.y < -rPx || pt.y > h + rPx) continue;
      ctx.save();
      const grad = ctx.createRadialGradient(pt.x, pt.y, 2, pt.x, pt.y, rPx);
      grad.addColorStop(0, 'rgba(251, 191, 36, 0.42)');
      grad.addColorStop(0.55, 'rgba(244, 114, 182, 0.16)');
      grad.addColorStop(1, 'rgba(251, 191, 36, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, rPx, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(253, 224, 71, 0.78)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 6 + ((nowPerf % 800) / 800) * rPx * 0.75, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // 100 adorable walking glowing sprites
    ctx.save();
    for (let i = 0; i < state.count; i++) {
      const wx = state.xy[i * 2];
      const wy = state.xy[i * 2 + 1];
      const vx = state.vxy[i * 2] ?? 0;
      const vy = state.vxy[i * 2 + 1] ?? 0;
      const mood = state.mood[i] ?? 0;
      const meta = getSpriteMeta(i);
      const pt = worldToLocalCss({ x: wx, y: wy }, myNode, this.screen);
      const rPx = meta.radiusMm * pxPerMm;

      if (pt.x >= 0 && pt.x <= w && pt.y >= 0 && pt.y <= h) {
        visibleOnScreen += 1;
      }
      if (pt.x < -rPx * 3 || pt.x > w + rPx * 3 || pt.y < -rPx * 3 || pt.y > h + rPx * 3) {
        continue;
      }

      const speed = Math.hypot(vx, vy);
      const walkFactor = Math.min(1, speed / 14);
      const phase = nowPerf * 0.012 + meta.phaseOffset;
      const hop = Math.abs(Math.sin(phase)) * walkFactor * rPx * 0.52;
      const waddle = Math.sin(phase) * walkFactor * 0.14;

      const drawX = pt.x;
      const drawY = pt.y - hop;

      // Ground shadow
      ctx.fillStyle = 'rgba(0, 0, 0, 0.42)';
      ctx.beginPath();
      ctx.ellipse(pt.x, pt.y + rPx * 0.78, rPx * 0.82, rPx * 0.34, 0, 0, Math.PI * 2);
      ctx.fill();

      ctx.save();
      ctx.translate(drawX, drawY);
      ctx.rotate(waddle);

      // Ears / antenna
      ctx.fillStyle = meta.bodyColor;
      if (meta.earStyle === 'round') {
        ctx.beginPath();
        ctx.arc(-rPx * 0.62, -rPx * 0.68, rPx * 0.38, 0, Math.PI * 2);
        ctx.arc(rPx * 0.62, -rPx * 0.68, rPx * 0.38, 0, Math.PI * 2);
        ctx.fill();
      } else if (meta.earStyle === 'cat') {
        ctx.beginPath();
        ctx.moveTo(-rPx * 0.85, -rPx * 0.2);
        ctx.lineTo(-rPx * 0.65, -rPx * 1.15);
        ctx.lineTo(-rPx * 0.15, -rPx * 0.72);
        ctx.closePath();
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(rPx * 0.85, -rPx * 0.2);
        ctx.lineTo(rPx * 0.65, -rPx * 1.15);
        ctx.lineTo(rPx * 0.15, -rPx * 0.72);
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.strokeStyle = meta.bodyColor;
        ctx.lineWidth = Math.max(1.2, rPx * 0.18);
        ctx.beginPath();
        ctx.moveTo(0, -rPx * 0.8);
        ctx.lineTo(Math.sin(phase) * rPx * 0.25, -rPx * 1.45);
        ctx.stroke();
        ctx.fillStyle = '#fef08a';
        ctx.beginPath();
        ctx.arc(Math.sin(phase) * rPx * 0.25, -rPx * 1.48, rPx * 0.26, 0, Math.PI * 2);
        ctx.fill();
      }

      // Soft aura + plump chubby body
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = meta.bodyColor;
      ctx.beginPath();
      ctx.arc(0, 0, rPx * 1.35, 0, Math.PI * 2);
      ctx.fill();

      ctx.globalAlpha = 1;
      ctx.fillStyle = meta.bodyColor;
      ctx.beginPath();
      ctx.ellipse(0, 0, rPx * 1.02, rPx * 0.92, 0, 0, Math.PI * 2);
      ctx.fill();

      // Little feet waddling
      const footSwing = Math.sin(phase) * walkFactor * rPx * 0.25;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.55)';
      ctx.beginPath();
      ctx.arc(-rPx * 0.36, rPx * 0.82 + footSwing, rPx * 0.22, 0, Math.PI * 2);
      ctx.arc(rPx * 0.36, rPx * 0.82 - footSwing, rPx * 0.22, 0, Math.PI * 2);
      ctx.fill();

      // Expressive eyes looking along walking vector
      const lookX = speed > 1 ? (vx / speed) * rPx * 0.2 : 0;
      const lookY = speed > 1 ? (vy / speed) * rPx * 0.16 : 0;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(-rPx * 0.33 + lookX * 0.4, -rPx * 0.1 + lookY * 0.4, rPx * 0.26, 0, Math.PI * 2);
      ctx.arc(rPx * 0.33 + lookX * 0.4, -rPx * 0.1 + lookY * 0.4, rPx * 0.26, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#0f172a';
      ctx.beginPath();
      ctx.arc(-rPx * 0.33 + lookX, -rPx * 0.1 + lookY, rPx * 0.14, 0, Math.PI * 2);
      ctx.arc(rPx * 0.33 + lookX, -rPx * 0.1 + lookY, rPx * 0.14, 0, Math.PI * 2);
      ctx.fill();

      // Rosy cheeks
      ctx.fillStyle = 'rgba(251, 113, 133, 0.55)';
      ctx.beginPath();
      ctx.arc(-rPx * 0.58, rPx * 0.18, rPx * 0.16, 0, Math.PI * 2);
      ctx.arc(rPx * 0.58, rPx * 0.18, rPx * 0.16, 0, Math.PI * 2);
      ctx.fill();

      // Tiny mood spark when crossing portal or lured to finger
      if (mood === 2 && i % 4 === 0) {
        ctx.fillStyle = '#fde047';
        ctx.beginPath();
        ctx.arc(0, -rPx * 1.45, rPx * 0.2, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();
    }
    ctx.restore();

    // Subtle live sprite count watermark on screen
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(226, 232, 240, 0.16)';
    ctx.font = `800 ${this.opts.embedded ? 36 : 56}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.fillText(String(visibleOnScreen), w / 2, h / 2 - 6);
    ctx.fillStyle = 'rgba(148, 163, 184, 0.48)';
    ctx.font = `600 ${this.opts.embedded ? 9.5 : 12}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.fillText(
      `本機 ${visibleOnScreen} / ${state.count} 隻小精靈 · 按住螢幕可召喚牠們跨屏集合`,
      w / 2,
      h / 2 + (this.opts.embedded ? 22 : 34)
    );
    ctx.restore();
  }

  private drawPinchPong(
    ctx: CanvasRenderingContext2D,
    myNode: TopologyNode,
    pxPerMm: number,
    nowPerf: number
  ): void {
    const state = this.getRenderPongState();
    if (!this.isStitched) return;

    const w = this.screen.cssWidth;
    const h = this.screen.cssHeight;

    // Scoreboard watermark in center of each screen
    const myScore = state.scores[this.opts.deviceId] ?? 0;
    const otherId = state.playerOrder.find((id) => id !== this.opts.deviceId);
    const otherScore = otherId ? (state.scores[otherId] ?? 0) : 0;

    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(226, 232, 240, 0.12)';
    ctx.font = `800 ${this.opts.embedded ? 52 : 76}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.fillText(String(myScore), w / 2, h / 2 - (this.opts.embedded ? 6 : 10));

    ctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
    ctx.font = `600 ${this.opts.embedded ? 10 : 12}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.fillText(
      `本機 ${myScore} : ${otherScore} 對手 · 連擊 ${state.rallyCount}`,
      w / 2,
      h / 2 + (this.opts.embedded ? 28 : 42)
    );

    if (state.phase === 'serve_countdown') {
      const secs = Math.max(1, Math.ceil(state.countdownMs / 350));
      ctx.fillStyle = '#67e8f9';
      ctx.font = `800 ${this.opts.embedded ? 18 : 24}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.fillText(`發球 ${secs}`, w / 2, h * 0.28);
    } else if (state.phase === 'goal_pause') {
      const iScored = state.lastScorerId === this.opts.deviceId;
      ctx.fillStyle = iScored ? '#34d399' : '#fb7185';
      ctx.font = `800 ${this.opts.embedded ? 18 : 24}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.fillText(iScored ? '得分！' : '失分！', w / 2, h * 0.28);
    }
    ctx.restore();

    // Draw paddles
    for (const paddle of Object.values(state.paddles)) {
      const isMine = paddle.deviceId === this.opts.deviceId;
      const worldCenter: Vec2 =
        paddle.side === 'L' || paddle.side === 'R'
          ? { x: paddle.anchorMm, y: paddle.posMm }
          : { x: paddle.posMm, y: paddle.anchorMm };
      const pt = worldToLocalCss(worldCenter, myNode, this.screen);

      const pw =
        (paddle.side === 'L' || paddle.side === 'R' ? paddle.thicknessMm : paddle.lengthMm) *
        pxPerMm;
      const ph =
        (paddle.side === 'L' || paddle.side === 'R' ? paddle.lengthMm : paddle.thicknessMm) *
        pxPerMm;

      // Skip if completely outside this viewport
      if (pt.x + pw < -20 || pt.x - pw > w + 20 || pt.y + ph < -20 || pt.y - ph > h + 20) {
        continue;
      }

      ctx.save();
      const color = isMine ? '#22d3ee' : '#c084fc';
      ctx.fillStyle = color;
      ctx.shadowColor = color;
      ctx.shadowBlur = 16;
      roundRect(ctx, pt.x - pw / 2, pt.y - ph / 2, pw, ph, Math.min(pw, ph) / 2);
      ctx.fill();

      // Subtle touch rail hint for local player
      if (isMine) {
        ctx.shadowBlur = 0;
        ctx.fillStyle = 'rgba(255,255,255,0.65)';
        roundRect(ctx, pt.x - pw * 0.25, pt.y - ph * 0.25, pw * 0.5, ph * 0.5, 4);
        ctx.fill();
      }
      ctx.restore();
    }

    // Update & render ball trail + ball
    const bx = state.ball.xMm;
    const by = state.ball.yMm;
    if (state.phase === 'playing') {
      this.ballTrail.push({ xMm: bx, yMm: by, atMs: nowPerf });
      if (this.ballTrail.length > 14) this.ballTrail.shift();
    } else {
      this.ballTrail = [];
    }

    ctx.save();
    for (let i = 0; i < this.ballTrail.length; i++) {
      const tr = this.ballTrail[i];
      const frac = (i + 1) / this.ballTrail.length;
      const pt = worldToLocalCss({ x: tr.xMm, y: tr.yMm }, myNode, this.screen);
      ctx.fillStyle = `rgba(34, 211, 238, ${frac * 0.34})`;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, state.ball.radiusMm * pxPerMm * (0.4 + 0.55 * frac), 0, Math.PI * 2);
      ctx.fill();
    }

    const ballCss = worldToLocalCss({ x: bx, y: by }, myNode, this.screen);
    const ballR = state.ball.radiusMm * pxPerMm;
    if (
      ballCss.x > -ballR * 3 &&
      ballCss.x < w + ballR * 3 &&
      ballCss.y > -ballR * 3 &&
      ballCss.y < h + ballR * 3
    ) {
      ctx.fillStyle = '#ffffff';
      ctx.shadowColor = '#22d3ee';
      ctx.shadowBlur = 18;
      ctx.beginPath();
      ctx.arc(ballCss.x, ballCss.y, ballR, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawDesktopCard(ctx: CanvasRenderingContext2D, myNode: TopologyNode, pxPerMm: number): void {
    const { state, cursors } = this.getRenderDesktopState();
    const card = state.card;
    const center = worldToLocalCss({ x: card.xMm, y: card.yMm }, myNode, this.screen);
    const cw = card.widthMm * pxPerMm;
    const ch = card.heightMm * pxPerMm;

    ctx.save();
    const grad = ctx.createLinearGradient(
      center.x - cw / 2,
      center.y - ch / 2,
      center.x + cw / 2,
      center.y + ch / 2
    );
    grad.addColorStop(0, 'rgba(34, 211, 238, 0.28)');
    grad.addColorStop(1, 'rgba(168, 85, 247, 0.34)');

    ctx.fillStyle = grad;
    ctx.strokeStyle = card.draggingBy ? '#ffffff' : '#38bdf8';
    ctx.lineWidth = 2;
    ctx.shadowColor = '#22d3ee';
    ctx.shadowBlur = card.draggingBy ? 22 : 12;
    roundRect(ctx, center.x - cw / 2, center.y - ch / 2, cw, ch, 12);
    ctx.fill();
    ctx.stroke();

    ctx.shadowBlur = 0;
    ctx.fillStyle = '#f8fafc';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `700 ${Math.max(10, Math.round(pxPerMm * 2.4))}px -apple-system, sans-serif`;
    ctx.fillText(card.label, center.x, center.y - ch * 0.12);
    ctx.fillStyle = '#cbd5e1';
    ctx.font = `500 ${Math.max(9, Math.round(pxPerMm * 1.8))}px ui-monospace, monospace`;
    ctx.fillText(`${card.xMm.toFixed(0)}, ${card.yMm.toFixed(0)} mm`, center.x, center.y + ch * 0.18);

    // Render cross-screen cursors
    for (const [id, cur] of Object.entries(cursors)) {
      if (!cur.pressed) continue;
      const pt = worldToLocalCss({ x: cur.xMm, y: cur.yMm }, myNode, this.screen);
      ctx.fillStyle = id === this.opts.deviceId ? '#22d3ee' : '#f472b6';
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 7, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawActivePinchBeacon(
    ctx: CanvasRenderingContext2D,
    pxPerMm: number,
    nowPerf: number
  ): void {
    const pv = this.activePinchVisual;
    if (!pv) return;

    const elapsed = nowPerf - pv.startedAtMs;
    const expired = elapsed > 450;
    if (expired && !pv.timedOut) {
      pv.timedOut = true;
      this.showToast('超過 400 ms 同步視窗，請放開再雙機同時按住邊緣', false, 1800);
    }

    let x = 0;
    let y = 0;
    if (pv.edge === 'L') {
      x = 8;
      y = pv.offsetMm * pxPerMm;
    } else if (pv.edge === 'R') {
      x = this.screen.cssWidth - 8;
      y = pv.offsetMm * pxPerMm;
    } else if (pv.edge === 'T') {
      x = pv.offsetMm * pxPerMm;
      y = 8;
    } else {
      x = pv.offsetMm * pxPerMm;
      y = this.screen.cssHeight - 8;
    }

    const frac = Math.min(1, elapsed / 400);
    const radius = 16 + frac * 34;

    ctx.save();
    ctx.strokeStyle = expired ? 'rgba(251, 113, 133, 0.7)' : 'rgba(34, 211, 238, 0.95)';
    ctx.lineWidth = 3;
    ctx.shadowColor = expired ? '#fb7185' : '#22d3ee';
    ctx.shadowBlur = 16;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = expired ? '#fda4af' : '#67e8f9';
    ctx.beginPath();
    ctx.arc(x, y, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  destroy(): void {
    this.destroyed = true;
    this.stopNtpTimers();
    if (this.rafId !== null) window.cancelAnimationFrame(this.rafId);
    if (this.simTimer !== null) window.clearInterval(this.simTimer);
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    for (const u of this.unsubTransport) u();
    for (const c of this.cleanupListeners) c();
    this.transport.disconnect();
    this.wakeLock?.release?.().catch(() => {});
  }
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}
