import type {
  BezelMode,
  Edge,
  Portal,
  StitchRejectReason,
  TopologyNode,
  TopologyUpdatePayload,
  Vec2,
} from '../protocol/types.js';
import {
  COMPLEMENTARY_EDGE,
  computeBoundsMm,
  computeTwoDeviceStitch,
  isComplementaryEdge,
  type StitchDeviceSpec,
  type StitchPinchPoint,
} from './stitch.js';

export interface ExplicitStitchEdge {
  portalId: string;
  deviceA: string;
  edgeA: Edge;
  offsetA: number;
  deviceB: string;
  edgeB: Edge;
  offsetB: number;
}

export type GraphStitchOutcome =
  | {
      ok: true;
      portalId: string;
      topology: TopologyUpdatePayload;
    }
  | {
      ok: false;
      reason: StitchRejectReason;
    };

const OVERLAP_CONFLICT_MM = 3;
const LOOP_RESIDUAL_MAX_MM = 10;
const IMPLICIT_ADJACENCY_TOLERANCE_MM = 4;
const MIN_PORTAL_MM = 12;

function rectsOverlapMoreThan(a: TopologyNode, b: TopologyNode, thresholdMm: number): boolean {
  const ox = Math.min(a.originMm.x + a.widthMm, b.originMm.x + b.widthMm) - Math.max(a.originMm.x, b.originMm.x);
  const oy = Math.min(a.originMm.y + a.heightMm, b.originMm.y + b.heightMm) - Math.max(a.originMm.y, b.originMm.y);
  return ox > thresholdMm && oy > thresholdMm;
}

/**
 * Multi-Device Orthogonal Pose Graph (N >= 1, Spec §3).
 * Rooted at hostId at (0, 0). Supports arbitrary 3+ device trees & cycles
 * with overlap_conflict (> 3 mm), loop_residual (> 10 mm), implicit adjacent
 * portals (<= 4 mm), and bezelMode physical/collapse recomputation.
 */
export class PoseGraph {
  private hostId: string;
  private bezelMode: BezelMode = 'physical';
  private topologyVersion = 1;
  private specs = new Map<string, StitchDeviceSpec>();
  private edges: ExplicitStitchEdge[] = [];

  constructor(hostSpec: StitchDeviceSpec, bezelMode: BezelMode = 'physical') {
    this.hostId = hostSpec.deviceId;
    this.bezelMode = bezelMode;
    this.specs.set(hostSpec.deviceId, { ...hostSpec });
  }

  getHostId(): string {
    return this.hostId;
  }

  getBezelMode(): BezelMode {
    return this.bezelMode;
  }

  setBezelMode(mode: BezelMode): TopologyUpdatePayload {
    this.bezelMode = mode;
    this.topologyVersion += 1;
    return this.buildTopology();
  }

  upsertSpec(spec: StitchDeviceSpec): void {
    this.specs.set(spec.deviceId, { ...spec });
  }

  setHost(hostSpec: StitchDeviceSpec): TopologyUpdatePayload {
    this.hostId = hostSpec.deviceId;
    this.specs.set(hostSpec.deviceId, { ...hostSpec });
    this.edges = [];
    this.topologyVersion += 1;
    return this.buildTopology();
  }

  resetToSolo(): TopologyUpdatePayload {
    this.edges = [];
    this.topologyVersion += 1;
    return this.buildTopology();
  }

  getConnectedDeviceIds(): Set<string> {
    const topo = this.buildTopology();
    return new Set(topo.nodes.map((n) => n.deviceId));
  }

  hasPortalOnEdge(deviceId: string, edge: Edge): boolean {
    return this.edges.some(
      (e) =>
        (e.deviceA === deviceId && e.edgeA === edge) ||
        (e.deviceB === deviceId && e.edgeB === edge)
    );
  }

  removeDevice(deviceId: string): TopologyUpdatePayload {
    this.edges = this.edges.filter((e) => e.deviceA !== deviceId && e.deviceB !== deviceId);
    // Prune any edges now disconnected from host
    const reachable = this.computeBfsPositions().positions;
    this.edges = this.edges.filter((e) => reachable.has(e.deviceA) && reachable.has(e.deviceB));
    this.topologyVersion += 1;
    return this.buildTopology();
  }

  removePortal(portalId: string): TopologyUpdatePayload {
    this.edges = this.edges.filter((e) => e.portalId !== portalId);
    const reachable = this.computeBfsPositions().positions;
    this.edges = this.edges.filter((e) => reachable.has(e.deviceA) && reachable.has(e.deviceB));
    this.topologyVersion += 1;
    return this.buildTopology();
  }

