/* 掼蛋网上赛事 · 游戏核心逻辑（四人 + 六人） */
const { query, queryOne } = require('../db/init');
const { sortHand }        = require('../utils/cards');
const {
  detectType, canBeat, settle, removeCards, computeTribute4p,
  detectType6p, canBeat6p, settle6p, computeTribute6p
} = require('../utils/cardTypes');
const { pickBotPlay, pickReturnCard } = require('../utils/bot');
const { saveRound } = require('../utils/botRecord');
const botFill = require('./botFill');
const { startWatchdog, soft } = require('./watchdog');
const { buildTributeJson } = require('../utils/tribute');
const gameStates = require('./gameState');

/* ─── 回合计时配置（阶段九：断线重连稳定性）──────────
   在线玩家 30 秒 / 掉线玩家 12 秒；超时自动托管
*/
const TURN_SECONDS       = 25;   // 常规回合：第一家出牌后每回合 25 秒
const FIRST_TURN_SECONDS = 60;   // 开局第一手：留 60 秒理牌（第一张牌出去后转 25 秒）
const DC_TURN_SECONDS    = 8;    // 掉线托管：AI 约 8 秒接替出牌，尽快推进对局
const TRIBUTE_SECONDS    = 20;   // 供牌/还牌：玩家 20 秒不操作则系统按规则自动供/还
const TAKEOVER_GRACE_MS  = 40 * 1000;  // 退出/掉线满 40 秒 → 转机器人托管
/* 提前收局展示时长：双下/三下(头游整队先出完)或只剩末游一人时，胜负已定，没必要逼剩下的
   人继续打完——直接把他们手里剩的牌摊开给全场看 10 秒，再进结算/重新发牌。 */
const LAST_PLAY_MS       = 15000;   // 先让最后一手牌在桌面上停留 15 秒
const REVEAL_DISPLAY_MS  = 10000;   // 再摊开下游的牌 10 秒，然后结算

/* ─── 初始化游戏状态 ─────────────────────────────── */
function initGameState(roomCode, roundId, roomId, seats, hands, levelTeam1, levelTeam2, gameMode, bankerTeam) {
  bankerTeam = bankerTeam || 1;
  const levelCard = bankerTeam === 2 ? levelTeam2 : levelTeam1;   // 级牌=坐庄方级数
  const state = {
    roomCode, roundId, roomId, gameMode,
    levelTeam1, levelTeam2, bankerTeam, levelCard,
    seats,           // [{ seat, team, playerId, name, socketId? }]
    hands: Object.assign({}, hands),
    turnSeat:     seats[0].seat,
    leadSeat:     seats[0].seat,
    lastPlay:     null,
    passCount:    0,
    finishOrder:  [],
    totalPlayers: seats.length,
    tributePhase: null,   // 仅六人赛事使用
    disconnected: new Set(), // 掉线的座位号集合（阶段九）
    graceTimers:  {},     // seat -> 40 秒宽限计时器句柄（到点转机器人托管）
    turnTimer:    null,   // setTimeout 句柄
    turnDeadline: 0,      // 当前回合截止时间戳（毫秒）
    createdAt:    Date.now(),   // 看门狗用：发牌时刻
    turnDue:      0,            // 看门狗用：本手最迟应推进的时刻
    firstMove:    true,   // 开局第一手（用于40秒看牌时间）
    seatPlays:    {},     // 各座位最近一手 { seat: {cards,label} | {pass:true} }
    seatLastType: {},     // 座位→最近一次实际出牌的 playType.type，不清空(供辅助手参考队友出牌习惯)
    playLog:      []      // 本局完整出牌历史 { seat, cards }，不清空，供记牌器/残局判定使用
  };
  gameStates.set(roomCode, state);
  return state;
}

/* ─── 辅助：下一个未出完的座位 ───────────────────── */
function nextSeat(currentSeat, seats, finishOrder) {
  const doneSeats = new Set(finishOrder.map(f => f.seat));
  const nums = seats.map(s => s.seat).sort((a, b) => a - b);
  const cur  = nums.indexOf(currentSeat);
  for (let i = 1; i <= nums.length; i++) {
    const s = nums[(cur + i) % nums.length];
    if (!doneSeats.has(s)) return s;
  }
  return currentSeat;
}

/* 接风：从 fromSeat 往下家方向找"最近的、仍在打的同队队友"座位；找不到返回 null。
   四人=对家(座位+2)，六人=下一个同队队友。用于走牌者赢墩后把先出权交给同队接风。*/
function nextTeammateSeat(fromSeat, seats, finishOrder) {
  const doneSeats = new Set(finishOrder.map(f => f.seat));
  const teamOf = {};
  seats.forEach(s => { teamOf[s.seat] = s.team; });
  const myTeam = teamOf[fromSeat];
  const nums = seats.map(s => s.seat).sort((a, b) => a - b);
  const cur  = nums.indexOf(fromSeat);
  for (let i = 1; i <= nums.length; i++) {
    const s = nums[(cur + i) % nums.length];
    if (doneSeats.has(s)) continue;        // 跳过已走完的人
    if (teamOf[s] !== myTeam) continue;    // 跳过对手
    return s;                              // 顺时针最近的同队活人
  }
  return null;
}

/* ══════════════════════════════════════════════════════
 * 回合计时器（阶段九核心：避免掉线/挂机永久卡死）
 * ══════════════════════════════════════════════════════ */
function clearTurnTimer(state) {
  if (state && state.turnTimer) {
    clearTimeout(state.turnTimer);
    state.turnTimer = null;
  }
}

/* ── 供牌/还牌 10 秒计时：玩家忘记点/离开时，到点系统按规则自动供还，杜绝卡死 ── */
function clearTributeTimer(state) {
  if (state && state.tributeTimer) { clearTimeout(state.tributeTimer); state.tributeTimer = null; }
}
function armTributeTimer(io, state) {
  clearTributeTimer(state);
  if (!state || !state.tributePhase) return;
  const hasPending = state.tributePhase.exchanges.some(e => e.stage === 'give' || e.stage === 'return');
  if (!hasPending) return;
  state.tributeDeadline = Date.now() + TRIBUTE_SECONDS * 1000;
  io.to(state.roomCode).emit('tribute:timer', {
    deadline: state.tributeDeadline, seconds: TRIBUTE_SECONDS
  });
  state.tributeTimer = setTimeout(() => {
    onTributeTimeout(io, state).catch(e => console.error('[tribute_timeout]', e.message));
  }, TRIBUTE_SECONDS * 1000);
}
/* 候选里随机挑一张——供牌方超时未选时，"没有大小王(比如手里并列的都是级牌)"这种平手候选
   不该总固定选同一张，随机才公平；只有一张候选时随机等于就是那张，行为不变。 */
function _randomOf(arr) {
  if (!arr || !arr.length) return null;
  return arr[Math.floor(Math.random() * arr.length)];
}

/* 到点：把当前所有待办的供/还各推进一步（不论是否在线），再续 10 秒给新产生的还供。
   ⚠️ 死锁防线：每一笔供/还都单独 try/catch，某一笔意外出错(理论不应发生，但比如手牌
   数据异常)绝不能连累同批次里其它玩家的供还也跟着卡住；最外层用 finally 保证不管前面
   有没有出错，只要进贡阶段还在，10秒计时器必定重新武装——不会出现"超时处理器自己抛错、
   导致以后再也没有下一次超时"这种永久卡死。 */
async function onTributeTimeout(io, state) {
  if (gameStates.get(state.roomCode) !== state || !state.tributePhase) return;
  try {
    const returnsToDo = state.tributePhase.exchanges.filter(e => e.stage === 'return');
    const givesToDo   = state.tributePhase.exchanges.filter(e => e.stage === 'give');
    for (const ex of returnsToDo) {
      if (!state.tributePhase) break;
      try {
        const card = _botReturnCard(state.hands[String(ex.receiverId)] || [], state);
        if (card) await applyTributeReturn(io, state, ex.receiverId, card);
      } catch (e) { console.error('[tribute_timeout:return]', e.message); }
    }
    for (const ex of givesToDo) {
      if (!state.tributePhase) break;
      try {
        const cands = (ex.giveCandidates && ex.giveCandidates.length) ? ex.giveCandidates : [ex.mustGiveCard];
        const card = _randomOf(cands);
        if (card) await applyTributeGive(io, state, ex.giverId, card);
      } catch (e) { console.error('[tribute_timeout:give]', e.message); }
    }
  } finally {
    if (gameStates.get(state.roomCode) === state && state.tributePhase) {
      await driveTributeBots(io, state).catch(e => console.error('[tribute_timeout:bots]', e.message));   // 代供之后轮到机器人还 → 立即接上
      armTributeTimer(io, state);
    }
  }
}

function isSeatDisconnected(state, seat) {
  return state.disconnected && state.disconnected.has(seat);
}
/* 由机器人出牌的座位：掉线托管 或 补位机器人 */
function isBotDriven(state, seat) {
  return isSeatDisconnected(state, seat) || state.seats.some(s => s.seat === seat && s.bot);
}
function isPlayerSeatDisconnected(state, playerId) {
  const s = state.seats.find(x => x.playerId === playerId);
  return s ? isBotDriven(state, s.seat) : false;
}

/* ── 40 秒宽限托管：玩家退出/掉线后先给 40 秒回来，到点才转机器人托管 ──
   期间牌局照常推进（轮到该座位则由超时逻辑代打），满 40 秒标记为托管。*/
