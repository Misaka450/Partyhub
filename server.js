const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const compression = require('compression'); // 引入 HTTP 响应压缩中间件，大幅提升静态资源与页面加载速度

const drawGuessEngine = require('./games/drawGuess');
const undercoverEngine = require('./games/undercover');
const avalonEngine = require('./games/avalon');
const unoEngine = require('./games/uno');
const flashCounterEngine = require('./games/flashCounter');
const bombRouletteEngine = require('./games/bombRoulette');
const bullsAndCowsEngine = require('./games/bullsAndCows');
const math24Engine = require('./games/math24');
const cubeCountEngine = require('./games/cubeCount');
const wordBombEngine = require('./games/wordBomb');
const perfectSliceEngine = require('./games/perfectSlice');
const holdFiveEngine = require('./games/holdFive');
const stroopTrapEngine = require('./games/stroopTrap');
const shadowMatchEngine = require('./games/shadowMatch');
const simonMemoryEngine = require('./games/simonMemory');
const numberGuessEngine = require('./games/numberGuess');
const { attachGameDispatcher } = require('./gameDispatcher'); // 引入游戏事件统一调度分发器（维度一架构解耦）
const { computeDelta, createPlayerView, initFsmMetadata } = require('./fsmEngine'); // FSM 有限状态机与增量分发引擎
const { resetMatchScores, finalizeEndedRoom } = require('./gameLifecycle');
const { buildStroke, detectTextLikeStrokes } = require('./drawTextGuard');

const app = express();

// 启用反向代理信任（信任一级反代 Nginx），确保 express-rate-limit 能准确识别真实玩家 IP
app.set('trust proxy', 1);

// ===== 安全增强中间件 =====
// 1. Helmet：自动配置 HTTP 安全响应头（防点击劫持、防嗅探、启用 HSTS 等）
app.use(helmet({
  contentSecurityPolicy: false, // 禁用默认严格 CSP 以兼容动态内联样式与 WebRTC 媒体流
  crossOriginEmbedderPolicy: false
}));

// 2. express-rate-limit：HTTP 请求防刷限流（15 分钟内最多 600 次请求，防御恶意扫描与 DoS）
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: '请求过于频繁，请稍后再试！'
});
app.use(limiter);

const server = http.createServer(app);
// CORS：默认允许所有来源（聚会场景常通过分享链接/局域网 IP 直接访问）。
// 若部署到固定域名，可用环境变量 CORS_ORIGIN 收紧为逗号分隔的域名白名单。
const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map(s => s.trim()).filter(Boolean)
  : '*';
const io = new Server(server, {
  cors: { origin: allowedOrigins }
});

const PORT = process.env.PORT || 8080;

// ===== 全局异常兜底：任何回调或游戏引擎抛出的未捕获异常只记录日志，不让整个 Node 进程崩溃 =====
process.on('uncaughtException', (err) => {
  console.error('⚠️ [未捕获异常] 已拦截，服务继续运行:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('⚠️ [未捕获的Promise拒绝] 已拦截:', reason);
});

// 安全调用游戏引擎：把引擎可能抛出的异常包住，避免单个异常直接压垮服务器进程
function safeEngineCall(engineFn, ...args) {
  if (typeof engineFn !== 'function') return null;
  try {
    return engineFn(...args);
  } catch (err) {
    console.error('⚠️ [游戏引擎调用异常]', err);
    return null;
  }
}

// 统一提取房间与调用玩家上下文辅助函数，消除 40+ 处的重复校验模板
function getRoomAndPlayer(roomId, playerToken) {
  if (!roomId || !playerToken) return { room: null, player: null };
  const room = rooms.get(roomId);
  if (!room) return { room: null, player: null };
  const player = room.players.find(p => p.token === playerToken);
  return { room, player };
}

// 把任意数值夹到 [0, 1] 区间（画笔坐标等归一化字段专用），非法输入返回 0
function clamp01(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}

function getDrawGuard(room) {
  if (!room.drawGuard || typeof room.drawGuard !== 'object') {
    room.drawGuard = { strokes: [], current: null, warnedAt: 0 };
  }
  if (!Array.isArray(room.drawGuard.strokes)) room.drawGuard.strokes = [];
  return room.drawGuard;
}

/**
 * 公开免费 STUN 服务器列表：不含任何凭据，可安全下发给未鉴权请求
 */
const PUBLIC_STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:1337' }
];

/**
 * 获取 WebRTC 的 ICE/STUN/TURN 服务器配置
 * 默认仅包含 Google / Cloudflare 的公开免费 STUN 服务器；
 * 若在环境变量中配置了 TURN 服务器（例如部署在自己云服务器上的 coturn），则合并加入，
 * 解决移动端4G/5G或对称 NAT 复杂网络环境下两个玩家无法直接建立 P2P 语音连接的问题。
 * 注意：本函数的返回值可能包含 TURN 中继凭据，只能下发给已验证在房的真实玩家。
 */
function getIceServers(userToken = 'guest') {
  // 必须拷贝公共列表：下方 push 会原地修改数组，不能污染 PUBLIC_STUN_SERVERS 常量
  const iceServers = [...PUBLIC_STUN_SERVERS];

  // 支持通过环境变量 TURN_URL 或 TURN_URLS（逗号分隔）配置自建或第三方 TURN 中继服务
  const turnUrls = process.env.TURN_URLS || process.env.TURN_URL;
  if (turnUrls) {
    const urls = turnUrls.split(',').map(u => u.trim()).filter(Boolean);
    const turnSecret = process.env.TURN_SECRET;
    if (turnSecret) {
      // RFC 5766 REST API 动态短效凭据（1 小时有效期，审计 L11）
      const crypto = require('crypto');
      const expiry = Math.floor(Date.now() / 1000) + 3600;
      const username = `${expiry}:${userToken}`;
      const hmac = crypto.createHmac('sha1', turnSecret);
      hmac.update(username);
      const credential = hmac.digest('base64');
      iceServers.push({
        urls,
        username,
        credential
      });
    } else {
      // 静态用户名密码（若未配置 TURN_SECRET 时的降级兜底）
      iceServers.push({
        urls,
        username: process.env.TURN_USERNAME || '',
        credential: process.env.TURN_CREDENTIAL || process.env.TURN_PASSWORD || ''
      });
    }
  }

  return iceServers;
}

