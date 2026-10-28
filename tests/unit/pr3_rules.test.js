// PR3 规则回归：UNO 叠加/喊牌、西蒙部分分、数方块部分分、阿瓦隆投票/身份、卧底发言
const { test } = require('node:test');
const assert = require('node:assert/strict');

const uno = require('../../games/uno');
const simonMemory = require('../../games/simonMemory');
const cubeCount = require('../../games/cubeCount');
const avalon = require('../../games/avalon');
const undercover = require('../../games/undercover');
const { buildScoreboard } = require('../../gameLifecycle');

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

function cleanup(room) {
  if (room.timer) clearInterval(room.timer);
  if (room.roundTimeout) clearTimeout(room.roundTimeout);
  room.timer = null;
  room.roundTimeout = null;
}

function card(id, color, value, type = 'number') {
  return { id, color, value, type, score: 0 };
}

test('UNO：同牌值叠发生效，关闭叠加时下家直接罚牌并跳过', () => {
  const makePlayRoom = (stackRules) => {
    const room = makeRoom('uno', 2);
    uno.initRoomState(room);
    room.status = 'UNO_PLAYING';
    room.unoStackRules = stackRules;
    room.currentTurnIndex = 0;
    room.currentColor = 'red';
    room.pendingDraw = 0;
    room.discardPile = [card('top', 'red', 'draw2', 'draw2')];
    room.deck = Array.from({ length: 10 }, (_, i) => card(`deck_${i}`, 'blue', String(i), 'number'));
    room.players[0].hand = [card('p0_draw2', 'red', 'draw2', 'draw2'), card('p0_num', 'green', '5')];
    room.players[1].hand = [card('p1_a', 'red', 'draw2', 'draw2'), card('p1_b', 'blue', '4')];
    return room;
  };

  const stackRoom = makePlayRoom(true);
  try {
    const io = createMockIo();
    uno.playCard(stackRoom, stackRoom.players[0].token, 'p0_draw2', null, io, () => {});
    assert.strictEqual(stackRoom.pendingDraw, 2, '允许叠加时应累计罚牌');
    assert.strictEqual(stackRoom.currentTurnIndex, 1, '出牌后轮到下家');
    assert.strictEqual(stackRoom.players[1].hand.length, 2, '下家未吃牌');
  } finally {
    cleanup(stackRoom);
  }

  const noStackRoom = makePlayRoom(false);
  try {
    const io = createMockIo();
    uno.playCard(noStackRoom, noStackRoom.players[0].token, 'p0_draw2', null, io, () => {});
    assert.strictEqual(noStackRoom.pendingDraw, 0);
    assert.strictEqual(noStackRoom.players[1].hand.length, 4, '禁止叠加时下家直接罚抽 2 张');
    assert.strictEqual(noStackRoom.currentTurnIndex, 0, '下家被跳过，回合回到出牌者');
  } finally {
    cleanup(noStackRoom);
  }
});

test('UNO：剩 2 张喊 UNO 才有效，漏喊被抓罚 2 张，误抓有回执', () => {
  const room = makeRoom('uno', 2);
  uno.initRoomState(room);
  room.status = 'UNO_PLAYING';
  room.deck = Array.from({ length: 10 }, (_, i) => card(`d_${i}`, 'red', String(i), 'number'));
  room.players[0].hand = [card('a', 'red', '1'), card('b', 'blue', '2')];
  room.players[1].hand = [card('c', 'green', '3')];

  const io = createMockIo();
  uno.callUno(room, room.players[0].token, io);
  assert.strictEqual(room.players[0].hasCalledUno, true);
  assert.ok(findEvent(io, 'uno_called'));

  uno.callUno(room, room.players[0].token, io);
  assert.strictEqual(findEvent(io, 'action_rejected', room.players[0].id).payload.code, 'UNO_ALREADY_CALLED');

  uno.callUno(room, room.players[1].token, io);
  assert.strictEqual(findEvent(io, 'action_rejected', room.players[1].id).payload.code, 'CANNOT_CALL_UNO');

  // 已喊 UNO 的玩家不能被抓
  uno.catchUno(room, room.players[1].token, room.players[0].token, io, () => {});
  const rejected = io.events.filter(e => e.name === 'action_rejected' && e.target === room.players[1].id).at(-1);
  assert.strictEqual(rejected.payload.code, 'NO_UNO_PENALTY');

  // 未喊 UNO 的 1 张牌玩家会被罚摸 2 张
  room.players[1].hasCalledUno = false;
  room.players[1].hand = [card('c', 'green', '3')];
  uno.catchUno(room, room.players[0].token, room.players[1].token, io, () => {});
  assert.strictEqual(room.players[1].hand.length, 3);
});