function scheduleTakeover(io, state, seat) {
  if (!state.graceTimers) state.graceTimers = {};
  if (state.graceTimers[seat] || isSeatDisconnected(state, seat)) return;
  /* 先给 40 秒宽限（座位仍显示在线、鲜艳）；到点才转机器人托管并置灰 */
  state.graceTimers[seat] = setTimeout(() => {
    state.graceTimers && delete state.graceTimers[seat];
    applyTakeover(io, state, seat).catch(e => console.error('[takeover]', e.message));
  }, TAKEOVER_GRACE_MS);
}
function cancelTakeover(state, seat) {
  if (state.graceTimers && state.graceTimers[seat]) {
    clearTimeout(state.graceTimers[seat]);
    delete state.graceTimers[seat];
  }
}
function clearAllGraceTimers(state) {
  if (!state.graceTimers) return;
  for (const k of Object.keys(state.graceTimers)) clearTimeout(state.graceTimers[k]);
  state.graceTimers = {};
}
/* 宽限到点：正式转机器人托管。全部座位托管→立即关房；进贡阶段→驱动机器人供还；轮到该座位→缩短计时尽快代打。*/
async function applyTakeover(io, state, seat) {
  if (gameStates.get(state.roomCode) !== state) return;
  if (isSeatDisconnected(state, seat)) return;
  state.disconnected.add(seat);
  const seatObj = state.seats.find(s => s.seat === seat);
  io.to(state.roomCode).emit('game:player_connection', {
    seat, name: seatObj ? seatObj.name : '', connected: false
  });
  /* 全部座位掉线(全AI托管) → 立即关闭房间、不再进人 */
  if (state.seats.every(s => isBotDriven(state, s.seat))) {      // 含补位机器人：真人都走了就收桌
    await closeAbandonedRoom(io, state);
    return;
  }
  if (state.tributePhase) {
    await driveTributeBots(io, state);          // 供牌/还供阶段：机器人自动接替
  } else if (state.turnSeat === seat && state.turnTimer) {
    startTurnTimer(io, state);                  // 正轮到 → 缩短为托管计时
  }
  broadcastState(io, state);
}

/* 启动/重置当前回合计时器 */
function startTurnTimer(io, state) {
  clearTurnTimer(state);
  if (!state) return;
  /* 进贡阶段、已结束（只剩末游）不计时 */
  if (state.tributePhase) return;
  if (state.finishOrder.length >= state.totalPlayers - 1) return;

  const dc   = isSeatDisconnected(state, state.turnSeat);
  const secs = dc ? DC_TURN_SECONDS : (state.firstMove ? FIRST_TURN_SECONDS : TURN_SECONDS);
  state.turnDeadline = Date.now() + secs * 1000;

  io.to(state.roomCode).emit('game:turn_timer', {
    turnSeat: state.turnSeat,
    deadline: state.turnDeadline,
    seconds:  secs
  });

  const waitMs = state.seats.some(s => s.seat === state.turnSeat && s.bot) ? Math.min(botFill.thinkMs(state), secs * 1000) : secs * 1000;
  state.turnDue   = Date.now() + waitMs;
  state.turnTimer = setTimeout(() => {
    onTurnTimeout(io, state).catch(e => {
      console.error('[turn_timeout]', e && e.message);
      return forceTurn(io, state);                 // 出牌判断意外报错 → 立刻用最保守的出法推进，绝不停在这一手
    }).catch(e => console.error('[turn_timeout:force]', e && e.message));   // 仍失败 → 看门狗继续接手
  }, waitMs);
}

/* 先出兜底：手里最小的一张单牌（单牌永远是合法先出）。保证先出方一定能出、绝不冻结。 */
function smallestSingleLead(state, seatObj) {
  const h = sortHand(state.hands[String(seatObj.playerId)] || []);
  return h.length ? [h[0]] : null;
}
/* 强制跳过当前回合（最后兜底，任何情况都不让牌桌卡死） */
async function forceSkipTurn(io, state, seatObj) {
  state.turnSeat = nextSeat(seatObj.seat, state.seats, state.finishOrder);
  delete state.seatPlays[state.turnSeat];
  await persistState(state);
  broadcastState(io, state);
  startTurnTimer(io, state);
}

/* 超时处理：托管座位→AI 接替出牌选择；在线玩家挂机→有上家牌自动不出、先出自动最小单张。
   核心保证：无论哪条分支，回合一定推进（出牌 / 不出 / 兜底最小单张 / 强制跳过），绝不冻结。 */
async function onTurnTimeout(io, state) {
  /* 防止对已被替换/结束的旧 state 触发 */
  if (gameStates.get(state.roomCode) !== state) return;
  const seatObj = state.seats.find(s => s.seat === state.turnSeat);
  if (!seatObj) return;

  const disconnected = isBotDriven(state, state.turnSeat);

  if (state.lastPlay) {
    /* 有上家牌：AI 尝试压过；压不过或非托管挂机 → 自动不出。始终推进。 */
    if (disconnected) {
      const botCards = pickBotPlay(state, seatObj);
      if (botCards && botCards.length) {
        const r = await applyPlay(io, state, seatObj.playerId, botCards, true);
        if (r && r.error) await applyPass(io, state, seatObj.playerId, true);
      } else {
        await applyPass(io, state, seatObj.playerId, true);
      }
    } else {
      await applyPass(io, state, seatObj.playerId, true);
    }
    return;
  }

  /* 先出方（无上家牌）：一定要出牌，绝不能什么都不做导致冻结 */
  let lead = pickBotPlay(state, seatObj);
  if (!lead || !lead.length) lead = smallestSingleLead(state, seatObj);   // 兜底最小单张
  if (lead && lead.length) {
    const r = await applyPlay(io, state, seatObj.playerId, lead, true);
    if (r && r.error) {
      /* 连最小单张都被判无效（理论不可能）→ 再退化为最小单张一次，仍失败则强制跳过 */
      const s2 = smallestSingleLead(state, seatObj);
      const r2 = s2 ? await applyPlay(io, state, seatObj.playerId, s2, true) : { error: 'empty' };
      if (r2 && r2.error) await forceSkipTurn(io, state, seatObj);
    }
  } else {
    /* 先出方手里没有牌（理论不可能，先出方必未打完）→ 强制跳过防冻结 */
    await forceSkipTurn(io, state, seatObj);
  }
}

/* 最后兜底：不依赖机器人策略，直接推进当前这一手 —— 能不出就不出；领出则出最小单张；再不行就跳过这家 */
async function forceTurn(io, state) {
  if (gameStates.get(state.roomCode) !== state || state.tributePhase || state.settling) return;
  if (state.finishOrder.length >= state.totalPlayers - 1) return;
  const s = state.seats.find(x => x.seat === state.turnSeat);
  if (s && state.lastPlay) { const r = await applyPass(io, state, s.playerId, true); if (r.ok) return; }
  const hand = s ? sortHand(state.hands[String(s.playerId)] || []) : [];
  if (hand.length && !state.lastPlay) { const r = await applyPlay(io, state, s.playerId, [hand[hand.length - 1]], true); if (r.ok) return; }
  state.turnSeat = nextSeat(state.turnSeat, state.seats, state.finishOrder);
  delete state.seatPlays[state.turnSeat];
  await persistState(state);
  broadcastState(io, state);
  startTurnTimer(io, state);
}

/* 进贡卡住的兜底：没供的不供了；供了没还的，还一张最小的牌 */
async function forceTribute(io, state) {
  const tp = state.tributePhase;
  if (gameStates.get(state.roomCode) !== state || !tp) return;
  clearTieTimers(state);
  for (const ex of tp.exchanges) {
    if (ex.stage !== 'return') continue;
    const recv = state.hands[String(ex.receiverId)] || [], giver = state.hands[String(ex.giverId)] || [];
    const back = _botReturnCard(recv, state) || sortHand(recv).pop();
    recv.splice(recv.indexOf(back), 1, ex.tributeCard); giver.push(back);
    ex.returnCard = back;
    emitHand(io, state, ex.receiverId, recv); emitHand(io, state, ex.giverId, giver);
  }
  tp.exchanges.forEach(ex => { ex.stage = 'done'; });
  await finalizeTribute(io, state);
}

/* ─── 广播游戏状态 ────────────────────────────────── */
function broadcastState(io, state) {
  const handCounts = {};
  for (const [pid, h] of Object.entries(state.hands)) handCounts[pid] = h.length;
  /* 每个座位在线状态（阶段九）*/
  const connected = {};
  for (const s of state.seats) connected[s.seat] = !isSeatDisconnected(state, s.seat);
  /* 座位被局中顶替(remapSeatOwner)后，已经在场的其它玩家客户端不会自己再去请求一次
     game:hand，本地缓存的座位名字/playerId 就会一直停留在旧玩家上，直到刷新页面才会
     更新——这里把最新的座位归属也一起广播出去，客户端据此立即刷新座位框昵称，
     不用等重连/刷新才能看到新玩家的名字。 */
  const seatOwners = state.seats.map(s => ({
    seat: s.seat, team: s.team, playerId: s.playerId, name: s.name
  }));
  io.to(state.roomCode).emit('game:state', {
    turnSeat:    state.roundOver ? 0 : state.turnSeat,      // 本局已定胜负：不再轮到任何人，客户端收起出牌按钮
    roundOver:   !!state.roundOver,
    leadSeat:    state.leadSeat,
    lastPlay:    state.lastPlay ? {
      seat:  state.lastPlay.seat,
      name:  state.lastPlay.name,
      cards: state.lastPlay.cards,
      label: state.lastPlay.playType.label
    } : null,
    handCounts,
    finishOrder:  state.finishOrder,
    connected,
    turnDeadline: state.turnDeadline || 0,
    passCount:    state.passCount || 0,
    seatPlays:    state.seatPlays || {},     // 各座位最近一手（贴座位显示）
    seatOwners                                // 各座位当前归属(座位被顶替后立即刷新昵称用)
  });
}

/* ─── 持久化到 DB ─────────────────────────────────── */
async function persistState(state) {
  await soft(query(
    `UPDATE gdo_rounds SET current_hands_json=$1, turn_state_json=$2 WHERE id=$3`,
    [
      JSON.stringify(state.hands),
      JSON.stringify({
        turnSeat:    state.turnSeat,
        leadSeat:    state.leadSeat,
        lastPlay:    state.lastPlay,
        passCount:   state.passCount,
        finishOrder: state.finishOrder,
        playLog:     state.playLog      // 服务重启后机器人仍能接着记牌
      }),
      state.roundId
    ]
  ), 'persistState');
}

