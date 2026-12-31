# Pinch OS (P-I-N-C-H)

Pinch OS is an **OS-in-an-App** virtual multi-device desktop shell for nearby iOS, iPadOS, and Android devices.

Place 2, 3, or more phones/tablets next to each other—either flush or staggered (Tetris S/Z/L/T-shape)—and press-and-hold their facing screen edges simultaneously (within 400 ms via NTP clock sync) to open a glowing **Overlapping Portal** between them. Only the overlapping seam opens; non-overlapping staggered edges remain solid walls.

## Features

- **Zero-Dependency Shared Engine (`shared/`)**: Single source of truth for protocol (`v: 1`), NTP 4-timestamp clock sync, 4-edge orthogonal geometry, `N >= 3` BFS `PoseGraph` (overlap conflict, loop residual, implicit adjacent portals), physical mm/PPI calibration (iPhone, iPad, Android + 1-step ISO ID-1 credit-card modal), and 60 Hz world-mm physics.
- **Built-in Interactive Modes**:
  - **🫧 100 顆彩色碰撞球 (`balls`)**: 100 elastic colliding colorful spheres that flood across portals and bounce off staggered non-portal walls, with touch drag force ripples.
  - **👾 100 隻漫步小精靈 (`sprites`)**: 100 animated walking sprites with multi-hop BFS portal pathfinding across 2–N devices; press-and-hold on any screen to summon them across portals.
  - **🏓 Pinch Pong (`pong`)**: 60 Hz host-authoritative Pong across stitched screens with solid staggered walls, local paddle prediction, and client-side interpolation.
  - **🃏 跨屏卡片 (`desktop`)**: Cross-screen draggable card + live cursors + seam live-nudge and `physical` / `collapse` bezel mode toggle.
- **Multi-Phone Desktop Simulator (`/sim`)**: Test 2 or 3 staggered phones side-by-side in one desktop browser using the real `shared/` + WebSocket `/ws` stack.
- **Single-Origin Node/TS Relay (`server/`)**: Serves the built Vite PWA and `/ws` relay on `PORT || 8080` with automatic LAN IP detection and scannable QR code join links.

## Quick Start

```bash
npm install
npm test
npm run build
npm start
```

Then open:
- **Lobby (with LAN QR Code)**: `http://localhost:8080`
- **Multi-Device Simulator (2–3 phones)**: `http://localhost:8080/sim`
- **Phones / iPads on same Wi-Fi**: `http://<your-lan-ip>:8080`

## Project Layout

```text
├── shared/       # Zero DOM/Node deps: v1 protocol, NTP sync, stitch geometry, PoseGraph, physics, golden tests
├── server/       # Thin Node/TS HTTP static host + WebSocket /ws relay + NTP ping/pong
└── web/          # Vite + TypeScript PWA shell, calibration modal, Canvas 2D apps, /sim simulator
```
