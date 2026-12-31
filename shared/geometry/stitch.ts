import type {
  BezelMode,
  BoundsMm,
  Edge,
  EdgePinchPayload,
  Platform,
  Portal,
  RotationDeg,
  ScreenMetrics,
  StitchRejectReason,
  TopologyNode,
  TopologyUpdatePayload,
  Vec2,
} from '../protocol/types.js';
import { cssPxPerMmFromPpi } from './devices.js';
import type { PoseGraph } from './graph.js';

export const COMPLEMENTARY_EDGE: Record<Edge, Edge> = {
  L: 'R',
  R: 'L',
  T: 'B',
  B: 'T',
};

export interface StitchDeviceSpec {
  deviceId: string;
  deviceName: string;
  platform: Platform;
  widthMm: number;
  heightMm: number;
  rotationDeg?: RotationDeg;
  bezelMm: Record<Edge, number>;
  safeAreaMm: Record<Edge, number>;
}

export interface StitchPinchPoint {
  edge: Edge;
  offsetMm: number;
}

export interface StitchOptions {
  airGapMm?: number;
  flushSnapMm?: number;
  minPortalMm?: number;
  bezelMode?: BezelMode;
  originA?: Vec2;
  portalId?: string;
}

export type StitchResult =
  | {
      ok: true;
      nodeA: TopologyNode;
      nodeB: TopologyNode;
      originB: Vec2;
      portal: Portal;
      boundsMm: BoundsMm;
      snapped: boolean;
      physicalGapMm: number;
    }
  | {
      ok: false;
      reason: StitchRejectReason;
    };

export function isComplementaryEdge(edgeA: Edge, edgeB: Edge): boolean {
  return COMPLEMENTARY_EDGE[edgeA] === edgeB;
}

