/* 网上掼蛋 · 匹配系统 Socket 事件 */
const { query, queryOne } = require('../db/init');
const {
  getOrCreatePlayer, createRoom, findOrCreateOpenRoom, findRevivalRoom,
  findHumanWaitingRoom, findBotSeatRoom,
  joinRoomByCode, createFirstSeat, getRoomState, swapSeats
} = require('../db/gdo');
const { createDoubleDeck, createTripleDeck, shuffle, deal4, deal6 } = require('../utils/cards');
const rateGuard = require('./rateGuard');
const botFill = require('./botFill');
const { initGameState, startTributePhase, seedDisconnectedFromDb, remapSeatOwner, closeRoomByCode, dropState } = require('./game');

/* 从 socket 握手取玩家来源信息：IP（用于地理定位）+ channel（访问渠道，客户端在连接 query 传入） */
function sockMeta(socket) {
  const h = (socket && socket.handshake) || {};
  const xff = (h.headers && h.headers['x-forwarded-for']) || '';
  const ip = xff.split(',')[0].trim() || h.address || '';
  const channel = (h.query && h.query.channel) || '';
  return { ip, channel };
}

/* ══════════════════════════════════════════════════════
 * 房间生命周期：赛事大屏不满员 → 等待 5 分钟 → 警告 40 秒 → 永久关闭
 * ══════════════════════════════════════════════════════ */
const WAIT_MS  = 5 * 60 * 1000;   // 不满员等待上限
const CLOSE_MS = 40 * 1000;       // 关闭前倒计时
const roomTimers = new Map();     // roomCode -> { warn?, close? }

function cancelRoomTimer(roomCode) {
  const t = roomTimers.get(roomCode);
  if (t) { clearTimeout(t.warn); clearTimeout(t.close); roomTimers.delete(roomCode); }
}

async function closeRoomPermanently(io, roomCode) {
  cancelRoomTimer(roomCode);
  const st = await getRoomState(roomCode);
  if (!st) return;
  if (st.room.room_type !== 'random') return;  // 仅赛事大屏(随机)房超时关闭，私人亲友房不关
  const need = st.room.game_mode === '6p' ? 6 : 4;
  if (st.room.status === 'playing' || st.seats.length >= need) return;  // 已开赛/已满则不关
  await query(`UPDATE gdo_rooms SET status='abandoned', is_full=FALSE WHERE room_code=$1`, [roomCode]);
  await query(`DELETE FROM gdo_seats WHERE room_id=$1`, [st.room.id]);
  io.to(roomCode).emit('room:closed', {});
  console.log(`[掼蛋] 🚪 房间永久关闭（不满员超时）· ${roomCode}`);
}

/* 房间处于"等候且不满员"时开始计时；满员/开赛/关闭时取消 */
async function armRoomTimer(io, roomCode) {
  cancelRoomTimer(roomCode);
  const st = await getRoomState(roomCode);
  if (!st) return;
  if (st.room.room_type !== 'random') return;  // 仅赛事大屏(随机)房超时关闭，私人亲友房不关
  const need = st.room.game_mode === '6p' ? 6 : 4;
  if (st.room.status === 'playing' || st.seats.length >= need) return;
  const warn = setTimeout(async function() {
    const s2 = await getRoomState(roomCode);
    if (!s2) return;
    const need2 = s2.room.game_mode === '6p' ? 6 : 4;
    if (s2.room.status === 'playing' || s2.seats.length >= need2) return;
    io.to(roomCode).emit('room:closing', { seconds: CLOSE_MS / 1000 });
    const close = setTimeout(function() { closeRoomPermanently(io, roomCode); }, CLOSE_MS);
    roomTimers.set(roomCode, { close });
  }, WAIT_MS);
  roomTimers.set(roomCode, { warn });
}

/* ══════════════════════════════════════════════════════
 * 等候室座位互换：同一时刻全房间只允许一笔"正在移动中"的操作，
 * 避免两人同时各拖一个座位时互相踩踏、把座位表改乱。
 * roomCode -> { seat, playerId, socketId, timer }
 * ══════════════════════════════════════════════════════ */
