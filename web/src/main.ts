import './styles.css';
import { PinchShellClient } from './shell/client';
import { mountSimulator } from './sim/sim';
import {
  fetchServerInfo,
  openRoomQrModal,
  renderQrToCanvas,
  resolveShareBaseUrl,
} from './shell/qrModal';
import { soundEngine } from './shell/audio';

const appRoot = document.getElementById('app') as HTMLElement;
let activeCleanup: (() => void) | null = null;

function getPersistentDeviceId(): string {
  const key = 'pinch_os_device_id';
  try {
    let id = window.sessionStorage.getItem(key);
    if (!id) {
      id = `dev_${Math.random().toString(36).slice(2, 10)}`;
      window.sessionStorage.setItem(key, id);
    }
    return id;
  } catch {
    return `dev_${Math.random().toString(36).slice(2, 10)}`;
  }
}

function getSavedDeviceName(): string {
  try {
    return window.localStorage.getItem('pinch_os_device_name') || defaultDeviceName();
  } catch {
    return defaultDeviceName();
  }
}

function defaultDeviceName(): string {
  const ua = navigator.userAgent || '';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  return 'Web Device';
}

function generateRoomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return out;
}

function normalizeRoomCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
}

function cleanupCurrentView(): void {
  if (activeCleanup) {
    activeCleanup();
    activeCleanup = null;
  }
}

function enterDeviceShell(roomId: string, deviceName: string): void {
  cleanupCurrentView();
  const cleanRoom = normalizeRoomCode(roomId);
  if (cleanRoom.length < 6) return;

  // Keep session history at 1 so accidental iOS/Android edge swipe doesn't navigate away (Spec §5.3)
  window.history.replaceState({}, '', `/?room=${encodeURIComponent(cleanRoom)}&join=1`);

  const client = new PinchShellClient({
    container: appRoot,
    roomId: cleanRoom,
    deviceId: getPersistentDeviceId(),
    deviceName: deviceName.trim() || defaultDeviceName(),
    onShowQr: (rid) => {
      openRoomQrModal(rid);
    },
    onExit: () => {
      window.history.replaceState({}, '', '/');
      renderLobby(cleanRoom);
    },
  });

  activeCleanup = () => client.destroy();
}

function enterSimulator(): void {
  cleanupCurrentView();
  window.history.replaceState({}, '', '/sim');
  activeCleanup = mountSimulator(appRoot, () => {
    window.history.replaceState({}, '', '/');
    renderLobby();
  });
}