  nudgeEdge(deviceId: string, edge: Edge, newOffsetMm: number): TopologyUpdatePayload | null {
    const target = this.edges.find(
      (e) =>
        (e.deviceA === deviceId && e.edgeA === edge) ||
        (e.deviceB === deviceId && e.edgeB === edge)
    );
    if (!target) return null;

    const prevA = target.offsetA;
    const prevB = target.offsetB;
    if (target.deviceA === deviceId && target.edgeA === edge) {
      target.offsetA = newOffsetMm;
    } else {
      target.offsetB = newOffsetMm;
    }

    // Verify no overlap conflict or too-small portal after nudge
    const { nodes, valid } = this.computeBfsPositions(false);
    if (!valid || this.hasAnyOverlapConflict(nodes)) {
      target.offsetA = prevA;
      target.offsetB = prevB;
      return null;
    }

    this.topologyVersion += 1;
    return this.buildTopology(false);
  }

  tryAddStitch(
    dev1: string,
    pinch1: StitchPinchPoint,
    dev2: string,
    pinch2: StitchPinchPoint
  ): GraphStitchOutcome {
    if (dev1 === dev2) {
      return { ok: false, reason: 'duplicate' };
    }
    if (!isComplementaryEdge(pinch1.edge, pinch2.edge)) {
      return { ok: false, reason: 'non_complementary' };
    }

    const spec1 = this.specs.get(dev1);
    const spec2 = this.specs.get(dev2);
    if (!spec1 || !spec2) {
      return { ok: false, reason: 'disconnected_pair' };
    }

    const current = this.computeBfsPositions();
    const inGraph1 = current.positions.has(dev1);
    const inGraph2 = current.positions.has(dev2);

    if (!inGraph1 && !inGraph2) {
      return { ok: false, reason: 'disconnected_pair' };
    }

    // Duplicate check for same pair of edges
    const dup = this.edges.find(
      (e) =>
        (e.deviceA === dev1 && e.edgeA === pinch1.edge && e.deviceB === dev2 && e.edgeB === pinch2.edge) ||
        (e.deviceA === dev2 && e.edgeA === pinch2.edge && e.deviceB === dev1 && e.edgeB === pinch1.edge)
    );
    if (dup) {
      return { ok: false, reason: 'duplicate' };
    }

    // Anchor on the device that is already in the graph (preferring dev1 if both are in graph)
    const anchorFirst = inGraph1;
    const anchorId = anchorFirst ? dev1 : dev2;
    const peerId = anchorFirst ? dev2 : dev1;
    const anchorSpec = anchorFirst ? spec1 : spec2;
    const peerSpec = anchorFirst ? spec2 : spec1;
    const anchorPinch = anchorFirst ? pinch1 : pinch2;
    const peerPinch = anchorFirst ? pinch2 : pinch1;
    const anchorOrigin = current.positions.get(anchorId)!;

    const res = computeTwoDeviceStitch(
      anchorSpec,
      anchorPinch,
      peerSpec,
      peerPinch,
      {
        originA: anchorOrigin,
        bezelMode: this.bezelMode,
        flushSnapMm: 4,
        minPortalMm: MIN_PORTAL_MM,
      }
    );

    if (!res.ok) {
      return { ok: false, reason: res.reason };
    }

    const peerAlreadyInGraph = current.positions.has(peerId);
    if (peerAlreadyInGraph) {
      // Cycle closure check (Spec §3: accept iff residual <= 10 mm)
      const existingOrigin = current.positions.get(peerId)!;
      const residual = Math.hypot(
        res.originB.x - existingOrigin.x,
        res.originB.y - existingOrigin.y
      );
      if (residual > LOOP_RESIDUAL_MAX_MM) {
        return { ok: false, reason: 'loop_residual' };
      }
    } else {
      // Overlap check against all existing nodes (Spec §3: reject if > 3 mm)
      for (const existingNode of current.nodes) {
        if (rectsOverlapMoreThan(res.nodeB, existingNode, OVERLAP_CONFLICT_MM)) {
          return { ok: false, reason: 'overlap_conflict' };
        }
      }
    }

    const portalId = `${anchorId}:${anchorPinch.edge}-${peerId}:${peerPinch.edge}`;
    this.edges.push({
      portalId,
      deviceA: anchorId,
      edgeA: anchorPinch.edge,
      offsetA: anchorPinch.offsetMm,
      deviceB: peerId,
      edgeB: peerPinch.edge,
      offsetB: peerPinch.offsetMm,
    });

    this.topologyVersion += 1;
    return {
      ok: true,
      portalId,
      topology: this.buildTopology(),
    };
  }

