// PR1 回归测试：设置生效、每局清零、动作拒绝回执与终局拆除
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { resetMatchScores, finalizeEndedRoom, awardScore, buildScoreboard } = require('../../gameLifecycle');
const bullsAndCows = require('../../games/bullsAndCows');
const holdFive = require('../../games/holdFive');
const uno = require('../../games/uno');
const wordBomb = require('../../games/wordBomb');
const avalon = require('../../games/avalon');
const perfectSlice = require('../../games/perfectSlice');
const numberGuess = require('../../games/numberGuess');

function makePlayers(count = 5) {
  return Array.from({ length: count }, (_, i) => ({
    id: `sock_${i}`,
    token: `token_${i}`,
    name: `P${i + 1}`,
    avatar: '🐱',
    score: 0,
    isHost: i === 0,
    isReady: true,
    alive: true
  }));
}

function makeRoom(gameType, count = 5) {
  return {
    id: `ROOM_${gameType}`,
    gameType,
    status: 'LOBBY',
    players: makePlayers(count),
    timer: null,
    roundTimeout: null
  };
}

function createMockIo() {
  const events = [];
  return {
    events,
    to(target) {
      return {
        emit(name, payload) {
          events.push({ target, name, payload });
        }
      };
    },
    emit(name, payload) {
      events.push({ target: null, name, payload });
    }
  };
}

function findEvent(io, name, target) {
  return io.events.find(e => e.name === name && (target === undefined || e.target === target));
}

function findLastEvent(io, name, target) {
  return io.events.filter(e => e.name === name && (target === undefined || e.target === target)).at(-1);
}

function cleanup(room) {
  if (room.timer) clearInterval(room.timer);
  if (room.roundTimeout) clearTimeout(room.roundTimeout);
  room.timer = null;
  room.roundTimeout = null;
}

test('每局清零：resetMatchScores 清空全部玩家得分', () => {
  const room = makeRoom('uno');
  room.players.forEach((p, i) => { p.score = (i + 1) * 100; });
  resetMatchScores(room);
  assert.deepStrictEqual(room.players.map(p => p.score), [0, 0, 0, 0, 0]);
});

test('终局拆除：仅 GAME_OVER 清计时器、倒计时与阶段时长', () => {
  const room = makeRoom('uno');
  room.status = 'UNO_PLAYING';
  room.timer = setInterval(() => {}, 1000);
  room.roundTimeout = setTimeout(() => {}, 1000);
  room.timeLeft = 12;
  room.phaseDuration = 12;

  finalizeEndedRoom(room);
  assert.ok(room.timer, '进行中的计时器不能被清理');
  assert.strictEqual(room.timeLeft, 12);

  room.status = 'GAME_OVER';
  finalizeEndedRoom(room);
  assert.strictEqual(room.timer, null);
  assert.strictEqual(room.roundTimeout, null);
  assert.strictEqual(room.timeLeft, 0);
  assert.strictEqual(room.phaseDuration, 0);
});

test('几A几B：大厅修改 bcTime 后重新初始化即生效，开局按 45 秒运行', () => {
  const room = makeRoom('bulls-and-cows', 1);
  room.bcTime = 45;
  bullsAndCows.initRoomState(room);
  assert.strictEqual(room.maxTime, 45, 'initRoomState 应按 bcTime 重算 maxTime');

  const io = createMockIo();
  bullsAndCows.startGame(room, io, () => {});
  assert.strictEqual(room.timeLeft, 45, '开局倒计时必须是设置值，而不是默认 120 秒');
  cleanup(room);
});

