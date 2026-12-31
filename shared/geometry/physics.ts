import type {
  DesktopCardState,
  Edge,
  PongAppState,
  PongImpactEvent,
  PongPaddleState,
  Portal,
  TopologyNode,
  TopologyUpdatePayload,
  Vec2,
} from '../protocol/types.js';

export interface WallSegment {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  kind: 'outer' | 'seam_wall' | 'portal_guide';
}

export interface StitchedField {
  orientation: 'horizontal' | 'vertical';
  primaryNode: TopologyNode;   // Left node (horizontal) or Top node (vertical)
  secondaryNode?: TopologyNode; // Right node (horizontal) or Bottom node (vertical)
  portal?: Portal;
  walls: WallSegment[];
  goalEdges: {
    primary: { axis: 'x' | 'y'; coord: number; minSpan: number; maxSpan: number; edge: Edge; deviceId: string };
    secondary?: { axis: 'x' | 'y'; coord: number; minSpan: number; maxSpan: number; edge: Edge; deviceId: string };
  };
}

const EPS = 1e-4;

/**
 * Builds the exact solid wall segments and goal edges for a 1- or 2-device topology.
 * Non-portal seam segments become solid walls; only the overlapping portal interval opens.
 */
export function buildStitchedField(topology: TopologyUpdatePayload): StitchedField {
  if (topology.nodes.length === 0) {
    throw new Error('Topology has no nodes');
  }

  if (topology.nodes.length === 1 || topology.portals.length === 0) {
    const n = topology.nodes[0];
    const x0 = n.originMm.x;
    const x1 = n.originMm.x + n.widthMm;
    const y0 = n.originMm.y;
    const y1 = n.originMm.y + n.heightMm;
    return {
      orientation: 'horizontal',
      primaryNode: n,
      walls: [
        { ax: x0, ay: y0, bx: x1, by: y0, kind: 'outer' },
        { ax: x0, ay: y1, bx: x1, by: y1, kind: 'outer' },
        { ax: x1, ay: y0, bx: x1, by: y1, kind: 'outer' },
      ],
      goalEdges: {
        primary: { axis: 'x', coord: x0, minSpan: y0, maxSpan: y1, edge: 'L', deviceId: n.deviceId },
      },
    };
  }

  const portal = topology.portals[0];
  const nodeMap = new Map(topology.nodes.map((n) => [n.deviceId, n]));
  const rawA = nodeMap.get(portal.deviceA) ?? topology.nodes[0];
  const rawB = nodeMap.get(portal.deviceB) ?? topology.nodes[1];

  const walls: WallSegment[] = [];

  if (portal.spanAxis === 'y') {
    // Horizontal stitch (L <-> R)
    const [left, right] = rawA.originMm.x <= rawB.originMm.x ? [rawA, rawB] : [rawB, rawA];
    const Lx0 = left.originMm.x;
    const Lx1 = left.originMm.x + left.widthMm;
    const Ly0 = left.originMm.y;
    const Ly1 = left.originMm.y + left.heightMm;

    const Rx0 = right.originMm.x;
    const Rx1 = right.originMm.x + right.widthMm;
    const Ry0 = right.originMm.y;
    const Ry1 = right.originMm.y + right.heightMm;

    const Py0 = portal.rangeMm[0];
    const Py1 = portal.rangeMm[1];

    // Outer top/bottom walls on both devices
    walls.push({ ax: Lx0, ay: Ly0, bx: Lx1, by: Ly0, kind: 'outer' });
    walls.push({ ax: Lx0, ay: Ly1, bx: Lx1, by: Ly1, kind: 'outer' });
    walls.push({ ax: Rx0, ay: Ry0, bx: Rx1, by: Ry0, kind: 'outer' });
    walls.push({ ax: Rx0, ay: Ry1, bx: Rx1, by: Ry1, kind: 'outer' });

    // Non-portal solid seam walls (staggered Tetris walls!)
    if (Py0 - Ly0 > EPS) {
      walls.push({ ax: Lx1, ay: Ly0, bx: Lx1, by: Py0, kind: 'seam_wall' });
    }
    if (Ly1 - Py1 > EPS) {
      walls.push({ ax: Lx1, ay: Py1, bx: Lx1, by: Ly1, kind: 'seam_wall' });
    }
    if (Py0 - Ry0 > EPS) {
      walls.push({ ax: Rx0, ay: Ry0, bx: Rx0, by: Py0, kind: 'seam_wall' });
    }
    if (Ry1 - Py1 > EPS) {
      walls.push({ ax: Rx0, ay: Py1, bx: Rx0, by: Ry1, kind: 'seam_wall' });
    }

    // Portal corridor ceiling & floor bridging physical bezel gap g
    if (Rx0 - Lx1 > EPS) {
      walls.push({ ax: Lx1, ay: Py0, bx: Rx0, by: Py0, kind: 'portal_guide' });
      walls.push({ ax: Lx1, ay: Py1, bx: Rx0, by: Py1, kind: 'portal_guide' });
    }

    return {
      orientation: 'horizontal',
      primaryNode: left,
      secondaryNode: right,
      portal,
      walls,
      goalEdges: {
        primary: { axis: 'x', coord: Lx0, minSpan: Ly0, maxSpan: Ly1, edge: 'L', deviceId: left.deviceId },
        secondary: { axis: 'x', coord: Rx1, minSpan: Ry0, maxSpan: Ry1, edge: 'R', deviceId: right.deviceId },
      },
    };
  } else {
    // Vertical stitch (T <-> B)
    const [top, bottom] = rawA.originMm.y <= rawB.originMm.y ? [rawA, rawB] : [rawB, rawA];
    const Tx0 = top.originMm.x;
    const Tx1 = top.originMm.x + top.widthMm;
    const Ty0 = top.originMm.y;
    const Ty1 = top.originMm.y + top.heightMm;

    const Bx0 = bottom.originMm.x;
    const Bx1 = bottom.originMm.x + bottom.widthMm;
    const By0 = bottom.originMm.y;
    const By1 = bottom.originMm.y + bottom.heightMm;

    const Px0 = portal.rangeMm[0];
    const Px1 = portal.rangeMm[1];

    // Outer left/right walls
    walls.push({ ax: Tx0, ay: Ty0, bx: Tx0, by: Ty1, kind: 'outer' });
    walls.push({ ax: Tx1, ay: Ty0, bx: Tx1, by: Ty1, kind: 'outer' });
    walls.push({ ax: Bx0, ay: By0, bx: Bx0, by: By1, kind: 'outer' });
    walls.push({ ax: Bx1, ay: By0, bx: Bx1, by: By1, kind: 'outer' });

    // Non-portal solid seam walls
    if (Px0 - Tx0 > EPS) {
      walls.push({ ax: Tx0, ay: Ty1, bx: Px0, by: Ty1, kind: 'seam_wall' });
    }
    if (Tx1 - Px1 > EPS) {
      walls.push({ ax: Px1, ay: Ty1, bx: Tx1, by: Ty1, kind: 'seam_wall' });
    }
    if (Px0 - Bx0 > EPS) {
      walls.push({ ax: Bx0, ay: By0, bx: Px0, by: By0, kind: 'seam_wall' });
    }
    if (Bx1 - Px1 > EPS) {
      walls.push({ ax: Px1, ay: By0, bx: Bx1, by: By0, kind: 'seam_wall' });
    }

    // Portal corridor side walls across bezel gap
    if (By0 - Ty1 > EPS) {
      walls.push({ ax: Px0, ay: Ty1, bx: Px0, by: By0, kind: 'portal_guide' });
      walls.push({ ax: Px1, ay: Ty1, bx: Px1, by: By0, kind: 'portal_guide' });
    }

    return {
      orientation: 'vertical',
      primaryNode: top,
      secondaryNode: bottom,
      portal,
      walls,
      goalEdges: {
        primary: { axis: 'y', coord: Ty0, minSpan: Tx0, maxSpan: Tx1, edge: 'T', deviceId: top.deviceId },
        secondary: { axis: 'y', coord: By1, minSpan: Bx0, maxSpan: Bx1, edge: 'B', deviceId: bottom.deviceId },
      },
    };
  }
}

