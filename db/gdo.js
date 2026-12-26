/* 网上掼蛋对战 · 数据库辅助层 */
const { query, queryOne, withTransaction } = require('./init');
const { geoLocate } = require('../utils/geo');

const LEVEL_NAME = { 2:'2',3:'3',4:'4',5:'5',6:'6',7:'7',8:'8',9:'9',10:'10',11:'J',12:'Q',13:'K',14:'A' };
function levelName(n) { return LEVEL_NAME[n] || String(n); }

/* 掉线座位被"别人"顶替前必须先冷却这么久：40秒宽限期(game.js TAKEOVER_GRACE_MS，机器人开始代打)
   + 240秒机器人托管(用户明确要求的时长)。玩家本人拿着房间码/走随机匹配回到自己的座位不受此限——
   见下面 joinRoomByCode 的 mine 分支，永远不受 status/时间限制。与六人版 db/gdo6.js 数值保持一致。 */
const STEAL_AFTER_MS = (40 + 240) * 1000;

/* ── 生成房间短码 ── */
function genCode() {
  const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const r = () => L[Math.floor(Math.random() * L.length)];
  const n = () => Math.floor(Math.random() * 10);
  return `${r()}${r()}${n()}${n()}${n()}${n()}`;
}

/* ── 玩家地理位置：异步补齐，不阻塞加入流程（geoLocate 走 ipapi.co，可能耗时数秒） ── */
function updatePlayerGeo(playerId, ip) {
  Promise.resolve(geoLocate(ip)).then(function (geo) {
    if (!geo) return null;
    return query(
      'UPDATE gdo_players SET country=$1, region_code=$2, city=$3 WHERE id=$4',
      [geo.country, geo.region_code, geo.city, playerId]
    );
  }).catch(function () { /* 静默：定位失败不影响对战 */ });
}

/* ── 玩家：首次访问自动建档，之后更新名称 ──
   meta（可选）：{ ip, channel } —— 来源(访问渠道) 每次加入即刷新；
   地理位置仅在尚未采集时用 IP 异步补齐一次。 */
async function getOrCreatePlayer(token, name, meta) {
  meta = meta || {};
  const channel = meta.channel || null;
  let p = await queryOne('SELECT * FROM gdo_players WHERE player_token=$1', [token]);
  if (!p) {
    const rows = await query(
      'INSERT INTO gdo_players(player_token,display_name,source) VALUES($1,$2,$3) RETURNING *',
      [token, name || '匿名玩家', channel]
    );
    p = rows[0];
  } else {
    const newName = name || p.display_name;
    await query(
      'UPDATE gdo_players SET last_active_at=NOW(), display_name=$1, source=COALESCE($2,source) WHERE id=$3',
      [newName, channel, p.id]
    );
    p.display_name = newName;
  }
  /* 尚未采集地理位置时，用本次加入的 IP 异步补齐一次 */
  if (meta.ip && !p.country) updatePlayerGeo(p.id, meta.ip);
  return p;
}

/* ── 房间：建新房 ── */
async function createRoom(mode, type) {
  let code, tries = 0;
  while (tries++ < 20) {
    code = genCode();
    const dup = await queryOne('SELECT id FROM gdo_rooms WHERE room_code=$1', [code]);
    if (!dup) break;
  }
  const rows = await query(
    'INSERT INTO gdo_rooms(room_code,game_mode,room_type) VALUES($1,$2,$3) RETURNING *',
    [code, mode, type || 'random']
  );
  return rows[0];
}

/* ── 队列：取消旧条目，加入新条目 ── */
async function joinQueue(playerId, token, mode, socketId) {
  await query(
    `UPDATE gdo_queue SET status='cancelled' WHERE player_id=$1 AND status='waiting'`,
    [playerId]
  );
  const rows = await query(
    `INSERT INTO gdo_queue(player_id,player_token,game_mode,socket_id)
     VALUES($1,$2,$3,$4) RETURNING *`,
    [playerId, token, mode, socketId]
  );
  return rows[0];
}

/* ── 队列：查找可配对的玩家，满足条件后返回数组 ── */
async function tryMatch(mode) {
  const need = mode === '6p' ? 6 : 4;
  const rows = await query(
    `SELECT * FROM gdo_queue WHERE game_mode=$1 AND status='waiting'
     ORDER BY queued_at LIMIT $2`,
    [mode, need]
  );
  return rows.length >= need ? rows : null;
}

