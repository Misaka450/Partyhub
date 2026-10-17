function initRoomState(room) {
  room.gameType = 'hold-five';
  room.status = 'LOBBY';
  room.round = 1;
  room.maxRounds = room.maxRounds || 3;
  room.targetSeconds = 5.0;
  room.playerHolds = {}; // token -> { timeHeld, diff, score }
  room.holdPressList = {}; // token -> 服务端按下时刻 Date.now()（防伪造时长，审计-可玩性）
  room.timeLeft = 15;
  clearInterval(room.timer);
  room.timer = null;
  clearTimeout(room.roundTimeout);
  room.roundTimeout = null;
}

function startGame(room, io, broadcastRoom) {
  // 与其他引擎对齐：开局先清双计时器并校验游戏类型，防止残留回调（审计 R2-42）
  if (room.gameType !== 'hold-five') return;
  if (room.players.length < 1) {
    io.to(room.id).emit('system_message', '至少需要 1 名玩家开始游戏！');
    return;
  }

  clearInterval(room.timer);
  room.timer = null;
  clearTimeout(room.roundTimeout);
  room.roundTimeout = null;

  room.round = 1;
  startRound(room, io, broadcastRoom);
}

function startRound(room, io, broadcastRoom) {
  room.status = 'HOLD_PRESSING';
  room.playerHolds = {};
  room.holdPressList = {}; // 新轮重置按压锚点，防止上一轮残留

  // 随机 3 到 10 之间的整数秒 (3, 4, 5, 6, 7, 8, 9, 10)
  if (room.fixedTargetSeconds && room.fixedTargetSeconds > 0) {
    // 引擎侧钳制到 [1, 30]：服务端白名单已限，此处防御直接调用引擎的场景（审计 R2-42/HF-02）
    room.targetSeconds = Math.min(30, Math.max(1, parseFloat(room.fixedTargetSeconds) || 1));
  } else {
    room.targetSeconds = Math.floor(Math.random() * (10 - 3 + 1)) + 3;
  }

  // 限时为 目标时间 + 5 秒缓冲 (至少 12 秒)
  room.timeLeft = Math.max(12, Math.ceil(room.targetSeconds + 5));

  // 服务端时间锚点：用于校验客户端自报的按压时长是否物理可信（审计 R2-14）
  room.roundStartAt = Date.now();

  // 开启干扰模式：第2轮以上或50%概率触发声光认知干扰
  room.isChaosMode = room.round >= 2 || Math.random() < 0.5;

  broadcastRoom(room);
  io.to(room.id).emit('hold_start_round', {
    round: room.round,
    maxRounds: room.maxRounds,
    targetSeconds: room.targetSeconds,
    timeLeft: room.timeLeft,
    isChaosMode: room.isChaosMode
  });

  io.to(room.id).emit('system_message', `⏱️ 第 ${room.round}/${room.maxRounds} 轮：目标时间【${room.targetSeconds}.000 秒】！${room.isChaosMode ? '⚡ [干扰模式触发！保持专注！]' : ''}按住大按钮凭直觉精准松开！`);

  clearInterval(room.timer);
  clearTimeout(room.roundTimeout);
  room.roundTimeout = null;
  room.timer = setInterval(() => {
    room.timeLeft -= 1;
    if (room.timeLeft <= 0) {
      clearInterval(room.timer);
      endRound(room, io, broadcastRoom);
    } else {
      io.to(room.id).emit('timer_tick', { timeLeft: room.timeLeft });
    }
  }, 1000);
}

// 【按下】事件：服务端记录按压开始时刻。
// 相比旧版"客户端直接自报按住毫秒数"，改为服务端墙钟计时，从根上杜绝
// 作弊者事先得知目标秒数后手动上报目标值刷满分（审计-可玩性全量优化）
function holdStart(room, playerToken, io, broadcastRoom) {
  if (room.status !== 'HOLD_PRESSING') return;
  // 校验提交者真实在房：防止被踢/已退出玩家的幽灵按压污染数据（审计 R2-40）
  const player = room.players.find(p => p.token === playerToken);
  if (!player) return;
  if (room.playerHolds[playerToken]) return; // 已出成绩，忽略后续按压
  if (!room.holdPressList) room.holdPressList = {};
  if (room.holdPressList[playerToken]) return; // 已在按住（重复按下忽略）
  room.holdPressList[playerToken] = Date.now();
}