test('西蒙：按错不再扣分，按对的步数每步 +20', () => {
  const room = makeRoom('simon-memory', 1);
  simonMemory.initRoomState(room);
  room.status = 'SIMON_INPUT';
  room.round = 1;
  room.currentSequence = ['red', 'green', 'blue'];
  room.isReverse = false;
  room.playerInputs = {};
  room.timeLeft = 10;
  room.roundStartTime = Date.now() - 1000;

  try {
    const io = createMockIo();
    const player = room.players[0];
    simonMemory.submitStep(room, player, 'red', io, () => {});
    simonMemory.submitStep(room, player, 'blue', io, () => {}); // 第二步应为 green
    assert.strictEqual(room.playerInputs[player.token].correctSteps, 1);
    assert.strictEqual(player.score, 20, '按对 1 步得 20 分，按错不扣分');
  } finally {
    cleanup(room);
  }
});

test('数方块：观察时长 10 秒，答错按接近程度给部分分', () => {
  const room = makeRoom('cube-count', 1);
  cubeCount.initRoomState(room);
  const io = createMockIo();
  cubeCount.startGame(room, io, () => {});
  const observe = findEvent(io, 'cube_start_observe');
  assert.ok(observe);
  assert.strictEqual(observe.payload.observeTime, 10);
  cleanup(room);

  room.round = 1;
  room.maxRounds = 3;
  room.currentGrid = [[1, 1], [1, 1]];
  room.totalCubes = 10;
  room.playerAnswers = {
    [room.players[0].token]: { option: 9, isCorrect: false, timeTaken: 1000 }
  };
  const io2 = createMockIo();
  try {
    cubeCount.endRound(room, io2, () => {});
    assert.strictEqual(room.players[0].score, 25, '差 1 个应得 25 分部分分');
    const board = buildScoreboard(room);
    assert.ok(board[0].breakdown.some(item => item.reason === '接近答案' && item.delta === 25));
  } finally {
    cleanup(room);
  }
});

test('阿瓦隆：超时未投票按反对计，房主可跳过剩余发言', () => {
  const room = makeRoom('avalon', 5);
  avalon.initRoomState(room);
  room.players.forEach((p, i) => {
    p.avalonSide = i < 3 ? 'good' : 'evil';
  });
  room.status = 'AVALON_TEAM_VOTE';
  room.teamVotes = { token_0: true, token_1: true };
  const io = createMockIo();
  try {
    avalon.tallyTeamVotes(room, io, () => {});
    const result = findEvent(io, 'avalon_team_vote_result');
    assert.ok(result);
    assert.strictEqual(result.payload.approves, 2);
    assert.strictEqual(result.payload.rejects, 3);
    assert.strictEqual(result.payload.notVotedTokens.length, 3);
    assert.strictEqual(result.payload.voteDetails.find(v => v.token === 'token_2').voted, false);
    assert.strictEqual(result.payload.passed, false);
  } finally {
    cleanup(room);
  }

  const skipRoom = makeRoom('avalon', 5);
  avalon.initRoomState(skipRoom);
  skipRoom.status = 'AVALON_SPEECH';
  skipRoom.speechOrder = skipRoom.players.map(p => p.token);
  skipRoom.currentSpeakerIndex = 0;
  const skipIo = createMockIo();
  avalon.skipToVote(skipRoom, skipRoom.players[0].token, skipIo, () => {});
  assert.strictEqual(skipRoom.status, 'AVALON_TEAM_VOTE');
  cleanup(skipRoom);

  const rejectRoom = makeRoom('avalon', 5);
  avalon.initRoomState(rejectRoom);
  rejectRoom.status = 'AVALON_SPEECH';
  const rejectIo = createMockIo();
  avalon.skipToVote(rejectRoom, rejectRoom.players[1].token, rejectIo, () => {});
  assert.strictEqual(findEvent(rejectIo, 'action_rejected', rejectRoom.players[1].id).payload.code, 'NOT_HOST');
  cleanup(rejectRoom);
});

test('阿瓦隆终局：获胜阵营每人 +200，结算带明细', () => {
  const room = makeRoom('avalon', 5);
  avalon.initRoomState(room);
  room.currentQuestIndex = 2;
  room.winner = 'good';
  const roles = ['merlin', 'servant', 'servant', 'assassin', 'morgana'];
  room.players.forEach((p, i) => {
    p.avalonRole = roles[i];
    p.avalonSide = i < 3 ? 'good' : 'evil';
  });

  const io = createMockIo();
  avalon.endGame(room, io, () => {});
  const event = findEvent(io, 'avalon_game_over');
  assert.ok(event);
  assert.strictEqual(room.players[0].score, 200);
  assert.strictEqual(room.players[3].score, 0);
  assert.ok(Array.isArray(event.payload.standings));
  assert.ok(event.payload.standings[0].breakdown.some(item => item.reason === '阵营胜利奖励' && item.delta === 200));
  assert.ok(event.payload.rules.length > 0);
});