/* ── 匹配成功：建房 + 分配座位 + 更新队列状态 ── */
async function createMatch(entries, mode) {
  const room = await createRoom(mode, 'random');
  for (let i = 0; i < entries.length; i++) {
    const seat = i + 1;
    const team = seat % 2 === 1 ? 1 : 2;
    await query(
      `INSERT INTO gdo_seats(room_id,player_id,seat,team,socket_id)
       VALUES($1,$2,$3,$4,$5)`,
      [room.id, entries[i].player_id, seat, team, entries[i].socket_id]
    );
    await query(
      `UPDATE gdo_queue SET status='matched',matched_at=NOW(),room_id=$1 WHERE id=$2`,
      [room.id, entries[i].id]
    );
  }
  return room;
}

/* ── 私人房间：按房间码加座 ──
   2026-08-21：调整判断顺序 + 放开局中接替——
   ①"是不是本人的座位"必须在"房间是否在开局中"之前判断，否则原玩家中途(对局进行中)
      从大厅重新输房间号/扫码回来会被误判"对局已开始"而进不去(本人重连不该受此限制)；
   ②托管空座接手不再局限于 status='waiting'（局间），局中(playing)也放开，
      让新玩家能随时顶替被机器人托管的座位——局中接手时内存里正在跑的对局状态
      (手牌/进贡归属等)由调用方(matchmaking.js)拿到 midRound+oldPlayerId 后
      调用 game.js 的 remapSeatOwner 同步，这里只管数据库层面的座位归属。 */
const { remapTributeJson } = require('../socket/botFill');
async function joinRoomByCode(roomCode, playerId, socketId, opts) {
  /* 与别人(或补位机器人)同一瞬间抢同一空位 → 唯一约束冲突，重新找位而不是报"加入失败" */
  for (let i = 0; ; i++) {
    try { return await _joinRoomByCode(roomCode, playerId, socketId, opts || {}); }
    catch (e) { if (e.code !== '23505' || i >= 4) throw e; }
  }
}
async function _joinRoomByCode(roomCode, playerId, socketId, opts) {
  const room = await queryOne('SELECT * FROM gdo_rooms WHERE room_code=$1', [roomCode]);
  if (!room) return { error: '房间不存在' };
  if (room.status === 'finished')  return { error: '房间已结束' };
  if (room.status === 'abandoned') return { error: '房间已关闭' };

  const maxSeat = room.game_mode === '6p' ? 6 : 4;
  const seats = await query('SELECT * FROM gdo_seats WHERE room_id=$1 ORDER BY seat', [room.id]);

  /* 已在房间 → 断线重连：本人的座位，局中局间都允许，不受 status/时间限制（随时可回）*/
  const mine = seats.find(s => s.player_id === playerId);
  if (mine) {
    await query('UPDATE gdo_seats SET socket_id=$1,is_connected=TRUE,disconnected_at=NULL WHERE id=$2', [socketId, mine.id]);
    return { room, seat: mine.seat, reconnect: true };
  }

  if (seats.length >= maxSeat) {
    /* 机器人座位：真人随时可以顶替，局中局间都行、不用等冷却（机器人永远只是临时补位）*/
    if (!opts.isBot) {
      const bots = await query(
        `SELECT s.id, s.seat, s.player_id, s.socket_id FROM gdo_seats s JOIN gdo_players p ON p.id=s.player_id
          WHERE s.room_id=$1 AND (p.is_bot IS TRUE OR p.player_token LIKE 'botsim:%') ORDER BY s.seat`, [room.id]);
      for (const b of bots) {
        const got = await query(
          `UPDATE gdo_seats SET player_id=$1, socket_id=$2, is_connected=TRUE, disconnected_at=NULL, is_ready=FALSE
            WHERE id=$3 AND player_id=$4 RETURNING id`, [playerId, socketId, b.id, b.player_id]);
        if (!got.length) continue;                 // 刚被另一位真人抢先顶替 → 换下一个机器人座位
        const now = await queryOne('SELECT status, tribute_json FROM gdo_rooms WHERE id=$1', [room.id]);
        if (now.tribute_json)
          await query('UPDATE gdo_rooms SET tribute_json=$1 WHERE id=$2', [remapTributeJson(now.tribute_json, b.player_id, playerId), room.id]);
        return { room, seat: b.seat, takeover: true, botSeat: true, botSocketId: b.socket_id,
                 oldPlayerId: b.player_id, midRound: now.status === 'playing' };
      }
    }
    /* 房间已满：只要存在「掉线满 280 秒(机器人托管超过240秒)的空座」，就允许新玩家接手
       （开放纳新，局间/局中均可）。接手座号+队伍不变，本局局分由新玩家继承、下一局照常发新牌；
       清掉本局进贡以免按旧玩家ID查手牌错乱。刚掉线不久(未满280秒)的座位不算数——
       给原玩家留够回来的时间，不能被随手一个新玩家秒顶替。*/
    const offline   = seats.filter(s => !s.is_connected);
    const stealable = offline.filter(s => s.disconnected_at &&
      (Date.now() - new Date(s.disconnected_at).getTime()) > STEAL_AFTER_MS);
    if (stealable.length > 0) {
      const takeover = stealable.sort((a, b) => a.seat - b.seat)[0];
      const oldPlayerId = takeover.player_id;
      await query(
        'UPDATE gdo_seats SET player_id=$1, socket_id=$2, is_connected=TRUE, disconnected_at=NULL, is_ready=FALSE WHERE id=$3',
        [playerId, socketId, takeover.id]
      );
      await query('UPDATE gdo_rooms SET tribute_json=NULL WHERE id=$1', [room.id]);
      return { room, seat: takeover.seat, takeover: true, oldPlayerId, midRound: room.status === 'playing' };
    }
    if (offline.length > 0) return { error: '该房间有玩家刚掉线，还在宽限期内，暂不能接手，请稍后再试' };
    return { error: room.status === 'playing' ? '对局已开始（暂无可接手的托管座位）' : ('房间已满（' + maxSeat + '人）') };
  }

  if (room.status === 'playing') return { error: '对局已开始' };   // 局中座位数不足(理论不应发生)，防御性拒绝新增座位

  /* 取最小空缺座位号（有人退出后座位可能不连续，需补空位而非追加）*/
  const used = new Set(seats.map(s => s.seat));
  let nextSeat = 1; while (used.has(nextSeat)) nextSeat++;
  const team = nextSeat % 2 === 1 ? 1 : 2;
  const rows = await query(
    `INSERT INTO gdo_seats(room_id,player_id,seat,team,socket_id)
     VALUES($1,$2,$3,$4,$5) RETURNING *`,
    [room.id, playerId, nextSeat, team, socketId]
  );
  return { room, seat: rows[0].seat };
}