function subtractIntervals(
  start: number,
  end: number,
  holes: Array<[number, number]>
): Array<[number, number]> {
  if (holes.length === 0) return [[start, end]];
  const sorted = holes
    .map(([a, b]): [number, number] => [Math.max(start, a), Math.min(end, b)])
    .filter(([a, b]) => b - a > EPS)
    .sort((a, b) => a[0] - b[0]);

  const result: Array<[number, number]> = [];
  let cursor = start;
  for (const [h0, h1] of sorted) {
    if (h0 - cursor > EPS) {
      result.push([cursor, h0]);
    }
    cursor = Math.max(cursor, h1);
  }
  if (end - cursor > EPS) {
    result.push([cursor, end]);
  }
  return result;
}

/**
 * General N-device closed boundary wall generator (N = 1, 2, 3, 4, ...).
 * For every edge of every node, subtracts all attached portal intervals so
 * non-portal segments become solid walls (seam_wall if that edge has a portal,
 * outer otherwise), and adds portal corridor guides across bezel gaps.
 */
export function buildClosedFieldWalls(topology: TopologyUpdatePayload): WallSegment[] {
  const walls: WallSegment[] = [];
  const edges: Edge[] = ['L', 'R', 'T', 'B'];

  for (const node of topology.nodes) {
    const x0 = node.originMm.x;
    const x1 = node.originMm.x + node.widthMm;
    const y0 = node.originMm.y;
    const y1 = node.originMm.y + node.heightMm;

    for (const edge of edges) {
      const attached = topology.portals.filter(
        (p) =>
          (p.deviceA === node.deviceId && p.edgeA === edge) ||
          (p.deviceB === node.deviceId && p.edgeB === edge)
      );
      const holes = attached.map((p) => p.rangeMm);
      const kind: WallSegment['kind'] = attached.length > 0 ? 'seam_wall' : 'outer';

      if (edge === 'L' || edge === 'R') {
        const x = edge === 'L' ? x0 : x1;
        for (const [s0, s1] of subtractIntervals(y0, y1, holes)) {
          walls.push({ ax: x, ay: s0, bx: x, by: s1, kind });
        }
      } else {
        const y = edge === 'T' ? y0 : y1;
        for (const [s0, s1] of subtractIntervals(x0, x1, holes)) {
          walls.push({ ax: s0, ay: y, bx: s1, by: y, kind });
        }
      }
    }
  }

  // Add portal corridor ceiling/floor or left/right guides across physical bezel gaps
  const nodeMap = new Map(topology.nodes.map((n) => [n.deviceId, n]));
  for (const portal of topology.portals) {
    if (portal.gapMm <= EPS) continue;
    const nA = nodeMap.get(portal.deviceA);
    const nB = nodeMap.get(portal.deviceB);
    if (!nA || !nB) continue;

    if (portal.spanAxis === 'y') {
      const [left, right] = nA.originMm.x <= nB.originMm.x ? [nA, nB] : [nB, nA];
      const lx1 = left.originMm.x + left.widthMm;
      const rx0 = right.originMm.x;
      if (rx0 - lx1 > EPS) {
        walls.push({ ax: lx1, ay: portal.rangeMm[0], bx: rx0, by: portal.rangeMm[0], kind: 'portal_guide' });
        walls.push({ ax: lx1, ay: portal.rangeMm[1], bx: rx0, by: portal.rangeMm[1], kind: 'portal_guide' });
      }
    } else {
      const [top, bottom] = nA.originMm.y <= nB.originMm.y ? [nA, nB] : [nB, nA];
      const ty1 = top.originMm.y + top.heightMm;
      const by0 = bottom.originMm.y;
      if (by0 - ty1 > EPS) {
        walls.push({ ax: portal.rangeMm[0], ay: ty1, bx: portal.rangeMm[0], by: by0, kind: 'portal_guide' });
        walls.push({ ax: portal.rangeMm[1], ay: ty1, bx: portal.rangeMm[1], by: by0, kind: 'portal_guide' });
      }
    }
  }

  return walls;
}