/* ─── 从 DB 重建状态 ─────────────────────────────── */
const rebuilding = new Map();   // roomCode -> Promise：重启后多人同时重连，只重建一次，避免各拿各的牌局
function rebuildOnce(io, roomCode, seat, round) {
  let p = rebuilding.get(roomCode);
  if (!p) {
    p = rebuildState(roomCode, seat, round).then(st => {
      st.firstMove = !st.playLog.length;
      st.seats.forEach(s => { if (!s.bot) scheduleTakeover(io, st, s.seat); });   // 重启后没回来的人：40 秒后转托管(回来时自动取消)
      return st;
    }).finally(() => rebuilding.delete(roomCode));
    rebuilding.set(roomCode, p);
  }
  return p;
}
async function rebuildState(roomCode, seat, round) {
  const allSeats = await query(`
    SELECT s.seat, s.team, s.player_id AS "playerId", p.display_name AS name,
           (p.is_bot IS TRUE AND p.player_token LIKE 'botfill:%') AS bot
    FROM gdo_seats s JOIN gdo_players p ON p.id = s.player_id
    WHERE s.room_id=$1 ORDER BY s.seat
  `, [seat.room_id]);

  const rawHands = round.current_hands_json || round.hands_json;
  const hands    = typeof rawHands === 'string' ? JSON.parse(rawHands) : rawHands;
  const ts       = round.turn_state_json || {};

  const state = initGameState(
    roomCode, round.id, seat.room_id, allSeats, hands,
    seat.level_team1, seat.level_team2, seat.game_mode, seat.banker_team
  );
  if (ts.turnSeat)    state.turnSeat    = ts.turnSeat;
  if (ts.leadSeat)    state.leadSeat    = ts.leadSeat;
  if (ts.lastPlay)    state.lastPlay    = ts.lastPlay;
  if (ts.passCount)   state.passCount   = ts.passCount;
  if (ts.finishOrder) state.finishOrder = ts.finishOrder;
  if (Array.isArray(ts.playLog)) state.playLog = ts.playLog;
  return state;
}

/* ─── A级回退计算（六人赛事）────────────────────────
   若队友（非头游）是末游，则该队累计"A级不过"次数+1
   连续3次后：对方头游→退2级；己方头游+1→退3级
*/
/* ─── 过A / A级不过 规则（四人六人统一）────────────
   · 冲A方必须是本局"受供方"（=上一局的胜方/本局庄家 state.bankerTeam）——用自己的级牌打这一局，
     才算真正在"defending/冲击"自己的A级。若A队本局其实是进贡方(上一局输了、不是庄家)，
     即使本局赢了也不算冲A这一次——不算过、也不占用/消耗冲关次数，等真正轮到他们坐庄那一局才算。
   · 受供方本局头游、且队友未垫底(delta≥2=双上/头游+三游 等) → 过A成功，整盘完成，两队从2重开、胜局+1。
     六人同理：头游队无人垫底(delta≥2)才算过A。
   · 受供方本局没能"头游且不垫底"(delta==1头游+末游，或本方根本没拿头游) → A级失败+1；累计满3退回2(计数清零)。
   2026-09-10 用户报告实例修复：蓝方在A、头游+三游(delta=2)获胜，但蓝方当时是进贡方(非受供方)，
   旧逻辑只看 delta 没查庄家身份，误判成过A、整盘错误重开+误加胜局。
   返回 { newLv1, newLv2, aFail1, aFail2, guoA }
*/
function applyAWinRule(state, result, a1, a2) {
  const preLv  = { 1: state.levelTeam1, 2: state.levelTeam2 };
  const winner = result.winnerTeam;
  const banker = state.bankerTeam;
  const newLv  = { 1: result.newLv1, 2: result.newLv2 };
  const fails  = { 1: a1, 2: a2 };
  let guoA = false;

  if (preLv[winner] === 14 && winner === banker && result.delta >= 2) {
    guoA = true; newLv[1] = 2; newLv[2] = 2; fails[1] = 0; fails[2] = 0;
  } else {
    /* 只有"本局是受供方(庄家)、且本局开始时在A"的那一队才评估冲关成败；
       进贡方(非庄家)哪怕这局在A也不评估——这局根本不是它的冲A局。 */
    [1, 2].forEach(function (t) {
      if (preLv[t] === 14 && t === banker) {
        let f = fails[t] + 1;
        if (f >= 3) { newLv[t] = 2; f = 0; }
        fails[t] = f;
      }
    });
  }
  return { newLv1: newLv[1], newLv2: newLv[2], aFail1: fails[1], aFail2: fails[2], guoA };
}

/* ─── 四人赛事结算 ──────────────────────────────── */
async function finishRound(io, state) {
  const result = settle(state.finishOrder, state.levelTeam1, state.levelTeam2);
  const room = await queryOne('SELECT a_fails_team1, a_fails_team2, room_type FROM gdo_rooms WHERE room_code=$1', [state.roomCode]);
  const adj = applyAWinRule(state, result, parseInt(room.a_fails_team1 || 0), parseInt(room.a_fails_team2 || 0));
  result.newLv1 = adj.newLv1; result.newLv2 = adj.newLv2; result.guoA = adj.guoA;

  /* 四人进贡（写入下局使用；过A重开则不进贡）。
     控制台「是否进贡」设为 NO 时：不供不还，改由本局头游先出（buildTributeJson 内处理）。*/
  const tributeJson = await buildTributeJson(state, result, adj, '4p', room.room_type, computeTribute4p);

  await _writeRoundResult(io, state, result, false, adj.aFail1, adj.aFail2, tributeJson);
}

/* ─── 六人赛事结算 ──────────────────────────────── */
async function finishRound6p(io, state) {
  const result = settle6p(state.finishOrder, state.levelTeam1, state.levelTeam2);
  const room = await queryOne('SELECT a_fails_team1, a_fails_team2 FROM gdo_rooms WHERE room_code=$1', [state.roomCode]);
  const adj = applyAWinRule(state, result, parseInt(room.a_fails_team1 || 0), parseInt(room.a_fails_team2 || 0));
  result.newLv1 = adj.newLv1; result.newLv2 = adj.newLv2; result.guoA = adj.guoA;

  /* 进贡信息（写入下局使用；过A重开则不进贡）*/
  const tributeInfo = adj.guoA ? { exchanges: [] } : computeTribute6p(state.finishOrder, result.winnerTeam);
  const tributeJson = tributeInfo.exchanges.length > 0
    ? JSON.stringify({ ...tributeInfo, delta: result.delta })
    : null;

  await _writeRoundResult(io, state, result, true, adj.aFail1, adj.aFail2, tributeJson);
}

/* 结算写库失败 → 隔 3 秒重试，最多 6 次；始终不行就关房让大家离开，绝不停在摊牌画面 */
async function finishSafely(io, state) {
  if (state.settling) return;
  state.settling = true;
  for (let i = 1; i <= 90; i++) {      // 约 3 分钟：数据库短暂中断不能误关正常牌桌；房间已关则下一行立即退出
    if (gameStates.get(state.roomCode) !== state) return;
    try { return await (state.gameMode === '6p' ? finishRound6p(io, state) : finishRound(io, state)); }
    catch (e) { console.error(`[结算] ${state.roomCode} 第 ${i} 次失败：`, e && e.message); }
    await new Promise(r => setTimeout(r, 2000));
  }
  await closeAbandonedRoom(io, state);
}

/* ─── 公共写库逻辑 ──────────────────────────────── */
async function _writeRoundResult(io, state, result, is6p, new1 = 0, new2 = 0, tributeJson = null) {
  clearTurnTimer(state);
  if (!state.recorded) { state.recorded = true; saveRound(state, result); }   // 匿名牌谱(供机器人复盘训练)；内部吞掉一切异常，不影响结算
  await query(`
    UPDATE gdo_rounds
    SET finish_order=$1, winner_team=$2, result_type=$3,
        level_delta=$4, level_team1_after=$5, level_team2_after=$6,
        finished_at=NOW(), current_hands_json=NULL, turn_state_json=NULL
    WHERE id=$7
  `, [
    state.finishOrder.map(f => f.playerId),
    result.winnerTeam, result.resultType, result.delta,
    result.newLv1, result.newLv2, state.roundId
  ]);

  const guoAWin1 = (result.guoA && result.winnerTeam === 1) ? 1 : 0;
  const guoAWin2 = (result.guoA && result.winnerTeam === 2) ? 1 : 0;
  await query(`
    UPDATE gdo_rooms
    SET level_team1=$1, level_team2=$2, status='waiting',
        a_fails_team1=$3, a_fails_team2=$4, tribute_json=$5, banker_team=$6,
        wins_team1=wins_team1+$7, wins_team2=wins_team2+$8
    WHERE room_code=$9 AND status='playing'      /* 上次其实已写入、只是回执丢了：重试不得重复累计 */
  `, [result.newLv1, result.newLv2, new1, new2, tributeJson, result.winnerTeam, guoAWin1, guoAWin2, state.roomCode]);

  /* 到这里比分已落库；以下都是附带统计，失败只记日志，不影响续局 */
  await soft(query(`UPDATE gdo_seats SET is_ready=FALSE WHERE room_id=$1`, [state.roomId]), 'reset ready');

  /* 原来是每个玩家一条顺序 UPDATE（四人房最多4次往返），改成两条批量 UPDATE——
     每局结算都会跑一次，房间越多同时结算越容易把 DB 连接池(默认max10)占满排队，
     压测(2026-09-26)已实测到并发房间数上升后单局耗时明显变长，这里先把最容易省的
     往返次数省掉。 */
  const allIds = state.finishOrder.map(f => f.playerId);
  /* 不更新机器人的行：机器人身份多桌共用，几桌同时结算、加锁顺序不同会造成数据库互相等待(死锁) */
  await soft(query(`UPDATE gdo_players SET games_played=games_played+1 WHERE id = ANY($1::int[]) AND is_bot IS NOT TRUE`, [allIds]), 'games_played');
  const winnerIds = state.finishOrder.filter(f => f.team === result.winnerTeam).map(f => f.playerId);
  if (winnerIds.length) {
    await soft(query(`UPDATE gdo_players SET games_won=games_won+1 WHERE id = ANY($1::int[]) AND is_bot IS NOT TRUE`, [winnerIds]), 'games_won');
  }

  const wrow = await soft(queryOne('SELECT wins_team1, wins_team2 FROM gdo_rooms WHERE room_code=$1', [state.roomCode]), 'wins');
  io.to(state.roomCode).emit('round:result', {
    finishOrder:  state.finishOrder,
    resultType:   result.resultType,
    winnerTeam:   result.winnerTeam,
    delta:        result.delta,
    newLv1:       result.newLv1,
    newLv2:       result.newLv2,
    guoA:         !!result.guoA,
    winsTeam1:    parseInt(wrow ? wrow.wins_team1 || 0 : 0),
    winsTeam2:    parseInt(wrow ? wrow.wins_team2 || 0 : 0),
    aFail1:       new1,
    aFail2:       new2,
    tributePending: !!tributeJson,
    /* 局间续局：客户端据此起 15 秒倒计时→round:autostart；过半掉线则提示"开放纳新" */
    majorityOffline: state.disconnected ? (state.disconnected.size * 2 > state.seats.length) : false
  });

  clearAllGraceTimers(state);
  if (gameStates.get(state.roomCode) === state) gameStates.delete(state.roomCode);
  /* 续局不能只靠玩家浏览器的 15 秒倒计时(切后台会停)：服务端到点兜底发下一局 */
  const filler = botFill.get('4p');
  if (filler) filler.ensureNext(io, state.roomCode, 20000);
}