/* ── 建房后插入唯一的第一个座位(仅 room:create 用) ──
   跳过 joinRoomByCode 的查重/查满员逻辑——room 刚由 createRoom() 建出，必然 0 座位，
   直接插入省 2 次查询往返，减轻建房瞬间并发对 DB 连接池的压力(压测发现6-10房间并发建房时
   建房/发牌延迟明显劣化，2026-09-19)。 */
async function createFirstSeat(roomId, playerId, socketId) {
  const rows = await query(
    `INSERT INTO gdo_seats(room_id,player_id,seat,team,socket_id)
     VALUES($1,$2,1,1,$3) RETURNING *`,
    [roomId, playerId, socketId]
  );
  return rows[0];
}

/* ── 查询房间完整状态（含座位 + 玩家名字） ── */
async function getRoomState(roomCode) {
  const room = await queryOne('SELECT * FROM gdo_rooms WHERE room_code=$1', [roomCode]);
  if (!room) return null;
  const seats = await query(
    `SELECT s.*, p.display_name, (p.is_bot IS TRUE OR p.player_token LIKE 'botsim:%') AS is_bot,
            (p.is_bot IS TRUE AND p.player_token LIKE 'botfill:%') AS is_fill
     FROM gdo_seats s
     JOIN gdo_players p ON p.id = s.player_id
     WHERE s.room_id = $1 ORDER BY s.seat`,
    [room.id]
  );
  return { room, seats };
}

/* ── 等候室互换座位（私人房，开局前）──
   把 seatA 的人挪到 seatB：seatB 有人则两人对调，seatB 是空位则单纯移过去。
   队伍随座位号奇偶重新计算(四人1={1,3}/2={2,4}，与建座时的规则一致)——挪去对家位置的人，
   队伍会跟着变，这正是这个功能存在的意义(自由安排搭档)。
   UNIQUE(room_id,seat) 约束下不能直接"A→B、B→A"两条语句顺序执行(第一条就会撞上B还占着
   seat=B)，用该玩家自己 seats 表主键的负值当临时座位号过渡，同房间内绝不会跟任何人（包括
   另一场同时进行的互换）真正撞上。*/
async function swapSeats(roomCode, seatA, seatB) {
  const room = await queryOne('SELECT * FROM gdo_rooms WHERE room_code=$1', [roomCode]);
  if (!room) return { error: '房间不存在' };
  if (room.room_type !== 'private') return { error: '仅私人房间支持调整座位' };
  if (room.status !== 'waiting') return { error: '对局已经开始，无法调整座位' };

  const seats = await query('SELECT * FROM gdo_seats WHERE room_id=$1', [room.id]);
  const a = seats.find(s => s.seat === seatA);
  const b = seats.find(s => s.seat === seatB);
  if (!a) return { error: '该座位是空的，没有玩家可以移动' };
  const teamOf = n => (n % 2 === 1) ? 1 : 2;

  await withTransaction(async (client) => {
    await client.query('UPDATE gdo_seats SET seat=$1 WHERE id=$2', [-a.id, a.id]);
    if (b) await client.query('UPDATE gdo_seats SET seat=$1,team=$2 WHERE id=$3', [seatA, teamOf(seatA), b.id]);
    await client.query('UPDATE gdo_seats SET seat=$1,team=$2 WHERE id=$3', [seatB, teamOf(seatB), a.id]);
  });
  return { ok: true };
}

