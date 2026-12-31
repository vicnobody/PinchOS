import type { Edge } from '@pinch-os/shared';
import { PinchShellClient } from '../shell/client';
import { soundEngine } from '../shell/audio';

const PHONE_W_MM = 65;
const PHONE_H_MM = 140;
const BEZEL_MM = 2.0;
const SIM_SCALE_PX_PER_MM = 3.2; // 65mm -> 208px, 140mm -> 448px (fits 3 phones cleanly side-by-side!)

export function mountSimulator(container: HTMLElement, onBackHome: () => void): () => void {
  const roomId = `SIM${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  let layout: 'horizontal' | 'vertical' = 'horizontal';
  let deviceCount: 2 | 3 = 3; // Default 3 phones to showcase N >= 3 multi-device stitching!
  let staggerBMm = -26;
  let staggerCMm = 22;

  let clientA: PinchShellClient | null = null;
  let clientB: PinchShellClient | null = null;
  let clientC: PinchShellClient | null = null;

  const phoneWpx = Math.round(PHONE_W_MM * SIM_SCALE_PX_PER_MM);
  const phoneHpx = Math.round(PHONE_H_MM * SIM_SCALE_PX_PER_MM);

  container.innerHTML = `
    <div class="sim-page">
      <div class="sim-toolbar">
        <div class="sim-title">
          <button type="button" class="btn btn-ghost" id="sim-back">← 回大廳</button>
          <strong>Pinch OS 多機模擬器 (/sim)</strong>
          <span style="font-size:12px;color:#67e8f9;font-family:ui-monospace,monospace;">房號 ${roomId}</span>
        </div>
        <div class="sim-controls">
          <div class="sim-control-chip">
            <span>裝置數：</span>
            <button type="button" class="dock-btn" id="sim-cnt-2">2 台</button>
            <button type="button" class="dock-btn active" id="sim-cnt-3">3 台</button>
          </div>
          <div class="sim-control-chip">
            <span>排列：</span>
            <button type="button" class="dock-btn active" id="sim-dir-h">橫向 (R↔L)</button>
            <button type="button" class="dock-btn" id="sim-dir-v">縱向 (B↔T)</button>
          </div>
          <div class="sim-control-chip">
            <label for="sim-stagger-b">B 錯位：</label>
            <input id="sim-stagger-b" type="range" min="-65" max="65" step="1" value="${staggerBMm}" style="width:92px;accent-color:#22d3ee;" />
            <span id="sim-stagger-b-val" style="min-width:44px;text-align:right;font-family:ui-monospace,monospace;">${staggerBMm}mm</span>
          </div>
          <div class="sim-control-chip" id="chip-stagger-c">
            <label for="sim-stagger-c">C 錯位：</label>
            <input id="sim-stagger-c" type="range" min="-65" max="65" step="1" value="${staggerCMm}" style="width:92px;accent-color:#a855f7;" />
            <span id="sim-stagger-c-val" style="min-width:44px;text-align:right;font-family:ui-monospace,monospace;">+${staggerCMm}mm</span>
          </div>
          <button type="button" class="btn btn-primary" style="width:auto;padding:8px 14px;font-size:13px;" id="sim-pinch-btn">
            ⚡ 模擬同時 Pinch 拼接
          </button>
          <button type="button" class="btn btn-danger" style="padding:8px 12px;font-size:13px;" id="sim-unstitch-btn">
            解除全部
          </button>
        </div>
      </div>

      <div class="sim-stage">
        <div class="sim-phones-wrap" id="sim-phones-wrap">
          <div class="sim-phone-chassis" id="chassis-a">
            <div class="sim-phone-label">Phone A · 主機</div>
            <div class="sim-phone-screen" id="screen-a" style="width:${phoneWpx}px;height:${phoneHpx}px;"></div>
          </div>
          <div class="sim-phone-chassis" id="chassis-b">
            <div class="sim-phone-label">Phone B · 對端 #1</div>
            <div class="sim-phone-screen" id="screen-b" style="width:${phoneWpx}px;height:${phoneHpx}px;"></div>
          </div>
          <div class="sim-phone-chassis" id="chassis-c">
            <div class="sim-phone-label">Phone C · 對端 #2</div>
            <div class="sim-phone-screen" id="screen-c" style="width:${phoneWpx}px;height:${phoneHpx}px;"></div>
          </div>
        </div>
      </div>

      <div class="sim-footer">
        <div>提示：按「⚡ 模擬同時 Pinch 拼接」串起 2–3 台錯位螢幕，切換底部 🫧 100球 / 👾 100精靈 / 🏓 Pong，並在任一螢幕拖曳推球或召喚小精靈跨屏！</div>
        <div id="sim-telemetry">所有模擬手機皆透過真實 WebSocket /ws 與共享 PoseGraph 幾何引擎運作</div>
      </div>
    </div>
  `;

  const wrap = container.querySelector('#sim-phones-wrap') as HTMLElement;
  const chassisB = container.querySelector('#chassis-b') as HTMLElement;
  const chassisC = container.querySelector('#chassis-c') as HTMLElement;
  const chipStaggerC = container.querySelector('#chip-stagger-c') as HTMLElement;
  const screenA = container.querySelector('#screen-a') as HTMLElement;
  const screenB = container.querySelector('#screen-b') as HTMLElement;
  const screenC = container.querySelector('#screen-c') as HTMLElement;
  const staggerBInput = container.querySelector('#sim-stagger-b') as HTMLInputElement;
  const staggerBVal = container.querySelector('#sim-stagger-b-val') as HTMLElement;
  const staggerCInput = container.querySelector('#sim-stagger-c') as HTMLInputElement;
  const staggerCVal = container.querySelector('#sim-stagger-c-val') as HTMLElement;
  const cnt2 = container.querySelector('#sim-cnt-2') as HTMLButtonElement;
  const cnt3 = container.querySelector('#sim-cnt-3') as HTMLButtonElement;
  const dirH = container.querySelector('#sim-dir-h') as HTMLButtonElement;
  const dirV = container.querySelector('#sim-dir-v') as HTMLButtonElement;
  const telemetry = container.querySelector('#sim-telemetry') as HTMLElement;

  const updateChassisTransform = () => {
    const pxB = Math.round(staggerBMm * SIM_SCALE_PX_PER_MM);
    const pxC = Math.round((staggerBMm + staggerCMm) * SIM_SCALE_PX_PER_MM);
    if (layout === 'horizontal') {
      wrap.classList.remove('vertical');
      chassisB.style.transform = `translateY(${pxB}px)`;
      chassisC.style.transform = `translateY(${pxC}px)`;
    } else {
      wrap.classList.add('vertical');
      chassisB.style.transform = `translateX(${pxB}px)`;
      chassisC.style.transform = `translateX(${pxC}px)`;
    }
    staggerBVal.textContent = `${staggerBMm >= 0 ? '+' : ''}${staggerBMm}mm`;
    staggerCVal.textContent = `${staggerCMm >= 0 ? '+' : ''}${staggerCMm}mm`;
    chassisC.style.display = deviceCount === 3 ? '' : 'none';
    chipStaggerC.style.display = deviceCount === 3 ? '' : 'none';
  };

  const spawnClientC = () => {
    if (clientC) return;
    clientC = new PinchShellClient({
      container: screenC,
      roomId,
      deviceId: 'sim_phone_c',
      deviceName: 'Phone C',
      roleHint: 'peer',
      embedded: true,
      simulatedScreenMm: { widthMm: PHONE_W_MM, heightMm: PHONE_H_MM, bezelMm: BEZEL_MM },
    });
  };

  const destroyClientC = () => {
    if (!clientC) return;
    clientC.destroy();
    clientC = null;
    screenC.innerHTML = '';
  };

  updateChassisTransform();

  clientA = new PinchShellClient({
    container: screenA,
    roomId,
    deviceId: 'sim_phone_a',
    deviceName: 'Phone A',
    roleHint: 'host',
    embedded: true,
    simulatedScreenMm: { widthMm: PHONE_W_MM, heightMm: PHONE_H_MM, bezelMm: BEZEL_MM },
    onStatusChange: (info) => {
      const portals = info.topology.portals;
      if (portals.length > 0) {
        const portalDesc = portals
          .map((p, idx) => `#${idx + 1}[${p.rangeMm[0].toFixed(0)}..${p.rangeMm[1].toFixed(0)}mm]`)
          .join(' · ');
        telemetry.textContent = `已拼接 ${info.topology.nodes.length} 台 · ${portals.length} 道傳送門 ${portalDesc} · RTT ${Math.round(info.rttMs)} ms`;
      } else {
        telemetry.textContent = `等待拼接（房間連線數：${info.peerCount} · NTP RTT ${Math.round(info.rttMs)} ms）`;
      }
    },
  });

  const peerBTimer = window.setTimeout(() => {
    clientB = new PinchShellClient({
      container: screenB,
      roomId,
      deviceId: 'sim_phone_b',
      deviceName: 'Phone B',
      roleHint: 'peer',
      embedded: true,
      simulatedScreenMm: { widthMm: PHONE_W_MM, heightMm: PHONE_H_MM, bezelMm: BEZEL_MM },
    });
  }, 160);

  const peerCTimer = window.setTimeout(() => {
    if (deviceCount === 3) {
      spawnClientC();
    }
  }, 320);

  const timers: number[] = [peerBTimer, peerCTimer];

  cnt2.addEventListener('click', () => {
    deviceCount = 2;
    cnt2.classList.add('active');
    cnt3.classList.remove('active');
    destroyClientC();
    updateChassisTransform();
  });

  cnt3.addEventListener('click', () => {
    deviceCount = 3;
    cnt3.classList.add('active');
    cnt2.classList.remove('active');
    updateChassisTransform();
    spawnClientC();
  });

  staggerBInput.addEventListener('input', () => {
    staggerBMm = Number(staggerBInput.value);
    updateChassisTransform();
  });

  staggerCInput.addEventListener('input', () => {
    staggerCMm = Number(staggerCInput.value);
    updateChassisTransform();
  });

  dirH.addEventListener('click', () => {
    layout = 'horizontal';
    dirH.classList.add('active');
    dirV.classList.remove('active');
    staggerBInput.min = '-80';
    staggerBInput.max = '80';
    staggerCInput.min = '-80';
    staggerCInput.max = '80';
    clientA?.requestUnstitch('user');
    updateChassisTransform();
  });

  dirV.addEventListener('click', () => {
    layout = 'vertical';
    dirV.classList.add('active');
    dirH.classList.remove('active');
    staggerBInput.min = '-40';
    staggerBInput.max = '40';
    staggerCInput.min = '-40';
    staggerCInput.max = '40';
    staggerBMm = Math.max(-40, Math.min(40, staggerBMm));
    staggerCMm = Math.max(-40, Math.min(40, staggerCMm));
    staggerBInput.value = String(staggerBMm);
    staggerCInput.value = String(staggerCMm);
    clientA?.requestUnstitch('user');
    updateChassisTransform();
  });

  const firePairPinch = (
    first: PinchShellClient,
    second: PinchShellClient,
    relStaggerMm: number
  ) => {
    const spanLen = layout === 'horizontal' ? PHONE_H_MM : PHONE_W_MM;
    const overlapStart = Math.max(0, relStaggerMm);
    const overlapEnd = Math.min(spanLen, relStaggerMm + spanLen);
    const worldMid = (overlapStart + overlapEnd) / 2;

    const offsetFirst = worldMid;
    const offsetSecond = worldMid - relStaggerMm;
    const edgeFirst: Edge = layout === 'horizontal' ? 'R' : 'B';
    const edgeSecond: Edge = layout === 'horizontal' ? 'L' : 'T';

    first.triggerPinchDown(edgeFirst, offsetFirst);
    timers.push(
      window.setTimeout(() => {
        second.triggerPinchDown(edgeSecond, offsetSecond);
      }, 24)
    );
  };

  container.querySelector('#sim-pinch-btn')?.addEventListener('click', () => {
    soundEngine.unlock();
    if (!clientA || !clientB) return;

    // 1) Stitch A <-> B
    if (!clientB.isStitched) {
      firePairPinch(clientA, clientB, staggerBMm);
    }
    // 2) If 3-device mode, follow up ~220ms later to stitch B <-> C!
    if (deviceCount === 3 && clientC) {
      const targetB = clientB;
      const targetC = clientC;
      timers.push(
        window.setTimeout(() => {
          if (!targetC.isStitched) {
            firePairPinch(targetB, targetC, staggerCMm);
          }
        }, 260)
      );
    }
  });

  container.querySelector('#sim-unstitch-btn')?.addEventListener('click', () => {
    clientA?.requestUnstitch('user');
  });

  container.querySelector('#sim-back')?.addEventListener('click', () => {
    onBackHome();
  });

  // Keyboard support for Pong mode
  const keys = new Set<string>();
  const onKeyDown = (e: KeyboardEvent) => {
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'w', 'W', 's', 'S', 'a', 'A', 'd', 'D'].includes(e.key)) {
      keys.add(e.key);
    }
  };
  const onKeyUp = (e: KeyboardEvent) => {
    keys.delete(e.key);
  };
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);

  const keyTimer = window.setInterval(() => {
    const speed = 2.4;
    if (layout === 'horizontal') {
      if (keys.has('w') || keys.has('W')) clientA?.nudgePaddleByMm(-speed);
      if (keys.has('s') || keys.has('S')) clientA?.nudgePaddleByMm(speed);
      if (keys.has('ArrowUp')) clientB?.nudgePaddleByMm(-speed);
      if (keys.has('ArrowDown')) clientB?.nudgePaddleByMm(speed);
    } else {
      if (keys.has('a') || keys.has('A')) clientA?.nudgePaddleByMm(-speed);
      if (keys.has('d') || keys.has('D')) clientA?.nudgePaddleByMm(speed);
      if (keys.has('ArrowLeft')) clientB?.nudgePaddleByMm(-speed);
      if (keys.has('ArrowRight')) clientB?.nudgePaddleByMm(speed);
    }
  }, 16);

  return () => {
    for (const t of timers) window.clearTimeout(t);
    window.clearInterval(keyTimer);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    clientA?.destroy();
    clientB?.destroy();
    clientC?.destroy();
  };
}
