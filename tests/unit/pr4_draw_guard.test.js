// PR4 回归：文字笔迹启发式拦截、你画我猜轮次封顶
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { buildStroke, detectTextLikeStrokes } = require('../../drawTextGuard');
const drawGuess = require('../../games/drawGuess');
const flashCounter = require('../../games/flashCounter');

function makeRoom(gameType, count = 2) {
  return {
    id: `ROOM_${gameType}`,
    gameType,
    status: 'LOBBY',
    players: Array.from({ length: count }, (_, i) => ({
      id: `sock_${i}`,
      token: `token_${i}`,
      name: `P${i + 1}`,
      avatar: '🐱',
      score: 0,
      isHost: i === 0,
      isReady: true,
      alive: true
    })),
    timer: null,
    roundTimeout: null
  };
}

function strokeAt(x, y, len = 0.05) {
  return buildStroke([{ x, y }, { x: x + len, y }], Date.now());
}

test('文字笔迹识别：密集短笔画先警告，达到 8 笔后拦截', () => {
  const strokes = [];
  for (let i = 0; i < 6; i++) {
    strokes.push(strokeAt(0.4 + (i % 2) * 0.03, 0.4 + (i % 3) * 0.04));
  }
  assert.strictEqual(detectTextLikeStrokes(strokes).level, 'warning');

  for (let i = 0; i < 2; i++) {
    strokes.push(strokeAt(0.4 + (i % 2) * 0.03, 0.52 + i * 0.03));
  }
  assert.strictEqual(detectTextLikeStrokes(strokes).level, 'block');
});

test('文字笔迹识别：长笔画或铺满画布的绘图不误判', () => {
  const longStrokes = [];
  for (let i = 0; i < 8; i++) {
    longStrokes.push(buildStroke([{ x: 0.1, y: 0.1 + i * 0.02 }, { x: 0.6, y: 0.15 + i * 0.02 }], Date.now()));
  }
  assert.strictEqual(detectTextLikeStrokes(longStrokes).level, 'none');

  const spreadStrokes = [];
  for (let i = 0; i < 8; i++) {
    spreadStrokes.push(strokeAt(0.05 + i * 0.1, 0.1 + (i % 3) * 0.2, 0.03));
  }
  assert.strictEqual(detectTextLikeStrokes(spreadStrokes).level, 'none');
});

test('瞬间数羊：每轮结算给出个人得分，终局带明细', () => {
  const room = makeRoom('flash-counter', 1);
  flashCounter.initRoomState(room);
  room.status = 'FLASH_GUESSING';
  room.round = 1;
  room.maxRounds = 3;
  room.questionType = 'COUNT';
  room.questionPrompt = '跑过了几只小狗？';
  room.correctOption = 5;
  room.targetCount = 5;
  room.targetAnimal = { name: '小狗', emoji: '🐶' };
  room.playerAnswers = {
    [room.players[0].token]: { option: 5, isCorrect: true, timeTaken: 1000 }
  };

  const events = [];
  const io = {
    to: () => ({ emit: (name, payload) => events.push({ name, payload }) }),
    emit: () => {}
  };
  try {
    flashCounter.endRound(room, io, () => {});
    const result = events.find(e => e.name === 'flash_round_result');
    assert.ok(result);
    assert.strictEqual(result.payload.answersSummary[0].earnedScore, 150);
    assert.strictEqual(room.players[0].score, 150);
  } finally {
    if (room.timer) clearInterval(room.timer);
    if (room.roundTimeout) clearTimeout(room.roundTimeout);
  }
});

test('你画我猜：打满轮数时最终状态不再出现 3/2，轮次保持在 maxRounds', () => {
  const room = makeRoom('draw-guess', 2);
  drawGuess.initRoomState(room);
  room.maxRounds = 2;
  room.round = 2;
  room.currentDrawerIndex = 2; // 两名玩家都画完第 2 轮
  room.status = 'ROUND_END';
  room.players.forEach(p => { p.score = 0; });

  drawGuess.startTurn(room, { to: () => ({ emit: () => {} }) }, () => {});
  assert.strictEqual(room.status, 'GAME_OVER');
  assert.strictEqual(room.round, 2, '不能自增到第 3 轮');
  const publicState = drawGuess.getPublicState(room);
  assert.strictEqual(publicState.round, 2);
  assert.strictEqual(publicState.maxRounds, 2);
  if (room.timer) clearInterval(room.timer);
  if (room.roundTimeout) clearTimeout(room.roundTimeout);
});