test('盲压挑战：fixedTargetSeconds 为 null 时随机 3~10 秒，固定值仍生效', () => {
  const targets = new Set();
  for (let i = 0; i < 30; i++) {
    const room = makeRoom('hold-five', 1);
    room.fixedTargetSeconds = null;
    holdFive.initRoomState(room);
    const io = createMockIo();
    holdFive.startGame(room, io, () => {});
    const roundEvent = findEvent(io, 'hold_start_round');
    assert.ok(roundEvent, '必须发出 hold_start_round');
    const target = roundEvent.payload.targetSeconds;
    assert.ok(target >= 3 && target <= 10, `随机目标应在 3~10 秒，实际 ${target}`);
    targets.add(target);
    cleanup(room);
  }
  assert.ok(targets.size > 1, '多次开局不应永远固定同一个目标时间');

  const fixedRoom = makeRoom('hold-five', 1);
  fixedRoom.fixedTargetSeconds = 7;
  holdFive.initRoomState(fixedRoom);
  const fixedIo = createMockIo();
  holdFive.startGame(fixedRoom, fixedIo, () => {});
  assert.strictEqual(findEvent(fixedIo, 'hold_start_round').payload.targetSeconds, 7);
  cleanup(fixedRoom);
});

test('词汇炸弹：缺少关键字时回发 action_rejected，不扣分也不清空服务端状态', () => {
  const room = makeRoom('word-bomb', 2);
  wordBomb.initRoomState(room);
  room.status = 'BOMB_TICKING';
  room.currentTurnToken = room.players[0].token;
  room.currentKeyword = '天';
  room.ruleMode = 'ANY';
  room.usedWords = new Set();
  room.playerLives = { [room.players[0].token]: 2, [room.players[1].token]: 2 };
  room.baseTime = 8;
  room.timeLeft = 8;
  room.turnStartAt = Date.now();

  const io = createMockIo();
  wordBomb.submitWord(room, room.players[0].token, '你好', io, () => {});
  const rejection = findEvent(io, 'action_rejected', room.players[0].id);
  assert.ok(rejection, '必须向持弹人回发 action_rejected');
  assert.strictEqual(rejection.payload.code, 'WORD_MISSING_KEYWORD');
  assert.strictEqual(room.players[0].score, 0);
  assert.strictEqual(room.timeLeft, 8);
});

test('词汇炸弹：合法传递后倒计时取整，不再出现负数尾巴', () => {
  const room = makeRoom('word-bomb', 2);
  wordBomb.initRoomState(room);
  room.status = 'BOMB_TICKING';
  room.currentTurnToken = room.players[0].token;
  room.currentKeyword = '天';
  room.ruleMode = 'ANY';
  room.usedWords = new Set();
  room.playerLives = { [room.players[0].token]: 2, [room.players[1].token]: 2 };
  room.baseTime = 7.8;
  room.timeLeft = 8;
  // 回拨 3 秒，避开“2.2 秒内答出扣减 2 秒”的神速奖励，单独验证取整逻辑
  room.turnStartAt = Date.now() - 3000;

  try {
    const io = createMockIo();
    wordBomb.submitWord(room, room.players[0].token, '天气', io, () => {});
    assert.ok(findEvent(io, 'action_accepted', room.players[0].id), '合法词必须回发 action_accepted');
    assert.strictEqual(room.timeLeft, 7, '7.6 秒引信必须取整为 7 秒，不能出现 -0.2 秒');
  } finally {
    cleanup(room);
  }
});

test('UNO：非法出牌与抢跑都要回发 action_rejected', () => {
  const room = makeRoom('uno', 3);
  uno.initRoomState(room);
  room.status = 'UNO_PLAYING';
  room.currentTurnIndex = 0;
  room.currentColor = 'blue';
  room.pendingDraw = 0;
  room.discardPile = [{ id: 'top', color: 'blue', value: '9', type: 'number' }];
  room.deck = [];
  room.players[0].hand = [{ id: 'mine', color: 'red', value: '5', type: 'number' }];
  room.players[1].hand = [];
  room.players[2].hand = [];

  const io = createMockIo();
  uno.playCard(room, room.players[0].token, 'mine', null, io, () => {});
  const invalid = findEvent(io, 'action_rejected', room.players[0].id);
  assert.ok(invalid, '非法牌必须给玩家可见回执');
  assert.strictEqual(invalid.payload.code, 'INVALID_CARD');

  uno.playCard(room, room.players[1].token, 'mine', null, io, () => {});
  const notTurn = findEvent(io, 'action_rejected', room.players[1].id);
  assert.ok(notTurn, '非当前回合玩家必须收到回执');
  assert.strictEqual(notTurn.payload.code, 'NOT_YOUR_TURN');
});