export function isPointInNode(pt: Vec2, node: TopologyNode, margin = 0): boolean {
  return (
    pt.x >= node.originMm.x + margin &&
    pt.x <= node.originMm.x + node.widthMm - margin &&
    pt.y >= node.originMm.y + margin &&
    pt.y <= node.originMm.y + node.heightMm - margin
  );
}

/**
 * Checks whether a point lies inside any device screen OR the open portal corridor.
 */
export function isPointInPlayableArea(
  pt: Vec2,
  topology: TopologyUpdatePayload,
  margin = 0
): boolean {
  for (const node of topology.nodes) {
    if (isPointInNode(pt, node, margin)) {
      return true;
    }
  }
  for (const portal of topology.portals) {
    const halfGap = portal.gapMm / 2 + margin + 1;
    if (portal.spanAxis === 'y') {
      if (
        pt.x >= portal.seamMm - halfGap &&
        pt.x <= portal.seamMm + halfGap &&
        pt.y >= portal.rangeMm[0] + margin &&
        pt.y <= portal.rangeMm[1] - margin
      ) {
        return true;
      }
    } else {
      if (
        pt.y >= portal.seamMm - halfGap &&
        pt.y <= portal.seamMm + halfGap &&
        pt.x >= portal.rangeMm[0] + margin &&
        pt.x <= portal.rangeMm[1] - margin
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Moves a desktop card smoothly from its current position toward target (x, y),
 * allowing passage across the seam ONLY through an active portal interval
 * and stopping cleanly at non-portal walls.
 */
export function clampDesktopCardMove(
  card: DesktopCardState,
  targetX: number,
  targetY: number,
  topology: TopologyUpdatePayload
): Vec2 {
  const halfW = card.widthMm / 2;
  const halfH = card.heightMm / 2;

  if (topology.nodes.length === 0) {
    return { x: targetX, y: targetY };
  }

  // Single screen: clamp strictly inside host screen
  if (topology.nodes.length === 1 || topology.portals.length === 0) {
    const n = topology.nodes[0];
    return {
      x: clamp(targetX, n.originMm.x + halfW, n.originMm.x + n.widthMm - halfW),
      y: clamp(targetY, n.originMm.y + halfH, n.originMm.y + n.heightMm - halfH),
    };
  }

  // General N-device portal-only crossing check
  const nodeMap = new Map(topology.nodes.map((n) => [n.deviceId, n]));
  const isCardValidAt = (x: number, y: number): boolean => {
    for (const n of topology.nodes) {
      if (
        x >= n.originMm.x + halfW &&
        x <= n.originMm.x + n.widthMm - halfW &&
        y >= n.originMm.y + halfH &&
        y <= n.originMm.y + n.heightMm - halfH
      ) {
        return true;
      }
    }
    for (const p of topology.portals) {
      const nA = nodeMap.get(p.deviceA);
      const nB = nodeMap.get(p.deviceB);
      if (!nA || !nB) continue;
      if (p.spanAxis === 'y') {
        const [left, right] = nA.originMm.x <= nB.originMm.x ? [nA, nB] : [nB, nA];
        const seamLeft = left.originMm.x + left.widthMm - halfW;
        const seamRight = right.originMm.x + halfW;
        const portalMargin = Math.min(halfH * 0.4, (p.rangeMm[1] - p.rangeMm[0]) * 0.25);
        if (
          x >= seamLeft &&
          x <= seamRight &&
          y >= p.rangeMm[0] + portalMargin &&
          y <= p.rangeMm[1] - portalMargin
        ) {
          return true;
        }
      } else {
        const [top, bottom] = nA.originMm.y <= nB.originMm.y ? [nA, nB] : [nB, nA];
        const seamTop = top.originMm.y + top.heightMm - halfH;
        const seamBottom = bottom.originMm.y + halfH;
        const portalMargin = Math.min(halfW * 0.4, (p.rangeMm[1] - p.rangeMm[0]) * 0.25);
        if (
          y >= seamTop &&
          y <= seamBottom &&
          x >= p.rangeMm[0] + portalMargin &&
          x <= p.rangeMm[1] - portalMargin
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const steps = Math.max(1, Math.ceil(Math.hypot(targetX - card.xMm, targetY - card.yMm) / 2));
  let cx = card.xMm;
  let cy = card.yMm;
  const stepX = (targetX - cx) / steps;
  const stepY = (targetY - cy) / steps;

  for (let i = 0; i < steps; i++) {
    const nx = cx + stepX;
    const ny = cy + stepY;
    if (isCardValidAt(nx, ny)) {
      cx = nx;
      cy = ny;
    } else if (isCardValidAt(nx, cy)) {
      cx = nx;
    } else if (isCardValidAt(cx, ny)) {
      cy = ny;
    }
  }

  return { x: cx, y: cy };
}

// ============================================================================
// Pinch Pong 60 Hz World-mm Physics
// ============================================================================

const PADDLE_INSET_MM = 9.5;
const PADDLE_THICKNESS_MM = 3.2;
const BALL_RADIUS_MM = 3.2;
const INITIAL_BALL_SPEED_MM = 88;
const MAX_BALL_SPEED_MM = 175;
const SPEED_BOOST_PER_HIT = 6;

export function createInitialPongState(
  topology: TopologyUpdatePayload,
  prevScores?: Record<string, number>,
  prevBestRally = 0
): PongAppState {
  const field = buildStitchedField(topology);
  const paddles: Record<string, PongPaddleState> = {};
  const scores: Record<string, number> = {};

  const primary = field.primaryNode;
  const secondary = field.secondaryNode;

  const makePaddle = (node: TopologyNode, side: Edge): PongPaddleState => {
    const spanLen = side === 'L' || side === 'R' ? node.heightMm : node.widthMm;
    const lengthMm = clamp(spanLen * 0.26, 20, 34);
    const centerSpan =
      side === 'L' || side === 'R'
        ? node.originMm.y + node.heightMm / 2
        : node.originMm.x + node.widthMm / 2;

    let anchorMm = 0;
    if (side === 'L') anchorMm = node.originMm.x + PADDLE_INSET_MM;
    if (side === 'R') anchorMm = node.originMm.x + node.widthMm - PADDLE_INSET_MM;
    if (side === 'T') anchorMm = node.originMm.y + PADDLE_INSET_MM;
    if (side === 'B') anchorMm = node.originMm.y + node.heightMm - PADDLE_INSET_MM;

    return {
      deviceId: node.deviceId,
      side,
      posMm: centerSpan,
      lengthMm,
      thicknessMm: PADDLE_THICKNESS_MM,
      anchorMm,
    };
  };

  paddles[primary.deviceId] = makePaddle(primary, field.goalEdges.primary.edge);
  scores[primary.deviceId] = prevScores?.[primary.deviceId] ?? 0;

  let playerOrder: [string, string] | [string] = [primary.deviceId];
  if (secondary && field.goalEdges.secondary) {
    paddles[secondary.deviceId] = makePaddle(secondary, field.goalEdges.secondary.edge);
    scores[secondary.deviceId] = prevScores?.[secondary.deviceId] ?? 0;
    playerOrder = [primary.deviceId, secondary.deviceId];
  }

  const serveOrigin = computeServeOrigin(field);
  const stitched = Boolean(secondary && field.portal);

  return {
    phase: stitched ? 'serve_countdown' : 'waiting_stitch',
    orientation: field.orientation,
    ball: {
      xMm: serveOrigin.x,
      yMm: serveOrigin.y,
      vxMm: 0,
      vyMm: 0,
      radiusMm: BALL_RADIUS_MM,
      speedMm: INITIAL_BALL_SPEED_MM,
    },
    paddles,
    scores,
    playerOrder,
    countdownMs: stitched ? 900 : 0,
    rallyCount: 0,
    bestRally: prevBestRally,
    impacts: [],
  };
}

function computeServeOrigin(field: StitchedField): Vec2 {
  if (field.portal) {
    const mid = (field.portal.rangeMm[0] + field.portal.rangeMm[1]) / 2;
    return field.portal.spanAxis === 'y'
      ? { x: field.portal.seamMm, y: mid }
      : { x: mid, y: field.portal.seamMm };
  }
  const n = field.primaryNode;
  return {
    x: n.originMm.x + n.widthMm / 2,
    y: n.originMm.y + n.heightMm / 2,
  };
}

export function clampPaddlePosition(
  paddle: PongPaddleState,
  targetPosMm: number,
  node: TopologyNode
): number {
  const half = paddle.lengthMm / 2;
  if (paddle.side === 'L' || paddle.side === 'R') {
    return clamp(targetPosMm, node.originMm.y + half + 1, node.originMm.y + node.heightMm - half - 1);
  }
  return clamp(targetPosMm, node.originMm.x + half + 1, node.originMm.x + node.widthMm - half - 1);
}

export function syncPongToTopology(
  prev: PongAppState,
  topology: TopologyUpdatePayload
): PongAppState {
  const next = createInitialPongState(topology, prev.scores, prev.bestRally);
  // Preserve paddle positions where device still exists, clamped to new node bounds
  const nodeMap = new Map(topology.nodes.map((n) => [n.deviceId, n]));
  for (const [devId, paddle] of Object.entries(next.paddles)) {
    const old = prev.paddles[devId];
    const node = nodeMap.get(devId);
    if (old && node && old.side === paddle.side) {
      paddle.posMm = clampPaddlePosition(paddle, old.posMm, node);
    }
  }
  return next;
}

export interface StepPongOptions {
  dtSec: number;
  nowMs: number;
  topology: TopologyUpdatePayload;
  paddleInputs: Record<string, number>;
  nextImpactId: () => number;
  serveDirectionSeed?: number;
}

function closestPointOnSegment(px: number, py: number, seg: WallSegment): Vec2 {
  const dx = seg.bx - seg.ax;
  const dy = seg.by - seg.ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return { x: seg.ax, y: seg.ay };
  const t = clamp(((px - seg.ax) * dx + (py - seg.ay) * dy) / lenSq, 0, 1);
  return {
    x: seg.ax + t * dx,
    y: seg.ay + t * dy,
  };
}

/**
 * Deterministic 60 Hz Pinch Pong step (with 4 sub-steps for tunneling immunity).
 */
export function stepPongState(state: PongAppState, opts: StepPongOptions): PongAppState {
  const field = buildStitchedField(opts.topology);
  const nodeMap = new Map(opts.topology.nodes.map((n) => [n.deviceId, n]));

  // Keep only recent impact events (for visual spark & audio triggers on clients)
  const impacts: PongImpactEvent[] = state.impacts.filter((ev) => opts.nowMs - ev.atMs < 700);

  // Update paddles from inputs
  const paddles: Record<string, PongPaddleState> = {};
  for (const [devId, p] of Object.entries(state.paddles)) {
    const node = nodeMap.get(devId);
    const inputPos = opts.paddleInputs[devId];
    const nextPos =
      node && typeof inputPos === 'number' && Number.isFinite(inputPos)
        ? clampPaddlePosition(p, inputPos, node)
        : p.posMm;
    paddles[devId] = { ...p, posMm: nextPos };
  }

  const ball = { ...state.ball };
  const scores = { ...state.scores };
  let phase = state.phase;
  let countdownMs = state.countdownMs;
  let rallyCount = state.rallyCount;
  let bestRally = state.bestRally;
  let lastScorerId = state.lastScorerId;

  if (phase === 'waiting_stitch') {
    const origin = computeServeOrigin(field);
    ball.xMm = origin.x;
    ball.yMm = origin.y;
    ball.vxMm = 0;
    ball.vyMm = 0;
    return {
      ...state,
      orientation: field.orientation,
      paddles,
      ball,
      scores,
      impacts,
    };
  }

  if (phase === 'serve_countdown' || phase === 'goal_pause') {
    countdownMs = Math.max(0, countdownMs - opts.dtSec * 1000);
    const origin = computeServeOrigin(field);
    if (phase === 'serve_countdown') {
      ball.xMm = origin.x;
      ball.yMm = origin.y;
      ball.vxMm = 0;
      ball.vyMm = 0;
    }
    if (countdownMs <= 0) {
      if (phase === 'goal_pause') {
        phase = 'serve_countdown';
        countdownMs = 700;
        ball.xMm = origin.x;
        ball.yMm = origin.y;
        ball.vxMm = 0;
        ball.vyMm = 0;
      } else {
        // Launch ball!
        phase = 'playing';
        ball.speedMm = INITIAL_BALL_SPEED_MM;
        const seed = opts.serveDirectionSeed ?? ((opts.nowMs % 997) / 997);
        const sign = seed < 0.5 ? 1 : -1;
        // Slight angle (+/- 14 to 28 deg) so ball immediately feels dynamic without getting stuck vertical
        const angleMag = 0.25 + ((seed * 7.31) % 1) * 0.26;
        const angleSign = ((seed * 13.7) % 1) < 0.5 ? 1 : -1;
        const angle = angleMag * angleSign;
        if (field.orientation === 'horizontal') {
          ball.vxMm = Math.cos(angle) * ball.speedMm * sign;
          ball.vyMm = Math.sin(angle) * ball.speedMm;
        } else {
          ball.vxMm = Math.sin(angle) * ball.speedMm;
          ball.vyMm = Math.cos(angle) * ball.speedMm * sign;
        }
      }
    }
    return {
      ...state,
      phase,
      orientation: field.orientation,
      paddles,
      ball,
      scores,
      countdownMs,
      rallyCount,
      bestRally,
      lastScorerId,
      impacts,
    };
  }

  // Playing phase: 4 sub-steps for crisp solid-wall & corner reflection
  const subSteps = 4;
  const subDt = opts.dtSec / subSteps;
  const portal = field.portal;

  for (let s = 0; s < subSteps; s++) {
    const prevX = ball.xMm;
    const prevY = ball.yMm;
    ball.xMm += ball.vxMm * subDt;
    ball.yMm += ball.vyMm * subDt;

    // Detect clean portal crossing for visual shimmer feedback
    if (portal) {
      if (portal.spanAxis === 'y') {
        const crossed =
          (prevX < portal.seamMm && ball.xMm >= portal.seamMm) ||
          (prevX > portal.seamMm && ball.xMm <= portal.seamMm);
        if (crossed && ball.yMm >= portal.rangeMm[0] && ball.yMm <= portal.rangeMm[1]) {
          impacts.push({
            id: opts.nextImpactId(),
            xMm: portal.seamMm,
            yMm: ball.yMm,
            kind: 'portal',
            atMs: opts.nowMs,
          });
        }
      } else {
        const crossed =
          (prevY < portal.seamMm && ball.yMm >= portal.seamMm) ||
          (prevY > portal.seamMm && ball.yMm <= portal.seamMm);
        if (crossed && ball.xMm >= portal.rangeMm[0] && ball.xMm <= portal.rangeMm[1]) {
          impacts.push({
            id: opts.nextImpactId(),
            xMm: ball.xMm,
            yMm: portal.seamMm,
            kind: 'portal',
            atMs: opts.nowMs,
          });
        }
      }
    }

    // Resolve collisions against all solid wall segments (outer + staggered non-portal seam walls + portal corridor walls)
    for (const seg of field.walls) {
      const closest = closestPointOnSegment(ball.xMm, ball.yMm, seg);
      const dx = ball.xMm - closest.x;
      const dy = ball.yMm - closest.y;
      const dist = Math.hypot(dx, dy);

      if (dist < ball.radiusMm) {
        let nx = 0;
        let ny = 0;
        if (dist > 1e-6) {
          nx = dx / dist;
          ny = dy / dist;
        } else {
          // Ball center exactly on segment: use perpendicular normal opposing velocity
          const sdx = seg.bx - seg.ax;
          const sdy = seg.by - seg.ay;
          const slen = Math.hypot(sdx, sdy) || 1;
          nx = -sdy / slen;
          ny = sdx / slen;
          if (ball.vxMm * nx + ball.vyMm * ny > 0) {
            nx = -nx;
            ny = -ny;
          }
        }

        // Push ball out of wall
        const penetration = ball.radiusMm - dist;
        ball.xMm += nx * (penetration + 0.02);
        ball.yMm += ny * (penetration + 0.02);

        const vn = ball.vxMm * nx + ball.vyMm * ny;
        if (vn < 0) {
          ball.vxMm -= 2 * vn * nx;
          ball.vyMm -= 2 * vn * ny;
          impacts.push({
            id: opts.nextImpactId(),
            xMm: closest.x,
            yMm: closest.y,
            kind: 'wall',
            atMs: opts.nowMs,
          });
        }
      }
    }

    // Resolve paddle collisions
    for (const paddle of Object.values(paddles)) {
      const halfLen = paddle.lengthMm / 2;
      const halfThick = paddle.thicknessMm / 2;

      if (paddle.side === 'L' || paddle.side === 'R') {
        const hitX = Math.abs(ball.xMm - paddle.anchorMm) <= ball.radiusMm + halfThick;
        const hitY = Math.abs(ball.yMm - paddle.posMm) <= halfLen + ball.radiusMm * 0.85;
        const movingToward =
          (paddle.side === 'L' && ball.vxMm < 0) ||
          (paddle.side === 'R' && ball.vxMm > 0);

        if (hitX && hitY && movingToward) {
          const hitNorm = clamp((ball.yMm - paddle.posMm) / halfLen, -1, 1);
          const maxBounceAngle = Math.PI * 0.34; // ~61 degrees
          const bounceAngle = hitNorm * maxBounceAngle;
          ball.speedMm = Math.min(MAX_BALL_SPEED_MM, ball.speedMm + SPEED_BOOST_PER_HIT);
          const outDir = paddle.side === 'L' ? 1 : -1;
          ball.vxMm = Math.cos(bounceAngle) * ball.speedMm * outDir;
          ball.vyMm = Math.sin(bounceAngle) * ball.speedMm;
          ball.xMm = paddle.anchorMm + outDir * (ball.radiusMm + halfThick + 0.2);

          rallyCount += 1;
          if (rallyCount > bestRally) bestRally = rallyCount;
          impacts.push({
            id: opts.nextImpactId(),
            xMm: paddle.anchorMm,
            yMm: ball.yMm,
            kind: 'paddle',
            atMs: opts.nowMs,
          });
        }
      } else {
        const hitY = Math.abs(ball.yMm - paddle.anchorMm) <= ball.radiusMm + halfThick;
        const hitX = Math.abs(ball.xMm - paddle.posMm) <= halfLen + ball.radiusMm * 0.85;
        const movingToward =
          (paddle.side === 'T' && ball.vyMm < 0) ||
          (paddle.side === 'B' && ball.vyMm > 0);

        if (hitY && hitX && movingToward) {
          const hitNorm = clamp((ball.xMm - paddle.posMm) / halfLen, -1, 1);
          const maxBounceAngle = Math.PI * 0.34;
          const bounceAngle = hitNorm * maxBounceAngle;
          ball.speedMm = Math.min(MAX_BALL_SPEED_MM, ball.speedMm + SPEED_BOOST_PER_HIT);
          const outDir = paddle.side === 'T' ? 1 : -1;
          ball.vxMm = Math.sin(bounceAngle) * ball.speedMm;
          ball.vyMm = Math.cos(bounceAngle) * ball.speedMm * outDir;
          ball.yMm = paddle.anchorMm + outDir * (ball.radiusMm + halfThick + 0.2);

          rallyCount += 1;
          if (rallyCount > bestRally) bestRally = rallyCount;
          impacts.push({
            id: opts.nextImpactId(),
            xMm: ball.xMm,
            yMm: paddle.anchorMm,
            kind: 'paddle',
            atMs: opts.nowMs,
          });
        }
      }
    }

    // Check goals (ball exits behind outer paddle edge)
    const primaryGoal = field.goalEdges.primary;
    const secondaryGoal = field.goalEdges.secondary;

    let scoredBy: string | undefined;
    if (primaryGoal.axis === 'x') {
      if (ball.xMm < primaryGoal.coord - ball.radiusMm) {
        scoredBy = secondaryGoal?.deviceId ?? primaryGoal.deviceId;
      } else if (secondaryGoal && ball.xMm > secondaryGoal.coord + ball.radiusMm) {
        scoredBy = primaryGoal.deviceId;
      }
    } else {
      if (ball.yMm < primaryGoal.coord - ball.radiusMm) {
        scoredBy = secondaryGoal?.deviceId ?? primaryGoal.deviceId;
      } else if (secondaryGoal && ball.yMm > secondaryGoal.coord + ball.radiusMm) {
        scoredBy = primaryGoal.deviceId;
      }
    }

    if (scoredBy) {
      scores[scoredBy] = (scores[scoredBy] ?? 0) + 1;
      lastScorerId = scoredBy;
      rallyCount = 0;
      phase = 'goal_pause';
      countdownMs = 950;
      impacts.push({
        id: opts.nextImpactId(),
        xMm: clamp(ball.xMm, opts.topology.boundsMm.minX, opts.topology.boundsMm.maxX),
        yMm: clamp(ball.yMm, opts.topology.boundsMm.minY, opts.topology.boundsMm.maxY),
        kind: 'goal',
        atMs: opts.nowMs,
      });
      break;
    }
  }

  return {
    ...state,
    phase,
    orientation: field.orientation,
    ball,
    paddles,
    scores,
    countdownMs,
    rallyCount,
    bestRally,
    lastScorerId,
    impacts: impacts.slice(-16),
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