// 【抬起】事件：用服务端墙钟差结算按住时长，客户端无法直接伪造精准毫秒值
function holdEnd(room, playerToken, payload, io, broadcastRoom) {
  if (room.status !== 'HOLD_PRESSING') return;
  const startAt = room.holdPressList && room.holdPressList[playerToken];
  if (typeof startAt !== 'number') return; // 未按下即抬起：忽略
  if (room.playerHolds[playerToken]) return; // 已出成绩
  const player = room.players.find(p => p.token === playerToken);
  if (!player) return;

  delete room.holdPressList[playerToken];
  const elapsedMs = Date.now() - startAt;
  finalizeHold(room, player, elapsedMs, payload, io, broadcastRoom);
}

// 统一的成绩结算入口（holdEnd 与兼容入口 submitHoldTime 共用）
function finalizeHold(room, player, elapsedMs, payload, io, broadcastRoom) {
  if (room.status !== 'HOLD_PRESSING') return;
  if (room.playerHolds[player.token]) return;

  const isWager = Boolean(typeof payload === 'object' && payload?.isWager);

  // 校验时间数值合理：必须是大于 0 的有限数字且不超过 60 秒，防止 NaN/伪造值污染成绩
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs <= 0 || elapsedMs > 60000) return;

  // 服务端锚点校验（审计 R2-14）：按压时长不可能超过"本轮已过去的墙钟时间 + 容差"。
  if (room.roundStartAt) {
    const wallElapsed = Date.now() - room.roundStartAt;
    if (elapsedMs > wallElapsed + 1000) return;
  }

  const seconds = elapsedMs / 1000;
  const diff = Math.abs(seconds - room.targetSeconds);
  const baseScore = Math.max(0, Math.round(100 - diff * 35));

  room.playerHolds[player.token] = {
    seconds: parseFloat(seconds.toFixed(3)),
    diff: parseFloat(diff.toFixed(3)),
    baseScore,
    isWager
  };

  // player 已在函数开头校验过存在性，直接发即时反馈
  io.to(player.id).emit('hold_submit_feedback', {
    seconds: room.playerHolds[player.token].seconds,
    diff: room.playerHolds[player.token].diff,
    targetSeconds: room.targetSeconds,
    isWager
  });

  broadcastRoom(room);

  const activePlayers = room.players.filter(p => !p.offlineTimer);
  const allSubmitted = activePlayers.length > 0 && activePlayers.every(p => room.playerHolds[p.token] !== undefined);
  if (allSubmitted) {
    clearInterval(room.timer);
    endRound(room, io, broadcastRoom);
  }
}

// 兼容保留入口：仅供单元测试与旧式直调使用（网络层已统一走 hold_start/hold_end）
function submitHoldTime(room, playerToken, payload, io, broadcastRoom) {
  if (room.status !== 'HOLD_PRESSING') return;
  const player = room.players.find(p => p.token === playerToken);
  if (!player) return;
  const elapsedMs = typeof payload === 'number' ? payload : (payload?.elapsedMs || 0);
  finalizeHold(room, player, elapsedMs, payload, io, broadcastRoom);
}