const seatLocks   = new Map();
const SEAT_LOCK_MS = 20 * 1000;   // 选中座位后 20 秒内无人确认目标位/取消 → 自动解锁，绝不卡死

function releaseSeatLock(io, roomCode, expectedSeat) {
  const lock = seatLocks.get(roomCode);
  if (!lock) return;
  if (expectedSeat != null && lock.seat !== expectedSeat) return;   // 已被新一轮选座替换，不能误删
  clearTimeout(lock.timer);
  seatLocks.delete(roomCode);
  io.to(roomCode).emit('seat:lock_update', { seat: null });
}

/* 双保险：万一数据库连接卡住(连接池耗尽/网络抖动)，实际的 swapSeats() 迟迟不返回，
   也绝不能让内存里的座位锁跟着一起卡死——最多等 8 秒，超时就当失败处理并放锁。
   （这把锁只挡"等候室调整座位"这一个动作本身，从不参与、也不会拖累发牌/出牌等
   核心对局逻辑——见 dealAndStart/tryStartNextRound 均不读取 seatLocks，所以哪怕
   这里真的卡住，也只是"暂时不能调座位"，绝不会让整局游戏卡住。） */
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise(function(_, reject){
      setTimeout(function(){ reject(new Error((label || 'operation') + ' timed out')); }, ms);
    })
  ]);
}

/* ─── 发牌并启动游戏（满员后调用）──────────────── */
async function dealAndStart(io, roomCode, state) {
  cancelRoomTimer(roomCode);   // 满员开赛，停止关闭计时
  releaseSeatLock(io, roomCode);   // 等候室座位互换锁也一并清掉（开局后等候层不再显示，锁已无意义）
  /* 并发锁：只有把 waiting→playing 抢到的调用才继续发牌，
     避免多端 room:ready / round:autostart 同时触发导致重复发牌 */
  let claimed;
  try {
    claimed = await query(
      `UPDATE gdo_rooms SET status='playing' WHERE room_code=$1 AND status='waiting' RETURNING id`,
      [roomCode]
    );
  } catch (e) { ensureNext(io, roomCode, 3000); throw e; }      // 没抢到是因为数据库报错 → 稍后自动重发
  if (!claimed.length) return;
  try { await dealClaimed(io, roomCode, state); }
  catch (e) {
    /* 抢到发牌权后中途失败：必须退回 waiting，否则房间永远停在"进行中"却没有牌 */
    console.error(`[发牌] ${roomCode} 失败，3 秒后重试：`, e && e.message);
    dropState(roomCode);
    for (let i = 0; i < 30; i++) {                 // 退回也要写库：失败就隔 3 秒再试，直到成功（仍不行由巡检恢复）
      try { await query(`UPDATE gdo_rooms SET status='waiting' WHERE room_code=$1 AND status='playing'`, [roomCode]); break; }
      catch (e2) { console.error('[发牌] 退回等候失败，稍后再试：', e2 && e2.message); await new Promise(r => setTimeout(r, 3000)); }
    }
    ensureNext(io, roomCode, 3000);
  }
}

/* 续局/发牌兜底：到点仍在等候且满员 → 强制发牌；数据库报错则隔 5 秒再试（最多 60 次≈5 分钟）*/
const nextJobs = new Map();
function ensureNext(io, roomCode, ms, tries) {
  /* 已有更早的安排就保留它：不能因为有人反复重连而一再推迟，否则下一局永远发不出来 */
  const at = Date.now() + ms, old = nextJobs.get(roomCode);
  if (old && old.at <= at) return;
  if (old) clearTimeout(old.timer);
  nextJobs.set(roomCode, { at, timer: setTimeout(async () => {
    nextJobs.delete(roomCode);
    try { await tryStartNextRound(io, roomCode, true); }
    catch (e) {
      console.error('[续局兜底]', roomCode, e && e.message);
      if ((tries || 0) < 150) ensureNext(io, roomCode, 2000, (tries || 0) + 1);
    }
  }, ms) });
}

