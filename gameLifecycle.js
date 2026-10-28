const MAX_SCORE_EVENTS = 500;

function resetScoreLedger(room) {
  if (!room) return;
  room.scoreLedger = [];
}

function resetMatchScores(room) {
  if (!room || !Array.isArray(room.players)) return;
  room.players.forEach(p => {
    p.score = 0;
  });
  resetScoreLedger(room);
}

function awardScore(room, player, delta, reason, round = 0) {
  if (!room || !player) return 0;
  const amount = Number(delta);
  if (!Number.isFinite(amount) || amount === 0) return player.score || 0;

  if (!Array.isArray(room.scoreLedger)) room.scoreLedger = [];
  player.score = (player.score || 0) + amount;
  room.scoreLedger.push({
    token: player.token,
    delta: amount,
    reason: String(reason || '得分').slice(0, 40),
    round: Number.isFinite(round) ? round : 0
  });
  if (room.scoreLedger.length > MAX_SCORE_EVENTS) {
    room.scoreLedger.splice(0, room.scoreLedger.length - MAX_SCORE_EVENTS);
  }
  return player.score;
}

// 终局计分榜：按总分降序，附按原因聚合的加分明细，保证“明细之和 = 总分”
function buildScoreboard(room) {
  if (!room || !Array.isArray(room.players)) return [];
  const ledger = Array.isArray(room.scoreLedger) ? room.scoreLedger : [];

  const standings = room.players.map(p => {
    const events = ledger.filter(e => e.token === p.token);
    const grouped = new Map();
    let ledgerTotal = 0;
    events.forEach(e => {
      const key = e.reason || '得分';
      if (!grouped.has(key)) grouped.set(key, { reason: key, delta: 0, count: 0 });
      const item = grouped.get(key);
      item.delta += e.delta;
      item.count += 1;
      ledgerTotal += e.delta;
    });

    const breakdown = Array.from(grouped.values()).filter(item => item.delta !== 0);
    const score = p.score || 0;
    if (score !== ledgerTotal) {
      breakdown.push({ reason: '其他得分', delta: score - ledgerTotal, count: 1 });
    }

    return {
      token: p.token,
      name: p.name,
      avatar: p.avatar,
      score,
      breakdown
    };
  });

  standings.sort((a, b) => b.score - a.score);
  standings.forEach((p, idx) => {
    p.rank = idx + 1;
  });
  return standings;
}

function finalizeEndedRoom(room) {
  if (!room || room.status !== 'GAME_OVER') return;
  if (room.timer) {
    clearInterval(room.timer);
    room.timer = null;
  }
  if (room.roundTimeout) {
    clearTimeout(room.roundTimeout);
    room.roundTimeout = null;
  }
  room.timeLeft = 0;
  room.phaseDuration = 0;
  room.phaseStartedAt = Date.now();
}

module.exports = {
  resetScoreLedger,
  resetMatchScores,
  awardScore,
  buildScoreboard,
  finalizeEndedRoom
};