/* ─── 四人进贡阶段初始化（由 matchmaking 调用）────
   交互式：贡者手动点最大牌 → 飞向受供 → 受供还贡(≤10、非逢人配)。
   抗贡：进贡方合计大王 ≥ 队伍人数(4人=2) → 整方抗贡，头游先出。 */
async function startTributePhase(io, roomCode, tributeInfo) {
  const state = gameStates.get(roomCode);
  if (!state) return false;

  /* 不进贡模式（控制台设 NO）：无供还，直接由本局头游先出（复用抗贡效果）*/
  if (tributeInfo && tributeInfo.noTribute) {
    const headObj = state.seats.find(s => s.playerId === tributeInfo.headPlayerId);
    if (headObj) { state.turnSeat = headObj.seat; state.leadSeat = headObj.seat; }
    state.tributePhase = null;
    await persistState(state);
    await soft(query(`UPDATE gdo_rooms SET tribute_json=NULL WHERE room_code=$1`, [roomCode]), 'clear tribute');
    io.to(roomCode).emit('game:starting', { roomCode, roundId: state.roundId });
    startTurnTimer(io, state);
    return true;
  }

  const headSeatObj = state.seats.find(s => s.playerId === tributeInfo.headPlayerId);
  const teamSize    = Math.floor(state.totalPlayers / 2);   // 4人=2

  /* 抗贡：进贡者手中「合计」大王 ≥ teamSize 即整方抗贡 */
  let totalBJ = 0;
  for (const ex of tributeInfo.exchanges) {
    const hand = state.hands[String(ex.giverId)] || [];
    totalBJ += hand.filter(c => c === 'BJ').length;
  }
  if (totalBJ >= teamSize) {
    /* 整方抗贡：无需进贡，直接由头游先出 */
    if (headSeatObj) { state.turnSeat = headSeatObj.seat; state.leadSeat = headSeatObj.seat; }
    state.tributePhase = null;
    await persistState(state);
    await soft(query(`UPDATE gdo_rooms SET tribute_json=NULL WHERE room_code=$1`, [roomCode]), 'clear tribute');
    io.to(roomCode).emit('tribute:resisted', {
      headPlayerId: tributeInfo.headPlayerId, threshold: teamSize
    });
    io.to(roomCode).emit('game:starting', { roomCode, roundId: state.roundId });
    startTurnTimer(io, state);
    return true;
  }

  /* 按各自最大牌(排除逢人配)排序贡者 → 最大者对应头游 */
  const wild = _wildCard(state.levelCard);
  const giversByTop = tributeInfo.exchanges.map(ex => {
    const hand       = state.hands[String(ex.giverId)] || [];
    const candidates = _maxGiveCandidates(hand, wild, state.levelCard);
    const mustGive   = candidates[0] || null;
    return { ...ex, mustGiveCard: mustGive, giveCandidates: candidates,
             topVal: mustGive ? _tributeVal(mustGive, state.levelCard) : 0 };
  }).sort((a, b) => b.topVal - a.topVal);

  const exchanges = [];
  let pendingCount = 0;
  let tributeLeadId = null;
  for (let i = 0; i < giversByTop.length; i++) {
    const g          = giversByTop[i];
    const receiverId = tributeInfo.exchanges[i] ? tributeInfo.exchanges[i].receiverId : null;
    if (!g.giverId || !receiverId || !g.mustGiveCard) continue;
    exchanges.push({
      giverId: g.giverId, receiverId, mustGiveCard: g.mustGiveCard,
      giveCandidates: g.giveCandidates || [],
      tributeCard: null, returnCard: null, resisted: false, stage: 'give'
    });
    pendingCount++;
    if (!tributeLeadId && receiverId === tributeInfo.headPlayerId) tributeLeadId = g.giverId;
  }

  if (pendingCount === 0) {
    if (headSeatObj) { state.turnSeat = headSeatObj.seat; state.leadSeat = headSeatObj.seat; }
    await persistState(state);
    await soft(query(`UPDATE gdo_rooms SET tribute_json=NULL WHERE room_code=$1`, [roomCode]), 'clear tribute');
    io.to(roomCode).emit('game:starting', { roomCode, roundId: state.roundId });
    startTurnTimer(io, state);
    return true;
  }

  /* 首出座位：
     a) 进贡最大的那张牌的贡牌方先出——exchanges 继承自 giversByTop 按贡牌大小降序排列，
        exchanges[0] 就是贡牌最大的人，不分双下还是单人进贡都适用；
     b) 双下且并列最大(比如都进贡级牌，大小相同、分不出谁更大)时，才退回"头游的下家"
        这条平手仲裁规则。旧版双下时无条件用"头游的下家"，完全没看谁贡的牌大——
        tributeLeadId 当时其实已经算出"贡给头游的那个人"却从未真正用来定 leadSeat，
        是遗留的半成品，这次一并接上。 */
  const isFullDown = pendingCount >= teamSize;
  const topVal      = _tributeVal(exchanges[0].mustGiveCard, state.levelCard);
  const tiedGivers  = exchanges.filter(e => _tributeVal(e.mustGiveCard, state.levelCard) === topVal);
  const tiedAtTop   = tiedGivers.length > 1;
  let leadSeat;
  if (isFullDown && tiedAtTop && headSeatObj) {
    leadSeat = nextSeat(headSeatObj.seat, state.seats, []);
  } else {
    const topGiver = state.seats.find(s => s.playerId === exchanges[0].giverId);
    leadSeat = topGiver ? topGiver.seat : (headSeatObj ? nextSeat(headSeatObj.seat, state.seats, []) : state.turnSeat);
  }

  /* 全下(双下/三下)且贡牌大小并列时，"谁的还供牌该配对给哪个进贡方"本就分不出大小；
     不再默默按名次兜底配对——两张(或更多)还供牌都还完后，交给这些并列的进贡方自己选
     (谁离头游名次更近谁先选，见 startTieResolve/armTieSchedule)。 */
  const tieGroup = (isFullDown && tiedAtTop) ? tiedGivers.map(e => e.giverId) : null;

  state.tributePhase = { exchanges, pendingCount, tributeLeadId, leadSeat, tieGroup,
                         tiePending: false, tieResolve: null,
                         headPlayerId: tributeInfo.headPlayerId };
  await persistState(state);

  /* 先让所有客户端发牌渲染本局新手牌（game:starting→request_hand→game:hand），
     再由各自 request_hand 顺带下发 tribute:phase，确保"先发牌→后供牌"，
     避免进贡界面盖在未发牌的等待桌面上、在残留旧手牌上供牌。*/
  io.to(roomCode).emit('game:starting', { roomCode, roundId: state.roundId });
  armTributeTimer(io, state);   // 起 10 秒供牌计时（忘点/离开→到点自动供还）
  return true;
}

/* 辅助：快速排名值 */
function _rankVal(card) {
  if (card === 'BJ') return 16;
  if (card === 'LJ') return 15;
  const m = { '2':2,'3':3,'4':4,'5':5,'6':6,'7':7,'8':8,'9':9,'T':10,'J':11,'Q':12,'K':13,'A':14 };
  return m[card.slice(1)] || 0;
}

/* 级数(2-14) → 牌面字符 */
function _rankChar(level) {
  return ({ 10:'T', 11:'J', 12:'Q', 13:'K', 14:'A' })[level] || String(level);
}
/* 逢人配(红桃级牌) 代码，如级牌为2 → 'H2' */
function _wildCard(levelCard) {
  return levelCard ? ('H' + _rankChar(levelCard)) : null;
}
/* 进贡大小：大王 > 小王 > 级牌 > A > K … （级牌抬到仅次于王，逢人配另行豁免）*/
function _tributeVal(card, level) {
  if (card === 'BJ') return 17;
  if (card === 'LJ') return 16;
  const rv = _rankVal(card);
  if (level && rv === level) return 15;     // 级牌：高于 A(14)、仅次于王
  return rv;
}
/* 进贡候选：抬级后最大点数那一档的全部牌，排除逢人配(红桃级牌)。
   平手多张时供牌方可任选其一；仅一张时=强制那张。极端全为逢人配才回退。*/
function _maxGiveCandidates(hand, wild, level) {
  const pool = hand.filter(c => c !== wild);
  const src  = pool.length ? pool : hand;
  if (!src.length) return [];
  let top = -1;
  src.forEach(c => { const v = _tributeVal(c, level); if (v > top) top = v; });
  return src.filter(c => _tributeVal(c, level) === top);
}
/* 进贡应交的牌：候选里的第一张（供默认/兼容用）*/
function _maxGiveCard(hand, wild, level) {
  return _maxGiveCandidates(hand, wild, level)[0] || null;
}

/* 机器人还贡：委托 utils/bot.js 的 pickReturnCard(优先还"孤立单张"，不拆己方已成型的对子/三张) */
function _botReturnCard(hand, state) {
  return pickReturnCard(hand, state.levelCard, state.gameMode === '6p');
}

/* 私发某玩家最新手牌（仅当其 socket 在线）*/
function emitHand(io, state, playerId, hand) {
  const s = state.seats.find(x => x.playerId === playerId);
  if (s && s.socketId) io.to(s.socketId).emit('game:hand_update', { hand: sortHand(hand) });
}

/* ── 进贡核心：供牌（socket 处理器与机器人托管共用）── */
async function applyTributeGive(io, state, giverId, card) {
  if (!state.tributePhase) return { error: '非进贡阶段' };
  const ex = state.tributePhase.exchanges.find(e => e.stage === 'give' && e.giverId === giverId);
  if (!ex) return { error: '您无需进贡或已完成' };
  const cands = (ex.giveCandidates && ex.giveCandidates.length) ? ex.giveCandidates : [ex.mustGiveCard];
  if (cands.indexOf(card) < 0) return { error: '必须进贡您手中最大的牌' };
  const hand = state.hands[String(giverId)] || [];
  if (!hand.includes(card)) return { error: '牌不在手中' };

  const newHand = [...hand];
  newHand.splice(newHand.indexOf(card), 1);
  state.hands[String(giverId)] = newHand;
  ex.tributeCard = card;
  ex.stage       = 'return';
  await persistState(state);

  emitHand(io, state, giverId, newHand);
  io.to(state.roomCode).emit('tribute:card_flew', {
    giverId: ex.giverId, receiverId: ex.receiverId, tributeCard: card
  });
  return { ok: true };
}

