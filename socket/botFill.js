/* 机器人补位（后台「4人及6人赛事系统设置」控制，4人/6人、随机/亲友 各一个开关，默认全关）
   · 开关打开时：房间里有真人在等，且最近 30 秒没有新的真人加入 → 机器人补满空位，立即发牌；
   · 机器人只是临时补位：真人随时可以顶替(见 db/gdo*.js joinRoomByCode)，局中也可以；
   · 开关没打开：机器人绝不主动入座。
   补位机器人不走 socket，座位在内存对局态里标 bot:true，由 game.js/game6.js 直接调用 utils/bot.js 出牌，
   策略只看自己的手牌与桌面公开信息。身份存 gdo_players：is_bot=TRUE + token 前缀 botfill:(带随机串，不可猜)。*/
'use strict';
const crypto = require('crypto');
const { query } = require('../db/init');

const FILL_SECONDS = Math.max(1, +(process.env.BOT_FILL_SECONDS || 30));
const GHOST_SECONDS = 20;        // 随机房：离开等候页超过这么久的人不再占座
const KEYS = ['4p_random', '4p_private', '6p_random', '6p_private'];
const NAMES = ['小明', '阿强', '老王', '丽丽', '大鹏', '阿珍', '逗逗', '闪电', '旺财', '花花', '老李', '小芳',
  '阿福', '贝贝', '磊哥', '球球', '大壮', '飞飞', '娜娜', '阿豪', '小北', '糖糖', '阿信', '点点'];

/* ── 开关（gd_settings.bot_fill_<mode>_<type>，'1'=开；读取失败按关处理）── */
async function getSettings() {
  const out = {}; KEYS.forEach(k => { out[k] = false; });
  try {
    const rows = await query(`SELECT skey, sval FROM gd_settings WHERE skey = ANY($1::text[])`, [KEYS.map(k => 'bot_fill_' + k)]);
    rows.forEach(r => { out[r.skey.slice('bot_fill_'.length)] = r.sval === '1'; });
  } catch (e) { console.error('[bot-fill] 读取开关失败，按关闭处理：', e.message); }
  return out;
}
async function setSetting(key, on) {
  if (!KEYS.includes(key)) throw new Error('未知开关');
  await query(`INSERT INTO gd_settings(skey,sval,updated_at) VALUES($1,$2,NOW())
               ON CONFLICT (skey) DO UPDATE SET sval=$2, updated_at=NOW()`, ['bot_fill_' + key, on ? '1' : '0']);
}

/* ── 取 n 个机器人身份（名字互不相同）；固定一批反复使用，不会让玩家表无限增长 ── */
async function pickBots(n) {
  const find = () => query(`SELECT id, display_name FROM gdo_players WHERE is_bot IS TRUE AND player_token LIKE 'botfill:%'`);
  let rows = await find();
  const have = new Set(rows.map(r => r.display_name));
  if (have.size < NAMES.length) {
    for (const nm of NAMES) {
      if (have.has('🤖' + nm)) continue;
      await query(`INSERT INTO gdo_players(player_token,display_name,source,is_bot) VALUES($1,$2,'botfill',TRUE)`,
        ['botfill:' + crypto.randomBytes(20).toString('hex'), '🤖' + nm]);
    }
    rows = await find();
  }
  for (let i = rows.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [rows[i], rows[j]] = [rows[j], rows[i]]; }
  const names = new Set(), out = [];
  for (const r of rows) { if (names.has(r.display_name)) continue; names.add(r.display_name); out.push(r); if (out.length === n) break; }
  return out;
}

