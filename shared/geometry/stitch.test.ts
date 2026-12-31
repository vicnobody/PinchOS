import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  computeTwoDeviceStitch,
  localCssToWorld,
  localPortalSpan,
  PinchPairBuffer,
  worldToLocalCss,
  type StitchDeviceSpec,
  type StitchOptions,
  type StitchPinchPoint,
} from './stitch.js';
import { NtpClockSync } from '../protocol/ntp.js';
import {
  calibrationFromCreditCard,
  estimateScreenMetrics,
} from './devices.js';
import {
  createInitialPongState,
  stepPongState,
  clampDesktopCardMove,
} from './physics.js';
import {
  BALL_COUNT,
  SPRITE_COUNT,
  BallsSimulation,
  SpritesSimulation,
} from './swarm.js';
import { PoseGraph } from './graph.js';
import type { EdgePinchPayload, TopologyUpdatePayload } from '../protocol/types.js';

const __dir = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(
  readFileSync(join(__dir, 'testdata/golden.json'), 'utf8')
) as {
  cases: Array<{
    name: string;
    specA: StitchDeviceSpec;
    pinchA: StitchPinchPoint;
    specB: StitchDeviceSpec;
    pinchB: StitchPinchPoint;
    options?: StitchOptions;
    expect: {
      ok: boolean;
      originB?: { x: number; y: number };
      spanAxis?: 'x' | 'y';
      seamMm?: number;
      gapMm?: number;
      rangeMm?: [number, number];
      snapped?: boolean;
      reason?: string;
    };
  }>;
};

describe('Golden vector geometry tests', () => {
  for (const tc of golden.cases) {
    it(tc.name, () => {
      const res = computeTwoDeviceStitch(
        tc.specA,
        tc.pinchA,
        tc.specB,
        tc.pinchB,
        tc.options
      );
      assert.equal(res.ok, tc.expect.ok);
      if (tc.expect.ok && res.ok) {
        if (tc.expect.originB) {
          assert.equal(res.originB.x, tc.expect.originB.x);
          assert.equal(res.originB.y, tc.expect.originB.y);
        }
        if (tc.expect.spanAxis) assert.equal(res.portal.spanAxis, tc.expect.spanAxis);
        if (tc.expect.seamMm !== undefined) assert.equal(res.portal.seamMm, tc.expect.seamMm);
        if (tc.expect.gapMm !== undefined) assert.equal(res.portal.gapMm, tc.expect.gapMm);
        if (tc.expect.rangeMm) assert.deepEqual(res.portal.rangeMm, tc.expect.rangeMm);
        if (tc.expect.snapped !== undefined) assert.equal(res.snapped, tc.expect.snapped);
      } else if (!tc.expect.ok && !res.ok) {
        assert.equal(res.reason, tc.expect.reason);
      }
    });
  }
});

describe('World-to-viewport projection & local portal spans', () => {
  it('projects worldMm to CSS pixels and back accurately', () => {
    const screen = estimateScreenMetrics({
      cssWidth: 393,
      cssHeight: 852,
      dpr: 3,
      isTouch: true,
    });
    const node = { originMm: { x: 69, y: -60 }, rotationDeg: 0 as const };
    const world = { x: 100, y: 20 };
    const css = worldToLocalCss(world, node, screen);
    const back = localCssToWorld(css, node, screen);
    assert.ok(Math.abs(back.x - world.x) < 1e-6);
    assert.ok(Math.abs(back.y - world.y) < 1e-6);
  });

  it('computes credit-card calibration accurately', () => {
    // 85.6 mm card measured as 522.16 CSS px on a 3x display => 6.1 px/mm => ~464.82 ppi
    const { cssPxPerMm, ppi } = calibrationFromCreditCard(522.16, 3);
    assert.ok(Math.abs(cssPxPerMm - 6.1) < 1e-3);
    assert.ok(Math.abs(ppi - 6.1 * 3 * 25.4) < 1e-2);
  });

  it('shifts portal spans to each node local coordinate space', () => {
    const tc = golden.cases.find((c) => c.name === 'R_to_L_tetris_stagger_up')!;
    const res = computeTwoDeviceStitch(tc.specA, tc.pinchA, tc.specB, tc.pinchB, tc.options);
    assert.ok(res.ok);
    assert.deepEqual(localPortalSpan(res.portal, res.nodeA), [0, 80]);
    assert.deepEqual(localPortalSpan(res.portal, res.nodeB), [60, 140]);
  });
});