/* ── 还贡核心：还牌(≤10、非逢人配、非级牌)（socket 处理器与机器人托管共用）── */
async function applyTributeReturn(io, state, receiverId, returnCard) {
  if (!state.tributePhase) return { error: '非进贡阶段' };
  const ex = state.tributePhase.exchanges.find(e => e.stage === 'return' && e.receiverId === receiverId);
  if (!ex) return { error: '还没轮到您还贡或已完成' };

  const receiverHand = state.hands[String(receiverId)] || [];
  if (!receiverHand.includes(returnCard)) return { error: '请选择手中的牌还贡' };
  const wild = _wildCard(state.levelCard);
  if (returnCard === wild) return { error: '红桃级牌(逢人配)不可用于还贡' };
  if (state.levelCard && _rankVal(returnCard) === state.levelCard) return { error: '级牌不可用于还贡' };
  if (_rankVal(returnCard) > 10) return { error: '还贡的牌点数不得大于10' };

  const newRHand = [...receiverHand, ex.tributeCard];
  newRHand.splice(newRHand.indexOf(returnCard), 1);
  state.hands[String(receiverId)]  = newRHand;
  state.hands[String(ex.giverId)]  = [...(state.hands[String(ex.giverId)] || []), returnCard];
  ex.returnCard = returnCard;
  ex.stage      = 'done';
  state.tributePhase.pendingCount--;

  emitHand(io, state, receiverId, newRHand);
  io.to(state.roomCode).emit('tribute:exchange_done', {
    giverId: ex.giverId, receiverId: ex.receiverId, tributeCard: ex.tributeCard, returnCard
  });

  const tieGroup = state.tributePhase.tieGroup;
  if (tieGroup && tieGroup.indexOf(ex.giverId) >= 0) {
    const allTieDone = tieGroup.every(gid => {
      const e = state.tributePhase.exchanges.find(x => x.giverId === gid);
      return e && e.stage === 'done';
    });
    if (allTieDone) { startTieResolve(io, state, tieGroup); return { ok: true }; }
    return { ok: true };   // 组里还有人没还完，先不结算，等齐了再进选牌环节
  }

  if (state.tributePhase.pendingCount === 0 && !state.tributePhase.tiePending) await finalizeTribute(io, state);
  return { ok: true };
}

/* ── 并列贡牌的还供配对仲裁：双下/三下且贡牌大小分不出高低时，默认按名次的兜底配对
   不再悄悄生效——两张(或多张)还供牌都还完后，摆出来让这些并列的进贡方自己选。
   规则：按"离头游名次更近"排的优先级，每人独占一段优先选权，轮流顺延，总计 20 秒；
   每人的窗口按参与人数均分(双下=10+10)，20 秒内没人选→ 随机分配剩余——
   任何情况下都不会卡住供还阶段。 ── */
const TIE_TOTAL_MS = 20000;

function clearTieTimers(state) {
  const tr = state && state.tributePhase && state.tributePhase.tieResolve;
  if (tr && tr.timers) { tr.timers.forEach(t => clearTimeout(t)); tr.timers = []; }
}

function startTieResolve(io, state, tieGiverIds) {
  const tp = state.tributePhase;
  const cards = tieGiverIds.map(gid => {
    const ex = tp.exchanges.find(e => e.giverId === gid);
    return { giverId: gid, card: ex.returnCard };
  });
  const windowMs = Math.max(1000, Math.floor(TIE_TOTAL_MS / tieGiverIds.length));
  tp.tiePending = true;
  tp.tieResolve = {
    giverIds: tieGiverIds.slice(),
    pool: cards.slice(),
    remaining: tieGiverIds.slice(),
    assigned: {},
    startedAt: Date.now(),
    windowMs,
    timers: []
  };
  io.to(state.roomCode).emit('tribute:tie_pending', {
    giverIds: tieGiverIds, cards: cards.map(c => c.card),
    firstPickerId: tieGiverIds[0], windowMs, totalMs: TIE_TOTAL_MS
  });
  armTieSchedule(io, state);
}

function armTieSchedule(io, state) {
  const tp = state.tributePhase;
  const tr = tp && tp.tieResolve;
  if (!tr) return;
  clearTieTimers(state);
  const elapsed = Date.now() - tr.startedAt;
  for (let i = 1; i < tr.remaining.length; i++) {
    const ms = i * tr.windowMs;
    if (ms > elapsed && ms < TIE_TOTAL_MS) {
      tr.timers.push(setTimeout(() => {
        if (!(gameStates.get(state.roomCode) === state && state.tributePhase && state.tributePhase.tieResolve === tr)) return;
        const idx = Math.min(Math.floor((Date.now() - tr.startedAt) / tr.windowMs), tr.remaining.length - 1);
        io.to(state.roomCode).emit('tribute:tie_turn', { activeGiverId: tr.remaining[idx] });
        driveTributeBots(io, state).catch(e => console.error('[tie_turn:bots]', e.message));
      }, ms - elapsed));
    }
  }
  tr.timers.push(setTimeout(() => {
    finishTieResolveTimeout(io, state).catch(e => console.error('[tie_timeout]', e.message));
  }, Math.max(0, TIE_TOTAL_MS - elapsed)));
}

async function applyTributeTiePick(io, state, giverId, chosenCard) {
  const tp = state.tributePhase;
  const tr = tp && tp.tieResolve;
  if (!tr) return { error: '非选牌阶段' };
  if (tr.remaining.indexOf(giverId) < 0) return { error: '您无需选牌或已选过' };
  const elapsed = Date.now() - tr.startedAt;
  if (elapsed >= TIE_TOTAL_MS) return { error: '已超时' };
  const idx = Math.min(Math.floor(elapsed / tr.windowMs), tr.remaining.length - 1);
  if (tr.remaining[idx] !== giverId) return { error: '还没轮到您选' };
  const found = tr.pool.findIndex(c => c.card === chosenCard);
  if (found < 0) return { error: '该牌已被选走' };
  const picked = tr.pool.splice(found, 1)[0];
  tr.assigned[giverId] = picked.card;
  tr.remaining = tr.remaining.filter(id => id !== giverId);
  if (tr.remaining.length === 1 && tr.pool.length === 1) {
    tr.assigned[tr.remaining[0]] = tr.pool[0].card;
    tr.remaining = []; tr.pool = [];
  }
  if (tr.remaining.length === 0) await finalizeTieResolve(io, state);
  else armTieSchedule(io, state);
  return { ok: true };
}

async function finishTieResolveTimeout(io, state) {
  if (gameStates.get(state.roomCode) !== state) return;   // 房间已换局/关闭，state 已作废
  const tp = state.tributePhase;
  const tr = tp && tp.tieResolve;
  if (!tr) return;
  const shuffled = tr.pool.slice().sort(() => Math.random() - 0.5);
  tr.remaining.forEach((gid, i) => { tr.assigned[gid] = shuffled[i] ? shuffled[i].card : null; });
  tr.remaining = []; tr.pool = [];
  await finalizeTieResolve(io, state);
}

async function finalizeTieResolve(io, state) {
  const tp = state.tributePhase;
  const tr = tp.tieResolve;
  clearTieTimers(state);
  /* 一次性重算：先把这几位手里"原本按兜底顺位分到的"还供牌都摘掉，再按最终选定结果
     重新发一遍——避免多人环形交换(A 要 B 的、B 要 C 的…)用两两互换处理不干净。 */
  const oldCards = {};
  tr.giverIds.forEach(gid => {
    const ex = tp.exchanges.find(e => e.giverId === gid);
    oldCards[gid] = ex.returnCard;
    const hand = state.hands[String(gid)] || [];
    const i = hand.indexOf(ex.returnCard);
    if (i >= 0) hand.splice(i, 1);
  });
  tr.giverIds.forEach(gid => {
    const ex = tp.exchanges.find(e => e.giverId === gid);
    const newCard = tr.assigned[gid] || oldCards[gid];
    ex.returnCard = newCard;
    state.hands[String(gid)] = [...(state.hands[String(gid)] || []), newCard];
    emitHand(io, state, gid, state.hands[String(gid)]);
  });
  tp.tiePending = false;
  tp.tieResolve = null;
  await persistState(state);
  io.to(state.roomCode).emit('tribute:tie_done', {
    assignments: tr.giverIds.map(gid => ({
      giverId: gid, returnCard: tp.exchanges.find(e => e.giverId === gid).returnCard
    }))
  });
  if (tp.pendingCount === 0) await finalizeTribute(io, state);
}

/* 所有还贡完毕 → 按首抓规则开局 */
async function finalizeTribute(io, state) {
  clearTributeTimer(state);
  const ls = state.tributePhase.leadSeat;
  if (ls != null) { state.turnSeat = ls; state.leadSeat = ls; }
  state.tributePhase = null;
  await soft(query(
    `UPDATE gdo_rounds SET hands_json=$1, current_hands_json=$1 WHERE id=$2`,
    [JSON.stringify(state.hands), state.roundId]
  ), 'tribute hands');
  await persistState(state);
  await soft(query(`UPDATE gdo_rooms SET tribute_json=NULL WHERE room_code=$1`, [state.roomCode]), 'clear tribute');
  io.to(state.roomCode).emit('tribute:done', {});
  io.to(state.roomCode).emit('game:starting', { roomCode: state.roomCode, roundId: state.roundId });
  startTurnTimer(io, state);
}

/* 机器人托管：把当前所有"轮到已托管座位"的供/还自动完成，直到无可自动推进或进贡结束。
   保证任何玩家退出/掉线满 40 秒后，供牌/还供不会卡死。*/
