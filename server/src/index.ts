import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  Envelope,
  HelloPayload,
  PingPayload,
  Platform,
  PongPayload,
  RoomStatePayload,
  UnstitchPayload,
} from '@pinch-os/shared';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = path.resolve(__dir, '../../web/dist');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const ROOM_IDLE_TTL_MS = 10 * 60 * 1000;

interface PeerConn {
  deviceId: string;
  ws: WebSocket;
  deviceName?: string;
  platform?: Platform;
  joinedAtMs: number;
  lastHello?: Envelope<'hello', HelloPayload>;
}

interface Room {
  roomId: string;
  hostId: string;
  peers: Map<string, PeerConn>;
  lastActivityMs: number;
}

const rooms = new Map<string, Room>();
let serverSeq = 1;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
};

function getLanAddresses(): Array<{ name: string; address: string }> {
  const nets = os.networkInterfaces();
  const result: Array<{ name: string; address: string }> = [];
  for (const [name, list] of Object.entries(nets)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family === 'IPv4' && !info.internal) {
        result.push({ name, address: info.address });
      }
    }
  }
  // Prefer typical Wi-Fi interface (en0 / wlan0) first
  result.sort((a, b) => {
    const score = (n: string) => (n === 'en0' || n === 'wlan0' ? 0 : n.startsWith('en') ? 1 : 2);
    return score(a.name) - score(b.name);
  });
  return result;
}

function sanitizeRoomId(raw: string | null): string {
  const cleaned = (raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 24);
  if (cleaned.length >= 6) return cleaned;
  return generateRoomCode();
}

function generateRoomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return code;
}

function sendJson(ws: WebSocket, msg: Envelope): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function broadcastRoomState(room: Room): void {
  const payload: RoomStatePayload = {
    roomId: room.roomId,
    hostId: room.hostId,
    peers: Array.from(room.peers.values()).map((p) => ({
      deviceId: p.deviceId,
      deviceName: p.deviceName,
      platform: p.platform,
    })),
  };
  const envelope: Envelope<'room_state', RoomStatePayload> = {
    v: 1,
    type: 'room_state',
    roomId: room.roomId,
    senderId: '__server__',
    seq: serverSeq++,
    sentAtMs: Date.now(),
    payload,
  };
  const serialized = JSON.stringify(envelope);
  for (const peer of room.peers.values()) {
    if (peer.ws.readyState === WebSocket.OPEN) {
      peer.ws.send(serialized);
    }
  }
}

function getOrCreateRoom(roomId: string, firstDeviceId: string): Room {
  let room = rooms.get(roomId);
  if (!room) {
    room = {
      roomId,
      hostId: firstDeviceId,
      peers: new Map(),
      lastActivityMs: Date.now(),
    };
    rooms.set(roomId, room);
  }
  room.lastActivityMs = Date.now();
  return room;
}

// Clean up idle empty rooms periodically
setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms.entries()) {
    if (room.peers.size === 0 && now - room.lastActivityMs > ROOM_IDLE_TTL_MS) {
      rooms.delete(id);
    }
  }
}, 60_000).unref();

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  const clientIp = req.socket.remoteAddress || 'unknown';
  if (pathname === '/' || pathname === '/sim' || pathname.startsWith('/api/')) {
    console.log(`[HTTP] ${req.method} ${pathname}${url.search} from ${clientIp}`);
  }

  if (pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, uptimeSec: Math.round(process.uptime()) }));
    return;
  }

  if (pathname === '/api/info') {
    const lans = getLanAddresses();
    const lanUrls = lans.map((l) => `http://${l.address}:${PORT}`);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(
      JSON.stringify({
        port: PORT,
        lanAddresses: lans,
        lanUrls,
        localUrl: `http://localhost:${PORT}`,
        suggestedRoomCode: generateRoomCode(),
        activeRooms: rooms.size,
      })
    );
    return;
  }

  if (!fs.existsSync(WEB_DIST_DIR)) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Pinch OS web bundle not built yet. Run `npm run build` first.');
    return;
  }

  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let targetPath = path.resolve(WEB_DIST_DIR, relativePath);

  // Prevent directory traversal outside WEB_DIST_DIR
  if (!targetPath.startsWith(WEB_DIST_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  // SPA fallback (e.g. /sim or /room/...)
  if (!fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
    targetPath = path.join(WEB_DIST_DIR, 'index.html');
  }

  const ext = path.extname(targetPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl =
    ext === '.html' || ext === '.webmanifest'
      ? 'no-cache'
      : 'public, max-age=3600';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
  });
  fs.createReadStream(targetPath).pipe(res);
}

const server = http.createServer(serveStatic);
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

server.on('upgrade', (req, socket, head) => {
  const clientIp = req.socket.remoteAddress || 'unknown';
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  console.log(`[WS UPGRADE] ${url.pathname}${url.search} from ${clientIp}`);
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, url);
  });
});