/* ── 找或建"永远有房间等候"的公开房间 ── */
async function findOrCreateOpenRoom(mode) {
  const maxSeats = mode === '6p' ? 6 : 4;
  const existing = await queryOne(`
    SELECT r.room_code FROM gdo_rooms r
    WHERE r.game_mode=$1 AND r.status='waiting' AND r.room_type='random'
      AND r.is_full=FALSE
      AND (SELECT COUNT(*) FROM gdo_seats s WHERE s.room_id=r.id) < $2
    ORDER BY r.created_at ASC
    LIMIT 1
  `, [mode, maxSeats]);
  if (existing) return existing.room_code;
  const room = await createRoom(mode, 'random');   // 无空位则立即新建
  return room.room_code;
}

/* ── 找一个"待救援"的随机赛事：满员、局间(waiting)或局中(playing)、
   且至少 1 个座位掉线超过 280 秒(40秒宽限+240秒机器人托管，见 STEAL_AFTER_MS) ──
   随机参赛优先塞进这类房间接手托管空座，让快抛弃的赛事被救活；
   2026-08-21 放开 status 也匹配 playing，允许局中随时顶替(不再局限于局间)。
   2026-08-28 加上时间门槛：不然随机匹配会把新玩家瞬间塞进一个"刚断线2秒"的座位，
   原玩家网络一抖就被顶替，完全没有给他们回来的时间(与六人版 db/gdo6.js 对称)。*/
async function findRevivalRoom(mode) {
  const maxSeats = mode === '6p' ? 6 : 4;
  const row = await queryOne(`
    SELECT r.room_code FROM gdo_rooms r
    WHERE r.game_mode=$1 AND r.status IN ('waiting','playing') AND r.room_type='random'
      AND (SELECT COUNT(*) FROM gdo_seats s WHERE s.room_id=r.id) = $2
      AND (SELECT COUNT(*) FROM gdo_seats s WHERE s.room_id=r.id
             AND s.is_connected=FALSE AND s.disconnected_at < NOW() - INTERVAL '${STEAL_AFTER_MS / 1000} seconds') > 0
    ORDER BY r.created_at ASC LIMIT 1
  `, [mode, maxSeats]);
  return row ? row.room_code : null;
}

/* ── 随机参赛找座：① 有真人在等的未满房(先让真人凑到一起)；② 有机器人的牌桌(真人多的优先，进去顶替机器人)── */
async function findHumanWaitingRoom(mode) {
  const row = await queryOne(`
    SELECT r.room_code FROM gdo_rooms r JOIN gdo_seats s ON s.room_id=r.id JOIN gdo_players p ON p.id=s.player_id
    WHERE r.status='waiting' AND r.room_type='random' AND r.is_full=FALSE AND r.game_mode=$2
    GROUP BY r.id HAVING COUNT(*) < $1 AND bool_or(s.is_connected AND NOT (p.is_bot IS TRUE OR p.player_token LIKE 'botsim:%'))
    ORDER BY r.created_at LIMIT 1`, [mode === '6p' ? 6 : 4, mode]);
  return row ? row.room_code : null;
}
async function findBotSeatRoom(mode) {
  const row = await queryOne(`
    SELECT r.room_code FROM gdo_rooms r JOIN gdo_seats s ON s.room_id=r.id JOIN gdo_players p ON p.id=s.player_id
    WHERE r.status IN ('waiting','playing') AND r.room_type='random' AND r.game_mode=$2
    GROUP BY r.id
    HAVING COUNT(*) = $1 AND bool_or((p.is_bot IS TRUE OR p.player_token LIKE 'botsim:%'))
       AND (bool_or(s.is_connected AND NOT (p.is_bot IS TRUE OR p.player_token LIKE 'botsim:%')) OR bool_or(p.player_token LIKE 'botsim:%'))
    ORDER BY COUNT(*) FILTER (WHERE s.is_connected AND NOT (p.is_bot IS TRUE OR p.player_token LIKE 'botsim:%')) DESC, r.created_at LIMIT 1`, [mode === '6p' ? 6 : 4, mode]);
  return row ? row.room_code : null;
}

module.exports = {
  findHumanWaitingRoom,
  findBotSeatRoom,
  getOrCreatePlayer,
  createRoom,
  findOrCreateOpenRoom,
  findRevivalRoom,
  joinQueue,
  tryMatch,
  createMatch,
  joinRoomByCode,
  createFirstSeat,
  getRoomState,
  swapSeats,
  levelName
};