test('阿瓦隆：任务流程、3 胜进刺杀、刺杀梅林邪恶翻盘', () => {
  const room = makeRoom('avalon', 5);
  avalon.initRoomState(room);
  const roles = ['merlin', 'servant', 'servant', 'assassin', 'morgana'];
  room.players.forEach((p, i) => {
    p.avalonRole = roles[i];
    p.avalonSide = i < 3 ? 'good' : 'evil';
  });
  room.speechMode = 'offline';
  room.status = 'AVALON_TEAM_PROPOSE';
  room.leaderIndex = 0;
  room.currentQuestIndex = 0;
  room.selectedTeam = [];
  room.questHistory = [null, null, null, null, null];
  room.rejectTrack = 0;

  const io = createMockIo();
  try {
    avalon.submitTeam(room, room.players[0].token, [room.players[0].token, room.players[1].token], io, () => {});
    assert.strictEqual(room.status, 'AVALON_TEAM_VOTE');

    room.players.forEach(p => avalon.castTeamVote(room, p.token, true, io, () => {}));
    assert.strictEqual(room.status, 'AVALON_TEAM_VOTE_RESULT');

    room.status = 'AVALON_QUEST_VOTE';
    room.questVotes = {};
    room.selectedTeam = [room.players[0].token, room.players[1].token];
    avalon.castQuestVote(room, room.players[0].token, true, io, () => {});
    avalon.castQuestVote(room, room.players[1].token, true, io, () => {});
    assert.strictEqual(room.status, 'AVALON_QUEST_RESULT');
    assert.strictEqual(room.questHistory[0].success, true);

    room.questHistory = [
      { success: true }, { success: true }, { success: true }, null, null
    ];
    room.status = 'AVALON_QUEST_RESULT';
    avalon.checkAvalonWin(room, io, () => {});
    assert.strictEqual(room.status, 'AVALON_ASSASSIN');

    avalon.assassinatePlayer(room, room.players[3].token, room.players[0].token, io, () => {});
    assert.strictEqual(room.winner, 'evil');
    assert.strictEqual(room.players[3].score, 200);
    assert.ok(findEvent(io, 'avalon_game_over'));
  } finally {
    cleanup(room);
  }
});

test('阿瓦隆：莫德雷德对梅林隐身，奥伯伦对坏人隐身', () => {
  const room = makeRoom('avalon', 5);
  avalon.initRoomState(room);
  const [merlin, mordred, oberon, assassin, servant] = room.players;
  merlin.avalonRole = 'merlin'; merlin.avalonSide = 'good';
  mordred.avalonRole = 'mordred'; mordred.avalonSide = 'evil';
  oberon.avalonRole = 'oberon'; oberon.avalonSide = 'evil';
  assassin.avalonRole = 'assassin'; assassin.avalonSide = 'evil';
  servant.avalonRole = 'servant'; servant.avalonSide = 'good';

  const merlinView = avalon.getSecretRoleFor(room, merlin);
  assert.ok(merlinView.seenInfo.some(p => p.token === assassin.token));
  assert.ok(!merlinView.seenInfo.some(p => p.token === mordred.token), '梅林看不到莫德雷德');

  const assassinView = avalon.getSecretRoleFor(room, assassin);
  assert.ok(assassinView.seenInfo.some(p => p.token === mordred.token));
  assert.ok(!assassinView.seenInfo.some(p => p.token === oberon.token), '坏人看不到奥伯伦');

  const oberonView = avalon.getSecretRoleFor(room, oberon);
  assert.strictEqual(oberonView.seenInfo.length, 0, '奥伯伦看不到其他坏人');
});

test('谁是卧底：主区文字发言只发给参战且存活的玩家', () => {
  const room = makeRoom('undercover', 3);
  undercover.initRoomState(room);
  room.status = 'UC_SPEAKING';
  room.speechOrder = room.players.map(p => p.token);
  room.currentSpeakerIndex = 0;
  room.players[0].role = 'civilian';
  room.players[1].role = 'undercover';
  room.players[2].role = 'civilian';
  room.players[2].alive = false;

  const io = createMockIo();
  undercover.submitSpeech(room, room.players[0].token, '我觉得 P2 很像', io, () => {});
  const chatEvents = io.events.filter(e => e.name === 'chat_message');
  assert.deepStrictEqual(chatEvents.map(e => e.target).sort(), [room.players[0].id, room.players[1].id].sort());
  assert.ok(findEvent(io, 'action_accepted', room.players[0].id));

  undercover.submitSpeech(room, room.players[1].token, '别乱说', io, () => {});
  const rejection = findEvent(io, 'action_rejected', room.players[1].id);
  assert.strictEqual(rejection.payload.code, 'NOT_YOUR_SPEECH');
});
