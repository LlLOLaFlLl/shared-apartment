const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_HTML = path.join(__dirname, 'public', 'index.html');

const COLORS = ['#ef4444', '#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#06b6d4', '#84cc16'];

// Состояние комнат в памяти: roomId -> { layoutId, items: [], users: Map<ws, user> }
const rooms = new Map();

function createId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function getStarterItems() {
  return [
    { id: createId('item'), type: 'sofa', label: 'Диван', x: 250, y: 195, w: 110, h: 48, rotation: 0, color: '#64748b' },
    { id: createId('item'), type: 'table', label: 'Стол', x: 250, y: 275, w: 70, h: 42, rotation: 0, color: '#b45309' },
    { id: createId('item'), type: 'bed', label: 'Кровать', x: 560, y: 185, w: 90, h: 110, rotation: 0, color: '#6366f1' },
    { id: createId('item'), type: 'kitchen', label: 'Кухня', x: 180, y: 445, w: 140, h: 36, rotation: 0, color: '#475569' }
  ];
}

function getOrCreateRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      layoutId: 'studio',
      items: getStarterItems(),
      users: new Map()
    });
  }
  return rooms.get(roomId);
}

function send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcast(room, payload, excludeWs = null) {
  const raw = JSON.stringify(payload);
  for (const client of room.users.keys()) {
    if (client !== excludeWs && client.readyState === WebSocket.OPEN) {
      client.send(raw);
    }
  }
}

function serializeUsers(room) {
  return Array.from(room.users.values()).map(({ id, name, color, selectedId }) => ({
    id, name, color, selectedId
  }));
}

function leaveCurrentRoom(ws) {
  if (!ws.roomId) return;
  const room = rooms.get(ws.roomId);
  if (room && room.users.has(ws)) {
    const user = room.users.get(ws);
    room.users.delete(ws);
    broadcast(room, {
      type: 'user_left',
      userId: user.id,
      userName: user.name,
      users: serializeUsers(room)
    });
  }
  ws.roomId = null;
}

// HTTP-сервер отдаёт index.html для любых путей с параметрами (например /?room=KV-1001)
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === '/' || url.pathname === '/index.html') {
    fs.readFile(PUBLIC_HTML, (err, content) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Ошибка чтения public/index.html');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(content);
    });
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
});

// WebSocket-сервер работает на том же порту, что и HTTP
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'join') {
      leaveCurrentRoom(ws);

      const roomId = String(msg.roomId || 'KV-1001').trim().toUpperCase().slice(0, 20) || 'KV-1001';
      const userName = String(msg.name || 'Гость').trim().slice(0, 24) || 'Гость';
      const room = getOrCreateRoom(roomId);

      const user = {
        id: createId('usr'),
        name: userName,
        color: COLORS[room.users.size % COLORS.length],
        selectedId: null
      };

      ws.roomId = roomId;
      room.users.set(ws, user);

      send(ws, {
        type: 'init',
        roomId,
        self: user,
        layoutId: room.layoutId,
        items: room.items,
        users: serializeUsers(room)
      });

      broadcast(room, {
        type: 'user_joined',
        user,
        users: serializeUsers(room)
      }, ws);
      return;
    }

    const room = ws.roomId ? rooms.get(ws.roomId) : null;
    if (!room) return;
    const user = room.users.get(ws);
    if (!user) return;

    switch (msg.type) {
      case 'add_item': {
        const item = {
          id: createId('item'),
          type: String(msg.item?.type || 'table').slice(0, 20),
          label: String(msg.item?.label || 'Предмет').slice(0, 30),
          x: Number(msg.item?.x) || 400,
          y: Number(msg.item?.y) || 280,
          w: Math.max(20, Math.min(260, Number(msg.item?.w) || 60)),
          h: Math.max(20, Math.min(260, Number(msg.item?.h) || 60)),
          rotation: Number(msg.item?.rotation) || 0,
          color: String(msg.item?.color || '#64748b').slice(0, 20)
        };
        room.items.push(item);
        broadcast(room, { type: 'item_added', item, by: user.name });
        break;
      }

      case 'update_item': {
        const target = room.items.find((i) => i.id === msg.id);
        if (!target) return;
        if (typeof msg.x === 'number') target.x = Math.max(20, Math.min(780, msg.x));
        if (typeof msg.y === 'number') target.y = Math.max(20, Math.min(540, msg.y));
        if (typeof msg.w === 'number') target.w = Math.max(20, Math.min(260, msg.w));
        if (typeof msg.h === 'number') target.h = Math.max(20, Math.min(260, msg.h));
        if (typeof msg.rotation === 'number') target.rotation = msg.rotation % 360;
        if (typeof msg.color === 'string') target.color = msg.color.slice(0, 20);

        broadcast(room, { type: 'item_updated', item: target, by: user.id }, ws);
        break;
      }

      case 'delete_item': {
        const idx = room.items.findIndex((i) => i.id === msg.id);
        if (idx === -1) return;
        const [removed] = room.items.splice(idx, 1);
        for (const u of room.users.values()) {
          if (u.selectedId === removed.id) u.selectedId = null;
        }
        broadcast(room, { type: 'item_deleted', id: removed.id, label: removed.label, by: user.name });
        break;
      }

      case 'clear_items': {
        room.items = [];
        for (const u of room.users.values()) u.selectedId = null;
        broadcast(room, { type: 'items_cleared', by: user.name });
        break;
      }

      case 'change_layout': {
        const allowed = ['studio', 'euro2', 'twoRoom'];
        if (!allowed.includes(msg.layoutId)) return;
        room.layoutId = msg.layoutId;
        broadcast(room, { type: 'layout_changed', layoutId: room.layoutId, by: user.name });
        break;
      }

      case 'select_item': {
        user.selectedId = msg.id || null;
        broadcast(room, { type: 'selection_changed', userId: user.id, selectedId: user.selectedId }, ws);
        break;
      }

      case 'cursor': {
        broadcast(room, {
          type: 'cursor',
          userId: user.id,
          name: user.name,
          color: user.color,
          x: Number(msg.x) || 0,
          y: Number(msg.y) || 0
        }, ws);
        break;
      }
    }
  });

  ws.on('close', () => leaveCurrentRoom(ws));
});

// Проверка «живых» подключений каждые 30 секунд (убирает зависшие курсоры)
const interval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) {
      leaveCurrentRoom(ws);
      return ws.terminate();
    }
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

wss.on('close', () => clearInterval(interval));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\nСервер «Общая квартира» запущен!`);
  console.log(`Локально:   http://localhost:${PORT}`);
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`В Wi-Fi:    http://${net.address}:${PORT}`);
      }
    }
  }
  console.log('');
});