async function driveTributeBots(io, state) {
  let progressed = true;
  let guard = 0;   // 保底：exchanges 数量有限，正常不会转很多轮；万一出现意外情况也不会真死循环
  while (progressed && state.tributePhase && guard++ < 50) {
    progressed = false;
    for (const ex of state.tributePhase.exchanges) {
      try {
        if (ex.stage === 'give' && isPlayerSeatDisconnected(state, ex.giverId)) {
          const cands = (ex.giveCandidates && ex.giveCandidates.length) ? ex.giveCandidates : [ex.mustGiveCard];
          const card = _randomOf(cands);
          if (card) {
            const r = await applyTributeGive(io, state, ex.giverId, card);
            if (r.ok) { progressed = true; break; }
          }
        } else if (ex.stage === 'return' && isPlayerSeatDisconnected(state, ex.receiverId)) {
          const card = _botReturnCard(state.hands[String(ex.receiverId)] || [], state);
          if (card) {
            const r = await applyTributeReturn(io, state, ex.receiverId, card);
            if (r.ok) { progressed = true; break; }
          }
        }
      } catch (e) { console.error('[driveTributeBots4]', e.message); }
    }
    /* 并列供牌选牌环节：轮到的那位若已托管，立刻随机代选，避免干等 20 秒 */
    const tr = state.tributePhase && state.tributePhase.tieResolve;
    if (tr && tr.remaining.length) {
      const elapsed = Date.now() - tr.startedAt;
      const idx = Math.min(Math.floor(elapsed / tr.windowMs), tr.remaining.length - 1);
      const activeGiverId = tr.remaining[idx];
      if (isPlayerSeatDisconnected(state, activeGiverId)) {
        try {
          const pick = _randomOf(tr.pool);
          if (pick) {
            const r = await applyTributeTiePick(io, state, activeGiverId, pick.card);
            if (r.ok) progressed = true;
          }
        } catch (e) { console.error('[driveTributeBots4:tie]', e.message); }
      }
    }
  }
}

/* ══════════════════════════════════════════════════════
 * 出牌 / 过牌 核心逻辑（socket 处理器与超时托管共用）
 * 返回 { ok:true } 或 { error:'...' }
 * ══════════════════════════════════════════════════════ */
async function applyPlay(io, state, playerId, cards, isAuto = false) {
  const mySeat = state.seats.find(s => s.playerId === playerId);
  if (!mySeat) return { error: '您不在此房间中' };
  if (state.roundOver) return { error: '本局已结束，请稍候' };
  if (state.tributePhase) return { error: '进贡/还贡尚未完成，请稍候' };
  if (mySeat.seat !== state.turnSeat) return { error: '还没有轮到您出牌' };

  const hand    = state.hands[String(playerId)];
  const newHand = removeCards(hand, cards);
  if (!newHand) return { error: '您没有选中的这些牌' };

  const detect6p  = state.gameMode === '6p';
  const playType  = detect6p ? detectType6p(cards, state.levelCard) : detectType(cards, state.levelCard);
  if (!playType) return { error: '无效牌型，请重新选择' };

  const beatFn = detect6p ? canBeat6p : canBeat;
  if (state.lastPlay && !beatFn(playType, state.lastPlay.playType))
    return { error: `出牌需要压过：${state.lastPlay.playType.label}` };

  clearTurnTimer(state);            // 这一手已成立：旧计时立刻作废，免得写库期间误触发到下一家头上
  state.turnDue = Date.now();       // 若随后意外中断，看门狗会接手
  state.hands[String(playerId)] = newHand;
  const isLead = !state.lastPlay;   // 本墩首发(领出)，供记牌/主攻判断
  state.lastPlay  = { seat: mySeat.seat, name: mySeat.name, cards, playType };
  state.leadSeat  = mySeat.seat;
  state.passCount = 0;
  state.firstMove = false;
  state.seatPlays[mySeat.seat] = { cards: cards.slice(), label: playType.label };  // 该家出牌贴座位
  state.seatLastType[mySeat.seat] = playType.type;   // 记录最近出牌类型(不随本墩结束清空)，供辅助手喂牌参考
  state.playLog.push({ seat: mySeat.seat, cards: cards.slice(), lead: isLead, type: playType.type, bot: isAuto });   // 完整出牌历史，供记牌器/残局判定使用

  /* 出牌方位置提示"出"（跟随出牌方）*/
  io.to(state.roomCode).emit('player:played', { seat: mySeat.seat, name: mySeat.name });

  /* 把新手牌发回该玩家（若其 socket 在线）*/
  if (mySeat.socketId) io.to(mySeat.socketId).emit('game:hand_update', { hand: sortHand(newHand) });

  /* 报牌（PDF 2.4）：手中牌首次降到 ≤10 张时全场提示报牌（张数持续公示=如实回答）*/
  if (hand.length > 10 && newHand.length <= 10 && newHand.length > 0) {
    io.to(state.roomCode).emit('game:baopai', {
      seat: mySeat.seat, name: mySeat.name, count: newHand.length
    });
  }

  if (isAuto && !mySeat.bot) {          // 补位机器人是正常出牌，不提示"超时"
    io.to(state.roomCode).emit('game:auto_played', {
      seat: mySeat.seat, name: mySeat.name, cards
    });
  }

  if (newHand.length === 0) {
    const pos = state.finishOrder.length + 1;
    state.finishOrder.push({
      position: pos, seat: mySeat.seat,
      playerId, name: mySeat.name, team: mySeat.team
    });
    io.to(state.roomCode).emit('player:finished', {
      seat: mySeat.seat, name: mySeat.name, position: pos
    });
  }

  /* 终局判断：只剩1人，或头游整队已全部出完(双下/三下，胜负已定即时结束) */
  const headTeam  = state.finishOrder.length ? state.finishOrder[0].team : 0;
  const headDone  = headTeam ? state.finishOrder.filter(f => f.team === headTeam).length : 0;
  const teamSize  = Math.floor(state.totalPlayers / 2);
  if (headDone >= teamSize || state.finishOrder.length >= state.totalPlayers - 1) {
    /* 剩余玩家(负方)按当前顺序补入名次；他们手里可能还有一整把没打完的牌——胜负已经
       没有悬念(双下/三下已提前锁定，或就剩这一人注定垫底)，摊牌快照要在写入名次前取，
       之后 finishRound 会清空/重置这局的 state.hands，摊晚了就取不到了。 */
    const doneSet     = new Set(state.finishOrder.map(f => f.seat));
    const remaining   = state.seats.filter(s => !doneSet.has(s.seat));
    const revealHands = remaining
      .filter(s => (state.hands[String(s.playerId)] || []).length > 0)
      .map(s => ({
        seat: s.seat, playerId: s.playerId, name: s.name,
        cards: sortHand(state.hands[String(s.playerId)] || [])
      }));
    for (const s of remaining) {
      state.finishOrder.push({
        position: state.finishOrder.length + 1,
        seat: s.seat, playerId: s.playerId, name: s.name, team: s.team
      });
    }
    /* 先把最后一手牌广播出去，让所有玩家看清楚最后出的是什么牌型；
       顺带清掉回合倒计时，避免展示期间还有一个走完的倒计时环在转——
       此时胜负已定、没人需要也不能再出牌，不存在"轮到谁却卡住"的死锁风险。*/
    clearTurnTimer(state);
    state.turnDeadline = 0;
    state.roundOver = true;               // 展示期间谁也不能再出牌/不出，否则会把桌上的最后一手牌清掉
    broadcastState(io, state);
    /* 最后一手牌停留 15 秒 → 摊开下游手里剩的牌 10 秒 → 结算页/重新发牌。
       摊牌内容同时写进 seatPlays：展示期间有人重连、掉线引发的重新广播也不会把画面换掉 */
    const alive = () => gameStates.get(state.roomCode) === state;   // 展示期间房间已关闭 → 不再结算，避免把关掉的房间又写活
    setTimeout(() => {
      if (!alive()) return;
      if (revealHands.length) {
        state.seatPlays = {};
        revealHands.forEach(h => { state.seatPlays[h.seat] = { cards: h.cards, reveal: true }; });
        io.to(state.roomCode).emit('game:reveal_hands', { hands: revealHands });
      }
      setTimeout(() => { if (alive()) finishSafely(io, state); }, REVEAL_DISPLAY_MS);
    }, LAST_PLAY_MS);
    return { ok: true };
  }

  state.turnSeat = nextSeat(mySeat.seat, state.seats, state.finishOrder);
  delete state.seatPlays[state.turnSeat];   // 轮到下一家，清掉其上一手
  await persistState(state);
  broadcastState(io, state);
  startTurnTimer(io, state);
  return { ok: true };
}

async function applyPass(io, state, playerId, isAuto = false) {
  const mySeat = state.seats.find(s => s.playerId === playerId);
  if (!mySeat) return { error: '您不在此房间中' };
  if (state.roundOver) return { error: '本局已结束，请稍候' };
  if (state.tributePhase) return { error: '进贡/还贡尚未完成，请稍候' };
  if (mySeat.seat !== state.turnSeat) return { error: '还没有轮到您' };

  if (!state.lastPlay) return { error: '先出方必须出牌，不能不出' };

  clearTurnTimer(state);
  state.turnDue = Date.now();
  state.passCount++;
  state.firstMove = false;
  state.seatPlays[mySeat.seat] = { pass: true };   // 该家"不出"贴座位

  /* 不出方位置提示"不出"（跟随出牌方）*/
  io.to(state.roomCode).emit('player:passed', { seat: mySeat.seat, name: mySeat.name });

  if (isAuto && !mySeat.bot) {
    io.to(state.roomCode).emit('game:auto_passed', { seat: mySeat.seat, name: mySeat.name });
  }

  const doneSeats   = new Set(state.finishOrder.map(f => f.seat));
  const activeSeats = state.seats.filter(s => !doneSeats.has(s.seat));
  const leaderAlive = activeSeats.some(s => s.seat === state.leadSeat);
  const needed      = leaderAlive ? activeSeats.length - 1 : activeSeats.length;

  if (state.passCount >= needed) {
    state.lastPlay  = null;
    state.passCount = 0;
    state.seatPlays = {};                 // 本墩结束，清空桌面，赢家另起一墩
    if (leaderAlive) {
      state.turnSeat = state.leadSeat;
    } else {
      /* 接风：赢墩者(leadSeat)已走完 → 先出权交给其"顺时针最近、仍在打的同队队友"任意出牌
         （能进本分支说明走牌者最后一手全程无人压过；有人压过 leadSeat 会指向压牌者，不会到这）*/
      const relay = nextTeammateSeat(state.leadSeat, state.seats, state.finishOrder);
      state.turnSeat = relay != null ? relay : nextSeat(state.leadSeat, state.seats, state.finishOrder);
      state.leadSeat = state.turnSeat;
    }
    io.to(state.roomCode).emit('game:trick_won', { seat: state.turnSeat });
  } else {
    state.turnSeat = nextSeat(mySeat.seat, state.seats, state.finishOrder);
    delete state.seatPlays[state.turnSeat];   // 轮到下一家，清掉其上一手
  }

  await persistState(state);
  broadcastState(io, state);
  startTurnTimer(io, state);
  return { ok: true };
}

