# PartyHub 全量代码审计与优化报告 (Full Code Audit & Optimization Report)

**最新审计与优化日期：** 2026-10-17  
**基线版本：** `main @ f3be604`  
**优化状态：** 全部 2 项 P1 级会话安全缺陷、3 项 P2 级引擎死锁自愈缺陷与 2 项 P3 级健壮性优化项已全部完成修复与单测回归闭环（详见下文各节及表格）。  
**范围：** 服务端核心（`server.js`、`fsmEngine.js`、`gameDispatcher.js`）、16 款游戏引擎（`games/*.js`）、客户端交互与语音（`game.js`、`voice.js`、`public/games/*.client.js`）、DOM XSS 防御、测试防御网。

> 注：WebRTC 语音连麦已于 2026-12-05 整体下线（产品决策），相关代码与测试已移除。

---

## 一、结论摘要与优化矩阵

本次全量代码审计与针对性优化已全部落地，涵盖旧连接断开竞态消除、密钥重连接管、仅剩单人时胜负自愈判定、全量 16 款引擎离场规范闭环契约、TURN 凭据租户隔离与 DOM XSS 防护。全套单元测试与回归测试（75 项用例 + 5 项看门狗）**100% 通过**，无回归风险。

| 缺陷/优化编号 | 级别 | 涉及模块 | 核心问题简述 | 优化修复状态 |
| :--- | :---: | :--- | :--- | :--- |
| **P1-1** | P1 | `server.js:1062` | 旧 Socket 断开竞态防护：未校验 `player.id === socket.id` 导致活跃在线玩家在 90 秒后被幽灵踢出并剥夺房主 | ✅ **已彻底修复** |
| **P1-2** | P1 | `server.js:402` | 合法持有 `reconnectSecret` 的重连接管优化：防快速刷新被误判为占位冒名而强制降级为 `(2)` 席位并丢失手牌/得分 | ✅ **已彻底修复** |
| **P2-1** | P2 | `games/wordBomb.js:275`, `games/bombRoulette.js:215`, `games/uno.js:155` | 仅剩 1 名幸存者离场自愈胜负结算：对手全离场时自动判定胜负，防单人持弹自爆判平局或自残死循环 | ✅ **已彻底修复** |
| **P2-2** | P2 | `games/{cubeCount, flashCounter, holdFive, perfectSlice, math24}.js` | 5 款引擎全量补齐 `onPlayerRemoved` 规范契约，防作答期有人离场导致其他玩家死等超时及定时器泄漏 | ✅ **已全量补齐** |
| **P2-3** | P2 | `server.js:540` | `joined_successfully` 下发 TURN 凭据透传 `player.token`，实现每个认证玩家独立的 RFC 5766 中继隔离 | ✅ **已彻底修复** |
| **P3-1** | P3 | `public/games/drawGuess.client.js:286` | 选词弹窗 HTML 实体安全转义，防御自定义词库注入导致的 DOM XSS 风险 | ✅ **已加固防范** |
| **P3-2** | P3 | `public/index.html:254` | 修正分类导航栏游戏总数 (16) 与各分类数字统计一致性 | ✅ **已统一文案** |

---

## 二、各项修复与优化细节

### 1. 【P1-1】旧 Socket 断开竞态防护 (`server.js`)
- **成因**：玩家在移动端网络切换（4G与Wi-Fi切换）或页面刷新时，新连接先建立并在 `join_room` 中更新 `player.id = socket.id` 并清除 `offlineTimer`。随后旧连接关闭触发 `disconnect`，旧 socket 的闭包内 `currentPlayerToken` 依然指向该玩家。由于未判断 `player.id === socket.id`，已失效的旧 socket 给正在活跃的玩家挂上了 90 秒的 `offlineTimer`，导致 90 秒后活跃玩家被幽灵移除且房主易主。
- **改动**：在 `socket.on('disconnect')` 中加入判断：若 `player.id !== socket.id`，说明该连接已被更新的活跃连接取代，直接忽略退出，不挂载离线定时器。

