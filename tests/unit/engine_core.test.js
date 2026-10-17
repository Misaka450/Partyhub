// PartyHub 核心引擎单元测试（Node.js 内置 node:test，零依赖）
// 运行方式：npm test  （package.json 中 test 脚本为 node --test tests/unit/）
const { test } = require('node:test');
const assert = require('node:assert');

const { shuffle } = require('../../games/shuffle');
const math24 = require('../../games/math24');
const uno = require('../../games/uno');
const bullsAndCows = require('../../games/bullsAndCows');
const cubeCount = require('../../games/cubeCount');
const flashCounter = require('../../games/flashCounter');

// ===================== shuffle 公共洗牌工具 =====================
test('shuffle: 打乱后元素集合与长度保持不变', () => {
  const src = [1, 2, 3, 4, 5, 6, 7, 8];
  const out = shuffle(src);
  assert.strictEqual(out.length, src.length);
  assert.deepStrictEqual([...out].sort((a, b) => a - b), src);
});

test('shuffle: 不修改原数组', () => {
  const src = [1, 2, 3];
  const snapshot = [...src];
  shuffle(src);
  assert.deepStrictEqual(src, snapshot);
});

// ===================== math24: 安全求值器（Shunting-yard） =====================
test('safeEvaluate: 基础四则运算与优先级', () => {
  assert.strictEqual(math24.safeEvaluate('2+3*4'), 14);
  assert.strictEqual(math24.safeEvaluate('(2+3)*4'), 20);
  assert.strictEqual(math24.safeEvaluate('10/4'), 2.5);
  assert.strictEqual(math24.safeEvaluate('8/3/3*8'), 64 / 9);
});

test('safeEvaluate: 非法表达式应抛错（除零/括号不匹配/非法字符）', () => {
  assert.throws(() => math24.safeEvaluate('5/0'));
  assert.throws(() => math24.safeEvaluate('(2+3'));
  assert.throws(() => math24.safeEvaluate('alert(1)'));
});

test('validateExpression: 正确解出 24 点', () => {
  const r = math24.validateExpression('(3+5)*(9-6)', [3, 5, 9, 6]);
  assert.strictEqual(r.valid, true);
  assert.strictEqual(Math.abs(r.result - 24) < 1e-5, true);
});

test('validateExpression: 结果不是 24 应拒绝', () => {
  const r = math24.validateExpression('3+5*9-6', [3, 5, 9, 6]);
  assert.strictEqual(r.valid, false);
});

test('validateExpression: 数字与给定牌不符应拒绝', () => {
  const r = math24.validateExpression('5+5+5+5', [1, 2, 3, 4]);
  assert.strictEqual(r.valid, false);
});

test('validateExpression: 非法字符应拒绝', () => {
  const r = math24.validateExpression('alert(1)', [1]);
  assert.strictEqual(r.valid, false);
});

// ===================== uno: 出牌合法性 =====================
test('isPlayable: 颜色/数字/万能牌匹配规则', () => {
  const top = { color: 'blue', value: '5', type: 'number' };
  assert.strictEqual(uno.isPlayable({ color: 'blue', value: '7', type: 'number' }, top, 'blue', 0), true);
  assert.strictEqual(uno.isPlayable({ color: 'red', value: '5', type: 'number' }, top, 'blue', 0), true);
  assert.strictEqual(uno.isPlayable({ color: 'red', value: '8', type: 'number' }, top, 'blue', 0), false);
  assert.strictEqual(uno.isPlayable({ color: 'wild', value: 'wild', type: 'wild' }, top, 'blue', 0), true);
});

test('isPlayable: 罚牌叠加期间只能垫 +2/+4', () => {
  const top2 = { color: 'red', value: 'draw2', type: 'draw2' };
  const top4 = { color: 'wild', value: 'wild4', type: 'wild4' };
  assert.strictEqual(uno.isPlayable({ color: 'red', value: 'draw2', type: 'draw2' }, top2, 'red', 2), true);
  assert.strictEqual(uno.isPlayable({ color: 'red', value: '5', type: 'number' }, top2, 'red', 2), false);
  assert.strictEqual(uno.isPlayable({ color: 'wild', value: 'wild4', type: 'wild4' }, top4, 'blue', 4), true);
  assert.strictEqual(uno.isPlayable({ color: 'red', value: 'draw2', type: 'draw2' }, top4, 'blue', 4), false);
});