async function dealClaimed(io, roomCode, state) {
  const is6p = state.room.game_mode === '6p';
  const deck  = shuffle(is6p ? createTripleDeck() : createDoubleDeck());
  const halves = is6p ? deal6(deck) : deal4(deck);
  const newRound = parseInt(state.room.round_count || 0) + 1;

  const sortedSeats = [...state.seats].sort((a, b) => a.seat - b.seat);
  const hands = {};
  sortedSeats.forEach((s, i) => { hands[String(s.player_id)] = halves[i]; });

  const rows = await query(
    `INSERT INTO gdo_rounds(room_id,round_number,hands_json) VALUES($1,$2,$3) RETURNING id`,
    [state.room.id, newRound, JSON.stringify(hands)]
  );
  const roundId = rows[0].id;

  /* 首局翻牌定首抓（PDF 2.1）：用 CSPRNG 随机抽一名玩家先出 */
  const starter = newRound === 1 ? sortedSeats[require('crypto').randomInt(sortedSeats.length)] : null;

  /* 坐庄(台上)：首局 = 先出牌的那一方，之后 = 上局胜方(settle 时已写入 banker_team) */
  let bankerTeam = state.room.banker_team;
  if (starter || !bankerTeam) {
    bankerTeam = (starter || sortedSeats[0]).team;
    await query(`UPDATE gdo_rooms SET banker_team=$1 WHERE room_code=$2`, [bankerTeam, roomCode]);
  }

  await query(
    `UPDATE gdo_rooms SET status='playing',started_at=NOW(),round_count=$1,is_full=TRUE WHERE room_code=$2`,
    [newRound, roomCode]
  );

  const gs = initGameState(
    roomCode, roundId, state.room.id,
    sortedSeats.map(s => ({
      seat: s.seat, team: s.team,
      playerId: s.player_id, name: s.display_name, bot: !!s.is_fill   // bot=补位机器人，由服务端直接出牌
    })),
    hands,
    state.room.level_team1, state.room.level_team2, state.room.game_mode, bankerTeam
  );

  if (starter && gs) { gs.turnSeat = starter.seat; gs.leadSeat = starter.seat; }

  console.log(`[掼蛋] 🃏 发牌 · ${roomCode} · 第${newRound}局 · 每人27张`);

  /* 开局即离线(上一局起就没回座)的座位 → 本局直接机器人托管，避免出牌/进贡卡死 */
  const connMap = {};
  sortedSeats.forEach(s => { connMap[s.seat] = !!s.is_connected; });

  /* 四人赛事：检查是否有上一局的进贡待处理（第2局起） */
  const tributeRaw = state.room.tribute_json;
  if (tributeRaw) {
    const tributeInfo = typeof tributeRaw === 'string' ? JSON.parse(tributeRaw) : tributeRaw;
    const started = await startTributePhase(io, roomCode, tributeInfo);
    if (started) {
      if (gs) seedDisconnectedFromDb(io, gs, connMap);   // 含进贡阶段则驱动机器人自动供/还
      return; // startTributePhase 内部会在合适时机 emit game:starting
    }
  }

  if (gs) seedDisconnectedFromDb(io, gs, connMap);
  io.to(roomCode).emit('game:starting', { roomCode, roundId });
}

/* ─── 广播等候状态 ──────────────────────────────── */
async function broadcastWaiting(io, roomCode, state) {
  io.to(roomCode).emit('game:seat_update', {
    seats:   state.seats,
    roomCode,
    mode:    state.room.game_mode,
    roomType: state.room.room_type
  });
}

/* ─── 尝试开下一局 ───────────────────────────────────
   仅当房间 status=waiting（防重复发牌）且座位满员时才发。
   force=false：在线座位都就绪、且未过半掉线才发（引擎正常续局）
   force=true ：无视过半掉线直接发（客户端 45 秒兜底 / 纳新窗口结束，AI 补位掉线者）*/