/* 全部座位掉线(全AI托管) → 立即关闭房间、清状态、不再进人 */
async function closeAbandonedRoom(io, state) {
  try {
    clearTurnTimer(state);
    clearAllGraceTimers(state);
    gameStates.delete(state.roomCode);
    await soft(query(`UPDATE gdo_rooms SET status='abandoned', is_full=FALSE WHERE room_code=$1`, [state.roomCode]), 'close room');   // 写库失败也要通知大家离开；房间由巡检补关
    io.to(state.roomCode).emit('room:closed', {});
    console.log('[房间] 🚪 全部托管(无人在线)，立即关闭 · ' + state.roomCode);
  } catch (e) { console.error('[closeAbandonedRoom]', e.message); }
}

/* ══════════════════════════════════════════════════════
 * Socket 事件处理器
 * ══════════════════════════════════════════════════════ */
module.exports = function(io, socket) {

  /* ── 进入游戏页面，请求手牌 ── */
  socket.on('game:request_hand', requestHand);
  async function requestHand(data, tries) {
    tries = typeof tries === 'number' ? tries : 0;
    try {
      const { token, roomCode } = data;

      const player = await queryOne(
        'SELECT id FROM gdo_players WHERE player_token=$1', [token]
      );
      if (!player) return socket.emit('game:error', { message: '玩家身份未找到，请返回重试' });

      const seat = await queryOne(`
        SELECT s.*, r.game_mode, r.status, r.id AS room_id,
               r.level_team1, r.level_team2, r.round_count, r.banker_team,
               r.wins_team1, r.wins_team2, r.a_fails_team1, r.a_fails_team2
        FROM gdo_seats s JOIN gdo_rooms r ON r.id = s.room_id
        WHERE r.room_code=$1 AND s.player_id=$2
      `, [roomCode, player.id]);
      if (!seat) {
        /* 找不到座位：多半是本座位在你掉线期间已被其他新玩家「接手托管」（开放纳新）。
           随机赛事房 → 不再死路一条，直接引导重新随机匹配新赛事，避免"再也进不去"。*/
        const room = await queryOne(
          'SELECT game_mode, room_type FROM gdo_rooms WHERE room_code=$1', [roomCode]
        );
        if (room && room.room_type === 'random') {
          return socket.emit('game:seat_taken', { mode: room.game_mode });
        }
        return socket.emit('game:error', { message: '您不在此房间中' });
      }

      /* 房间已因"全部托管"关闭 → 不再让任何人进入 */
      if (seat.status === 'abandoned' || seat.status === 'closed') {
        return socket.emit('room:closed', {});
      }

      await query('UPDATE gdo_seats SET socket_id=$1, is_connected=TRUE, disconnected_at=NULL WHERE id=$2',
        [socket.id, seat.id]);
      socket.join(roomCode);

      const round = await queryOne(`
        SELECT * FROM gdo_rounds WHERE room_id=$1 ORDER BY round_number DESC, id DESC LIMIT 1
      `, [seat.room_id]);

      /* ── 游戏尚未开始：等候状态 ── */
      /* 上一局已结算、下一局还没发(局间刷新/重连/刚顶替进来)：同样进等候态。
         不能拿已结束那局的牌重建，否则会把旧局重打一遍、重复计分。 */
      const between = !!(round && round.finished_at && !gameStates.get(roomCode));
      if (!round || !round.hands_json || between) {
        const allSeats = await query(`
          SELECT s.seat, s.team, s.player_id, p.display_name AS name
          FROM gdo_seats s JOIN gdo_players p ON p.id=s.player_id
          WHERE s.room_id=$1 ORDER BY s.seat
        `, [seat.room_id]);
        const roomInfo = await queryOne(
          'SELECT room_code, game_mode, room_type, level_team1, level_team2 FROM gdo_rooms WHERE id=$1',
          [seat.room_id]
        );
        socket.emit('game:waiting', {
          roomCode, mode: roomInfo.game_mode, roomType: roomInfo.room_type,
          myPlayerId: player.id, mySeat: seat.seat, myTeam: seat.team,
          levelTeam1: roomInfo.level_team1, levelTeam2: roomInfo.level_team2,
          seats: allSeats
        });
        io.to(roomCode).emit('game:seat_update', {
          seats: allSeats, roomCode, mode: roomInfo.game_mode, roomType: roomInfo.room_type
        });
        const filler = botFill.get('4p');
        if (filler && between) {
          /* 这位的结算页倒计时已经没了 → 由服务端兜底续局(与客户端 15 秒倒计时等长；已续局则自动无效) */
          filler.ensureNext(io, roomCode, 15000);
        } else if (filler && allSeats.length < (roomInfo.game_mode === '6p' ? 6 : 4)) filler.ensure(io, roomCode);
        else if (filler) filler.ensureNext(io, roomCode, 5000);      // 已满员却还在等候：正常几百毫秒内就会发牌，5 秒没发就补发
        return;
      }

      let state = gameStates.get(roomCode);
      if (!state) { await rebuildOnce(io, roomCode, seat, round); state = gameStates.get(roomCode); }
      if (!state) return socket.emit('room:closed', {});

      /* 兜底：发牌的同一瞬间换了人，内存里还是旧玩家 → 以数据库座位为准同步过来 */
      const stale = state.seats.find(s => s.seat === seat.seat);
      if (stale && stale.playerId !== player.id)
        remapSeatOwner(roomCode, seat.seat, stale.playerId, player.id, (await queryOne('SELECT display_name FROM gdo_players WHERE id=$1', [player.id])).display_name, io, socket.id);

      const mySeatObj = state.seats.find(s => s.playerId === player.id);
      if (mySeatObj) mySeatObj.socketId = socket.id;

      /* 重连/回座：取消 40 秒宽限；若已被机器人托管则解除并广播恢复（座位复原为鲜艳）*/
      cancelTakeover(state, seat.seat);
      const wasDisconnected = isSeatDisconnected(state, seat.seat);
      if (wasDisconnected) {
        state.disconnected.delete(seat.seat);
        io.to(roomCode).emit('game:player_connection', {
          seat: seat.seat, name: seat.display_name, connected: true
        });
        /* 若正轮到该玩家且非进贡，用正常时长重启计时 */
        if (state.turnSeat === seat.seat && !state.tributePhase) startTurnTimer(io, state);
      }

      const myHand  = sortHand(state.hands[String(player.id)] || []);
      const players = state.seats.map(s => ({
        seat:      s.seat,
        team:      s.team,
        name:      s.name,
        cardCount: (state.hands[String(s.playerId)] || []).length,
        isMe:      s.playerId === player.id,
        playerId:  s.playerId
      }));

      /* 胜局(盘胜)=过A次数，存于房间 */
      const winsTeam1 = parseInt(seat.wins_team1 || 0);
      const winsTeam2 = parseInt(seat.wins_team2 || 0);
      const aFail1 = parseInt(seat.a_fails_team1 || 0);
      const aFail2 = parseInt(seat.a_fails_team2 || 0);

      socket.emit('game:hand', {
        hand: myHand, myPlayerId: player.id,
        mySeat: seat.seat, myTeam: seat.team,
        gameMode: seat.game_mode, roomCode,
        roundNumber: round.round_number,
        levelTeam1: state.levelTeam1,
        levelTeam2: state.levelTeam2,
        levelCard:  state.levelCard, bankerTeam: state.bankerTeam,
        winsTeam1, winsTeam2,
        aFail1, aFail2,
        players
      });

      broadcastState(io, state);

      /* 若游戏进行中但计时器丢失（服务器重启后重建），重新启动 */
      if (!state.turnTimer && !state.tributePhase &&
          state.finishOrder.length < state.totalPlayers - 1) {
        startTurnTimer(io, state);
      }

      /* 若进贡阶段仍在进行（断线重连）*/
      if (state.tributePhase) {
        socket.emit('tribute:phase', {
          exchanges: state.tributePhase.exchanges.map(e => ({
            giverId: e.giverId, receiverId: e.receiverId,
            mustGiveCard: e.mustGiveCard, giveCandidates: e.giveCandidates || [],
            tributeCard: e.tributeCard, resisted: e.resisted, stage: e.stage
          }))
        });
      }

    } catch (e) {
      console.error('[game:request_hand]', e.message);
      /* 数据库瞬时出错不能让重连的人"人在桌上却没登记上"(会被当成离开而关桌) → 自动重试 4 次，再不行才提示刷新 */
      if (tries < 4 && socket.connected) return setTimeout(() => requestHand(data, tries + 1), 700 * (tries + 1));
      socket.emit('game:error', { message: '获取手牌失败，请刷新重试' });
    }
  }

  /* ── 出牌 ── */
  socket.on('play:cards', async function(data) {
    try {
      const { token, roomCode, cards } = data;
      const state = gameStates.get(roomCode);
      if (!state) return socket.emit('game:error', { message: '游戏状态不存在，请刷新' });

      const player = await queryOne(
        'SELECT id FROM gdo_players WHERE player_token=$1', [token]
      );
      if (!player) return socket.emit('play:invalid', { message: '身份未找到' });

      const result = await applyPlay(io, state, player.id, cards, false);
      if (result.error) socket.emit('play:invalid', { message: result.error });

    } catch (e) {
      console.error('[play:cards]', e.message);
      socket.emit('play:invalid', { message: '出牌失败，请重试' });
    }
  });

  /* ── 不出（过牌）── */
  socket.on('play:pass', async function(data) {
    try {
      const { token, roomCode } = data;
      const state = gameStates.get(roomCode);
      if (!state) return;

      const player = await queryOne(
        'SELECT id FROM gdo_players WHERE player_token=$1', [token]
      );
      if (!player) return;

      const result = await applyPass(io, state, player.id, false);
      if (result.error) socket.emit('play:invalid', { message: result.error });

    } catch (e) {
      console.error('[play:pass]', e.message);
    }
  });

  /* ── 玩家主动点"退出比赛"：立即转机器人代打，不等 40 秒宽限（与六人版一致）；
     若真人都走了，随后的断线处理会立即关桌（matchmaking.js closeIfNoHumans）── */
  socket.on('game:leave_now', async function(data) {
    try {
      socket.data.leftGame = true;
      const { token, roomCode } = data;
      const state = gameStates.get(roomCode);
      if (!state) return;
      const player = await queryOne('SELECT id FROM gdo_players WHERE player_token=$1', [token]);
      if (!player) return;
      const seatObj = state.seats.find(s => s.playerId === player.id);
      if (!seatObj) return;
      cancelTakeover(state, seatObj.seat);
      await applyTakeover(io, state, seatObj.seat);
    } catch (e) {
      console.error('[game:leave_now]', e.message);
    } finally {
      socket.disconnect(true);
    }
  });

  /* ── 进贡：贡者手动点最大牌交出 ── */
  socket.on('tribute:give', async function(data) {
    try {
      const { token, roomCode, card } = data;
      const state = gameStates.get(roomCode);
      if (!state || !state.tributePhase) return;

      const player = await queryOne('SELECT id FROM gdo_players WHERE player_token=$1', [token]);
      if (!player) return;

      const r = await applyTributeGive(io, state, player.id, card);
      if (r.error) return socket.emit('tribute:invalid', { message: r.error });
      await driveTributeBots(io, state);   // 接收方若已托管 → 机器人自动还贡
      armTributeTimer(io, state);          // 有人操作 → 为剩余供/还重置 20 秒
    } catch (e) {
      console.error('[tribute:give]', e.message);
    }
  });

  /* ── 还贡：接收方选择归还的牌（点数≤10、非逢人配、非级牌）── */
  socket.on('tribute:return', async function(data) {
    try {
      const { token, roomCode, returnCard } = data;
      const state = gameStates.get(roomCode);
      if (!state || !state.tributePhase) return;

      const player = await queryOne(
        'SELECT id FROM gdo_players WHERE player_token=$1', [token]
      );
      if (!player) return;

      const r = await applyTributeReturn(io, state, player.id, returnCard);
      if (r.error) return socket.emit('tribute:invalid', { message: r.error });
      await driveTributeBots(io, state);   // 其余待办若为托管座位 → 机器人自动接替
      armTributeTimer(io, state);          // 有人操作 → 为剩余供/还重置 20 秒
    } catch (e) {
      console.error('[tribute:return]', e.message);
    }
  });

  /* ── 并列贡牌：进贡方选还供牌(谁离头游名次近谁先选，7/20 秒仲裁) ── */
  socket.on('tribute:tie_pick', async function(data) {
    try {
      const { token, roomCode, card } = data;
      const state = gameStates.get(roomCode);
      if (!state || !state.tributePhase || !state.tributePhase.tieResolve) return;

      const player = await queryOne('SELECT id FROM gdo_players WHERE player_token=$1', [token]);
      if (!player) return;

      const r = await applyTributeTiePick(io, state, player.id, card);
      if (r.error) return socket.emit('tribute:invalid', { message: r.error });
      await driveTributeBots(io, state);   // 下一位若是机器人 → 直接选，不让人干等
    } catch (e) {
      console.error('[tribute:tie_pick]', e.message);
    }
  });

  /* ── 发消息：快捷短语/表情/自由文字，广播给同桌，气泡贴发送者座位 ── */
  socket.on('chat:msg', async function(data) {
    try {
      const { token, roomCode, text } = data;
      if (!text || !roomCode) return;
      const clean = String(text).replace(/[\r\n\t]/g, ' ').trim().slice(0, 40);
      if (!clean) return;
      const state = gameStates.get(roomCode);
      let seat = null, name = '';
      if (state) {
        const player = await queryOne('SELECT id FROM gdo_players WHERE player_token=$1', [token]);
        if (player) {
          const s = state.seats.find(x => x.playerId === player.id);
          if (s) { seat = s.seat; name = s.name; }
        }
      }
      io.to(roomCode).emit('chat:msg', { seat, name, text: clean });
    } catch (e) {
      console.error('[chat:msg]', e.message);
    }
  });

  /* ── 断线处理（阶段九：标记掉线 + 广播 + 缩短其回合计时）── */
  socket.on('disconnect', function() {
    (async function() {
      try {
        for (const state of gameStates.values()) {
          const seatObj = state.seats.find(s => s.socketId === socket.id);
          if (!seatObj) continue;
          seatObj.socketId = null;
          /* 退出/掉线：给 40 秒宽限，回来则续打；满 40 秒才转机器人托管 */
          scheduleTakeover(io, state, seatObj.seat);
          break;   // 一个 socket 只属于一个房间
        }
      } catch (e) { console.error('[game.disconnect]', e.message); }
    })();
  });

};