describe('NTP clock sync', () => {
  it('computes median offset over lowest-RTT samples', () => {
    const ntp = new NtpClockSync();
    // True server offset is +1000 ms; simulate varying RTTs including one noisy spike
    ntp.record({ clientT0Ms: 100, serverT1Ms: 1105, serverT2Ms: 1106, clientT3Ms: 112 }); // rtt=11, offset=1000
    ntp.record({ clientT0Ms: 200, serverT1Ms: 1204, serverT2Ms: 1205, clientT3Ms: 209 }); // rtt=8, offset=1000
    ntp.record({ clientT0Ms: 300, serverT1Ms: 1380, serverT2Ms: 1382, clientT3Ms: 420 }); // rtt=118 (spike)
    ntp.record({ clientT0Ms: 500, serverT1Ms: 1503, serverT2Ms: 1504, clientT3Ms: 508 }); // rtt=7, offset=999.5
    assert.ok(Math.abs(ntp.getOffsetMs() - 1000) < 2);
    assert.ok(ntp.getRttMs() < 20);
  });
});

describe('PinchPairBuffer timing & pairing', () => {
  const specA: StitchDeviceSpec = {
    deviceId: 'host',
    deviceName: 'Phone A',
    platform: 'ios',
    widthMm: 65,
    heightMm: 140,
    bezelMm: { L: 2, R: 2, T: 2, B: 2 },
    safeAreaMm: { L: 0, R: 0, T: 0, B: 0 },
  };
  const specB: StitchDeviceSpec = {
    deviceId: 'peer',
    deviceName: 'Phone B',
    platform: 'android',
    widthMm: 65,
    heightMm: 140,
    bezelMm: { L: 2, R: 2, T: 2, B: 2 },
    safeAreaMm: { L: 0, R: 0, T: 0, B: 0 },
  };
  const specs = new Map([
    ['host', specA],
    ['peer', specB],
  ]);

  it('pairs complementary edge pinches within 400 ms', () => {
    const buf = new PinchPairBuffer();
    const pA: EdgePinchPayload = {
      pinchId: 'p1',
      edge: 'R',
      offsetMm: 70,
      offsetNorm: 0.5,
      syncedAtMs: 10000,
      phase: 'down',
      intent: 'stitch',
    };
    const pB: EdgePinchPayload = {
      pinchId: 'p2',
      edge: 'L',
      offsetMm: 70,
      offsetNorm: 0.5,
      syncedAtMs: 10180,
      phase: 'down',
      intent: 'stitch',
    };
    const r1 = buf.submit('host', pA, 'host', specs);
    assert.equal(r1.status, 'buffered');
    const r2 = buf.submit('peer', pB, 'host', specs);
    assert.equal(r2.status, 'matched');
    if (r2.status === 'matched') {
      assert.equal(r2.deltaMs, 180);
      assert.equal(r2.stitch.originB.x, 69);
    }
  });

  it('does not pair pinches more than 400 ms apart', () => {
    const buf = new PinchPairBuffer();
    buf.submit(
      'host',
      { pinchId: 'p1', edge: 'R', offsetMm: 70, offsetNorm: 0.5, syncedAtMs: 10000, phase: 'down', intent: 'stitch' },
      'host',
      specs
    );
    const r2 = buf.submit(
      'peer',
      { pinchId: 'p2', edge: 'L', offsetMm: 70, offsetNorm: 0.5, syncedAtMs: 10450, phase: 'down', intent: 'stitch' },
      'host',
      specs
    );
    assert.equal(r2.status, 'buffered');
  });
});

