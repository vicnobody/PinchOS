import QRCode from 'qrcode';

export interface ServerInfoResponse {
  port: number;
  lanAddresses: Array<{ name: string; address: string }>;
  lanUrls: string[];
  localUrl: string;
  suggestedRoomCode: string;
  activeRooms: number;
}

let cachedServerInfo: ServerInfoResponse | null = null;

export async function fetchServerInfo(): Promise<ServerInfoResponse | null> {
  if (cachedServerInfo) return cachedServerInfo;
  try {
    const res = await fetch('/api/info', { cache: 'no-store' });
    if (!res.ok) return null;
    cachedServerInfo = (await res.json()) as ServerInfoResponse;
    return cachedServerInfo;
  } catch {
    return null;
  }
}

export async function resolveShareBaseUrl(): Promise<{ baseUrl: string; isLan: boolean }> {
  const host = window.location.hostname;
  const isLocalhost = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (!isLocalhost) {
    return { baseUrl: window.location.origin, isLan: true };
  }
  const info = await fetchServerInfo();
  if (info && info.lanUrls.length > 0) {
    return { baseUrl: info.lanUrls[0], isLan: true };
  }
  return { baseUrl: window.location.origin, isLan: false };
}

export async function renderQrToCanvas(canvas: HTMLCanvasElement, text: string, size = 148): Promise<void> {
  await QRCode.toCanvas(canvas, text, {
    width: size,
    margin: 1,
    color: {
      dark: '#090d18',
      light: '#ffffff',
    },
  });
}

export async function openRoomQrModal(roomId: string): Promise<void> {
  const existing = document.getElementById('pinch-qr-modal');
  if (existing) existing.remove();

  const { baseUrl, isLan } = await resolveShareBaseUrl();
  const joinUrl = `${baseUrl}/?room=${encodeURIComponent(roomId)}&join=1`;

  const backdrop = document.createElement('div');
  backdrop.id = 'pinch-qr-modal';
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <div class="modal-card" style="text-align:center;">
      <h2>掃描加入房間</h2>
      <p>用另一台手機掃描 QR Code（需連同一個 Wi-Fi），即可與本機進行雙指 Pinch 拼接！</p>
      <div style="display:inline-block;background:#fff;padding:10px;border-radius:14px;margin:6px 0 12px;">
        <canvas id="modal-qr-canvas"></canvas>
      </div>
      <div style="font-size:22px;font-weight:800;letter-spacing:0.18em;color:#67e8f9;font-family:ui-monospace,monospace;">
        ${roomId}
      </div>
      <div style="font-size:12px;color:#94a3b8;word-break:break-all;margin-top:6px;">
        ${joinUrl}
      </div>
      ${
        !isLan
          ? `<div style="font-size:11px;color:#fbbf24;margin-top:8px;">提示：目前網址為 localhost，請以區網 IP 開啟供手機連線。</div>`
          : ''
      }
      <div class="btn-row" style="justify-content:center;margin-top:16px;">
        <button type="button" class="btn btn-secondary" id="qr-copy">複製連結</button>
        <button type="button" class="btn btn-primary" style="width:auto;padding:10px 22px;" id="qr-close">完成</button>
      </div>
    </div>
  `;

  document.body.appendChild(backdrop);

  const canvas = backdrop.querySelector('#modal-qr-canvas') as HTMLCanvasElement;
  await renderQrToCanvas(canvas, joinUrl, 196);

  backdrop.querySelector('#qr-copy')?.addEventListener('click', () => {
    navigator.clipboard?.writeText(joinUrl).catch(() => {});
    const btn = backdrop.querySelector('#qr-copy') as HTMLButtonElement;
    btn.textContent = '已複製！';
  });

  backdrop.querySelector('#qr-close')?.addEventListener('click', () => backdrop.remove());
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) backdrop.remove();
  });
}