  private hasAnyOverlapConflict(nodes: TopologyNode[]): boolean {
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        if (rectsOverlapMoreThan(nodes[i], nodes[j], OVERLAP_CONFLICT_MM)) {
          return true;
        }
      }
    }
    return false;
  }

  private computeBfsPositions(allowFlushSnap = true): {
    positions: Map<string, Vec2>;
    nodes: TopologyNode[];
    valid: boolean;
  } {
    const positions = new Map<string, Vec2>();
    const nodes: TopologyNode[] = [];
    const hostSpec = this.specs.get(this.hostId);
    if (!hostSpec) {
      return { positions, nodes, valid: false };
    }

    positions.set(this.hostId, { x: 0, y: 0 });
    const makeNode = (spec: StitchDeviceSpec, origin: Vec2): TopologyNode => ({
      deviceId: spec.deviceId,
      deviceName: spec.deviceName,
      platform: spec.platform,
      originMm: { ...origin },
      widthMm: spec.widthMm,
      heightMm: spec.heightMm,
      rotationDeg: spec.rotationDeg ?? 0,
      bezelMm: { ...spec.bezelMm },
      safeAreaMm: { ...spec.safeAreaMm },
    });

    nodes.push(makeNode(hostSpec, { x: 0, y: 0 }));

    const queue: string[] = [this.hostId];
    let valid = true;

    while (queue.length > 0) {
      const u = queue.shift()!;
      const uOrigin = positions.get(u)!;
      const uSpec = this.specs.get(u);
      if (!uSpec) continue;

      for (const edge of this.edges) {
        let v: string | null = null;
        let uEdge: Edge;
        let uOffset: number;
        let vEdge: Edge;
        let vOffset: number;

        if (edge.deviceA === u) {
          v = edge.deviceB;
          uEdge = edge.edgeA;
          uOffset = edge.offsetA;
          vEdge = edge.edgeB;
          vOffset = edge.offsetB;
        } else if (edge.deviceB === u) {
          v = edge.deviceA;
          uEdge = edge.edgeB;
          uOffset = edge.offsetB;
          vEdge = edge.edgeA;
          vOffset = edge.offsetA;
        } else {
          continue;
        }

        if (positions.has(v)) continue;
        const vSpec = this.specs.get(v);
        if (!vSpec) continue;

        const res = computeTwoDeviceStitch(
          uSpec,
          { edge: uEdge, offsetMm: uOffset },
          vSpec,
          { edge: vEdge, offsetMm: vOffset },
          {
            originA: uOrigin,
            bezelMode: this.bezelMode,
            flushSnapMm: allowFlushSnap ? 4 : 0,
            minPortalMm: MIN_PORTAL_MM,
          }
        );

        if (!res.ok) {
          valid = false;
          continue;
        }

        positions.set(v, res.originB);
        nodes.push(makeNode(vSpec, res.originB));
        queue.push(v);
      }
    }

    return { positions, nodes, valid };
  }

  buildTopology(allowFlushSnap = true): TopologyUpdatePayload {
    const { nodes } = this.computeBfsPositions(allowFlushSnap);
    const nodeMap = new Map(nodes.map((n) => [n.deviceId, n]));
    const portals: Portal[] = [];
    const linkedPairs = new Set<string>();

    const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

    // 1) Explicit portals from edges between reachable nodes
    for (const edge of this.edges) {
      const nA = nodeMap.get(edge.deviceA);
      const nB = nodeMap.get(edge.deviceB);
      if (!nA || !nB) continue;

      const portal = computePortalBetweenNodes(nA, edge.edgeA, nB, edge.edgeB, edge.portalId, 'explicit');
      if (portal) {
        portals.push(portal);
        linkedPairs.add(pairKey(nA.deviceId, nB.deviceId));
      }
    }

    // 2) Implicit adjacent portals whenever two non-linked nodes land within 4 mm along a shared edge (Spec §3)
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i];
        const b = nodes[j];
        if (linkedPairs.has(pairKey(a.deviceId, b.deviceId))) continue;

        const implicit = detectImplicitPortal(a, b, this.bezelMode);
        if (implicit) {
          portals.push(implicit);
          linkedPairs.add(pairKey(a.deviceId, b.deviceId));
        }
      }
    }

    return {
      topologyVersion: this.topologyVersion,
      hostId: this.hostId,
      bezelMode: this.bezelMode,
      nodes,
      portals,
      boundsMm: computeBoundsMm(nodes),
    };
  }
}