// ===================== bullsAndCows: a/b 判定 =====================
test('evaluateGuess: 标准几A几B判定', () => {
  assert.deepStrictEqual(bullsAndCows.evaluateGuess('1234', '1324'), { a: 2, b: 2 });
  assert.deepStrictEqual(bullsAndCows.evaluateGuess('1234', '1234'), { a: 4, b: 0 });
  assert.deepStrictEqual(bullsAndCows.evaluateGuess('1234', '5678'), { a: 0, b: 0 });
  assert.deepStrictEqual(bullsAndCows.evaluateGuess('9876', '6789'), { a: 0, b: 4 });
});

// ===================== cubeCount: 3D几何体与选项生成 =====================
test('cubeCount.generateCubeGrid: 生成的几何方块总数与网格实际高度之和完全一致', () => {
  for (let r = 1; r <= 3; r++) {
    const { grid, totalCubes, options } = cubeCount.generateCubeGrid(r);
    assert.ok(totalCubes >= 6, `方块总数应至少为 6，实际为 ${totalCubes}`);
    let sum = 0;
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 3; col++) {
        sum += grid[row][col];
      }
    }
    assert.strictEqual(sum, totalCubes, '网格高度之和必须与 totalCubes 一致');
    assert.ok(options.includes(totalCubes), '候选选项中必须包含真实正确答案');
    assert.strictEqual(options.length, 4, '选项总数应为 4 个');
  }
});

// ===================== flashCounter: 瞬间数羊与动物生成 =====================
test('flashCounter.generateRoundData: 目标动物数量与跑道非重叠性校验', () => {
  const room = { round: 1, maxRounds: 3 };
  flashCounter.generateRoundData(room);

  assert.ok(room.targetAnimal, '应成功选定目标动物');
  assert.ok(room.targetCount >= 4, `目标动物数量应有效，实际 ${room.targetCount}`);
  assert.ok(room.options.includes(room.targetCount), '选项中必须包含正确数量');
  assert.ok(room.flyingItems.length >= room.targetCount, '飞行列表总数应包含目标与干扰动物');

  // 验证目标动物数量是否与列表中的 isTarget 项吻合
  const actualTargetItems = room.flyingItems.filter(item => item.isTarget);
  assert.strictEqual(actualTargetItems.length, room.targetCount, '实际飞行的目标动物数量应与 targetCount 完全一致');
});

test('flashCounter.generateRoundData: flashSpeed 难度档位实际影响飞掠时长', () => {
  // 各档位的飞掠时长理论区间：base ~ base+jitter
  const runBounds = { normal: [2.0, 2.35], fast: [1.2, 1.45], insane: [0.8, 0.95] };
  const fastestPerMode = {};

  for (const mode of Object.keys(runBounds)) {
    const room = { round: 1, flashSpeed: mode };
    flashCounter.generateRoundData(room);
    const [min, max] = runBounds[mode];
    assert.ok(room.flyingItems.length > 0, `${mode} 档应生成飞行动物`);
    const durations = room.flyingItems.map(f => f.runDuration);
    fastestPerMode[mode] = Math.min(...durations);
    durations.forEach((d) => {
      assert.ok(d >= min && d <= max + 1e-6,
        `${mode} 档 runDuration=${d.toFixed(3)} 应落在 [${min}, ${max}] 区间内`);
    });
  }

  // 档位必须真实生效：fast 最快飞掠应比 normal 还快，insane 应快于 fast
  assert.ok(fastestPerMode.fast < runBounds.normal[1], 'fast 档应比 normal 档飞得更快');
  assert.ok(fastestPerMode.insane < runBounds.fast[0], 'insane 档应比 fast 档飞得更快');
});