### 2. 【P1-2】合法持有 `reconnectSecret` 的重连接管 (`server.js`)
- **成因**：原逻辑在校验 `reconnectSecret` 之前就无条件执行了 `occupiedSocket.connected && !player.offlineTimer -> player = null`，导致合法玩家在页面刷新、原 socket 尚未完成 TCP 挥手时，即便出示了机密 `reconnectSecret` 仍被判定为冒名顶替，被迫降级为新玩家 `(2)` 并丢失原席位手牌、得分与角色。
- **改动**：优化接管分支——若客户端出示的 `reconnectSecret` 与席位完全吻合，主动强制断开旧 socket（`occupiedSocket.disconnect(true)`）并允许接管席位；仅在无密钥或密钥错误且旧连接存活时阻断接管。

### 3. 【P2-1】对战类游戏仅剩单人时的胜负自愈结算 (`games/wordBomb.js`, `games/bombRoulette.js`, `games/uno.js`)
- **成因**：在词汇炸弹、拆弹轮盘赌与 UNO 牌中，当对手中途全员离开仅剩 1 名存活玩家时，原 `onPlayerRemoved` 未做 `alive <= 1` 或 `count <= 1` 判定。词弹会将炸弹交给最后 1 人直至其倒计时自爆判平局，拆弹会逼迫单人继续剪线直至踩雷自爆，UNO 会让单人无限自己出牌。
- **改动**：在三款引擎的 `onPlayerRemoved` 钩子中增加幸存者立即结算机制：仅剩 1 人时立即清理计时器并调用 `endGame` 判定其胜出。

### 4. 【P2-2】全量 16 款引擎补齐 `onPlayerRemoved` 契约 (`games/*.js`)
- **成因**：`cubeCount`、`flashCounter`、`holdFive`、`perfectSlice`、`math24` 5 款游戏引擎原先未导出 `onPlayerRemoved`。在竞猜/下刀/按压等全员提交阶段，若未作答玩家退出，无法触发 `allAnswered`，导致全房其他已答玩家被迫等待完整的 10~12 秒倒计时结束，且全员退出时定时器持续空转。
- **改动**：为上述 5 款引擎统一编写并导出 `onPlayerRemoved(room, removedIndex, io, broadcastRoom)`，清理已离场玩家的作答记录，若在房全员均已作答则立即触发 `endRound`，若全员离开则清空定时器重置大厅。

### 5. 【P2-3】WebRTC TURN 凭据租户隔离 (`server.js`)
- **成因**：`joined_successfully` 下发 `iceServers` 时未传入参数，导致 `getIceServers(userToken)` 降级为默认的 `'guest'`，无法做到基于玩家身份隔离的短效凭据。
- **改动**：改为 `getIceServers(player.token)`，每个在房玩家分配独立的 RFC 5766 用户名。

### 6. 【P3-1】你画我猜选词弹窗 DOM XSS 加固 (`public/games/drawGuess.client.js`)
- **成因**：选词弹窗中直接将 `word` 拼入 `innerHTML`。若房主配置包含特殊 HTML 字符的自定义词，会造成 DOM 注入。
- **改动**：统一使用 `(window.escapeHtml || (s => s))(word)` 进行实体转义。

### 7. 【P3-2】游戏分类统计文案校准 (`public/index.html`)
- **成因**：下线 3 款游戏后游戏总数变为 16 款，但分类导航栏仍写着“全部 (19)”。
- **改动**：校准为“全部 (16)”，经典 (5)、手速 (5)、益智 (6)。

---

## 三、自动化测试与回归验证

执行本地全套测试套件：
- `tests/unit/fsm_engine.test.js`：5/5 passed (增量 Diff 与 JSON 兼容性测试)
- `tests/unit/engine_core.test.js`：17/17 passed (包含几A几B弱序测试、旧 Socket 竞态测试、密钥接管测试)
- `tests/unit/engine_contract.test.js`：4/4 passed (全部 16 款引擎 getPublicState/initRoomState/onPlayerRemoved 严格契约断言)
- `tests/unit/player_removal.test.js`：22/22 passed (覆盖全量引擎离场自愈、单人存活终局与记录清理)
- `tests/unit/voice_signaling.test.js`：6/6 passed (WebRTC 信令与中继测试)
- `tests/unit/new_brain_games.test.js`：5/5 passed (脑力类小游戏规则与题库测试)
- `tests/unit/full_games_e2e.test.js`：16/16 passed (全量 16 款小游戏生命周期完整 E2E 测试)
- `tests/ux_cdp_watchdog.js`：5/5 passed (体验级看门狗：大画幅、光影对比度、颁奖台、插件渲染、参数联动)

**测试总计：75 项单元测试 + 5 项看门狗测试全部通过，0 失败，0 告警。**
