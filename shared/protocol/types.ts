export type Edge = 'L' | 'R' | 'T' | 'B';
export type RotationDeg = 0 | 90 | 180 | 270;
export type Platform = 'web' | 'ios' | 'android';
export type BezelMode = 'physical' | 'collapse';
export type AppId = 'balls' | 'sprites' | 'pong' | 'desktop' | 'agent_desk' | 'video_sync' | 'shared_board';

export interface Envelope<T extends string = string, P = unknown> {
  v: 1;
  type: T;
  roomId: string;
  senderId: string;
  seq: number;        // monotonic per sender
  sentAtMs: number;   // host-synced epoch ms (localMs + clockOffsetMs)
  payload: P;
}

export interface Transport {
  readonly localId: string;
  readonly status: 'idle' | 'connecting' | 'open' | 'closed';
  connect(roomId: string, endpoint: string): Promise<void>;
  disconnect(): void;
  send(msg: Envelope, opts?: { reliable?: boolean; targetId?: string }): void;
  onMessage(handler: (msg: Envelope) => void): () => void;
  onStatus(handler: (status: Transport['status']) => void): () => void;
}

export interface ScreenMetrics {
  widthMm: number;
  heightMm: number;
  cssWidth: number;
  cssHeight: number;
  dpr: number;
  ppi: number; // physical PPI (cssPxPerMm = ppi / 25.4 / dpr)
  calibrated: boolean;
  bezelMm: Record<Edge, number>;
  safeAreaMm: Record<Edge, number>;
}

export interface HelloPayload {
  deviceName: string;
  platform: Platform;
  roleHint: 'host' | 'peer' | 'auto';
  screen: ScreenMetrics;
  protocolCaps: string[];
}

export interface PingPayload {
  clientT0Ms: number;
}

export interface PongPayload {
  clientT0Ms: number;
  serverT1Ms: number;
  serverT2Ms: number;
}

export interface EdgePinchPayload {
  pinchId: string;
  edge: Edge;
  offsetMm: number;    // [0, H] for L/R; [0, W] for T/B
  offsetNorm: number;  // [0, 1]
  syncedAtMs: number;
  phase: 'down' | 'move' | 'up';
  intent: 'stitch' | 'unstitch' | 'nudge';
}

export type StitchRejectReason =
  | 'timeout'
  | 'non_complementary'
  | 'overlap_conflict'
  | 'portal_too_small'
  | 'loop_residual'
  | 'disconnected_pair'
  | 'duplicate';

export interface StitchMatchPayload {
  status: 'matched' | 'rejected';
  portalId?: string;
  pinchIds: [string, string] | [string];
  devices: [string, string] | [string];
  deltaMs?: number;
  effectAtMs?: number; // synced time for dual haptic + seam spark
  reason?: StitchRejectReason;
}

export interface UnstitchPayload {
  portalId?: string;
  deviceId?: string;
  reason: 'user' | 'disconnect' | 'timeout' | 'reset';
}

export interface Vec2 {
  x: number;
  y: number;
}

export interface TopologyNode {
  deviceId: string;
  deviceName: string;
  platform: Platform;
  originMm: Vec2;
  widthMm: number;
  heightMm: number;
  rotationDeg: RotationDeg;
  bezelMm: Record<Edge, number>;
  safeAreaMm: Record<Edge, number>;
}

export interface Portal {
  portalId: string;
  deviceA: string;
  edgeA: Edge;
  deviceB: string;
  edgeB: Edge;
  spanAxis: 'x' | 'y'; // 'y' => rangeMm is [yMin, yMax], seamMm is x; 'x' => [xMin, xMax], seamMm is y
  seamMm: number;
  gapMm: number;
  rangeMm: [number, number];
  kind: 'explicit' | 'implicit';
}

export interface BoundsMm {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface TopologyUpdatePayload {
  topologyVersion: number;
  hostId: string;
  bezelMode: BezelMode;
  nodes: TopologyNode[];
  portals: Portal[];
  boundsMm: BoundsMm;
}

export interface CursorState {
  xMm: number;
  yMm: number;
  pressed: boolean;
}

export interface WorldSnapshotPayload {
  tick: number;
  topologyVersion: number;
  hostTimeMs: number;
  activeAppId: AppId;
  isKeyframe: boolean;
  appState: Record<string, unknown>;
  cursors?: Record<string, CursorState>;
}

export interface MessageBusPayload {
  topic: string;
  fromDeviceId: string;
  toDeviceId?: string;
  correlationId?: string;
  body: Record<string, unknown>;
}

export interface RoomStatePayload {
  roomId: string;
  hostId: string;
  peers: Array<{ deviceId: string; deviceName?: string; platform?: Platform }>;
}

// App-specific state contracts carried inside WorldSnapshotPayload.appState

export interface DesktopCardState {
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  draggingBy?: string;
  color: string;
  label: string;
}

export interface DesktopAppState {
  card: DesktopCardState;
}

export interface PongPaddleState {
  deviceId: string;
  side: Edge;         // outer free edge: 'L'/'R' (horizontal) or 'T'/'B' (vertical)
  posMm: number;      // world coordinate along paddle movement axis (y for L/R, x for T/B)
  lengthMm: number;
  thicknessMm: number;
  anchorMm: number;   // fixed world coordinate along perpendicular axis (x for L/R, y for T/B)
}

export interface PongImpactEvent {
  id: number;
  xMm: number;
  yMm: number;
  kind: 'wall' | 'paddle' | 'portal' | 'goal';
  atMs: number;
}

export interface PongAppState {
  phase: 'waiting_stitch' | 'serve_countdown' | 'playing' | 'goal_pause';
  orientation: 'horizontal' | 'vertical';
  ball: {
    xMm: number;
    yMm: number;
    vxMm: number;
    vyMm: number;
    radiusMm: number;
    speedMm: number;
  };
  paddles: Record<string, PongPaddleState>;
  scores: Record<string, number>;
  playerOrder: [string, string] | [string];
  countdownMs: number;
  rallyCount: number;
  bestRally: number;
  lastScorerId?: string;
  impacts: PongImpactEvent[];
}

export interface TouchFieldInput {
  xMm: number;
  yMm: number;
  active: boolean;
}

export interface BallsAppState {
  count: number;
  /** Packed [x0, y0, x1, y1, ...] in world mm */
  xy: number[];
  /** Packed [vx0, vy0, vx1, vy1, ...] in mm/s */
  vxy: number[];
  forces: Record<string, TouchFieldInput>;
}

export interface SpritesAppState {
  count: number;
  /** Packed [x0, y0, x1, y1, ...] in world mm */
  xy: number[];
  /** Packed [vx0, vy0, vx1, vy1, ...] in mm/s */
  vxy: number[];
  /** Per-sprite emote/state bit (0 = wander, 1 = portal-crossing, 2 = following finger) */
  mood: number[];
  lures: Record<string, TouchFieldInput>;
}