function endRound(room, io, broadcastRoom) {
  room.status = 'HOLD_ROUND_RESULT';
  clearInterval(room.timer);

  const sorted = Object.entries(room.playerHolds)
    .sort((a, b) => a[1].diff - b[1].diff);

  sorted.forEach(([token, holdData], rank) => {
    const player = room.players.find(p => p.token === token);
    if (player) {
      const precisionBonus = holdData.diff <= 0.05 ? 60 : (holdData.diff <= 0.15 ? 30 : (holdData.diff <= 0.3 ? 10 : 0));
      let totalEarned = holdData.baseScore + precisionBonus;

      // 自信翻倍下注结算机制
      if (holdData.isWager) {
        if (holdData.diff <= 0.15) {
          // 下注成功：极高精准度，得分翻 2.5 倍！
          totalEarned = Math.round(totalEarned * 2.5);
        } else if (holdData.diff > 0.35) {
          // 下注失败：误差超标，清零
          totalEarned = 0;
        }
      }

      player.score += totalEarned;
      holdData.earnedScore = totalEarned;
    }
  });

  const summary = room.players.map(p => {
    const h = room.playerHolds[p.token];
    return {
      token: p.token,
      name: p.name,
      avatar: p.avatar,
      seconds: h ? `${h.seconds.toFixed(3)}s` : '超时未按',
      diff: h ? `误差 ±${h.diff.toFixed(3)}s` : '--',
      earnedScore: h ? h.earnedScore : 0
    };
  });

  io.to(room.id).emit('hold_round_summary', {
    targetSeconds: room.targetSeconds,
    summary,
    bestHolder: sorted[0] ? room.players.find(p => p.token === sorted[0][0])?.name : '无'
  });

  io.to(room.id).emit('system_message', `🎯 本轮目标【${room.targetSeconds}.000s】最佳领主：【${sorted[0] ? room.players.find(p => p.token === sorted[0][0])?.name : '无'}】（误差仅 ±${sorted[0] ? sorted[0][1].diff : '--'}s）！`);
  broadcastRoom(room);

  clearTimeout(room.roundTimeout);
  room.roundTimeout = setTimeout(() => {
    if (room.gameType !== 'hold-five' || room.status !== 'HOLD_ROUND_RESULT') return;
    if (room.round < room.maxRounds) {
      room.round++;
      startRound(room, io, broadcastRoom);
    } else {
      endGame(room, io, broadcastRoom);
    }
  }, 4500);
}

function endGame(room, io, broadcastRoom) {
  room.status = 'GAME_OVER';
  clearInterval(room.timer);

  const sortedPlayers = [...room.players].sort((a, b) => b.score - a.score);
  io.to(room.id).emit('hold_game_over', {
    podium: sortedPlayers.slice(0, 3).map(p => ({
      name: p.name,
      avatar: p.avatar,
      score: p.score
    }))
  });

  broadcastRoom(room);
}

function getPublicState(room) {
  return {
    gameType: 'hold-five',
    status: room.status,
    round: room.round,
    maxRounds: room.maxRounds,
    timeLeft: room.timeLeft,
    targetSeconds: room.targetSeconds,
    heldTokens: Object.keys(room.playerHolds || {}),
    answeredTokens: Object.keys(room.playerHolds || {})
  };
}

function onPlayerRemoved(room, removedIndex, io, broadcastRoom) {
  if (room.gameType !== 'hold-five') return;
  const currentTokens = new Set(room.players.map(p => p.token));
  if (room.playerHolds) {
    for (const token of Object.keys(room.playerHolds)) {
      if (!currentTokens.has(token)) {
        delete room.playerHolds[token];
      }
    }
  }
  if (room.holdPressList) {
    for (const token of Object.keys(room.holdPressList)) {
      if (!currentTokens.has(token)) {
        delete room.holdPressList[token];
      }
    }
  }

  const activePlayers = room.players.filter(p => !p.offlineTimer);
  if (activePlayers.length === 0) {
    clearInterval(room.timer);
    clearTimeout(room.roundTimeout);
    initRoomState(room);
    return;
  }

  if (room.status === 'HOLD_PRESSING') {
    const allSubmitted = activePlayers.length > 0 && activePlayers.every(p => room.playerHolds[p.token] !== undefined);
    if (allSubmitted) {
      clearInterval(room.timer);
      endRound(room, io, broadcastRoom);
    }
  }
}

module.exports = {
  initRoomState,
  getPublicState,
  startGame,
  holdStart,
  holdEnd,
  submitHoldTime,
  onPlayerRemoved
};