/* 供 matchmaking 在发牌开局时调用：把开局即离线(未回座)的座位直接置为机器人托管 */
module.exports.seedDisconnectedFromDb = function(io, state, seatConnMap) {
  for (const s of state.seats) {
    if (seatConnMap[s.seat] === false) state.disconnected.add(s.seat);
  }
  /* 若开局即处于进贡阶段，托管座位由机器人自动供/还，避免卡死 */
  if (state.tributePhase && state.seats.some(s => s.bot)) {
    /* 有补位机器人：等真人看清新牌再供/还，不要一闪而过 */
    setTimeout(() => {
      if (gameStates.get(state.roomCode) !== state || !state.tributePhase) return;
      driveTributeBots(io, state).then(() => armTributeTimer(io, state)).catch(e => console.error('[seed-tribute:bots]', e.message));
    }, 3000);
  } else if (state.tributePhase) driveTributeBots(io, state).catch(e => console.error('[seed-tribute]', e.message));
};

module.exports.initGameState     = initGameState;
/* 发牌中途失败时撤掉内存里的半成品牌局 */
module.exports.dropState = function(roomCode) {
  const st = gameStates.get(roomCode);
  if (!st) return;
  clearTurnTimer(st); clearTributeTimer(st); clearTieTimers(st); clearAllGraceTimers(st);
  gameStates.delete(roomCode);
};
module.exports.startTributePhase = startTributePhase;

/* 看门狗：由 socket/index.js 启动时注册 */
module.exports.startWatchdog = (io) => startWatchdog('4', gameStates, {
  restartTurn:  (st) => startTurnTimer(io, st),
  forceTurn:    (st) => forceTurn(io, st),
  forceTribute: (st) => forceTribute(io, st)
});

/* 供 matchmaking 在"局中顶替托管座"时调用：数据库座位归属已改，这里把正在跑的内存对局态
   同步成新玩家——state.hands 按 playerId 存手牌、state.seats[].playerId/name、
   进贡阶段(若正好赶上)的 giverId/receiverId/tributeLeadId 都是按 playerId 记的，
   顶替后若不同步，新玩家 request_hand 会查到空手牌。
   连接状态(解除托管灰态/回合计时器)不在这里处理——统一交给已有的 game:request_hand
   重连逻辑(按座位号 cancelTakeover+disconnected.delete)，避免出现"座位已解除托管但
   还没有人真正连上"的空档；这期间若恰好轮到该座出牌，AI 最多再替打一手，不会卡死。
   若房间当前没有活跃对局(局间/服务器重启后 state 不存在) → 安全跳过，下一局发牌会
   照常从数据库读到新 playerId，不需要在这里补。 */
module.exports.remapSeatOwner = remapSeatOwner;
function remapSeatOwner(roomCode, seatNum, oldPlayerId, newPlayerId, newName, io, socketId) {
  const state = gameStates.get(roomCode);
  if (!state) return;
  const s = state.seats.find(x => x.seat === seatNum);
  if (!s) return;
  if (s.playerId !== oldPlayerId) return;      // 内存座位已不是这位旧玩家，不能误改
  const wasBot = s.bot;
  s.playerId = newPlayerId;
  s.bot = false;                               // 真人接手，机器人立即停止代打
  if (socketId) s.socketId = socketId;         // 先挂上当前连接：若随后没进牌桌就走了，也能按掉线流程托管
  if (newName) s.name = newName;
  botFill.remapIds(state, oldPlayerId, newPlayerId, newName);

  const oldKey = String(oldPlayerId), newKey = String(newPlayerId);
  if (state.hands && Object.prototype.hasOwnProperty.call(state.hands, oldKey)) {
    state.hands[newKey] = state.hands[oldKey];
    delete state.hands[oldKey];
  }

  /* 清掉该座位贴身显示的"上一手出的牌"(seatPlays)——那是掉线者本人出的牌，
     座位换了新主人之后继续挂着，会让人以为是新玩家出了老玩家的牌(与六人版同一处修复对称)。 */
  if (state.seatPlays && Object.prototype.hasOwnProperty.call(state.seatPlays, seatNum)) {
    delete state.seatPlays[seatNum];
  }

  if (state.tributePhase) {
    (state.tributePhase.exchanges || []).forEach(ex => {
      if (ex.giverId    === oldPlayerId) ex.giverId    = newPlayerId;
      if (ex.receiverId === oldPlayerId) ex.receiverId = newPlayerId;
    });
    if (state.tributePhase.tributeLeadId === oldPlayerId) state.tributePhase.tributeLeadId = newPlayerId;
  }
  /* 正轮到这个机器人出牌时被顶替：按真人时长重新计时 */
  if (wasBot && io) {
    if (state.turnSeat === seatNum) startTurnTimer(io, state);
    broadcastState(io, state);
  }
}

/* 供机器人测试系统"停止/撤组"时即时清场：仅当房间【无真人在线】才强制关闭，绝不踢真人 */
module.exports.closeRoomByCode = async function(io, roomCode) {
  try {
    if (!roomCode) return;
    const human = await query(
      `SELECT 1 FROM gdo_seats s JOIN gdo_players p ON p.id=s.player_id
       JOIN gdo_rooms r ON r.id=s.room_id
       WHERE r.room_code=$1 AND p.is_bot IS NOT TRUE AND s.is_connected=TRUE LIMIT 1`,
      [roomCode]
    );
    if (human.length) return;                       // 有真人在玩 → 不动
    const state = gameStates.get(roomCode);
    if (state) { await closeAbandonedRoom(io, state); return; }
    await query(`UPDATE gdo_rooms SET status='abandoned', is_full=FALSE WHERE room_code=$1`, [roomCode]);
    await query(`DELETE FROM gdo_seats WHERE room_id=(SELECT id FROM gdo_rooms WHERE room_code=$1)`, [roomCode]);
    io.to(roomCode).emit('room:closed', {});
  } catch (e) { console.error('[closeRoomByCode]', e.message); }
};

/* 供离线集成测试使用（阶段十）*/
module.exports._test = {
  applyPlay, applyPass, onTurnTimeout, startTurnTimer, clearTurnTimer,
  nextSeat, broadcastState, isSeatDisconnected, applyAWinRule,
  TURN_SECONDS, DC_TURN_SECONDS, gameStates
};