// ===== 维度二优化：网络传输压缩与静态资源协商缓存 =====
// 1. 开启 Gzip/Brotli 文本压缩：对 HTML、CSS、JS、JSON 资源进行实时压缩，通常可缩减 70%~80% 传输体积，首屏秒开
app.use(compression({
  threshold: 1024, // 仅对大于 1KB 的资源进行压缩，避免对微小数据浪费 CPU
  level: 6         // 压缩级别 6（兼顾高压缩率与极低 CPU 开销的最佳黄金点）
}));

// 2. 静态资源智能托管：开启 ETag 与强弱缓存结合 (HTML 文件不强缓存，确保版本更新瞬时生效)
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1d',     // 静态非 HTML 资源在客户端缓存 1 天
  etag: true,       // 开启 ETag 协商缓存
  lastModified: true,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
  }
}));

// 提供 ICE/TURN 服务器配置接口，供前端语音模块随时拉取
app.get('/api/ice-servers', (req, res) => {
  const { roomId, token } = req.query;
  // 会话校验：传参则校验房间与玩家存在，未在合法房间内的非法探测拦截（审计 L11）
  if (roomId || token) {
    const room = rooms.get(roomId);
    if (!room || !room.players.some(p => p.token === token)) {
      return res.status(403).json({ error: '未授权访问内部语音中继凭据' });
    }
    // 已验证在房的真实玩家：可下发含 TURN 中继凭据的完整配置
    return res.json({ iceServers: getIceServers(token || 'user') });
  }
  // 匿名请求（审计 P1-2）：只返回无凭据的公开 STUN。
  // 原实现两参都不传即完全跳过校验并返回完整 ICE 配置，
  // 配置了 TURN_SECRET 时任何互联网匿名请求都能拿到 RFC 5766 短效中继凭据白嫖带宽。
  res.json({ iceServers: [...PUBLIC_STUN_SERVERS] });
});

const rooms = new Map();
const MAX_ROOMS = 100; // 全局最大房间数量上限，防止恶意刷房耗尽服务器内存

const GAME_ENGINES = {
  'draw-guess': drawGuessEngine,
  'undercover': undercoverEngine,
  'avalon': avalonEngine,
  'uno': unoEngine,
  'flash-counter': flashCounterEngine,
  'bomb-roulette': bombRouletteEngine,
  'bulls-and-cows': bullsAndCowsEngine,
  'math-24': math24Engine,
  'cube-count': cubeCountEngine,
  'word-bomb': wordBombEngine,
  'perfect-slice': perfectSliceEngine,
  'hold-five': holdFiveEngine,
  'stroop-trap': stroopTrapEngine,
  'shadow-match': shadowMatchEngine,
  'simon-memory': simonMemoryEngine,
  'number-guess': numberGuessEngine
};

function createRoom(roomId) {
  const room = {
    id: roomId,
    gameType: 'draw-guess',
    status: 'LOBBY',
    players: [], // { id, token, name, avatar, score, isHost, isReady, offlineTimer }
    timer: null,
    roundTimeout: null,
    lastActivity: Date.now()
  };
  safeEngineCall(drawGuessEngine.initRoomState, room);
  return room;
}

// 定期回收闲置僵尸房间（超过 2 小时无活跃或空房间）
setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms.entries()) {
    if (room.players.length === 0 || (now - (room.lastActivity || now) > 7200000)) {
      clearInterval(room.timer);
      clearTimeout(room.roundTimeout);
      rooms.delete(id);
    }
  }
}, 600000);

// 玩家被移除后统一通知游戏引擎修正回合指针/重启定时器（审计 R2-02）。
// leave_room / kick_player / disconnect 超时三条移除路径都会调用，
// 防止 UNO、拆弹、词弹、阿瓦隆、你画我猜因索引漂移导致整房永久死锁。
function notifyPlayerRemoved(room, removedIndex) {
  if (!room || !room.players || room.players.length === 0) return;
  if (room.status === 'LOBBY' || room.status === 'GAME_OVER') return;
  const engine = GAME_ENGINES[room.gameType];
  if (engine && typeof engine.onPlayerRemoved === 'function') {
    safeEngineCall(engine.onPlayerRemoved, room, removedIndex, io, broadcastRoom);
  }
}

// 构建房间状态对象（玩家白名单 + 引擎公开态）。
// 全房广播(broadcastRoom)与单播回发(重连/唤醒 ping_sync)共用，保证两者数据结构完全一致（审计 H2）
function buildRoomState(room) {
  room.lastActivity = Date.now();
  // 注意：绝不序列化 avalonSide（阵营）等私密字段——room_state 会广播给全房间，
  // 任何玩家开 DevTools 即可看到，等价于全员作弊（审计 R2-01）
  // votesReceived 是卧底的公开得票数（前端票数徽章消费点），投票结束后属公开信息
  const safePlayers = room.players.map(p => ({
    id: p.id,
    token: p.token,
    name: p.name,
    avatar: p.avatar || '🐱',
    score: p.score || 0,
    isHost: p.isHost,
    isReady: p.isReady,
    alive: p.alive !== undefined ? p.alive : true,
    votesReceived: p.votesReceived || 0
  }));

  const engine = GAME_ENGINES[room.gameType] || drawGuessEngine;
  const publicState = safeEngineCall(engine.getPublicState, room) || {};

  return {
    roomId: room.id,
    gameType: room.gameType,
    status: room.status,
    players: safePlayers,
    phaseStartedAt: room.phaseStartedAt || Date.now(),
    phaseDuration: typeof room.phaseDuration === 'number' ? room.phaseDuration : 0,
    actionSeq: room.actionSeq || 0,
    ...publicState
  };
}

function broadcastRoom(room) {
  finalizeEndedRoom(room);
  const fullState = buildRoomState(room);

  // FSM 状态机增量广播：计算最小 Delta 补丁
  if (room._lastBroadcastState) {
    const delta = computeDelta(room._lastBroadcastState, fullState);
    if (delta) {
      io.to(room.id).emit('game_delta', {
        actionSeq: fullState.actionSeq,
        delta
      });
    }
  }
  room._lastBroadcastState = fullState;

  // 100% 保持原有全量向下兼容广播
  io.to(room.id).emit('room_state', fullState);
}

function resetToLobby(room) {
  clearInterval(room.timer);
  room.timer = null;
  clearTimeout(room.roundTimeout);
  room.roundTimeout = null;
  room.status = 'LOBBY';
  room.players.forEach(p => {
    p.isReady = false;
    p.alive = true;
  });
  resetMatchScores(room);
  const engine = GAME_ENGINES[room.gameType] || drawGuessEngine;
  safeEngineCall(engine.initRoomState, room);
  broadcastRoom(room);
  io.to(room.id).emit('system_message', '🏠 已返回等待大厅！');
}