describe('Pinch Pong staggered Tetris wall vs portal physics', () => {
  const tc = golden.cases.find((c) => c.name === 'R_to_L_tetris_stagger_up')!;
  const stitch = computeTwoDeviceStitch(tc.specA, tc.pinchA, tc.specB, tc.pinchB, tc.options);
  assert.ok(stitch.ok);

  const topo: TopologyUpdatePayload = {
    topologyVersion: 1,
    hostId: 'A',
    bezelMode: 'physical',
    nodes: [stitch.nodeA, stitch.nodeB],
    portals: [stitch.portal],
    boundsMm: stitch.boundsMm,
  };

  it('passes ball through overlapping portal [0, 80] and reflects off non-portal wall (y = 115)', () => {
    let impactId = 1;
    // 1) Fire ball right toward non-portal solid seam wall on A (y = 115 > 80)
    let state = createInitialPongState(topo);
    state = {
      ...state,
      phase: 'playing',
      ball: { xMm: 60, yMm: 115, vxMm: 100, vyMm: 0, radiusMm: 3.2, speedMm: 100 },
    };
    for (let i = 0; i < 6; i++) {
      state = stepPongState(state, {
        dtSec: 1 / 60,
        nowMs: 1000 + i * 16,
        topology: topo,
        paddleInputs: {},
        nextImpactId: () => impactId++,
      });
    }
    // Must reflect left (vx < 0) and stay on phone A (x < 65)
    assert.ok(state.ball.vxMm < 0, `Expected ball to reflect off solid wall, got vx=${state.ball.vxMm}`);
    assert.ok(state.ball.xMm < 65, `Expected ball to stay inside A, got x=${state.ball.xMm}`);

    // 2) Fire ball right through active portal (y = 40 inside [0, 80])
    let state2 = createInitialPongState(topo);
    state2 = {
      ...state2,
      phase: 'playing',
      ball: { xMm: 60, yMm: 40, vxMm: 100, vyMm: 0, radiusMm: 3.2, speedMm: 100 },
    };
    for (let i = 0; i < 12; i++) {
      state2 = stepPongState(state2, {
        dtSec: 1 / 60,
        nowMs: 2000 + i * 16,
        topology: topo,
        paddleInputs: {},
        nextImpactId: () => impactId++,
      });
    }
    // Must pass cleanly onto phone B (x > 69) with positive vx
    assert.ok(state2.ball.vxMm > 0, `Expected ball to continue right through portal, got vx=${state2.ball.vxMm}`);
    assert.ok(state2.ball.xMm > 69, `Expected ball to arrive on phone B, got x=${state2.ball.xMm}`);
  });

  it('blocks desktop card at staggered non-portal wall and allows crossing at portal', () => {
    const blocked = clampDesktopCardMove(
      { xMm: 45, yMm: 115, widthMm: 22, heightMm: 16, color: '#38bdf8', label: 'Card' },
      95,
      115,
      topo
    );
    assert.ok(blocked.x <= 65 - 11 + 0.1, `Card should stop at wall, got x=${blocked.x}`);

    const crossed = clampDesktopCardMove(
      { xMm: 45, yMm: 40, widthMm: 22, heightMm: 16, color: '#38bdf8', label: 'Card' },
      95,
      40,
      topo
    );
    assert.ok(crossed.x > 85, `Card should cross portal to phone B, got x=${crossed.x}`);
  });

  it('simulates 100 colliding balls crossing the portal into phone B while staying bounded', () => {
    // Start solo on A, then stitch to staggered A+B and step 3 seconds
    const soloTopo: TopologyUpdatePayload = {
      topologyVersion: 1,
      hostId: 'A',
      bezelMode: 'physical',
      nodes: [stitch.nodeA],
      portals: [],
      boundsMm: { minX: 0, minY: 0, maxX: 65, maxY: 140 },
    };
    const sim = new BallsSimulation(soloTopo, BALL_COUNT);
    sim.syncTopology(topo);

    for (let i = 0; i < 180; i++) {
      sim.step(1 / 60, topo);
    }
    const snap = sim.toSnapshot();
    assert.equal(snap.count, 100);
    assert.equal(snap.xy.length, 200);

    let onB = 0;
    for (let i = 0; i < 100; i++) {
      const x = snap.xy[i * 2];
      const y = snap.xy[i * 2 + 1];
      assert.ok(Number.isFinite(x) && Number.isFinite(y));
      assert.ok(x >= topo.boundsMm.minX - 1 && x <= topo.boundsMm.maxX + 1);
      assert.ok(y >= topo.boundsMm.minY - 1 && y <= topo.boundsMm.maxY + 1);
      if (x > 69) onB += 1;
    }
    assert.ok(onB >= 5, `Expected balls to cross portal onto phone B, got only ${onB}`);
  });

  it('simulates 100 wandering sprites pathfinding through the portal onto phone B', () => {
    const soloTopo: TopologyUpdatePayload = {
      topologyVersion: 1,
      hostId: 'A',
      bezelMode: 'physical',
      nodes: [stitch.nodeA],
      portals: [],
      boundsMm: { minX: 0, minY: 0, maxX: 65, maxY: 140 },
    };
    const sim = new SpritesSimulation(soloTopo, SPRITE_COUNT);
    sim.syncTopology(topo);

    for (let i = 0; i < 240; i++) {
      sim.step(1 / 60, topo);
    }
    const snap = sim.toSnapshot();
    assert.equal(snap.count, 100);

    let onB = 0;
    for (let i = 0; i < 100; i++) {
      const x = snap.xy[i * 2];
      const y = snap.xy[i * 2 + 1];
      assert.ok(Number.isFinite(x) && Number.isFinite(y));
      if (x > 69) onB += 1;
    }
    assert.ok(onB >= 15, `Expected sprites to march through portal onto phone B, got only ${onB}`);
  });
});