async function tryStartNextRound(io, roomCode, force) {
  if (!roomCode) return;
  const state = await getRoomState(roomCode);
  if (!state || state.room.status !== 'waiting') return;
  const need = state.room.game_mode === '6p' ? 6 : 4;
  if (state.seats.length !== need) return;
  /* 一个真人都不在场 → 不再发新局(机器人绝不自己打下去)；房间由 closeIfNoHumans/巡检关闭 */
  if (!state.seats.some(s => s.is_connected && !s.is_fill)) return;
  const offline           = state.seats.filter(s => !s.is_connected).length;
  const majorityOffline   = offline * 2 > state.seats.length;
  const connectedAllReady = state.seats.every(s => s.is_ready || !s.is_connected || s.is_fill);   // 补位机器人永远就绪
  if (force || (connectedAllReady && !majorityOffline)) {
    await dealAndStart(io, roomCode, state);
  }
}

/* 机器人补位：开关与 30 秒计时见 botFill.js */
const filler = botFill.register('4p', {
  getRoomState, broadcastWaiting, dealAndStart, ensureNext,
  isLocked: (roomCode) => seatLocks.has(roomCode)
});

/* 真人顶替机器人座位后的收尾：同步内存对局态；若顶替的是测试机器人(自带连接)，让它离桌另找位 */
function settleTakeover(io, socket, roomCode, r, player) {
  if (r.midRound) remapSeatOwner(roomCode, r.seat, r.oldPlayerId, player.id, player.display_name, io, socket.id);
  if (r.botSocketId) {
    io.in(r.botSocketId).socketsLeave(roomCode);
    io.to(r.botSocketId).emit('game:seat_taken', { mode: '4p' });
  }
}

/* 真人全部退出 → 尽快关桌（已开赛的随机/亲友房都算；机器人不留下来自己打）
   · 最后一位真人点"退出比赛" → 立即关；
   · 断线(关页面/断网/刷新) → 留 EMPTY_CLOSE_S 秒给他回来，没人回来就关。
   未开赛的等候房不在此列(亲友房主切到微信发房间号时会短暂断线)；测试机器人的桌由 botRunner 管。*/
const EMPTY_CLOSE_S = 15;
async function closeIfNoHumans(io, roomId) {
  const r = await queryOne(`
    SELECT r.room_code FROM gdo_rooms r
    WHERE r.id=$1 AND r.status IN ('waiting','playing') AND r.started_at IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM gdo_seats s JOIN gdo_players p ON p.id=s.player_id
        WHERE s.room_id=r.id AND (p.player_token LIKE 'botsim:%' OR (p.is_bot IS NOT TRUE
          AND (s.is_connected OR s.disconnected_at > NOW() - INTERVAL '${EMPTY_CLOSE_S - 1} seconds'))))`, [roomId]);
  if (r) await closeRoomByCode(io, r.room_code);
}

/* ══════════════════════════════════════════════════
 * Socket 事件处理器
 * ══════════════════════════════════════════════════ */