/* ── 每种赛制一个补位器；deps 由 matchmaking / matchmaking6 注入 ── */
const fillers = {};
function register(mode, deps) {
  const need = mode === '6p' ? 6 : 4, seatsTbl = mode === '6p' ? 'gdo6_seats' : 'gdo_seats';
  const jobs = new Map();        // roomCode -> { deadline, timer, misses }

  function cancel(roomCode) {
    const j = jobs.get(roomCode);
    if (j) { clearTimeout(j.timer); jobs.delete(roomCode); }
  }
  function schedule(io, roomCode, j, ms) {
    clearTimeout(j.timer);
    j.timer = setTimeout(() => {
      tick(io, roomCode, j).catch(e => {
        console.error('[bot-fill]', e.message);
        if (jobs.get(roomCode) === j) schedule(io, roomCode, j, 5000);
      });
    }, ms);
  }
  const enabled = async (st) => st.room.room_type !== 'tournament' &&
    !!(await getSettings())[mode + '_' + (st.room.room_type === 'private' ? 'private' : 'random')];
  const waiting = (st) => st && st.room.status === 'waiting' && !parseInt(st.room.round_count || 0) && st.seats.length < need;

  /* 告诉等候的人还有几秒补位；开关没开则不提示 */
  async function announce(io, roomCode, j) {
    const st = await deps.getRoomState(roomCode);
    if (!waiting(st) || jobs.get(roomCode) !== j) return;
    const on = await enabled(st), left = Math.ceil((j.deadline - Date.now()) / 1000);
    io.to(roomCode).emit('bot:fill_timer', { seconds: on && left > 0 ? left : 0 });
  }
  /* 有真人新加入：重新计 30 秒 */
  function onHumanJoin(io, roomCode) {
    cancel(roomCode);
    const j = { deadline: Date.now() + FILL_SECONDS * 1000, timer: null, misses: 0 };
    jobs.set(roomCode, j);
    schedule(io, roomCode, j, FILL_SECONDS * 1000);
    announce(io, roomCode, j).catch(() => {});
  }
  /* 等候页打开/刷新/重连：已有计时则只重发剩余秒数，不重新计时 */
  function ensure(io, roomCode) {
    const j = jobs.get(roomCode);
    if (j) announce(io, roomCode, j).catch(() => {}); else onHumanJoin(io, roomCode);
  }

  async function tick(io, roomCode, j) {
    if (jobs.get(roomCode) !== j) return;
    let st = await deps.getRoomState(roomCode);
    if (jobs.get(roomCode) !== j) return;                                // 查询期间又有真人加入 → 由新计时接管
    /* 已坐满却还没发牌(坐满的瞬间数据库报错)：直接补发，绝不能当成"没事了"放弃 */
    if (st && st.room.status === 'waiting' && !parseInt(st.room.round_count || 0) && st.seats.length >= need) {
      cancel(roomCode);
      return deps.ensureNext(io, roomCode, 0);
    }
    if (!waiting(st)) return cancel(roomCode);
    if (!st.seats.some(s => s.is_connected && !s.is_bot)) {              // 没有真人在场：等一会儿，仍没有就作罢(回来时会重新计时)
      if (++j.misses > 12) return cancel(roomCode);
      return schedule(io, roomCode, j, 5000);
    }
    j.misses = 0;
    if (!(await enabled(st))) return schedule(io, roomCode, j, 10000);   // 开关关着：只观察，不入座
    if (deps.isLocked(roomCode)) return schedule(io, roomCode, j, 3000); // 有人正在调整座位，稍等
    if (jobs.get(roomCode) !== j) return;

    if (st.room.room_type === 'random')
      await query(`DELETE FROM ${seatsTbl} WHERE room_id=$1 AND is_connected=FALSE
                   AND disconnected_at < NOW() - INTERVAL '${GHOST_SECONDS} seconds'`, [st.room.id]);
    const taken = new Set((await query(`SELECT seat FROM ${seatsTbl} WHERE room_id=$1`, [st.room.id])).map(s => s.seat));
    const empty = []; for (let s = 1; s <= need; s++) if (!taken.has(s)) empty.push(s);
    const bots = await pickBots(empty.length);
    for (let i = 0; i < empty.length; i++)       // 同一瞬间真人抢先坐下 → 冲突即跳过，把座位让给真人
      await query(`INSERT INTO ${seatsTbl}(room_id,player_id,seat,team,is_ready,is_connected) VALUES($1,$2,$3,$4,TRUE,TRUE)
                   ON CONFLICT DO NOTHING`, [st.room.id, bots[i].id, empty[i], empty[i] % 2 === 1 ? 1 : 2]);

    st = await deps.getRoomState(roomCode);
    if (!st || st.seats.length < need) return schedule(io, roomCode, j, 1000);
    cancel(roomCode);
    io.to(roomCode).emit('bot:fill_timer', { seconds: 0 });
    await deps.broadcastWaiting(io, roomCode, st);
    console.log(`[bot-fill] 🤖 ${mode} ${roomCode} 补位 ${st.seats.filter(s => s.is_fill).length} 个机器人，开赛`);
    await deps.dealAndStart(io, roomCode, st);
  }
  return (fillers[mode] = { onHumanJoin, ensure, cancel, ensureNext: deps.ensureNext });
}

/* 机器人"思考"时长：开局理牌久一些，领出略久，跟牌快；偶尔多想一会儿 */
function thinkMs(state) {
  const r = (a, b) => a + Math.random() * (b - a);
  const ms = state.firstMove ? r(6000, 9000) : state.lastPlay ? r(1200, 3300) : r(1800, 4200);
  return (ms + (Math.random() < 0.12 ? r(1200, 2800) : 0)) * +(process.env.BOT_THINK_SCALE || 1);
}

/* 局中/局间座位换人：把内存对局态里所有按玩家ID记录的地方换成新玩家（就地修改，计时器引用不失效）*/
function remapIds(state, oldId, newId, newName) {
  const m = (id) => (id === oldId ? newId : id);
  (state.finishOrder || []).forEach(f => { if (f.playerId === oldId) { f.playerId = newId; if (newName) f.name = newName; } });
  const tp = state.tributePhase;
  if (!tp) return;
  tp.headPlayerId = m(tp.headPlayerId);
  if (tp.tieGroup) tp.tieGroup = tp.tieGroup.map(m);
  const tr = tp.tieResolve;
  if (tr) {
    tr.giverIds = tr.giverIds.map(m); tr.remaining = tr.remaining.map(m);
    tr.pool.forEach(c => { c.giverId = m(c.giverId); });
    if (tr.assigned[oldId] !== undefined) { tr.assigned[newId] = tr.assigned[oldId]; delete tr.assigned[oldId]; }
  }
}
/* 局间待办的进贡信息(tribute_json)里的玩家ID同样换掉，换人不影响下一局供还 */
function remapTributeJson(raw, oldId, newId) {
  if (!raw) return null;
  const t = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return JSON.stringify(t, (k, v) => (/^(headPlayerId|tributeLeaderId|giverId|receiverId)$/.test(k) && v === oldId ? newId : v));
}

module.exports = { register, get: (mode) => fillers[mode], getSettings, setSetting, thinkMs, remapIds, remapTributeJson, KEYS, FILL_SECONDS };