wss.on('connection', (ws: WebSocket, req: http.IncomingMessage, url: URL) => {
  const clientIp = req.socket.remoteAddress || 'unknown';
  const roomId = sanitizeRoomId(url.searchParams.get('room'));
  const deviceId =
    (url.searchParams.get('deviceId') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) ||
    `dev_${Math.random().toString(36).slice(2, 10)}`;

  console.log(`[WS OPEN] room=${roomId} device=${deviceId} ip=${clientIp}`);
  const room = getOrCreateRoom(roomId, deviceId);

  // Replace stale socket if same deviceId reconnects
  const existing = room.peers.get(deviceId);
  if (existing && existing.ws !== ws) {
    try {
      existing.ws.close(1000, 'replaced');
    } catch {
      // ignore
    }
  }

  const peer: PeerConn = {
    deviceId,
    ws,
    joinedAtMs: Date.now(),
  };
  room.peers.set(deviceId, peer);
  if (!room.peers.has(room.hostId)) {
    room.hostId = deviceId;
  }

  broadcastRoomState(room);

  // Replay cached hello messages from existing peers to the newly joined peer
  for (const other of room.peers.values()) {
    if (other.deviceId !== deviceId && other.lastHello) {
      sendJson(ws, other.lastHello);
    }
  }

  ws.on('message', (raw) => {
    const serverT1Ms = Date.now();
    room.lastActivityMs = serverT1Ms;

    let msg: Envelope;
    try {
      msg = JSON.parse(raw.toString('utf8')) as Envelope;
    } catch {
      return;
    }
    if (!msg || msg.v !== 1 || typeof msg.type !== 'string') {
      return;
    }

    // Handle NTP-style ping/pong directly on the relay for unified LAN clock sync
    if (msg.type === 'ping') {
      const payload = msg.payload as PingPayload;
      const pong: Envelope<'pong', PongPayload> = {
        v: 1,
        type: 'pong',
        roomId: room.roomId,
        senderId: '__server__',
        seq: serverSeq++,
        sentAtMs: Date.now(),
        payload: {
          clientT0Ms: payload?.clientT0Ms ?? 0,
          serverT1Ms,
          serverT2Ms: Date.now(),
        },
      };
      sendJson(ws, pong);
      return;
    }

    // Track hello metadata and optional host hint (only broadcast room_state if metadata changed!)
    if (msg.type === 'hello') {
      const hello = msg.payload as HelloPayload;
      const changed =
        peer.deviceName !== hello.deviceName ||
        peer.platform !== hello.platform;
      peer.deviceName = hello.deviceName;
      peer.platform = hello.platform;
      peer.lastHello = msg as Envelope<'hello', HelloPayload>;
      const prevHost = room.hostId;
      if (hello.roleHint === 'host' && room.peers.size === 1) {
        room.hostId = deviceId;
      }
      if (changed || prevHost !== room.hostId) {
        broadcastRoomState(room);
      }
    }

    // Relay envelope to target or all other peers in the room
    const targetId =
      typeof (msg as Envelope & { targetId?: string }).targetId === 'string'
        ? (msg as Envelope & { targetId?: string }).targetId
        : undefined;

    const encoded = JSON.stringify(msg);
    if (targetId) {
      const target = room.peers.get(targetId);
      if (target && target.ws.readyState === WebSocket.OPEN) {
        target.ws.send(encoded);
      }
      return;
    }

    for (const other of room.peers.values()) {
      if (other.deviceId !== deviceId && other.ws.readyState === WebSocket.OPEN) {
        other.ws.send(encoded);
      }
    }
  });

  ws.on('close', (code) => {
    console.log(`[WS CLOSE] room=${roomId} device=${deviceId} code=${code}`);
    const current = room.peers.get(deviceId);
    if (!current || current.ws !== ws) return;
    room.peers.delete(deviceId);
    room.lastActivityMs = Date.now();

    if (room.peers.size === 0) {
      return;
    }

    // Failover host to earliest remaining peer if host left
    if (room.hostId === deviceId) {
      const nextHost = Array.from(room.peers.values()).sort(
        (a, b) => a.joinedAtMs - b.joinedAtMs
      )[0];
      room.hostId = nextHost.deviceId;
    }

    // Notify remaining peers to unstitch disconnected peer
    const unstitchEnv: Envelope<'unstitch', UnstitchPayload> = {
      v: 1,
      type: 'unstitch',
      roomId: room.roomId,
      senderId: '__server__',
      seq: serverSeq++,
      sentAtMs: Date.now(),
      payload: {
        deviceId,
        reason: 'disconnect',
      },
    };
    const encoded = JSON.stringify(unstitchEnv);
    for (const other of room.peers.values()) {
      if (other.ws.readyState === WebSocket.OPEN) {
        other.ws.send(encoded);
      }
    }

    broadcastRoomState(room);
  });
});

server.listen(PORT, HOST, () => {
  const lans = getLanAddresses();
  console.log(`\n🟢 Pinch OS Server listening on port ${PORT}`);
  console.log(`   Local:   http://localhost:${PORT}`);
  console.log(`   Sim:     http://localhost:${PORT}/sim`);
  for (const l of lans) {
    console.log(`   LAN (${l.name}): http://${l.address}:${PORT}`);
  }
  console.log('');
});
