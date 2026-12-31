import type {
  BallsAppState,
  Portal,
  SpritesAppState,
  TopologyNode,
  TopologyUpdatePayload,
  TouchFieldInput,
  Vec2,
} from '../protocol/types.js';
import {
  buildClosedFieldWalls,
  isPointInNode,
  isPointInPlayableArea,
  type WallSegment,
} from './physics.js';

export const BALL_COUNT = 100;
export const SPRITE_COUNT = 100;

export const VIBRANT_PALETTE = [
  '#22d3ee', // cyan
  '#38bdf8', // sky
  '#818cf8', // indigo
  '#a855f7', // purple
  '#e879f9', // fuchsia
  '#fb7185', // rose
  '#f97316', // orange
  '#fbbf24', // amber
  '#facc15', // yellow
  '#4ade80', // green
  '#2dd4bf', // teal
  '#f43f5e', // crimson-pink
] as const;

export interface BallMeta {
  color: string;
  radiusMm: number;
  mass: number;
}

export interface SpriteMeta {
  bodyColor: string;
  cheekColor: string;
  earStyle: 'round' | 'cat' | 'antenna';
  radiusMm: number;
  baseSpeedMm: number;
  phaseOffset: number;
}

function seededUnit(seed: number): number {
  const x = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

export function getBallMeta(index: number): BallMeta {
  const color = VIBRANT_PALETTE[index % VIBRANT_PALETTE.length];
  const radiusMm = 1.9 + seededUnit(index + 17) * 1.15; // 1.9 - 3.05 mm
  const mass = radiusMm * radiusMm;
  return { color, radiusMm, mass };
}

export function getSpriteMeta(index: number): SpriteMeta {
  const bodyColor = VIBRANT_PALETTE[index % VIBRANT_PALETTE.length];
  const styles: Array<SpriteMeta['earStyle']> = ['round', 'cat', 'antenna'];
  const earStyle = styles[index % styles.length];
  const radiusMm = 2.3 + seededUnit(index + 53) * 0.7; // 2.3 - 3.0 mm
  const baseSpeedMm = 18 + seededUnit(index + 91) * 16; // 18 - 34 mm/s
  const phaseOffset = seededUnit(index + 131) * Math.PI * 2;
  return {
    bodyColor,
    cheekColor: '#fda4af',
    earStyle,
    radiusMm,
    baseSpeedMm,
    phaseOffset,
  };
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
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

function findContainingNode(pt: Vec2, nodes: TopologyNode[]): TopologyNode | undefined {
  for (const n of nodes) {
    if (isPointInNode(pt, n, -1)) return n;
  }
  return undefined;
}

function randomPointInNode(node: TopologyNode, margin: number, seed: number): Vec2 {
  const safeMargin = Math.min(margin, node.widthMm * 0.25, node.heightMm * 0.25);
  const w = Math.max(2, node.widthMm - safeMargin * 2);
  const h = Math.max(2, node.heightMm - safeMargin * 2);
  return {
    x: node.originMm.x + safeMargin + seededUnit(seed) * w,
    y: node.originMm.y + safeMargin + seededUnit(seed + 19.3) * h,
  };
}

function clampPointIntoTopology(
  pt: Vec2,
  radius: number,
  topology: TopologyUpdatePayload
): Vec2 {
  if (isPointInPlayableArea(pt, topology, radius * 0.5)) {
    return pt;
  }
  // Snap to closest node bounds
  let bestNode = topology.nodes[0];
  let bestDist = Infinity;
  for (const n of topology.nodes) {
    const cx = clamp(pt.x, n.originMm.x + radius, n.originMm.x + n.widthMm - radius);
    const cy = clamp(pt.y, n.originMm.y + radius, n.originMm.y + n.heightMm - radius);
    const d = Math.hypot(pt.x - cx, pt.y - cy);
    if (d < bestDist) {
      bestDist = d;
      bestNode = n;
    }
  }
  return {
    x: clamp(pt.x, bestNode.originMm.x + radius + 0.5, bestNode.originMm.x + bestNode.widthMm - radius - 0.5),
    y: clamp(pt.y, bestNode.originMm.y + radius + 0.5, bestNode.originMm.y + bestNode.heightMm - radius - 0.5),
  };
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

// ============================================================================
// 100 Colorful Colliding Balls Simulation
// ============================================================================

export class BallsSimulation {
  private readonly count: number;
  private x: Float32Array;
  private y: Float32Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private r: Float32Array;
  private mass: Float32Array;
  private forces: Record<string, TouchFieldInput> = {};

  constructor(topology: TopologyUpdatePayload, count = BALL_COUNT) {
    this.count = count;
    this.x = new Float32Array(count);
    this.y = new Float32Array(count);
    this.vx = new Float32Array(count);
    this.vy = new Float32Array(count);
    this.r = new Float32Array(count);
    this.mass = new Float32Array(count);

    for (let i = 0; i < count; i++) {
      const meta = getBallMeta(i);
      this.r[i] = meta.radiusMm;
      this.mass[i] = meta.mass;
    }

    this.reset(topology);
  }

  reset(topology: TopologyUpdatePayload): void {
    const nodes = topology.nodes;
    if (nodes.length === 0) return;

    // Distribute nicely across available nodes on a jittered grid so balls start un-overlapped
    const cols = 10;
    const rows = Math.ceil(this.count / cols);

    for (let i = 0; i < this.count; i++) {
      const node = nodes[i % nodes.length];
      const localIdx = Math.floor(i / nodes.length);
      const col = localIdx % cols;
      const row = Math.floor(localIdx / cols) % rows;
      const margin = this.r[i] + 2;
      const availW = Math.max(4, node.widthMm - margin * 2);
      const availH = Math.max(4, node.heightMm - margin * 2);

      const u = (col + 0.25 + seededUnit(i * 3.1 + 1) * 0.5) / cols;
      const v = (row + 0.25 + seededUnit(i * 5.7 + 2) * 0.5) / Math.max(1, rows / nodes.length);

      this.x[i] = clamp(node.originMm.x + margin + u * availW, node.originMm.x + margin, node.originMm.x + node.widthMm - margin);
      this.y[i] = clamp(node.originMm.y + margin + (v % 1) * availH, node.originMm.y + margin, node.originMm.y + node.heightMm - margin);

      const angle = seededUnit(i * 11.3 + 7) * Math.PI * 2;
      const speed = 26 + seededUnit(i * 17.9 + 13) * 32; // 26 - 58 mm/s
      this.vx[i] = Math.cos(angle) * speed;
      this.vy[i] = Math.sin(angle) * speed;
    }
  }

  syncTopology(topology: TopologyUpdatePayload): void {
    if (topology.nodes.length === 0) return;
    const portals = topology.portals;

    for (let i = 0; i < this.count; i++) {
      const clamped = clampPointIntoTopology(
        { x: this.x[i], y: this.y[i] },
        this.r[i],
        topology
      );
      this.x[i] = clamped.x;
      this.y[i] = clamped.y;

      // When newly stitched, give a playful gentle nudge toward one of the portals to kick off the spill!
      if (portals.length > 0 && i % 3 === 0) {
        const portal = portals[i % portals.length];
        const portalMid = (portal.rangeMm[0] + portal.rangeMm[1]) / 2;
        const tx = portal.spanAxis === 'y' ? portal.seamMm : portalMid;
        const ty = portal.spanAxis === 'y' ? portalMid : portal.seamMm;
        const dx = tx - this.x[i];
        const dy = ty - this.y[i];
        const dist = Math.hypot(dx, dy) || 1;
        this.vx[i] += (dx / dist) * 18;
        this.vy[i] += (dy / dist) * 18;
      }
    }
  }

  setForce(deviceId: string, input: TouchFieldInput): void {
    if (!input.active) {
      delete this.forces[deviceId];
    } else {
      this.forces[deviceId] = { ...input };
    }
  }

  clearForces(): void {
    this.forces = {};
  }

  step(dtSec: number, topology: TopologyUpdatePayload): void {
    if (topology.nodes.length === 0) return;
    const walls = buildClosedFieldWalls(topology);
    const subSteps = 2;
    const subDt = dtSec / subSteps;
    const activeForces = Object.values(this.forces).filter((f) => f.active);

    for (let s = 0; s < subSteps; s++) {
      // 1) Integrate & apply interactive touch force ripples
      for (let i = 0; i < this.count; i++) {
        for (const f of activeForces) {
          const dx = this.x[i] - f.xMm;
          const dy = this.y[i] - f.yMm;
          const dist = Math.hypot(dx, dy);
          if (dist < 28 && dist > 0.1) {
            const strength = (1 - dist / 28) * 340 * subDt;
            const nx = dx / dist;
            const ny = dy / dist;
            // Radial push + slight swirl makes scattering balls through the portal super fun!
            this.vx[i] += (nx * 0.9 - ny * 0.25) * strength;
            this.vy[i] += (ny * 0.9 + nx * 0.25) * strength;
          }
        }

        // Gentle speed cap and minimum lively cruise speed so balls keep bouncing forever
        const spd = Math.hypot(this.vx[i], this.vy[i]);
        if (spd > 125) {
          const scale = 125 / spd;
          this.vx[i] *= scale;
          this.vy[i] *= scale;
        } else if (spd > 0.1 && spd < 18) {
          const boost = (18 / spd - 1) * Math.min(1, subDt * 3) + 1;
          this.vx[i] *= boost;
          this.vy[i] *= boost;
        } else if (spd <= 0.1) {
          const a = (i * 1.618) % (Math.PI * 2);
          this.vx[i] = Math.cos(a) * 24;
          this.vy[i] = Math.sin(a) * 24;
        } else if (spd > 62) {
          // Gentle damping back toward comfortable cruise speed after finger flick
          const drag = Math.pow(0.86, subDt);
          this.vx[i] *= drag;
          this.vy[i] *= drag;
        }

        this.x[i] += this.vx[i] * subDt;
        this.y[i] += this.vy[i] * subDt;
      }

      // 2) Elastic ball-to-ball collisions (O(N^2/2) for 100 balls = 4950 checks, <0.15ms!)
      const n = this.count;
      for (let i = 0; i < n; i++) {
        const xi = this.x[i];
        const yi = this.y[i];
        const ri = this.r[i];
        const mi = this.mass[i];

        for (let j = i + 1; j < n; j++) {
          const dx = this.x[j] - xi;
          const dy = this.y[j] - yi;
          const minDist = ri + this.r[j];
          const distSq = dx * dx + dy * dy;

          if (distSq < minDist * minDist) {
            const dist = Math.sqrt(distSq);
            let nx = 1;
            let ny = 0;
            if (dist > 1e-5) {
              nx = dx / dist;
              ny = dy / dist;
            }
            const overlap = minDist - dist;
            const mj = this.mass[j];
            const totalMass = mi + mj;
            const moveI = overlap * (mj / totalMass);
            const moveJ = overlap * (mi / totalMass);

            this.x[i] -= nx * moveI;
            this.y[i] -= ny * moveI;
            this.x[j] += nx * moveJ;
            this.y[j] += ny * moveJ;

            const rvx = this.vx[j] - this.vx[i];
            const rvy = this.vy[j] - this.vy[i];
            const velAlongNormal = rvx * nx + rvy * ny;
            if (velAlongNormal < 0) {
              const restitution = 0.96;
              const impulse = (-(1 + restitution) * velAlongNormal) / (1 / mi + 1 / mj);
              const ix = impulse * nx;
              const iy = impulse * ny;
              this.vx[i] -= ix / mi;
              this.vy[i] -= iy / mi;
              this.vx[j] += ix / mj;
              this.vy[j] += iy / mj;
            }
          }
        }
      }

      // 3) Solid wall reflections (outer walls + staggered non-portal seam walls + portal corridor)
      for (let i = 0; i < this.count; i++) {
        const rad = this.r[i];
        for (const seg of walls) {
          const closest = closestPointOnSegment(this.x[i], this.y[i], seg);
          const dx = this.x[i] - closest.x;
          const dy = this.y[i] - closest.y;
          const dist = Math.hypot(dx, dy);

          if (dist < rad) {
            let nx = 0;
            let ny = 0;
            if (dist > 1e-5) {
              nx = dx / dist;
              ny = dy / dist;
            } else {
              const sdx = seg.bx - seg.ax;
              const sdy = seg.by - seg.ay;
              const slen = Math.hypot(sdx, sdy) || 1;
              nx = -sdy / slen;
              ny = sdx / slen;
              if (this.vx[i] * nx + this.vy[i] * ny > 0) {
                nx = -nx;
                ny = -ny;
              }
            }

            const push = rad - dist + 0.02;
            this.x[i] += nx * push;
            this.y[i] += ny * push;

            const vn = this.vx[i] * nx + this.vy[i] * ny;
            if (vn < 0) {
              this.vx[i] -= 1.96 * vn * nx;
              this.vy[i] -= 1.96 * vn * ny;
            }
          }
        }

        // Safety clamp in case an extreme pile-up pushes a ball outside polygon
        if (!isPointInPlayableArea({ x: this.x[i], y: this.y[i] }, topology, 0)) {
          const safe = clampPointIntoTopology({ x: this.x[i], y: this.y[i] }, rad, topology);
          this.x[i] = safe.x;
          this.y[i] = safe.y;
        }
      }
    }
  }

  toSnapshot(): BallsAppState {
    const xy = new Array<number>(this.count * 2);
    const vxy = new Array<number>(this.count * 2);
    for (let i = 0; i < this.count; i++) {
      xy[i * 2] = round1(this.x[i]);
      xy[i * 2 + 1] = round1(this.y[i]);
      vxy[i * 2] = round1(this.vx[i]);
      vxy[i * 2 + 1] = round1(this.vy[i]);
    }
    return {
      count: this.count,
      xy,
      vxy,
      forces: { ...this.forces },
    };
  }
}

// ============================================================================
// 100 Wandering Little Sprites Simulation (Portal-Aware Pathfinding + Lure)
// ============================================================================

export class SpritesSimulation {
  private readonly count: number;
  private x: Float32Array;
  private y: Float32Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private tx: Float32Array; // final target x
  private ty: Float32Array; // final target y
  private targetNodeIdx: Int8Array;
  private pauseSec: Float32Array;
  private mood: Uint8Array; // 0 wander, 1 portal-crossing, 2 lured to finger
  private r: Float32Array;
  private baseSpeed: Float32Array;
  private lures: Record<string, TouchFieldInput> = {};
  private rngTick = 1;

  constructor(topology: TopologyUpdatePayload, count = SPRITE_COUNT) {
    this.count = count;
    this.x = new Float32Array(count);
    this.y = new Float32Array(count);
    this.vx = new Float32Array(count);
    this.vy = new Float32Array(count);
    this.tx = new Float32Array(count);
    this.ty = new Float32Array(count);
    this.targetNodeIdx = new Int8Array(count);
    this.pauseSec = new Float32Array(count);
    this.mood = new Uint8Array(count);
    this.r = new Float32Array(count);
    this.baseSpeed = new Float32Array(count);

    for (let i = 0; i < count; i++) {
      const meta = getSpriteMeta(i);
      this.r[i] = meta.radiusMm;
      this.baseSpeed[i] = meta.baseSpeedMm;
    }

    this.reset(topology);
  }

  private nextRand(): number {
    this.rngTick += 1;
    return seededUnit(this.rngTick * 1.371);
  }

  reset(topology: TopologyUpdatePayload): void {
    const nodes = topology.nodes;
    if (nodes.length === 0) return;

    for (let i = 0; i < this.count; i++) {
      const node = nodes[i % nodes.length];
      const pt = randomPointInNode(node, this.r[i] + 3, i * 19.7 + 5);
      this.x[i] = pt.x;
      this.y[i] = pt.y;
      this.vx[i] = 0;
      this.vy[i] = 0;
      this.pauseSec[i] = this.nextRand() * 0.8;
      this.mood[i] = 0;
      this.pickNewTarget(i, topology, i % nodes.length);
    }
  }

  private pickNewTarget(i: number, topology: TopologyUpdatePayload, preferredNodeIdx?: number): void {
    const nodes = topology.nodes;
    if (nodes.length === 0) return;
    const idx =
      preferredNodeIdx !== undefined
        ? preferredNodeIdx % nodes.length
        : Math.floor(this.nextRand() * nodes.length);
    const destNode = nodes[idx];
    const dest = randomPointInNode(destNode, this.r[i] + 4, this.rngTick * 3.1 + i * 7.3);
    this.rngTick += 1;
    this.tx[i] = dest.x;
    this.ty[i] = dest.y;
    this.targetNodeIdx[i] = idx;
  }

  syncTopology(topology: TopologyUpdatePayload): void {
    if (topology.nodes.length === 0) return;
    const nodeCount = topology.nodes.length;
    const stitched = nodeCount >= 2 && topology.portals.length > 0;

    for (let i = 0; i < this.count; i++) {
      const safe = clampPointIntoTopology(
        { x: this.x[i], y: this.y[i] },
        this.r[i],
        topology
      );
      this.x[i] = safe.x;
      this.y[i] = safe.y;

      if (stitched) {
        // Spread exploration evenly across all N stitched screens (biasing newly added screens!)
        const targetIdx = i % nodeCount;
        this.pauseSec[i] = (i % 15) * 0.05;
        this.pickNewTarget(i, topology, targetIdx);
        this.mood[i] = targetIdx > 0 ? 1 : 0;
      } else {
        this.pickNewTarget(i, topology, 0);
        this.mood[i] = 0;
      }
    }
  }

  setLure(deviceId: string, input: TouchFieldInput): void {
    if (!input.active) {
      delete this.lures[deviceId];
    } else {
      this.lures[deviceId] = { ...input };
    }
  }

  clearLures(): void {
    this.lures = {};
  }

  private buildNextHopPortalTable(topology: TopologyUpdatePayload): Map<string, Portal> {
    const table = new Map<string, Portal>();
    if (topology.nodes.length < 2 || topology.portals.length === 0) return table;

    const adj = new Map<string, Array<{ next: string; portal: Portal }>>();
    for (const n of topology.nodes) adj.set(n.deviceId, []);
    for (const p of topology.portals) {
      adj.get(p.deviceA)?.push({ next: p.deviceB, portal: p });
      adj.get(p.deviceB)?.push({ next: p.deviceA, portal: p });
    }

    for (const startNode of topology.nodes) {
      const visited = new Set<string>([startNode.deviceId]);
      const queue: Array<{ id: string; firstPortal: Portal | null }> = [
        { id: startNode.deviceId, firstPortal: null },
      ];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const edge of adj.get(cur.id) ?? []) {
          if (visited.has(edge.next)) continue;
          visited.add(edge.next);
          const first = cur.firstPortal ?? edge.portal;
          table.set(`${startNode.deviceId}->${edge.next}`, first);
          queue.push({ id: edge.next, firstPortal: first });
        }
      }
    }
    return table;
  }

  step(dtSec: number, topology: TopologyUpdatePayload): void {
    if (topology.nodes.length === 0) return;
    const walls = buildClosedFieldWalls(topology);
    const nextHopTable = this.buildNextHopPortalTable(topology);
    const activeLures = Object.values(this.lures).filter((l) => l.active);

    for (let i = 0; i < this.count; i++) {
      const px = this.x[i];
      const py = this.y[i];
      const rad = this.r[i];

      let goalX = this.tx[i];
      let goalY = this.ty[i];
      let desiredSpeed = this.baseSpeed[i];
      let currentMood = 0;

      // 1) Interactive finger lure: sprites happily walk toward your finger (even multi-hop across 3+ screens!)
      if (activeLures.length > 0) {
        const lure = activeLures[i % activeLures.length];
        const ringAngle = (i * 2.39996) % (Math.PI * 2);
        const ringR = 4 + Math.sqrt(i % 40) * 2.6;
        goalX = lure.xMm + Math.cos(ringAngle) * ringR;
        goalY = lure.yMm + Math.sin(ringAngle) * ringR;
        desiredSpeed = this.baseSpeed[i] * 1.45;
        currentMood = 2;
        this.pauseSec[i] = 0;
      } else {
        if (this.pauseSec[i] > 0) {
          this.pauseSec[i] -= dtSec;
          this.vx[i] *= Math.pow(0.05, dtSec);
          this.vy[i] *= Math.pow(0.05, dtSec);
          this.mood[i] = 0;
          continue;
        }

        const distToGoal = Math.hypot(goalX - px, goalY - py);
        if (distToGoal < 4.5) {
          this.pauseSec[i] = 0.4 + this.nextRand() * 1.6;
          this.pickNewTarget(i, topology);
          this.mood[i] = 0;
          continue;
        }
      }

      // 2) Multi-hop portal-aware routing for N >= 2 stitched devices
      let steerX = goalX;
      let steerY = goalY;
      if (topology.portals.length > 0 && topology.nodes.length >= 2) {
        const myNode = findContainingNode({ x: px, y: py }, topology.nodes);
        const goalNode = findContainingNode({ x: goalX, y: goalY }, topology.nodes);
        if (myNode && goalNode && myNode.deviceId !== goalNode.deviceId) {
          const portal = nextHopTable.get(`${myNode.deviceId}->${goalNode.deviceId}`);
          if (portal) {
            const margin = Math.min(rad + 1.5, (portal.rangeMm[1] - portal.rangeMm[0]) * 0.35);
            const laneFrac = (i * 0.6180339) % 1;
            const portalAlong =
              portal.rangeMm[0] +
              margin +
              laneFrac * Math.max(0.5, portal.rangeMm[1] - portal.rangeMm[0] - margin * 2);

            const portalX = portal.spanAxis === 'y' ? portal.seamMm : portalAlong;
            const portalY = portal.spanAxis === 'y' ? portalAlong : portal.seamMm;

            // Step slightly past seam into next device so sprite never lingers on the seam line
            const targetDeviceId = portal.deviceA === myNode.deviceId ? portal.deviceB : portal.deviceA;
            const nextNode = topology.nodes.find((n) => n.deviceId === targetDeviceId);
            let pushThroughX = portalX;
            let pushThroughY = portalY;
            if (nextNode) {
              const nextCenterX = nextNode.originMm.x + nextNode.widthMm / 2;
              const nextCenterY = nextNode.originMm.y + nextNode.heightMm / 2;
              if (portal.spanAxis === 'y') {
                pushThroughX = portalX + (nextCenterX > portalX ? 4 : -4);
              } else {
                pushThroughY = portalY + (nextCenterY > portalY ? 4 : -4);
              }
            }

            steerX = pushThroughX;
            steerY = pushThroughY;
            if (currentMood === 0) currentMood = 1;
          }
        }
      }

      this.mood[i] = currentMood;

      const dx = steerX - px;
      const dy = steerY - py;
      const dist = Math.hypot(dx, dy);
      if (dist > 0.5) {
        const arrivalScale = currentMood === 2 && dist < 8 ? dist / 8 : 1;
        const targetVx = (dx / dist) * desiredSpeed * arrivalScale;
        const targetVy = (dy / dist) * desiredSpeed * arrivalScale;
        const accel = Math.min(1, dtSec * 6.5);
        this.vx[i] += (targetVx - this.vx[i]) * accel;
        this.vy[i] += (targetVy - this.vy[i]) * accel;
      }

      this.x[i] += this.vx[i] * dtSec;
      this.y[i] += this.vy[i] * dtSec;
    }

    // 3) Soft personal-space separation between sprites so they form a cute bustling crowd
    const n = this.count;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = this.x[j] - this.x[i];
        const dy = this.y[j] - this.y[i];
        const minDist = (this.r[i] + this.r[j]) * 0.92;
        const distSq = dx * dx + dy * dy;
        if (distSq < minDist * minDist && distSq > 1e-6) {
          const dist = Math.sqrt(distSq);
          const push = (minDist - dist) * 0.35;
          const nx = dx / dist;
          const ny = dy / dist;
          this.x[i] -= nx * push;
          this.y[i] -= ny * push;
          this.x[j] += nx * push;
          this.y[j] += ny * push;
        }
      }
    }

    // 4) Solid wall collision containment
    for (let i = 0; i < this.count; i++) {
      const rad = this.r[i];
      for (const seg of walls) {
        const closest = closestPointOnSegment(this.x[i], this.y[i], seg);
        const dx = this.x[i] - closest.x;
        const dy = this.y[i] - closest.y;
        const dist = Math.hypot(dx, dy);
        if (dist < rad) {
          const nx = dist > 1e-5 ? dx / dist : 0;
          const ny = dist > 1e-5 ? dy / dist : 0;
          const push = rad - dist + 0.02;
          this.x[i] += nx * push;
          this.y[i] += ny * push;
        }
      }

      if (!isPointInPlayableArea({ x: this.x[i], y: this.y[i] }, topology, 0)) {
        const safe = clampPointIntoTopology({ x: this.x[i], y: this.y[i] }, rad, topology);
        this.x[i] = safe.x;
        this.y[i] = safe.y;
      }
    }
  }

  toSnapshot(): SpritesAppState {
    const xy = new Array<number>(this.count * 2);
    const vxy = new Array<number>(this.count * 2);
    const mood = new Array<number>(this.count);
    for (let i = 0; i < this.count; i++) {
      xy[i * 2] = round1(this.x[i]);
      xy[i * 2 + 1] = round1(this.y[i]);
      vxy[i * 2] = round1(this.vx[i]);
      vxy[i * 2 + 1] = round1(this.vy[i]);
      mood[i] = this.mood[i];
    }
    return {
      count: this.count,
      xy,
      vxy,
      mood,
      lures: { ...this.lures },
    };
  }
}