export function computeBoundsMm(nodes: TopologyNode[]): BoundsMm {
  if (nodes.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.originMm.x);
    minY = Math.min(minY, n.originMm.y);
    maxX = Math.max(maxX, n.originMm.x + n.widthMm);
    maxY = Math.max(maxY, n.originMm.y + n.heightMm);
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Four-Edge Transform Table (Spec §3):
 * Anchor device A at originA (default (0,0)), solve peer B origin (dx, dy),
 * portal axis/seam/range, optional flush snap (< 4 mm), and minimum portal size (>= 12 mm).
 */
export function computeTwoDeviceStitch(
  specA: StitchDeviceSpec,
  pinchA: StitchPinchPoint,
  specB: StitchDeviceSpec,
  pinchB: StitchPinchPoint,
  options?: StitchOptions
): StitchResult {
  if (!isComplementaryEdge(pinchA.edge, pinchB.edge)) {
    return { ok: false, reason: 'non_complementary' };
  }

  const airGapMm = options?.airGapMm ?? 0;
  const flushSnapMm = options?.flushSnapMm ?? 4;
  const minPortalMm = options?.minPortalMm ?? 12;
  const bezelMode: BezelMode = options?.bezelMode ?? 'physical';
  const originA: Vec2 = options?.originA ?? { x: 0, y: 0 };

  const physicalGapMm =
    (specA.bezelMm[pinchA.edge] ?? 2) +
    (specB.bezelMm[pinchB.edge] ?? 2) +
    airGapMm;
  const g = bezelMode === 'collapse' ? 0 : physicalGapMm;

  const WA = specA.widthMm;
  const HA = specA.heightMm;
  const WB = specB.widthMm;
  const HB = specB.heightMm;

  let dx = 0;
  let dy = 0;
  let spanAxis: 'x' | 'y';
  let seamOffset = 0;

  if (pinchA.edge === 'R' && pinchB.edge === 'L') {
    dx = WA + g;
    dy = pinchA.offsetMm - pinchB.offsetMm;
    spanAxis = 'y';
    seamOffset = WA + g / 2;
  } else if (pinchA.edge === 'L' && pinchB.edge === 'R') {
    dx = -(WB + g);
    dy = pinchA.offsetMm - pinchB.offsetMm;
    spanAxis = 'y';
    seamOffset = -g / 2;
  } else if (pinchA.edge === 'B' && pinchB.edge === 'T') {
    dx = pinchA.offsetMm - pinchB.offsetMm;
    dy = HA + g;
    spanAxis = 'x';
    seamOffset = HA + g / 2;
  } else {
    // T <-> B
    dx = pinchA.offsetMm - pinchB.offsetMm;
    dy = -(HB + g);
    spanAxis = 'x';
    seamOffset = -g / 2;
  }

  let snapped = false;
  if (flushSnapMm > 0) {
    if (spanAxis === 'y') {
      if (Math.abs(dy) < flushSnapMm) {
        dy = 0;
        snapped = true;
      } else if (Math.abs(dy + HB - HA) < flushSnapMm) {
        dy = HA - HB;
        snapped = true;
      }
    } else {
      if (Math.abs(dx) < flushSnapMm) {
        dx = 0;
        snapped = true;
      } else if (Math.abs(dx + WB - WA) < flushSnapMm) {
        dx = WA - WB;
        snapped = true;
      }
    }
  }

  const originB: Vec2 = {
    x: originA.x + dx,
    y: originA.y + dy,
  };

  let seamMm: number;
  let rangeMm: [number, number];

  if (spanAxis === 'y') {
    seamMm = originA.x + seamOffset;
    rangeMm = [
      Math.max(originA.y, originB.y),
      Math.min(originA.y + HA, originB.y + HB),
    ];
  } else {
    seamMm = originA.y + seamOffset;
    rangeMm = [
      Math.max(originA.x, originB.x),
      Math.min(originA.x + WA, originB.x + WB),
    ];
  }

  if (rangeMm[1] - rangeMm[0] < minPortalMm) {
    return { ok: false, reason: 'portal_too_small' };
  }

  const nodeA: TopologyNode = {
    deviceId: specA.deviceId,
    deviceName: specA.deviceName,
    platform: specA.platform,
    originMm: { ...originA },
    widthMm: WA,
    heightMm: HA,
    rotationDeg: specA.rotationDeg ?? 0,
    bezelMm: { ...specA.bezelMm },
    safeAreaMm: { ...specA.safeAreaMm },
  };

  const nodeB: TopologyNode = {
    deviceId: specB.deviceId,
    deviceName: specB.deviceName,
    platform: specB.platform,
    originMm: originB,
    widthMm: WB,
    heightMm: HB,
    rotationDeg: specB.rotationDeg ?? 0,
    bezelMm: { ...specB.bezelMm },
    safeAreaMm: { ...specB.safeAreaMm },
  };

  const portal: Portal = {
    portalId: options?.portalId ?? `${specA.deviceId}:${pinchA.edge}-${specB.deviceId}:${pinchB.edge}`,
    deviceA: specA.deviceId,
    edgeA: pinchA.edge,
    deviceB: specB.deviceId,
    edgeB: pinchB.edge,
    spanAxis,
    seamMm,
    gapMm: g,
    rangeMm,
    kind: 'explicit',
  };

  const boundsMm = computeBoundsMm([nodeA, nodeB]);

  return {
    ok: true,
    nodeA,
    nodeB,
    originB,
    portal,
    boundsMm,
    snapped,
    physicalGapMm,
  };
}

export function localPortalSpan(portal: Portal, node: TopologyNode): [number, number] {
  const originAxis = portal.spanAxis === 'y' ? node.originMm.y : node.originMm.x;
  return [portal.rangeMm[0] - originAxis, portal.rangeMm[1] - originAxis];
}

function rotatePoint(pt: Vec2, deg: RotationDeg): Vec2 {
  switch (deg) {
    case 0:
      return { x: pt.x, y: pt.y };
    case 90:
      return { x: -pt.y, y: pt.x };
    case 180:
      return { x: -pt.x, y: -pt.y };
    case 270:
      return { x: pt.y, y: -pt.x };
  }
}

function inverseRotation(deg: RotationDeg): RotationDeg {
  switch (deg) {
    case 0:
      return 0;
    case 90:
      return 270;
    case 180:
      return 180;
    case 270:
      return 90;
  }
}

/**
 * World-to-Viewport Projection (Spec §3):
 * localCss = R(-rotationDeg) * (worldMm - originMm) * (ppi / 25.4 / dpr)
 */
export function worldToLocalCss(
  worldMm: Vec2,
  node: Pick<TopologyNode, 'originMm' | 'rotationDeg'>,
  screen: Pick<ScreenMetrics, 'ppi' | 'dpr'>
): Vec2 {
  const pxPerMm = cssPxPerMmFromPpi(screen.ppi, screen.dpr);
  const rel = {
    x: worldMm.x - node.originMm.x,
    y: worldMm.y - node.originMm.y,
  };
  const rotated = rotatePoint(rel, inverseRotation(node.rotationDeg));
  return {
    x: rotated.x * pxPerMm,
    y: rotated.y * pxPerMm,
  };
}

export function localCssToWorld(
  localCss: Vec2,
  node: Pick<TopologyNode, 'originMm' | 'rotationDeg'>,
  screen: Pick<ScreenMetrics, 'ppi' | 'dpr'>
): Vec2 {
  const pxPerMm = cssPxPerMmFromPpi(screen.ppi, screen.dpr);
  const localMm = {
    x: localCss.x / pxPerMm,
    y: localCss.y / pxPerMm,
  };
  const rotated = rotatePoint(localMm, node.rotationDeg);
  return {
    x: node.originMm.x + rotated.x,
    y: node.originMm.y + rotated.y,
  };
}

export function createSoloTopology(
  hostSpec: StitchDeviceSpec,
  topologyVersion: number,
  bezelMode: BezelMode = 'physical'
): TopologyUpdatePayload {
  const node: TopologyNode = {
    deviceId: hostSpec.deviceId,
    deviceName: hostSpec.deviceName,
    platform: hostSpec.platform,
    originMm: { x: 0, y: 0 },
    widthMm: hostSpec.widthMm,
    heightMm: hostSpec.heightMm,
    rotationDeg: hostSpec.rotationDeg ?? 0,
    bezelMm: { ...hostSpec.bezelMm },
    safeAreaMm: { ...hostSpec.safeAreaMm },
  };
  return {
    topologyVersion,
    hostId: hostSpec.deviceId,
    bezelMode,
    nodes: [node],
    portals: [],
    boundsMm: computeBoundsMm([node]),
  };
}

export interface BufferedPinch {
  deviceId: string;
  pinch: EdgePinchPayload;
  receivedAtMs: number;
}

export type GraphPinchMatchOutcome =
  | { status: 'buffered' }
  | {
      status: 'matched';
      deviceA: string;
      deviceB: string;
      pinchA: EdgePinchPayload;
      pinchB: EdgePinchPayload;
      deltaMs: number;
      portalId: string;
      topology: TopologyUpdatePayload;
    }
  | {
      status: 'rejected';
      devices: [string, string] | [string];
      pinchIds: [string, string] | [string];
      deltaMs?: number;
      reason: StitchRejectReason;
    };

export type PinchMatchOutcome =
  | {
      status: 'buffered';
    }
  | {
      status: 'matched';
      deviceA: string;
      deviceB: string;
      pinchA: EdgePinchPayload;
      pinchB: EdgePinchPayload;
      deltaMs: number;
      stitch: Extract<StitchResult, { ok: true }>;
    }
  | {
      status: 'rejected';
      devices: [string, string] | [string];
      pinchIds: [string, string] | [string];
      deltaMs?: number;
      reason: StitchRejectReason;
    };

/**
 * Pure Host Pairing Buffer (Spec §2):
 * Buffers edge_pinch(phase='down', intent='stitch') with 500 ms TTL,
 * pairs distinct devices within 400 ms on complementary edges,
 * choosing smallest |deltaMs| on ties.
 */
export class PinchPairBuffer {
  private readonly maxDeltaMs: number;
  private readonly ttlMs: number;
  private entries: BufferedPinch[] = [];

  constructor(options?: { maxDeltaMs?: number; ttlMs?: number }) {
    this.maxDeltaMs = options?.maxDeltaMs ?? 400;
    this.ttlMs = options?.ttlMs ?? 500;
  }

  prune(nowSyncedMs: number): BufferedPinch[] {
    const expired: BufferedPinch[] = [];
    this.entries = this.entries.filter((entry) => {
      if (nowSyncedMs - entry.pinch.syncedAtMs > this.ttlMs) {
        expired.push(entry);
        return false;
      }
      return true;
    });
    return expired;
  }

  removeByDevice(deviceId: string): void {
    this.entries = this.entries.filter((e) => e.deviceId !== deviceId);
  }

  clear(): void {
    this.entries = [];
  }

  submit(
    deviceId: string,
    pinch: EdgePinchPayload,
    hostId: string,
    specs: Map<string, StitchDeviceSpec>,
    options?: StitchOptions
  ): PinchMatchOutcome {
    this.prune(pinch.syncedAtMs);

    // Replace any pending pinch from the same device
    this.entries = this.entries.filter((e) => e.deviceId !== deviceId);

    // Find candidates from distinct devices within maxDeltaMs
    const candidates = this.entries
      .map((entry) => ({
        entry,
        deltaMs: Math.abs(entry.pinch.syncedAtMs - pinch.syncedAtMs),
      }))
      .filter(({ deltaMs }) => deltaMs <= this.maxDeltaMs)
      .sort((a, b) => a.deltaMs - b.deltaMs);

    let lastReject: Extract<PinchMatchOutcome, { status: 'rejected' }> | undefined;

    for (const { entry, deltaMs } of candidates) {
      const dev1 = entry.deviceId;
      const dev2 = deviceId;

      // Ensure host is anchored as nodeA when possible
      const hostFirst = dev1 === hostId || dev2 !== hostId;
      const idA = hostFirst ? dev1 : dev2;
      const idB = hostFirst ? dev2 : dev1;
      const pA = hostFirst ? entry.pinch : pinch;
      const pB = hostFirst ? pinch : entry.pinch;

      if (idA !== hostId && idB !== hostId) {
        lastReject = {
          status: 'rejected',
          devices: [idA, idB],
          pinchIds: [pA.pinchId, pB.pinchId],
          deltaMs,
          reason: 'disconnected_pair',
        };
        continue;
      }

      const specA = specs.get(idA);
      const specB = specs.get(idB);
      if (!specA || !specB) {
        continue;
      }

      const stitch = computeTwoDeviceStitch(
        specA,
        { edge: pA.edge, offsetMm: pA.offsetMm },
        specB,
        { edge: pB.edge, offsetMm: pB.offsetMm },
        options
      );

      if (stitch.ok) {
        // Consume matched buffer entry
        this.entries = this.entries.filter((e) => e.deviceId !== entry.deviceId);
        return {
          status: 'matched',
          deviceA: idA,
          deviceB: idB,
          pinchA: pA,
          pinchB: pB,
          deltaMs,
          stitch,
        };
      } else {
        lastReject = {
          status: 'rejected',
          devices: [idA, idB],
          pinchIds: [pA.pinchId, pB.pinchId],
          deltaMs,
          reason: stitch.reason,
        };
      }
    }

    if (lastReject) {
      // Remove consumed rival so user can immediately retry cleanly
      this.entries = this.entries.filter((e) => !lastReject!.devices.includes(e.deviceId));
      return lastReject;
    }

    this.entries.push({
      deviceId,
      pinch,
      receivedAtMs: pinch.syncedAtMs,
    });
    return { status: 'buffered' };
  }

  /**
   * N-device PoseGraph-aware pairing (M3, N >= 3):
   * Pairs any two distinct devices within maxDeltaMs where at least one
   * device is already anchored in the host-rooted pose graph.
   */
  submitToGraph(
    deviceId: string,
    pinch: EdgePinchPayload,
    graph: PoseGraph
  ): GraphPinchMatchOutcome {
    this.prune(pinch.syncedAtMs);
    this.entries = this.entries.filter((e) => e.deviceId !== deviceId);

    const candidates = this.entries
      .map((entry) => ({
        entry,
        deltaMs: Math.abs(entry.pinch.syncedAtMs - pinch.syncedAtMs),
      }))
      .filter(({ deltaMs }) => deltaMs <= this.maxDeltaMs)
      .sort((a, b) => a.deltaMs - b.deltaMs);

    let lastReject: Extract<GraphPinchMatchOutcome, { status: 'rejected' }> | undefined;

    for (const { entry, deltaMs } of candidates) {
      const outcome = graph.tryAddStitch(
        entry.deviceId,
        { edge: entry.pinch.edge, offsetMm: entry.pinch.offsetMm },
        deviceId,
        { edge: pinch.edge, offsetMm: pinch.offsetMm }
      );

      if (outcome.ok) {
        this.entries = this.entries.filter((e) => e.deviceId !== entry.deviceId);
        return {
          status: 'matched',
          deviceA: entry.deviceId,
          deviceB: deviceId,
          pinchA: entry.pinch,
          pinchB: pinch,
          deltaMs,
          portalId: outcome.portalId,
          topology: outcome.topology,
        };
      } else {
        lastReject = {
          status: 'rejected',
          devices: [entry.deviceId, deviceId],
          pinchIds: [entry.pinch.pinchId, pinch.pinchId],
          deltaMs,
          reason: outcome.reason,
        };
      }
    }

    if (lastReject) {
      this.entries = this.entries.filter((e) => !lastReject!.devices.includes(e.deviceId));
      return lastReject;
    }

    this.entries.push({
      deviceId,
      pinch,
      receivedAtMs: pinch.syncedAtMs,
    });
    return { status: 'buffered' };
  }
}