io.on('connection', (socket) => {
  let currentRoomId = null;
  let currentPlayerToken = null;

  socket.on('join_room', (payload) => {
    // 健壮性守卫（QA-M3）：payload 为 null/缺失时先兜底再解构，避免直接抛异常导致登录端永远等待
    // 注意必须用 let：下方会对这些入参做 trim/slice/兜底重赋值
    let { roomId, playerName, avatar, playerToken, reconnectSecret } = payload || {};
    // 输入校验：限制类型与长度，防止超长字符串滥用内存/带宽（昵称最长12字、房间号最长32字符）
    // 校验失败时回发 join_error，让登录界面能给出提示而不是毫无反应（审计 R2-17）
    if (typeof roomId !== 'string' || typeof playerName !== 'string') {
      socket.emit('join_error', { reason: '房间号或昵称格式不正确' });
      return;
    }
    roomId = roomId.trim().slice(0, 32);
    playerName = playerName.trim().slice(0, 12);
    if (!roomId || !playerName) {
      socket.emit('join_error', { reason: '房间号和昵称不能为空' });
      return;
    }
    if (typeof avatar !== 'string' || !avatar) avatar = '🐱';
    avatar = avatar.slice(0, 8);
    // token 必须是 64 字符以内的字符串，否则视为无效并重新生成
    if (typeof playerToken !== 'string' || !playerToken || playerToken.length > 64) {
      playerToken = `token_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    }
    if (typeof reconnectSecret !== 'string' || reconnectSecret.length > 64) {
      reconnectSecret = '';
    }

    // 跨房间切换保护（审计 P2-4）：若该连接此前已在其他房间，先平稳退出旧房间
    if (currentRoomId && currentRoomId !== roomId) {
      const oldRoom = rooms.get(currentRoomId);
      if (oldRoom) {
        socket.leave(currentRoomId);
        const idx = oldRoom.players.findIndex(p => p.token === currentPlayerToken || p.id === socket.id);
        if (idx !== -1) {
          const removed = oldRoom.players.splice(idx, 1)[0];
          if (removed && removed.offlineTimer) {
            clearTimeout(removed.offlineTimer);
            removed.offlineTimer = null;
          }
          notifyPlayerRemoved(oldRoom, idx);
          io.to(oldRoom.id).emit('system_message', '🚪 【' + removed.name + '】离开了房间');
          if (removed.isHost && oldRoom.players.length > 0) {
            const nextHost = oldRoom.players.find(p => !p.offlineTimer) || oldRoom.players[0];
            nextHost.isHost = true;
            io.to(oldRoom.id).emit('system_message', '👑 【' + nextHost.name + '】成为了新房主');
          }
          if (oldRoom.players.length === 0) {
            clearInterval(oldRoom.timer);
            oldRoom.timer = null;
            clearTimeout(oldRoom.roundTimeout);
            oldRoom.roundTimeout = null;
            rooms.delete(oldRoom.id);
          } else {
            broadcastRoom(oldRoom);
          }
        }
      }
    }

    currentRoomId = roomId;
    currentPlayerToken = playerToken || socket.id;

    socket.join(roomId);

    let room = rooms.get(roomId);
    if (!room) {
      if (rooms.size >= MAX_ROOMS) {
        socket.emit('join_error', { reason: `当前服务器房间数已达上限（最多 ${MAX_ROOMS} 间），请稍后再试！` });
        socket.leave(roomId);
        currentRoomId = null;
        return;
      }
      room = createRoom(roomId);
      rooms.set(roomId, room);
    }

    let isReconnecting = false;

    // 智能玩家席位认领与去重机制 (Smart Reconnect & Deduplication)
    // 1. 优先按客户端持久化 Token 匹配（用于断线重连认领自己的席位）
    let player = room.players.find(p => p.token === currentPlayerToken);
    // 安全与会话接管防护（审计 P1-1 增强）：
    // 若该 token 对应的席位目前由另一个 socket 连接记录：
    // - 若席位持有 reconnectSecret 且客户端提供了完全一致的密钥，说明是合法用户快速刷新/重连，
    //   允许平滑接管席位，并主动断开旧连接防止幽灵干扰；
    // - 若未提供密钥或密钥不匹配，且旧 socket 依然在线活跃，阻断接管，防止会话劫持。
    if (player && player.id !== socket.id) {
      const occupiedSocket = io.sockets.sockets.get(player.id);
      const isOccupiedAlive = occupiedSocket && occupiedSocket.connected && !player.offlineTimer;

      if (player.reconnectSecret && reconnectSecret && player.reconnectSecret === reconnectSecret) {
        if (occupiedSocket) {
          try { occupiedSocket.disconnect(true); } catch (e) {}
        }
      } else if (isOccupiedAlive) {
        player = null;
      }
    }

    // 会话安全防护（审计 H1 / P1-1）：
    // 若按 Token 匹配到了席位：席位一旦绑定了重连密钥，必须「提供且完全匹配」才允许接管。
    // 原实现仅在"提供了错误密钥"时拒绝（reconnectSecret && ... 短路），不传密钥即可绕过，
    // 等于凭公开广播的 token + 昵称就能在 90 秒宽限期内冒领席位，
    // 并通过下方私密补发窃取卧底词/阿瓦隆角色/UNO 手牌。
    if (player) {
      if (player.reconnectSecret) {
        if (!reconnectSecret || player.reconnectSecret !== reconnectSecret) {
          player = null;
        }
      } else if (player.name !== playerName) {
        player = null;
      }
    }

    // 2. 若 Token 未匹配（例如隐私模式、清除缓存或换了浏览器），检查房间内是否有同名玩家
    if (!player) {
      const sameNamePlayer = room.players.find(p => p.name === playerName);
      if (sameNamePlayer) {
        const oldSocket = io.sockets.sockets.get(sameNamePlayer.id);
        const isOldSocketDead = !oldSocket || !oldSocket.connected;

        if (sameNamePlayer.offlineTimer || isOldSocketDead) {
          // 原同名玩家已断开/处于保留期：席位绑定过重连密钥时同样必须密钥匹配才允许继承（审计 P1-1），
          // 否则凭公开昵称即可冒领席位与房主身份并接收私密信息补发。
          // 密钥不匹配（如换了浏览器/清了存储）的玩家按新席位加入，对局中仅作观战。
          const secretOk = sameNamePlayer.reconnectSecret
            ? (reconnectSecret && sameNamePlayer.reconnectSecret === reconnectSecret)
            : true;
          if (secretOk) {
            player = sameNamePlayer;
            player.token = currentPlayerToken;
          }
        }
      }
    }

    if (player) {
      isReconnecting = true;
      if (player.offlineTimer) {
        clearTimeout(player.offlineTimer);
        player.offlineTimer = null;
      }
      player.id = socket.id;
      player.name = playerName;
      player.avatar = avatar || player.avatar;
      if (reconnectSecret) {
        player.reconnectSecret = reconnectSecret;
      }
    } else {
      // 人数上限保护：防止恶意客户端无限创建连接挤爆房间
      if (room.players.length >= 20) {
        // 房满时回发 join_error 让登录界面弹出提示（system_message 渲染在不可见的游戏屏，登录页看不到，审计 R2-17）
        socket.emit('join_error', { reason: '房间人数已满（最多 20 人），无法加入！' });
        socket.leave(roomId);
        currentRoomId = null;
        return;
      }

      // 阿瓦隆为固定 5~10 人的身份局：对局进行中（非大厅/非结算）满 10 人时禁止中途加入，
      // 防止新玩家把房间人数推到配置表(QUEST_CONFIGS)之外，触发引擎"人数不足/超限"提前整局结算（审计-可玩性）
      if (room.gameType === 'avalon' && room.status !== 'LOBBY' && room.status !== 'GAME_OVER' && room.players.length >= 10) {
        socket.emit('join_error', { reason: '阿瓦隆对局正在火热进行中（房间最多 10 人），请等待本局结算后再加入观战！' });
        socket.leave(roomId);
        currentRoomId = null;
        return;
      }

      // 安全防护：token 已被房内其他席位占用时，为本连接换发全新 token，
      // 杜绝"同 token 重复席位"被用于冒充他人投票/出牌（会话劫持）
      if (room.players.some(p => p.token === currentPlayerToken)) {
        currentPlayerToken = `token_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
      }

      // 检查是否有重名且真正活跃在线的玩家，若有则自动加上后缀 (如 bao (2)) 避免同名混淆
      let finalName = playerName;
      const existingNames = new Set(room.players.map(p => p.name));
      if (existingNames.has(finalName)) {
        let suffix = 2;
        while (existingNames.has(`${finalName} (${suffix})`)) {
          suffix++;
        }
        finalName = `${finalName} (${suffix})`;
      }

      const isFirst = room.players.length === 0;
      player = {
        id: socket.id,
        token: currentPlayerToken,
        reconnectSecret: reconnectSecret || `sec_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
        name: finalName,
        avatar: avatar || '🐱',
        score: 0,
        isHost: isFirst,
        isReady: false,
        alive: true,
        offlineTimer: null
      };

      // UNO 进行中入房的新玩家补发空手牌，防止引擎访问 undefined 手牌崩溃（审计 R2-07）
      if (room.gameType === 'uno' && room.status === 'UNO_PLAYING') {
        player.hand = [];
        player.hasCalledUno = false;
      }
      // 词汇炸弹进行中入房的新玩家补发生命值，否则会被引擎当作"已死亡"永远轮不到（审计 R2-12）
      if (room.gameType === 'word-bomb' && room.status === 'BOMB_TICKING') {
        if (!room.playerLives) room.playerLives = {};
        if (!(player.token in room.playerLives)) {
          const lives = Math.min(5, Math.max(1, Number.isFinite(room.wbLives) && room.wbLives > 0 ? Math.round(room.wbLives) : 2));
          room.playerLives[player.token] = lives;
        }
      }

      room.players.push(player);
    }

    // 确保房间内必须有且仅有一个在线房主（若原房主离线处于保留期，且有在线玩家入场，自动将房主交由首个活跃在线玩家）
    const onlinePlayers = room.players.filter(p => !p.offlineTimer);
    const hasOnlineHost = onlinePlayers.some(p => p.isHost);
    if (!hasOnlineHost && onlinePlayers.length > 0) {
      room.players.forEach(p => p.isHost = false);
      onlinePlayers[0].isHost = true;
    }

    socket.emit('joined_successfully', {
      roomId: room.id,
      gameType: room.gameType,
      playerId: socket.id,
      playerToken: player.token,
      reconnectSecret: player.reconnectSecret,
      isHost: player.isHost,
      iceServers: getIceServers(player.token)
    });

    if (room.gameType === 'draw-guess' && room.drawHistory && room.drawHistory.length > 0) {
      socket.emit('sync_draw_history', room.drawHistory);
    }

    // UI 审计 P1 修复：你画我猜选题阶段断线重连/刷新后，画师会因错过只发一次的
    // select_word_options 而卡在"题目准备中"直到超时自动选词。
    // 此处对"重连后恰好是当前画师"的玩家补发选词弹窗（player.id 已更新为本连接）
    if (room.gameType === 'draw-guess' && room.status === 'SELECTING' && room.wordOptions?.length > 0) {
      const currentDrawer = room.players[room.currentDrawerIndex];
      if (currentDrawer && currentDrawer.token === player.token) {
        socket.emit('select_word_options', { options: room.wordOptions });
      }
    }

    // 几A几B：断线重连时私发本人历史猜测记录（用于前端状态自愈），
    // 历史只发给本人，不再通过公共 room_state 泄露给其他玩家
    if (room.gameType === 'bulls-and-cows' && room.playerGuesses?.[player.token]?.length > 0) {
      const history = room.playerGuesses[player.token];
      const last = history[history.length - 1];
      socket.emit('bc_guess_result', { guess: last.guess, a: last.a, b: last.b, history });
    }

    // ===== 断线重连私密状态补发（审计 R2-33）=====
    // 谁是卧底：重连后私发本人身份与词语（开局只发一次，不补发会导致玩家看不到自己的词）
    if (room.gameType === 'undercover' && room.status !== 'LOBBY' && room.status !== 'GAME_OVER' && player.role) {
      socket.emit('uc_secret_role', { role: player.role, word: player.word || '' });
    }
    // 阿瓦隆：重连后私发本人角色（视野信息由引擎重建，梅林/刺客等关键身份不丢失）
    if (room.gameType === 'avalon' && room.status !== 'LOBBY' && room.status !== 'GAME_OVER' && player.avalonRole
        && typeof avalonEngine.getSecretRoleFor === 'function') {
      socket.emit('avalon_secret_role', avalonEngine.getSecretRoleFor(room, player));
    }
    // UNO：重连后私发本人手牌
    if (room.gameType === 'uno' && room.status === 'UNO_PLAYING' && player.hand) {
      socket.emit('uno_hand', {
        hand: player.hand,
        canCallUno: player.hand.length === 2
      });
    }

    broadcastRoom(room);
    if (!isReconnecting) {
      io.to(room.id).emit('system_message', `👋 【${player.name}】进入了房间`);
    }
  });

  
  // 跨应用唤醒即时同步 (Mobile Foreground Wake-up Sync)
  socket.on('ping_sync', () => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;
    // 500ms 频控：避免恶意客户端把这里当广播放大器刷流量（审计 R2-21）
    const nowSync = Date.now();
    if (socket.lastPingSyncAt && nowSync - socket.lastPingSyncAt < 500) return;
    socket.lastPingSyncAt = nowSync;
    // 改为单播回发当前客户端，绝不广播全房，并通过 FSM playerView 进行私密脱敏：
    // N 个客户端各自心跳若各触发一次全房广播，会放大成 N² 个状态包（审计 H2）
    socket.emit('room_state', createPlayerView(buildRoomState(room), currentPlayerToken));
    // 你画我猜谜底仅私发给当前画师；重连/唤醒时补发，避免画师刷新后看不到题目
    if (room.gameType === 'draw-guess' && room.status === 'DRAWING') {
      const drawer = room.players[room.currentDrawerIndex];
      if (drawer && drawer.token === currentPlayerToken) {
        socket.emit('draw_word', { word: room.currentWord, category: room.currentCategory });
      }
    }
  });

// 房主切换游戏类型
  socket.on('switch_game', (payload) => {
    // 健壮性守卫（QA-M3）：null 报文兜底，gameType 为 undefined 会在下方引擎表查找时安全拦截
    const { gameType } = payload || {};
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const player = room.players.find(p => p.token === currentPlayerToken);
    if (!player || !player.isHost) return;
    if (!GAME_ENGINES[gameType]) return;

    clearInterval(room.timer);
    room.timer = null;
    clearTimeout(room.roundTimeout);
    room.roundTimeout = null;

    room.gameType = gameType;
    const engine = GAME_ENGINES[gameType];
    safeEngineCall(engine.initRoomState, room);
    room.status = 'LOBBY';
    room.players.forEach(p => {
      p.isReady = false;
      p.alive = true;
    });

    const gameNames = {
      'draw-guess': '🎨 你画我猜',
      'undercover': '🕵️ 谁是卧底',
      'avalon': '👑 阿瓦隆',
      'uno': '🃏 UNO 优诺牌',
      'flash-counter': '🐑 瞬间数羊',
      'bomb-roulette': '💣 拆弹轮盘赌',
      'bulls-and-cows': '🔢 密码破解大师',
      'math-24': '🧮 决战 24 点',
      'cube-count': '🧊 瞬间几何数方块',
      'word-bomb': '💣 成语/词汇炸弹',
      'perfect-slice': '🍕 切披萨 50:50',
      'hold-five': '⏱️ 盲压挑战 (随机时间)',
      'stroop-trap': '🎯 颜色与文字陷阱',
      'shadow-match': '🔦 影子猜物',
      'simon-memory': '🎶 西蒙节拍记忆',
      'number-guess': '🔢 盲猜数量最接近'
    };

    io.to(room.id).emit('system_message', `🎮 房主将游戏切换为【${gameNames[gameType] || gameType}】！`);
    broadcastRoom(room);
  });

  // 允许房主修改的房间配置白名单（只允许游戏参数，防止注入游戏类型/状态/玩家等危险属性）
  const ALLOWED_SETTINGS = {
    maxRounds: 'number', roundTime: 'number', enableHints: 'boolean',
    spyCount: 'number', hasBlank: 'boolean', speakTime: 'number',
    usePercivalMorgana: 'boolean', useMordred: 'boolean', useOberon: 'boolean',
    speechMode: 'string', speechDuration: 'number',
    unoHandSize: 'number', unoStackRules: 'boolean',
    flashSpeed: 'string', bombWires: 'number', bombTime: 'number',
    bcRounds: 'number', bcTime: 'number', m24Time: 'number',
    cubeDiff: 'string', wbLives: 'number', wbTime: 'number',
    stroopDiff: 'string',
    sliceTolerance: 'number', fixedTargetSeconds: 'number'
  };

  // 数值型设置的范围钳制表：超出范围自动收敛到边界，
  // 防止恶意/误设极端值（如 spyCount=-5 秒结局、fixedTargetSeconds=10000 卡死轮次）（审计 R2-32）
  const SETTING_RANGES = {
    maxRounds: [1, 20], roundTime: [10, 300], spyCount: [1, 4], speakTime: [10, 120],
    speechDuration: [10, 180], unoHandSize: [1, 20], bombWires: [2, 12], bombTime: [5, 60],
    bcRounds: [1, 10], bcTime: [30, 600], m24Time: [15, 300],
    wbLives: [1, 5], wbTime: [4, 30], sliceTolerance: [0.5, 10], fixedTargetSeconds: [1, 30]
  };

  // 房主更新房间配置参数（白名单过滤 + 类型校验）
  socket.on('update_room_settings', (settings) => {
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const player = room.players.find(p => p.token === currentPlayerToken);
    if (!player || !player.isHost || (room.status !== 'LOBBY' && room.status !== 'GAME_OVER')) return;
    if (!settings || typeof settings !== 'object') return;

    // 只合并白名单字段，并对数值/类型做校验，防止客户端任意覆写 room 属性
    for (const [key, expectedType] of Object.entries(ALLOWED_SETTINGS)) {
      if (settings[key] === undefined) continue;
      // 盲压挑战的“随机 3~10 秒”以 null 下发，不能走 Number(null)=0 的数值通道
      if (key === 'fixedTargetSeconds' && (settings[key] === null || settings[key] === 'random')) {
        room.fixedTargetSeconds = null;
        continue;
      }
      if (expectedType === 'number') {
        const num = Number(settings[key]);
        if (!Number.isFinite(num)) continue;
        // 按范围表钳制，杜绝 0/负数/超大值绕过引擎防御
        const range = SETTING_RANGES[key];
        room[key] = range ? Math.min(range[1], Math.max(range[0], num)) : num;
      } else if (expectedType === 'boolean') {
        room[key] = !!settings[key];
      } else if (expectedType === 'string' && typeof settings[key] === 'string') {
        room[key] = settings[key].slice(0, 50);
      }
    }
    // 大厅内改设置后立即重算引擎派生值（如几A几B的 maxTime），否则要等下次重新初始化才生效
    if (room.status === 'LOBBY') {
      const engine = GAME_ENGINES[room.gameType];
      if (engine) safeEngineCall(engine.initRoomState, room);
    }
    broadcastRoom(room);
  });

  // 玩家切换准备状态
  socket.on('toggle_ready', () => {
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const player = room.players.find(p => p.token === currentPlayerToken);
    if (!player || player.isHost) return;

    player.isReady = !player.isReady;
    broadcastRoom(room);
  });

  // 房主启动游戏 (支持从 LOBBY 启动，及从 GAME_OVER 结算弹窗一键开启「再来一局」)
  socket.on('start_game', () => {
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const player = room.players.find(p => p.token === currentPlayerToken);
    if (!player || !player.isHost || (room.status !== 'LOBBY' && room.status !== 'GAME_OVER')) return;

    // 每局从 0 开始：无论从大厅开局还是结算页再来一局，都清空上一局得分
    resetMatchScores(room);

    // 若从上一局结算状态 (GAME_OVER) 触发再来一局，彻底重置旧状态与各引擎上下文
    if (room.status === 'GAME_OVER') {
      clearInterval(room.timer);
      room.timer = null;
      clearTimeout(room.roundTimeout);
      room.roundTimeout = null;
      room.status = 'LOBBY';
      room.players.forEach(p => {
        p.isReady = false;
        p.alive = true;
      });
      const engine = GAME_ENGINES[room.gameType] || drawGuessEngine;
      safeEngineCall(engine.initRoomState, room);
      io.to(room.id).emit('system_message', '🔄 房主开启了新的一局！');
    }

    if (room.gameType === 'draw-guess') {
      room.currentDrawerIndex = 0;
      room.round = 1;
      safeEngineCall(drawGuessEngine.startTurn, room, io, broadcastRoom);
    } else if (GAME_ENGINES[room.gameType]) {
      safeEngineCall(GAME_ENGINES[room.gameType].startGame, room, io, broadcastRoom);
    }

    if (room.status === 'LOBBY') {
      broadcastRoom(room);
    }
  });

  // 返回大厅
  socket.on('back_to_lobby', () => {
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const player = room.players.find(p => p.token === currentPlayerToken);
    if (!player) return;

    // 房主或者游戏已结束(GAME_OVER)时，任何玩家均可触发全员返回大厅
    if (player.isHost || room.status === 'GAME_OVER' || room.status === 'LOBBY') {
      resetToLobby(room);
    }
  });

  // 聊天与猜词
  socket.on('send_chat', (payload) => {
    // 健壮性守卫（QA-M3）：null 报文兜底；text 必须是字符串，防止数字等类型调 .trim() 抛异常
    const { text } = payload || {};
    const room = rooms.get(currentRoomId);
    if (!room || typeof text !== 'string' || !text.trim()) return;
    const player = room.players.find(p => p.token === currentPlayerToken);
    if (!player) return;

    const trimmed = text.trim();
    // 服务端消息长度与发送频率限制，防刷屏与带宽滥用
    if (trimmed.length > 200) return;
    const nowChatAt = Date.now();
    if (player.lastChatAt && nowChatAt - player.lastChatAt < 500) return;
    player.lastChatAt = nowChatAt;

    if (room.gameType === 'draw-guess' && room.status === 'DRAWING') {
      if (player.isDrawing) {
        if (room.currentWord && trimmed.toLowerCase().includes(room.currentWord.toLowerCase())) {
          socket.emit('system_message', '⚠️ 你是当前画师，不能在公屏聊天中透露或包含谜底！');
          return;
        }
      }
      const guessed = safeEngineCall(drawGuessEngine.handleGuess, room, player, trimmed, io, broadcastRoom);
      if (guessed) return;
      // UI 审计 P3 修复：猜错时向本人私发反馈事件（客户端抖动输入框提示），
      // 原实现猜错与普通聊天毫无区别，猜词者毫无"没猜中"的感知
      if (!player.isDrawing) {
        socket.emit('guess_rejected', { text: trimmed });
      }
    } else if (room.gameType === 'word-bomb' && room.status === 'BOMB_TICKING') {
      safeEngineCall(wordBombEngine.submitWord, room, player.token, trimmed, io, broadcastRoom);
      return;
    } else if (room.gameType === 'undercover' && (room.status === 'UC_SPEAKING' || room.status === 'UC_VOTING')) {
      // 卧底讨论只发给本局参战玩家，防止出局者/旁观者通过公屏获取暗词信息
      const audience = room.players.filter(p => p.role && p.alive !== false);
      if (!audience.some(p => p.token === player.token)) audience.push(player);
      audience.forEach(p => io.to(p.id).emit('chat_message', {
        type: 'undercover',
        avatar: player.avatar,
        sender: player.name,
        text: trimmed
      }));
      return;
    }

    io.to(room.id).emit('chat_message', {
      type: 'normal',
      avatar: player.avatar,
      sender: player.name,
      text: trimmed
    });
  });

  // 快捷表情与互动
  socket.on('send_reaction', (payload) => {
    // 健壮性守卫（QA-M3）：null 报文兜底，emoji 类型/长度由下方既有校验拦截
    const { emoji } = payload || {};
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const player = room.players.find(p => p.token === currentPlayerToken);
    if (!player) return;

    // 表情校验：限字符串且长度不超过 8，防止任意大 payload 借广播通道刷屏/放大带宽
    if (typeof emoji !== 'string' || !emoji || emoji.length > 8) return;

    io.to(room.id).emit('floating_reaction', {
      emoji,
      sender: player.name
    });
  });

  // 移交房主 / 踢人
  socket.on('transfer_host', (payload) => {
    // 健壮性守卫（QA-M3）：null 报文兜底，targetToken 缺失时查找不到目标即安全返回
    const { targetToken } = payload || {};
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const player = room.players.find(p => p.token === currentPlayerToken);
    if (!player || !player.isHost) return;

    const target = room.players.find(p => p.token === targetToken);
    if (target && target.token !== player.token) {
      player.isHost = false;
      target.isHost = true;
      io.to(room.id).emit('system_message', `👑 房主权限已移交给【${target.name}】`);
      broadcastRoom(room);
    }
  });

  socket.on('kick_player', (payload) => {
    // 健壮性守卫（QA-M3）：null 报文兜底，targetToken 缺失时 findIndex 返回 -1 安全跳过
    const { targetToken } = payload || {};
    const room = rooms.get(currentRoomId);
    if (!room) return;
    const player = room.players.find(p => p.token === currentPlayerToken);
    if (!player || !player.isHost) return;

    const targetIndex = room.players.findIndex(p => p.token === targetToken);
    if (targetIndex >= 0 && room.players[targetIndex].token !== player.token) {
      const target = room.players[targetIndex];
      if (target.offlineTimer) {
        clearTimeout(target.offlineTimer);
        target.offlineTimer = null;
      }
      io.to(target.id).emit('kicked');
      io.to(room.id).emit('voice_peer_leave', { playerToken: target.token });
      // 先通知引擎修正回合指针（被踢者可能是当前回合玩家，审计 R2-02），再移出席位
      room.players.splice(targetIndex, 1);
      notifyPlayerRemoved(room, targetIndex);
      // 被踢者的 socket 也移出房间频道，防止其继续接收游戏广播/幽灵提交（审计 R2-40）
      const kickedSocket = io.sockets.sockets.get(target.id);
      if (kickedSocket) {
        kickedSocket.leave(room.id);
        // 延迟 300ms 强制断开底层连接（审计 P2-1）：先让 'kicked' 事件送达客户端触发本地登出，
        // 再断开以彻底废弃该连接（其闭包内的 currentRoomId/currentPlayerToken 随之失效），
        // 杜绝被踢者继续向房间广播幽灵 voice_status / 索取 ping_sync 全量状态。
        // 玩家此时已从 room.players 移除，其 disconnect 处理器查无此人，不会建立 90 秒保留计时器。
        setTimeout(() => {
          try { kickedSocket.disconnect(true); } catch (e) { /* 连接可能已自行断开，忽略 */ }
        }, 300);
      }
      io.to(room.id).emit('system_message', `🚫 【${target.name}】被房主请出了房间`);
      broadcastRoom(room);
    }
  });

  // =====================【你画我猜】=====================
  socket.on('draw_stroke', (data) => {
    const room = rooms.get(currentRoomId);
    if (!room || room.gameType !== 'draw-guess' || room.status !== 'DRAWING') return;
    const currentDrawer = room.players[room.currentDrawerIndex];
    if (!currentDrawer || currentDrawer.token !== currentPlayerToken) return;

    // 结构校验：只接受规定类型、数值范围与长度的笔画数据，
    // 防止恶意画师发送超大/畸形 payload 撑爆 drawHistory 内存或破坏其他端渲染
    if (!data || typeof data !== 'object') return;
    let clean = null;
    if (data.type === 'start') {
      if (!Number.isFinite(data.x) || !Number.isFinite(data.y)
          || typeof data.color !== 'string' || !Number.isFinite(data.size)) return;
      clean = {
        type: 'start',
        x: clamp01(data.x), y: clamp01(data.y),
        color: data.color.slice(0, 32),
        size: Math.min(100, Math.max(1, Number(data.size)))
      };
    } else if (data.type === 'line') {
      if (![data.x1, data.y1, data.x2, data.y2].every(Number.isFinite)
          || typeof data.color !== 'string' || !Number.isFinite(data.size)) return;
      clean = {
        type: 'line',
        x1: clamp01(data.x1), y1: clamp01(data.y1),
        x2: clamp01(data.x2), y2: clamp01(data.y2),
        color: data.color.slice(0, 32),
        size: Math.min(100, Math.max(1, Number(data.size)))
      };
    } else if (data.type === 'end') {
      clean = { type: 'end' };
    } else {
      return;
    }

    const guard = getDrawGuard(room);
    if (clean.type === 'start') {
      // 橡皮擦（白色）不计入文字笔迹统计，避免擦除动作误触发
      guard.skipStroke = String(clean.color).toLowerCase() === '#ffffff';
      guard.current = guard.skipStroke ? null : { points: [{ x: clean.x, y: clean.y }], at: Date.now() };
    } else if (clean.type === 'line') {
      if (!guard.skipStroke) {
        if (!guard.current) guard.current = { points: [{ x: clean.x1, y: clean.y1 }], at: Date.now() };
        guard.current.points.push({ x: clean.x2, y: clean.y2 });
      }
    } else if (clean.type === 'end') {
      if (guard.skipStroke) {
        guard.skipStroke = false;
        guard.current = null;
      } else if (guard.current) {
        const stroke = buildStroke(guard.current.points, Date.now());
        guard.current = null;
        if (stroke) {
          guard.strokes.push(stroke);
          if (guard.strokes.length > 24) guard.strokes.splice(0, guard.strokes.length - 24);
          const verdict = detectTextLikeStrokes(guard.strokes);
          if (verdict.level === 'warning' && Date.now() - guard.warnedAt > 5000) {
            guard.warnedAt = Date.now();
            socket.emit('draw_text_warning', { message: '检测到疑似文字笔迹，请改用图形表达；继续书写将清空画板。' });
          } else if (verdict.level === 'block') {
            // 文字笔迹拦截：清空画布并撤销本轮已画的文字笔画
            room.drawHistory = [];
            guard.strokes = [];
            guard.current = null;
            guard.warnedAt = Date.now();
            io.to(room.id).emit('clear_canvas');
            socket.emit('draw_text_blocked', { message: '检测到文字书写，画板已清空。请用图形表达答案。' });
            return;
          }
        }
      }
    }

    if (!room.drawHistory) room.drawHistory = [];
    room.drawHistory.push(clean);
    // 限定画布历史条数，防止恶意画师无限绘制撑爆服务端内存
    if (room.drawHistory.length > 3000) {
      room.drawHistory.splice(0, room.drawHistory.length - 3000);
    }
    socket.to(room.id).emit('draw_stroke', clean);
  });

  socket.on('clear_canvas', () => {
    const room = rooms.get(currentRoomId);
    if (!room || room.gameType !== 'draw-guess' || room.status !== 'DRAWING') return;
    const currentDrawer = room.players[room.currentDrawerIndex];
    if (!currentDrawer || currentDrawer.token !== currentPlayerToken) return;

    room.drawHistory = [];
    room.drawGuard = { strokes: [], current: null, warnedAt: 0 };
    io.to(room.id).emit('clear_canvas');
  });

  socket.on('undo_canvas', () => {
    const room = rooms.get(currentRoomId);
    if (!room || room.gameType !== 'draw-guess' || room.status !== 'DRAWING') return;
    const currentDrawer = room.players[room.currentDrawerIndex];
    if (!currentDrawer || currentDrawer.token !== currentPlayerToken) return;

    if (room.drawHistory && room.drawHistory.length > 0) {
      for (let i = room.drawHistory.length - 1; i >= 0; i--) {
        if (room.drawHistory[i].type === 'start') {
          room.drawHistory.splice(i);
          break;
        }
      }
      room.drawGuard = { strokes: [], current: null, warnedAt: 0 };
      io.to(room.id).emit('redraw_canvas', room.drawHistory);
    }
  });

  // ===== 维度一优化：游戏动作插件式统一调度与分发 (Game Action Dispatcher) =====
  // 统一挂载全部 19 款小游戏的事件监听与通用 game_action 通道，消除平铺冗余，实现逻辑解耦
  attachGameDispatcher(socket, {
    getRoomContext: () => {
      const { room, player } = getRoomAndPlayer(currentRoomId, currentPlayerToken);
      return { room, player, roomId: currentRoomId, playerToken: currentPlayerToken };
    },
    engines: GAME_ENGINES,
    io,
    broadcastRoom,
    safeEngineCall
  });

  // =====================【实时语音 WebRTC 信令中继】=====================
  socket.on('voice_signal', (payload) => {
    // 健壮性守卫（QA-M3）：null 报文兜底，字段合法性由下方既有频控/类型校验拦截
    const { toToken, signal } = payload || {};
    if (!currentRoomId || !currentPlayerToken || typeof toToken !== 'string' || !signal) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    // 安全防御（审计 M7）：频控与体积上限，防止信令通道被作为广播放大/洪泛攻击
    const nowSignalAt = Date.now();
    if (!socket.voiceSignalWindow || nowSignalAt - socket.voiceSignalWindow > 1000) {
      socket.voiceSignalWindow = nowSignalAt;
      socket.voiceSignalCount = 0;
    }
    socket.voiceSignalCount = (socket.voiceSignalCount || 0) + 1;
    if (socket.voiceSignalCount > 50) return;

    if (typeof signal !== 'object') return;
    try {
      const signalSize = JSON.stringify(signal).length;
      if (signalSize > 4096) return;
    } catch (e) {
      return;
    }

    const targetPlayer = room.players.find(p => p.token === toToken);
    if (!targetPlayer) return;
    const targetSocket = io.sockets.sockets.get(targetPlayer.id);
    if (targetSocket && targetSocket.connected) {
      targetSocket.emit('voice_signal', {
        fromToken: currentPlayerToken,
        signal
      });
    }
  });

  socket.on('voice_status', (payload) => {
    // 健壮性守卫（QA-M3）：null 报文兜底，缺字段时按 false 广播不影响其他端
    const { isMuted, isSpeaking } = payload || {};
    if (!currentRoomId || !currentPlayerToken) return;
    socket.to(currentRoomId).emit('voice_status_update', {
      playerToken: currentPlayerToken,
      isMuted: !!isMuted,
      isSpeaking: !!isSpeaking
    });
  });

  socket.on('voice_join_mesh', () => {
    if (!currentRoomId || !currentPlayerToken) return;
    socket.to(currentRoomId).emit('voice_peer_joined', {
      playerToken: currentPlayerToken
    });
  });

  // 玩家主动退出房间
  socket.on('leave_room', () => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    socket.to(currentRoomId).emit('voice_peer_leave', { playerToken: currentPlayerToken });
    socket.leave(currentRoomId);

    const idx = room.players.findIndex(p => p.token === currentPlayerToken);
    if (idx !== -1) {
      const removed = room.players.splice(idx, 1)[0];
      // 通知引擎修正回合指针（离场者可能是当前回合玩家，审计 R2-02）
      notifyPlayerRemoved(room, idx);
      if (removed.offlineTimer) {
        clearTimeout(removed.offlineTimer);
        removed.offlineTimer = null;
      }
      io.to(room.id).emit('system_message', `🚪 【${removed.name}】退出了房间`);

      if (removed.isHost && room.players.length > 0) {
        const nextHost = room.players.find(p => !p.offlineTimer) || room.players[0];
        nextHost.isHost = true;
        io.to(room.id).emit('system_message', `👑 【${nextHost.name}】成为了新房主`);
      }

      if (room.players.length === 0) {
        clearInterval(room.timer);
        room.timer = null;
        clearTimeout(room.roundTimeout);
        room.roundTimeout = null;
        rooms.delete(room.id);
      } else {
        broadcastRoom(room);
      }
    }

    currentRoomId = null;
  });

  // 断开连接处理
  socket.on('disconnect', () => {
    if (!currentRoomId) return;
    const room = rooms.get(currentRoomId);
    if (!room) return;

    const player = room.players.find(p => p.token === currentPlayerToken);
    if (player) {
      // 关键竞态防护：若玩家已在新 socket 上建立连接并更新了 player.id，
      // 说明此 disconnect 是被替换的旧 socket 触发的，绝不能挂载 offlineTimer，
      // 否则会在 90 秒后将活跃在线玩家幽灵移除并剥夺房主！
      if (player.id !== socket.id) {
        return;
      }

      player.offlineTimer = setTimeout(() => {
        const idx = room.players.findIndex(p => p.token === player.token);
        if (idx !== -1) {
          const removed = room.players.splice(idx, 1)[0];
          io.to(room.id).emit('voice_peer_leave', { playerToken: removed.token });
          // 通知引擎修正回合指针（掉线超时被移除的玩家可能是当前回合玩家，审计 R2-02）
          notifyPlayerRemoved(room, idx);
          io.to(room.id).emit('system_message', `🚪 【${removed.name}】离开了房间`);

          if (removed.isHost && room.players.length > 0) {
            // 与 leave_room 保持一致：优先把房主移交给仍在保留期之外的首个在线玩家
            const nextHost = room.players.find(p => !p.offlineTimer) || room.players[0];
            nextHost.isHost = true;
            io.to(room.id).emit('system_message', `👑 【${nextHost.name}】成为了新房主`);
          }

          if (room.players.length === 0) {
            clearInterval(room.timer);
            room.timer = null;
            clearTimeout(room.roundTimeout);
            room.roundTimeout = null;
            rooms.delete(room.id);
          } else {
            broadcastRoom(room);
          }
        }
      }, 90000); // 宽限 90 秒，避免移动端切换到其他应用（如复制邀请、回微信）被移出房间或丢房主
    }
  });
});

// ===== 优雅关停（Graceful Shutdown）=====
// 收到 SIGTERM/SIGINT 退出信号时，清理定时器并通知客户端，避免硬杀导致异常
function gracefulShutdown(signal) {
  console.log(`\n🛑 收到 ${signal} 信号，正在优雅关闭服务...`);
  io.emit('system_message', '⚠️ 服务正在维护重启，请稍后重新进入！');
  for (const [, room] of rooms.entries()) {
    clearInterval(room.timer);
    clearTimeout(room.roundTimeout);
  }
  server.close(() => {
    console.log('✅ 服务已平稳关闭。');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🎮 聚会游戏聚合大厅服务运行在 http://0.0.0.0:${PORT}`);
});