module.exports = function(io, socket) {

  /* ── 随机参赛：立即分配进开放房间 ── */
  socket.on('queue:join', async function(data) {
    try {
      /* 反机器人：同一 IP 每分钟随机参赛过频 → 判定机器人，踢出并临时封禁（内部测试机器人豁免）*/
      const ip = rateGuard.ipOf(socket);
      if (!rateGuard.isBot(socket) && !(await rateGuard.allow(ip, 'queue:join'))) {
        rateGuard.kickIp(io, ip, '检测到疑似机器人：短时间内大量参赛请求，已被临时限制，请稍后再试');
        return;
      }
      const { token, name, mode } = data;
      const player = await getOrCreatePlayer(token, name, sockMeta(socket));

      /* 随机参赛的"回原房"只认【同赛制的随机房】，避免残留私人房劫持随机参赛 */
      const activeRow = await query(`
        SELECT r.room_code FROM gdo_rooms r
        JOIN gdo_seats s ON s.room_id=r.id
        WHERE s.player_id=$1 AND r.game_mode=$2 AND r.room_type='random' AND r.status IN ('waiting','playing')
        LIMIT 1
      `, [player.id, mode]);
      if (activeRow.length) {
        socket.join(activeRow[0].room_code);
        socket.emit('queue:joined', { roomCode: activeRow[0].room_code });
        return;
      }

      /* 接替：若有"满员、存在机器人托管空座"的随机房(局间/局中均可)，
         优先让新玩家接手一个托管座（座号/队伍不变，本局局分由新玩家继承），把被弃赛事救活。
         原玩友仍可随时重连回原座（走上面的"回原房"分支，优先级更高）。
         局中(midRound)接手：要先把正在跑的内存对局态(手牌等)同步成新玩家，
         再让客户端跳转进游戏页请求手牌，否则会看到空手牌。*/
      const isBot = rateGuard.isBot(socket);
      /* 真人优先：有真人在等 → 去和真人凑桌；否则有机器人的牌桌 → 立刻顶替一个机器人 */
      const humanRoom = isBot ? null : await findHumanWaitingRoom(mode);
      const reviveCode = (!isBot && !humanRoom && await findBotSeatRoom(mode)) || await findRevivalRoom(mode);
      if (reviveCode) {
        const rr = await joinRoomByCode(reviveCode, player.id, socket.id, { isBot });
        if (!rr.error && rr.takeover) {
          settleTakeover(io, socket, reviveCode, rr, player);
          socket.join(reviveCode);
          socket.emit('queue:joined', { roomCode: reviveCode });
          const rst = await getRoomState(reviveCode);
          await broadcastWaiting(io, reviveCode, rst);
          io.to(reviveCode).emit('room:update', { state: rst });
          return;   // 接手托管座 → 局间等下一局照常发牌(保留续局窗口)；局中客户端会自行 request_hand 接上当前对局
        }
        /* 竞态：座位已被别人接手/原玩友已回座 → 落到开放房逻辑 */
      }

      /* 否则进"尚未开赛、还在填人"的房间(findOrCreateOpenRoom 只返回 is_full=FALSE)。*/
      const roomCode = humanRoom || await findOrCreateOpenRoom(mode);
      const result   = await joinRoomByCode(roomCode, player.id, socket.id, { isBot });
      if (result.error) return socket.emit('queue:error', { message: result.error });

      socket.join(roomCode);
      socket.emit('queue:joined', { roomCode });
      if (result.takeover) {                      // 排队瞬间该房刚被机器人补满开赛 → 已顶替其中一个机器人
        settleTakeover(io, socket, roomCode, result, player);
        await broadcastWaiting(io, roomCode, await getRoomState(roomCode));
        return;
      }

      const state = await getRoomState(roomCode);
      await broadcastWaiting(io, roomCode, state);

      const need = mode === '6p' ? 6 : 4;
      if (state.seats.length >= need) {
        await dealAndStart(io, roomCode, state);
        /* 为下一批玩家自动建新房间 */
        findOrCreateOpenRoom(mode).catch(e => console.error('[auto-room]', e.message));
      } else {
        if (!isBot) filler.onHumanJoin(io, roomCode);   // 30 秒内没有新的真人加入 → 机器人补位(需后台开关打开)
        await armRoomTimer(io, roomCode);   // 不满员：启动"等待5分钟→警告40秒→永久关闭"计时
      }
    } catch (e) {
      console.error('[queue:join]', e.message);
      socket.emit('queue:error', { message: '加入失败，请重试' });
    }
  });

  socket.on('queue:cancel', async function(data) {
    try {
      const player = await getOrCreatePlayer(data.token, '');
      await query(
        `UPDATE gdo_queue SET status='cancelled' WHERE player_id=$1 AND status='waiting'`,
        [player.id]
      );
      socket.emit('queue:cancelled');
    } catch (e) { console.error('[queue:cancel]', e.message); }
  });

  /* ── 亲友开房：建私人房间后立即进游戏页 ── */
  socket.on('room:create', async function(data) {
    try {
      /* 反机器人：同一 IP 每分钟建房过频(≥10) → 判定机器人，踢出并临时封禁 */
      const ip = rateGuard.ipOf(socket);
      if (!rateGuard.isBot(socket) && !(await rateGuard.allow(ip, 'room:create'))) {
        rateGuard.kickIp(io, ip, '检测到疑似机器人：短时间内创建过多房间，已被临时限制，请稍后再试');
        return;
      }
      const { token, name, mode } = data;
      const player = await getOrCreatePlayer(token, name, sockMeta(socket));
      const room   = await createRoom(mode, 'private');
      /* 房间刚建出必然0座位，直接插第一个座位，不必再走 joinRoomByCode/getRoomState
         各自的查重+查满员+重新查询(省4次DB往返)——建房瞬间高并发时这几次省下来的
         连接池占用很关键，见压测结论(2026-09-19)。 */
      const seat = await createFirstSeat(room.id, player.id, socket.id);

      socket.join(room.room_code);
      socket.emit('room:joined', { roomCode: room.room_code, playerId: player.id });

      const state = { room, seats: [{ ...seat, display_name: player.display_name }] };
      await broadcastWaiting(io, room.room_code, state);
      filler.onHumanJoin(io, room.room_code);
    } catch (e) {
      console.error('[room:create]', e.message);
      socket.emit('room:error', { message: '创建房间失败' });
    }
  });

  /* ── 加入亲友房间 ──
     若命中的是"局中接替托管座"(result.midRound)：先同步内存对局态成新玩家，
     且不再走 dealAndStart(对局已在进行中，不需要也不应该重新发牌)。 */
  socket.on('room:join', async function(data) {
    try {
      const { token, name, roomCode } = data;
      if (!roomCode) return socket.emit('room:error', { message: '请输入房间号' });
      const player = await getOrCreatePlayer(token, name, sockMeta(socket));
      const code   = roomCode.trim().toUpperCase();
      const result = await joinRoomByCode(code, player.id, socket.id, { isBot: rateGuard.isBot(socket) });
      if (result.error) return socket.emit('room:error', { message: result.error });

      if (result.takeover) settleTakeover(io, socket, code, result, player);

      socket.join(code);
      socket.emit('room:joined', { roomCode: code, playerId: player.id });

      const state = await getRoomState(code);
      await broadcastWaiting(io, code, state);

      const need = state.room.game_mode === '6p' ? 6 : 4;
      /* 局间顶替机器人：别人还在看结算页，等正常续局，不抢着发牌 */
      const between = result.botSeat && parseInt(state.room.round_count || 0) > 0;
      if (!result.midRound && !between && state.seats.length >= need) {
        await dealAndStart(io, code, state);
      } else if (state.seats.length < need && !result.reconnect) {
        filler.onHumanJoin(io, code);
      }
    } catch (e) {
      console.error('[room:join]', e.message);
      socket.emit('room:error', { message: '加入房间失败' });
    }
  });

  /* ── 等候室调整座位（仅私人房、开局前）──────────────────────
     用法：先点一个"有人"的座位选中 = 占用该房唯一的移动锁；再点第二个座位(有人=对调/
     空位=移过去)提交；点同一个座位第二次 = 取消选中。任何时刻全房间只允许一笔进行中的
     移动，别人这时选座会被明确拒绝并提示"其他用户正在调整该玩家位置，请稍等"——
     不是"悄悄失败"，也不会因为谁忘了确认而永远卡住(20秒无操作自动解锁 + 断线立即解锁)。 */
  socket.on('seat:select', async function(data) {
    try {
      const { token, roomCode, seat } = data || {};
      if (!roomCode || !seat) return;
      const state = await getRoomState(roomCode);
      if (!state || state.room.room_type !== 'private' || state.room.status !== 'waiting') return;
      const player = await queryOne('SELECT id FROM gdo_players WHERE player_token=$1', [token]);
      if (!player) return;
      if (!state.seats.some(s => s.seat === seat)) return;   // 空位没有玩家可选

      const lock = seatLocks.get(roomCode);
      if (lock && lock.playerId !== player.id) {
        socket.emit('seat:error', { message: '其他用户正在调整该玩家位置，请稍等' });
        return;
      }
      if (lock) clearTimeout(lock.timer);   // 同一玩家换选了别的座位：直接顶替旧锁，不用先取消

      const timer = setTimeout(function(){ releaseSeatLock(io, roomCode, seat); }, SEAT_LOCK_MS);
      seatLocks.set(roomCode, { seat, playerId: player.id, socketId: socket.id, timer });
      io.to(roomCode).emit('seat:lock_update', { seat, byPlayerId: player.id });
    } catch (e) { console.error('[seat:select]', e.message); }
  });

  socket.on('seat:cancel', async function(data) {
    try {
      const { token, roomCode } = data || {};
      if (!roomCode) return;
      const player = await queryOne('SELECT id FROM gdo_players WHERE player_token=$1', [token]);
      if (!player) return;
      const lock = seatLocks.get(roomCode);
      if (lock && lock.playerId === player.id) releaseSeatLock(io, roomCode, lock.seat);
    } catch (e) { console.error('[seat:cancel]', e.message); }
  });

  socket.on('seat:move', async function(data) {
    try {
      const { token, roomCode, toSeat } = data || {};
      if (!roomCode || !toSeat) return;
      const player = await queryOne('SELECT id FROM gdo_players WHERE player_token=$1', [token]);
      if (!player) return;
      const lock = seatLocks.get(roomCode);
      if (!lock || lock.playerId !== player.id) {
        socket.emit('seat:error', { message: '请先选中要调整的座位' });
        return;
      }
      const fromSeat = lock.seat;
      if (toSeat === fromSeat) { releaseSeatLock(io, roomCode, fromSeat); return; }   // 点回自己选中的座位=取消

      const result = await withTimeout(swapSeats(roomCode, fromSeat, toSeat), 8000, 'swapSeats');
      releaseSeatLock(io, roomCode, fromSeat);   // 无论成功失败都必须释放，绝不能让锁卡住
      if (result.error) { socket.emit('seat:error', { message: result.error }); return; }

      const state = await getRoomState(roomCode);
      if (state) await broadcastWaiting(io, roomCode, state);
    } catch (e) {
      console.error('[seat:move]', e.message);
      releaseSeatLock(io, (data && data.roomCode));   // 含超时：数据库再慢也不能让座位锁卡住
      socket.emit('seat:error', { message: '调整座位失败，请重试' });
    }
  });

  socket.on('room:leave', async function(data) {
    try {
      const { roomCode } = data;
      await query(`UPDATE gdo_seats SET is_connected=FALSE, disconnected_at=NOW() WHERE socket_id=$1`, [socket.id]);
      socket.leave(roomCode);
      const state = await getRoomState(roomCode);
      if (state) io.to(roomCode).emit('room:update', { state });
    } catch (e) { console.error('[room:leave]', e.message); }
  });

  /* ── 续局：某玩家点"继续" ── */
  socket.on('room:ready', async function(data) {
    try {
      const { roomCode } = data;
      await query(`UPDATE gdo_seats SET is_ready=TRUE WHERE socket_id=$1`, [socket.id]);
      const state = await getRoomState(roomCode);
      if (!state) return;
      io.to(roomCode).emit('room:update', { state });
      await tryStartNextRound(io, roomCode, false);
    } catch (e) { console.error('[room:ready]', e.message); }
  });

  /* ── 续局兜底：客户端局间 15 秒倒计时到点（也是"开放纳新"窗口结束）→ 强制发下一局 ── */
  socket.on('round:autostart', async function(data) {
    try {
      await tryStartNextRound(io, (data && data.roomCode), true);
    } catch (e) { console.error('[round:autostart]', e.message); }
  });

  /* ── 断线处理 ── */
  socket.on('disconnect', async function() {
    try {
      const left = !!socket.data.leftGame;        // 主动点了"退出比赛"：不留回来的时间
      const seats = await query(
        `UPDATE gdo_seats SET is_connected=FALSE, disconnected_at=NOW() - ($2 * INTERVAL '1 second') WHERE socket_id=$1 RETURNING room_id`,
        [socket.id, left ? EMPTY_CLOSE_S : 0]);
      for (const s of seats) {
        const check = () => closeIfNoHumans(io, s.room_id).catch(e => console.error('[empty-close]', e.message));
        if (left) check(); else setTimeout(check, EMPTY_CLOSE_S * 1000);
      }
      await query(
        `UPDATE gdo_queue SET status='cancelled' WHERE socket_id=$1 AND status='waiting'`,
        [socket.id]
      );
      /* 正在挑座位挪人的玩家掉线了：立即放锁，不等 20 秒超时，别人不用干等 */
      for (const [rc, lock] of seatLocks) {
        if (lock.socketId === socket.id) releaseSeatLock(io, rc, lock.seat);
      }
    } catch (e) {}
  });
};