test('几A几B：格式错误、重复数字与高频提交都有明确回执', () => {
  const room = makeRoom('bulls-and-cows', 1);
  bullsAndCows.initRoomState(room);
  room.status = 'BC_PLAYING';
  room.secretCode = '1234';
  room.playerGuesses = { [room.players[0].token]: [] };
  const io = createMockIo();
  const token = room.players[0].token;
  const socketId = room.players[0].id;

  bullsAndCows.submitGuess(room, token, '123', io, () => {});
  assert.strictEqual(findEvent(io, 'action_rejected', socketId).payload.code, 'INVALID_FORMAT');

  bullsAndCows.submitGuess(room, token, '1123', io, () => {});
  assert.strictEqual(findLastEvent(io, 'action_rejected', socketId).payload.code, 'DUPLICATE_DIGITS');

  room.players[0].lastGuessAt = Date.now();
  bullsAndCows.submitGuess(room, token, '5678', io, () => {});
  assert.strictEqual(findLastEvent(io, 'action_rejected', socketId).payload.code, 'TOO_FAST');
});

test('阿瓦隆：出征队伍人数不足时回发 action_rejected', () => {
  const room = makeRoom('avalon', 5);
  avalon.initRoomState(room);
  room.status = 'AVALON_TEAM_PROPOSE';
  room.leaderIndex = 0;
  room.currentQuestIndex = 0;
  room.selectedTeam = [];

  const io = createMockIo();
  avalon.submitTeam(room, room.players[0].token, [room.players[0].token], io, () => {});
  const rejection = findEvent(io, 'action_rejected', room.players[0].id);
  assert.ok(rejection, '队长确认人数不足时必须收到回执');
  assert.strictEqual(rejection.payload.code, 'WRONG_TEAM_SIZE');
});

test('计分账本：按原因聚合，明细之和等于总分', () => {
  const room = makeRoom('word-bomb', 2);
  const [p1, p2] = room.players;
  awardScore(room, p1, 40, '传弹成功', 1);
  awardScore(room, p1, 40, '传弹成功', 2);
  awardScore(room, p1, 200, '最终幸存奖励', 2);
  awardScore(room, p2, 50, '存活奖励', 1);

  const board = buildScoreboard(room);
  assert.strictEqual(board[0].token, p1.token);
  assert.strictEqual(board[0].score, 280);
  assert.strictEqual(board[0].rank, 1);
  const passEntry = board[0].breakdown.find(item => item.reason === '传弹成功');
  assert.deepStrictEqual(passEntry, { reason: '传弹成功', delta: 80, count: 2 });
  const sum = board[0].breakdown.reduce((acc, item) => acc + item.delta, 0);
  assert.strictEqual(sum, board[0].score, '明细之和必须等于总分');
});

test('切披萨：完美 50:50 得 150 分，容差只影响精度奖', () => {
  const room = makeRoom('perfect-slice', 1);
  perfectSlice.initRoomState(room);
  room.status = 'SLICE_CUTTING';
  room.round = 1;
  room.targetRatio = 50;
  room.sliceTolerance = 2;
  room.currentShape = {
    name: '测试正方形',
    points: [
      { x: 0.2, y: 0.2 },
      { x: 0.8, y: 0.2 },
      { x: 0.8, y: 0.8 },
      { x: 0.2, y: 0.8 }
    ],
    obstacles: []
  };
  room.playerSlices = {};
  room.roundStartTime = Date.now() - 1000;

  try {
    const io = createMockIo();
    perfectSlice.submitSlice(room, room.players[0].token, { x: 0.5, y: 0.1 }, { x: 0.5, y: 0.9 }, io, () => {});
    const slice = room.playerSlices[room.players[0].token];
    assert.ok(slice, '必须记录切分结果');
    assert.strictEqual(slice.accuracyBonus, 50);
    assert.strictEqual(slice.earnedScore, 150, '50:50 切中 50 目标 = 基础 100 + 精度 50');
    assert.strictEqual(room.players[0].score, 150);
  } finally {
    cleanup(room);
  }

  assert.strictEqual(perfectSlice.getAccuracyBonus(0.4, 0.5), 50);
  assert.strictEqual(perfectSlice.getAccuracyBonus(0.8, 0.5), 20);
  assert.strictEqual(perfectSlice.getAccuracyBonus(1.5, 0.5), 0);
});