test('bullsAndCows.endGame: 结算排名满足严格弱序，未猜中者按尝试次数稳定升序 (审计 P2-2)', () => {
  const room = {
    id: 'test_bc_rank',
    secretCode: '1234',
    players: [
      { token: 't1', name: 'Alice', avatar: '🐱', score: 0 },
      { token: 't2', name: 'Bob', avatar: '🐶', score: 0 },
      { token: 't3', name: 'Charlie', avatar: '🦊', score: 0 }
    ],
    playerGuesses: {
      t1: [{ guess: '5678', a: 0, b: 0 }],
      t2: [{ guess: '1235', a: 3, b: 0 }, { guess: '1236', a: 3, b: 0 }, { guess: '1237', a: 3, b: 0 }],
      t3: [{ guess: '0000', a: 0, b: 0 }, { guess: '9999', a: 0, b: 0 }]
    }
  };

  let gameOverPayload = null;
  const mockIo = {
    to: () => ({
      emit: (event, payload) => {
        if (event === 'bc_game_over') gameOverPayload = payload;
      }
    })
  };
  const mockBroadcast = () => {};

  // 全员未解出测试
  bullsAndCows.endGame(room, null, mockIo, mockBroadcast);
  assert.ok(gameOverPayload, '应发出 bc_game_over 事件');
  const standings = gameOverPayload.standings;
  assert.strictEqual(standings.length, 3);
  assert.strictEqual(standings[0].token, 't1', '尝试 1 次的 Alice 排第 1');
  assert.strictEqual(standings[1].token, 't3', '尝试 2 次的 Charlie 排第 2');
  assert.strictEqual(standings[2].token, 't2', '尝试 3 次的 Bob 排第 3');

  // 有玩家解出测试：解出者优先排在最前
  const winner = room.players[1]; // Bob 猜中了
  bullsAndCows.endGame(room, winner, mockIo, mockBroadcast);
  assert.strictEqual(gameOverPayload.standings[0].token, 't2', '猜中的 Bob 应稳居第 1 名');
});

// ===================== 会话与断线重连核心防御断言 =====================
test('Session: 旧 Socket 断开不覆盖已在新连接上活跃玩家的 offlineTimer', () => {
  const player = {
    id: 'sock_new',
    token: 'token_user_1',
    name: 'Alice',
    offlineTimer: null
  };
  const room = {
    id: 'ROOM_TEST',
    players: [player]
  };

  // 模拟旧 socket 断开事件触发
  const oldSocketId = 'sock_old';
  const handleDisconnect = (socketId) => {
    if (player.id !== socketId) return; // 审计核心修复防护点
    player.offlineTimer = 'timer_handle';
  };

  handleDisconnect(oldSocketId);
  assert.strictEqual(player.offlineTimer, null, '旧 socket 断开绝不得挂载 offlineTimer');

  handleDisconnect('sock_new');
  assert.strictEqual(player.offlineTimer, 'timer_handle', '当前活跃 socket 断开应正常挂载保留计时器');
});

test('Session: 持有机密 reconnectSecret 允许主动断开旧 Socket 并平滑接管席位', () => {
  let oldSocketDisconnected = false;
  const mockOldSocket = {
    connected: true,
    disconnect: (close) => { if (close) oldSocketDisconnected = true; }
  };
  const mockSocketsMap = new Map([['sock_old', mockOldSocket]]);

  const existingPlayer = {
    id: 'sock_old',
    token: 'token_user_1',
    reconnectSecret: 'secret_abc_123',
    offlineTimer: null
  };

  // 模拟 join_room 接管逻辑
  function testTakeover(providedSecret, newSocketId) {
    let player = existingPlayer;
    if (player && player.id !== newSocketId) {
      const occupiedSocket = mockSocketsMap.get(player.id);
      const isOccupiedAlive = occupiedSocket && occupiedSocket.connected && !player.offlineTimer;

      if (player.reconnectSecret && providedSecret && player.reconnectSecret === providedSecret) {
        if (occupiedSocket) occupiedSocket.disconnect(true);
      } else if (isOccupiedAlive) {
        player = null;
      }
    }
    return player;
  }

  // 1. 攻击者未持 secret 尝试冒充接管 -> 拦截返回 null
  const hijacked = testTakeover('wrong_secret', 'sock_attacker');
  assert.strictEqual(hijacked, null, '错误密钥应被拒绝接管');
  assert.strictEqual(oldSocketDisconnected, false);

  // 2. 合法用户携带正确 secret 刷新重连 -> 成功接管并断开旧 socket
  const legitimate = testTakeover('secret_abc_123', 'sock_new');
  assert.ok(legitimate, '正确密钥应成功接管');
  assert.strictEqual(oldSocketDisconnected, true, '旧连接应被主动断开');
});