describe('N >= 3 Multi-device PoseGraph', () => {
  const makeSpec = (id: string, w = 65, h = 140): StitchDeviceSpec => ({
    deviceId: id,
    deviceName: `Phone ${id}`,
    platform: 'ios',
    widthMm: w,
    heightMm: h,
    bezelMm: { L: 2, R: 2, T: 2, B: 2 },
    safeAreaMm: { L: 0, R: 0, T: 0, B: 0 },
  });

  it('stitches 3 devices in a row (A-B-C) and routes 100 balls & 100 sprites all the way onto C', () => {
    const graph = new PoseGraph(makeSpec('A'));
    graph.upsertSpec(makeSpec('B'));
    graph.upsertSpec(makeSpec('C'));

    const ab = graph.tryAddStitch('A', { edge: 'R', offsetMm: 70 }, 'B', { edge: 'L', offsetMm: 70 });
    assert.ok(ab.ok);
    assert.equal(ab.topology.nodes.length, 2);

    // Stitch C staggered onto B's right edge
    const bc = graph.tryAddStitch('B', { edge: 'R', offsetMm: 40 }, 'C', { edge: 'L', offsetMm: 80 });
    assert.ok(bc.ok);
    assert.equal(bc.topology.nodes.length, 3);
    assert.equal(bc.topology.portals.length, 2);

    const nodeC = bc.topology.nodes.find((n) => n.deviceId === 'C')!;
    assert.equal(nodeC.originMm.x, 138); // 65+4 + 65+4
    assert.equal(nodeC.originMm.y, -40);

    // Verify multi-hop sprite routing A -> B -> C (lure on C!)
    const solo = new PoseGraph(makeSpec('A')).buildTopology();
    const sprites = new SpritesSimulation(solo, SPRITE_COUNT);
    sprites.syncTopology(bc.topology);
    sprites.setLure('C', { xMm: nodeC.originMm.x + 32, yMm: nodeC.originMm.y + 70, active: true });
    for (let i = 0; i < 420; i++) {
      sprites.step(1 / 60, bc.topology);
    }
    const snap = sprites.toSnapshot();
    let onC = 0;
    for (let i = 0; i < 100; i++) {
      if (snap.xy[i * 2] >= nodeC.originMm.x) onC += 1;
    }
    assert.ok(onC >= 30, `Expected sprites to cross 2 portals A->B->C, got ${onC}`);
  });

  it('rejects overlap_conflict when a 3rd device collides with an existing screen', () => {
    const graph = new PoseGraph(makeSpec('A'));
    graph.upsertSpec(makeSpec('B'));
    graph.upsertSpec(makeSpec('C'));

    assert.ok(graph.tryAddStitch('A', { edge: 'R', offsetMm: 70 }, 'B', { edge: 'L', offsetMm: 70 }).ok);
    // Trying to stitch C onto B's LEFT edge puts C right on top of A!
    const bad = graph.tryAddStitch('B', { edge: 'L', offsetMm: 70 }, 'C', { edge: 'R', offsetMm: 70 });
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.equal(bad.reason, 'overlap_conflict');
    }
  });

  it('emits an implicit portal on a 2x2 grid and validates loop_residual', () => {
    const graph = new PoseGraph(makeSpec('A'));
    graph.upsertSpec(makeSpec('B'));
    graph.upsertSpec(makeSpec('C'));
    graph.upsertSpec(makeSpec('D'));

    assert.ok(graph.tryAddStitch('A', { edge: 'R', offsetMm: 70 }, 'B', { edge: 'L', offsetMm: 70 }).ok);
    assert.ok(graph.tryAddStitch('B', { edge: 'B', offsetMm: 32 }, 'C', { edge: 'T', offsetMm: 32 }).ok);
    const ad = graph.tryAddStitch('A', { edge: 'B', offsetMm: 32 }, 'D', { edge: 'T', offsetMm: 32 });
    assert.ok(ad.ok);
    // D sits right next to C -> should automatically create an implicit portal between D and C!
    const implicit = ad.topology.portals.find((p) => p.kind === 'implicit');
    assert.ok(implicit, 'Expected implicit portal between D and C on 2x2 grid');

    // Closing loop D-C with large mismatch (> 10 mm) should fail loop_residual
    const badLoop = graph.tryAddStitch('D', { edge: 'R', offsetMm: 20 }, 'C', { edge: 'L', offsetMm: 70 });
    assert.equal(badLoop.ok, false);
    if (!badLoop.ok) {
      assert.equal(badLoop.reason, 'loop_residual');
    }
  });
});