function computePortalBetweenNodes(
  nA: TopologyNode,
  edgeA: Edge,
  nB: TopologyNode,
  edgeB: Edge,
  portalId: string,
  kind: 'explicit' | 'implicit'
): Portal | null {
  if (COMPLEMENTARY_EDGE[edgeA] !== edgeB) return null;

  if (edgeA === 'R' && edgeB === 'L') {
    const range: [number, number] = [
      Math.max(nA.originMm.y, nB.originMm.y),
      Math.min(nA.originMm.y + nA.heightMm, nB.originMm.y + nB.heightMm),
    ];
    if (range[1] - range[0] < MIN_PORTAL_MM) return null;
    const edgeAx = nA.originMm.x + nA.widthMm;
    const edgeBx = nB.originMm.x;
    return {
      portalId,
      deviceA: nA.deviceId,
      edgeA,
      deviceB: nB.deviceId,
      edgeB,
      spanAxis: 'y',
      seamMm: (edgeAx + edgeBx) / 2,
      gapMm: Math.max(0, edgeBx - edgeAx),
      rangeMm: range,
      kind,
    };
  }
  if (edgeA === 'L' && edgeB === 'R') {
    return computePortalBetweenNodes(nB, 'R', nA, 'L', portalId, kind);
  }
  if (edgeA === 'B' && edgeB === 'T') {
    const range: [number, number] = [
      Math.max(nA.originMm.x, nB.originMm.x),
      Math.min(nA.originMm.x + nA.widthMm, nB.originMm.x + nB.widthMm),
    ];
    if (range[1] - range[0] < MIN_PORTAL_MM) return null;
    const edgeAy = nA.originMm.y + nA.heightMm;
    const edgeBy = nB.originMm.y;
    return {
      portalId,
      deviceA: nA.deviceId,
      edgeA,
      deviceB: nB.deviceId,
      edgeB,
      spanAxis: 'x',
      seamMm: (edgeAy + edgeBy) / 2,
      gapMm: Math.max(0, edgeBy - edgeAy),
      rangeMm: range,
      kind,
    };
  }
  if (edgeA === 'T' && edgeB === 'B') {
    return computePortalBetweenNodes(nB, 'B', nA, 'T', portalId, kind);
  }
  return null;
}

function detectImplicitPortal(
  a: TopologyNode,
  b: TopologyNode,
  bezelMode: BezelMode
): Portal | null {
  const candidates: Array<{ edgeA: Edge; edgeB: Edge; gap: number; expectedGap: number }> = [
    {
      edgeA: 'R',
      edgeB: 'L',
      gap: b.originMm.x - (a.originMm.x + a.widthMm),
      expectedGap: bezelMode === 'collapse' ? 0 : (a.bezelMm.R ?? 2) + (b.bezelMm.L ?? 2),
    },
    {
      edgeA: 'L',
      edgeB: 'R',
      gap: a.originMm.x - (b.originMm.x + b.widthMm),
      expectedGap: bezelMode === 'collapse' ? 0 : (a.bezelMm.L ?? 2) + (b.bezelMm.R ?? 2),
    },
    {
      edgeA: 'B',
      edgeB: 'T',
      gap: b.originMm.y - (a.originMm.y + a.heightMm),
      expectedGap: bezelMode === 'collapse' ? 0 : (a.bezelMm.B ?? 2) + (b.bezelMm.T ?? 2),
    },
    {
      edgeA: 'T',
      edgeB: 'B',
      gap: a.originMm.y - (b.originMm.y + b.heightMm),
      expectedGap: bezelMode === 'collapse' ? 0 : (a.bezelMm.T ?? 2) + (b.bezelMm.B ?? 2),
    },
  ];

  for (const c of candidates) {
    if (Math.abs(c.gap - c.expectedGap) <= IMPLICIT_ADJACENCY_TOLERANCE_MM && c.gap >= -OVERLAP_CONFLICT_MM) {
      const portalId = `implicit:${a.deviceId}:${c.edgeA}-${b.deviceId}:${c.edgeB}`;
      const p = computePortalBetweenNodes(a, c.edgeA, b, c.edgeB, portalId, 'implicit');
      if (p) return p;
    }
  }
  return null;
}