async function renderLobby(initialRoom?: string): Promise<void> {
  cleanupCurrentView();

  const params = new URLSearchParams(window.location.search);
  const queryRoom = normalizeRoomCode(params.get('room') || '');
  const info = await fetchServerInfo();
  const roomCode =
    (initialRoom && normalizeRoomCode(initialRoom)) ||
    (queryRoom.length >= 6 ? queryRoom : '') ||
    info?.suggestedRoomCode ||
    generateRoomCode();

  const savedName = getSavedDeviceName();

  appRoot.innerHTML = `
    <div class="lobby-page">
      <div class="lobby-card">
        <div class="brand-row">
          <div class="brand-badge">🤏</div>
          <div>
            <h1>Pinch OS</h1>
            <p>支援 2～N 台手機／平板自由拼接 · 100彩球 · 100小精靈 · Pinch Pong</p>
          </div>
        </div>

        <div class="step-banner">
          <strong>3 步驟快速體驗（支援 3 台以上自由接龍／L型拼接）：</strong><br />
          1. 用 2 台、3 台以上手機或 iPad（同 Wi-Fi）掃描下方 QR Code 加入同一房間。<br />
          2. 將兩台靠在一起，<strong>雙指同時按住兩台相對的虛線邊緣</strong>（400 ms 同步）；第 3 台再貼上任一自由邊緣重複 Pinch 即可串起來！<br />
          3. 內建 <strong>🫧 100 顆彩色碰撞球</strong>（拖曳推球）、<strong>👾 100 隻漫步小精靈</strong>（按住召喚跨屏）、<strong>🏓 Pinch Pong</strong> 與 <strong>🃏 跨屏卡片</strong>。
        </div>

        <div class="field-group">
          <label for="room-input">房間代碼（至少 6 碼）</label>
          <div class="input-row">
            <input
              id="room-input"
              class="text-input room-code-input"
              type="text"
              value="${roomCode}"
              maxlength="24"
              autocomplete="off"
              spellcheck="false"
            />
            <button type="button" class="btn btn-secondary" id="btn-random-room" title="換一個房號">🎲</button>
          </div>
        </div>

        <div class="field-group">
          <label for="name-input">裝置名稱</label>
          <input
            id="name-input"
            class="text-input"
            type="text"
            value="${savedName}"
            maxlength="24"
          />
        </div>

        <button type="button" class="btn btn-primary" id="btn-join">
          進入房間並準備 Pinch 拼接
        </button>

        <div class="btn-row">
          <button type="button" class="btn btn-secondary" style="flex:1;" id="btn-open-sim">
            🖥️ 單機多屏模擬器 (/sim · 支援3台)
          </button>
        </div>

        <div class="qr-panel">
          <div class="qr-canvas-wrap">
            <canvas id="lobby-qr"></canvas>
          </div>
          <div class="qr-info">
            <div class="qr-title">手機掃描直接加入此房間</div>
            <div class="qr-url" id="lobby-qr-url">載入中...</div>
            <div class="qr-hint" id="lobby-qr-hint">
              兩支手機掃描同一個 QR Code 後即可面對面進行雙指捏合拼接。
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  const roomInput = appRoot.querySelector('#room-input') as HTMLInputElement;
  const nameInput = appRoot.querySelector('#name-input') as HTMLInputElement;
  const qrCanvas = appRoot.querySelector('#lobby-qr') as HTMLCanvasElement;
  const qrUrlEl = appRoot.querySelector('#lobby-qr-url') as HTMLElement;
  const qrHintEl = appRoot.querySelector('#lobby-qr-hint') as HTMLElement;

  const { baseUrl, isLan } = await resolveShareBaseUrl();

  const refreshQr = async () => {
    const code = normalizeRoomCode(roomInput.value);
    if (code.length < 6) {
      qrUrlEl.textContent = '請輸入至少 6 碼房間代碼';
      return;
    }
    const joinUrl = `${baseUrl}/?room=${encodeURIComponent(code)}&join=1`;
    qrUrlEl.textContent = joinUrl;
    if (!isLan) {
      qrHintEl.textContent = '目前無法偵測區網 IP；若從手機開啟，請直接改用電腦的 Wi-Fi 區網 IP。';
    }
    await renderQrToCanvas(qrCanvas, joinUrl, 128);
  };

  await refreshQr();

  roomInput.addEventListener('input', () => {
    roomInput.value = normalizeRoomCode(roomInput.value);
    refreshQr();
  });

  appRoot.querySelector('#btn-random-room')?.addEventListener('click', () => {
    roomInput.value = generateRoomCode();
    refreshQr();
  });

  appRoot.querySelector('#btn-join')?.addEventListener('click', () => {
    soundEngine.unlock();
    const code = normalizeRoomCode(roomInput.value);
    if (code.length < 6) {
      roomInput.focus();
      return;
    }
    const name = nameInput.value.trim() || defaultDeviceName();
    try {
      window.localStorage.setItem('pinch_os_device_name', name);
    } catch {
      // ignore
    }
    enterDeviceShell(code, name);
  });

  appRoot.querySelector('#btn-open-sim')?.addEventListener('click', () => {
    soundEngine.unlock();
    enterSimulator();
  });
}

// Initial boot routing
function boot(): void {
  const path = window.location.pathname;
  const params = new URLSearchParams(window.location.search);

  if (path === '/sim' || path.startsWith('/sim/')) {
    enterSimulator();
    return;
  }

  const room = normalizeRoomCode(params.get('room') || '');
  const autoJoin = params.get('join') === '1';
  if (room.length >= 6 && autoJoin) {
    const savedName = getSavedDeviceName();
    enterDeviceShell(room, savedName);
    return;
  }

  renderLobby(room || undefined);
}

boot();