test('终局载荷：已迁移游戏都带 standings 与 rules，明细可加总', () => {
  const scenarios = [
    {
      name: 'word-bomb',
      engine: wordBomb,
      init: wordBomb.initRoomState,
      award: room => awardScore(room, room.players[0], 40, '传弹成功', 1),
      end: (room, io) => wordBomb.endGame(room, room.players[0], io, () => {}),
      event: 'word_bomb_game_over'
    },
    {
      name: 'number-guess',
      engine: numberGuess,
      init: numberGuess.initRoomState,
      award: room => awardScore(room, room.players[0], 160, '最接近奖励', 1),
      end: (room, io) => numberGuess.finishGame(room, io, () => {}),
      event: 'number_game_over'
    },
    {
      name: 'draw-guess',
      engine: require('../../games/drawGuess'),
      init: require('../../games/drawGuess').initRoomState,
      award: room => awardScore(room, room.players[0], 100, '猜中奖励', 1),
      end: (room, io) => require('../../games/drawGuess').endGame(room, io, () => {}),
      event: 'dg_game_over'
    },
    {
      name: 'bomb-roulette',
      engine: require('../../games/bombRoulette'),
      init: require('../../games/bombRoulette').initRoomState,
      award: room => awardScore(room, room.players[0], 150, '最终幸存奖励', 1),
      end: (room, io) => require('../../games/bombRoulette').endGame(room, io, () => {}),
      event: 'bomb_game_over'
    },
    {
      name: 'perfect-slice',
      engine: perfectSlice,
      init: perfectSlice.initRoomState,
      award: room => awardScore(room, room.players[0], 88, '切分基础分', 1),
      end: (room, io) => perfectSlice.endGame(room, io, () => {}),
      event: 'slice_game_over'
    }
  ];

  for (const scenario of scenarios) {
    const room = makeRoom(scenario.name, 2);
    scenario.init(room);
    scenario.award(room);
    const io = createMockIo();
    scenario.end(room, io);
    const overEvent = findEvent(io, scenario.event);
    assert.ok(overEvent, `【${scenario.name}】必须发出终局事件`);
    assert.ok(Array.isArray(overEvent.payload.standings) && overEvent.payload.standings.length === 2,
      `【${scenario.name}】终局必须带 standings`);
    assert.ok(Array.isArray(overEvent.payload.rules) && overEvent.payload.rules.length > 0,
      `【${scenario.name}】终局必须带计分规则`);
    const player = overEvent.payload.standings.find(p => p.token === room.players[0].token);
    const breakdownSum = player.breakdown.reduce((sum, item) => sum + item.delta, 0);
    assert.strictEqual(breakdownSum, player.score, `【${scenario.name}】明细之和必须等于总分`);
    cleanup(room);
  }
});

test('盲猜估数：题目不放回，名次分与正中奖可分别解释', () => {
  const room = { usedTriviaIndexes: [] };
  const questions = new Set();
  for (let i = 0; i < 11; i++) {
    questions.add(numberGuess.pickTrivia(room).question);
  }
  assert.strictEqual(questions.size, 11, '11 道题在一局内必须全部不重复');

  const evaluated = numberGuess.evaluateGuesses([
    { token: 'a', name: 'A', guess: 100 },
    { token: 'b', name: 'B', guess: 110 },
    { token: 'c', name: 'C', guess: 120 }
  ], 100);
  assert.strictEqual(evaluated[0].rank, 1);
  assert.strictEqual(evaluated[0].rankGain, 160);
  assert.strictEqual(evaluated[0].bullseyeBonus, 100);
  assert.strictEqual(evaluated[0].scoreGain, 260);
  assert.strictEqual(evaluated[1].rankGain, 100);
  assert.strictEqual(evaluated[1].bullseyeBonus, 0);
});
