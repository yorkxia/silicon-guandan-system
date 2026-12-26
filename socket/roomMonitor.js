/* 房间守护巡检：房间开房满 1 小时后，若「过半玩家离线」→ 120 秒倒计时警告 → 关闭
   四人(默认命名空间 io / gdo_ 表) + 六人(/g6 命名空间 io6 / gdo6_ 表)，随机/私人房都算。
   120 秒内有人回到在线(掉线数不再过半)则取消关闭。
   （由 12h 收紧为 1h：避免机器人/弃赛留下的空房长时间堆积堵塞系统。）*/
const { query } = require('../db/init');

const CHECK_MS = 60 * 1000;             // 每分钟巡检一次
const GRACE_S  = 120;                   // 关闭前倒计时秒数
const AFK_MSG  = '目前赛事房间已经超过一半用户不在线，房间就在120秒后关闭';
const suspects = new Set();             // 上次巡检就卡住的房间（连续两次才处理，避开正常发牌/结算的瞬间）
const engine   = (prefix) => (prefix === 'g6' ? require('./game6') : require('./game'));
const closing  = new Set();             // 正在倒计时的房间（prefix:roomCode），避免重复触发

function startRoomMonitor(io, io6) {
  setInterval(function() {
    sweep(io,  'g4', 'gdo_rooms',  'gdo_seats').catch(e => console.error('[房间守护·4]', e.message));
    sweep(io6, 'g6', 'gdo6_rooms', 'gdo6_seats').catch(e => console.error('[房间守护·6]', e.message));
  }, CHECK_MS);
  console.log('[房间守护] 已启动：每分钟巡检，满1h且过半掉线→120s→关闭');
}

/* 扫一个命名空间下满 12h 的活跃房间 */
/* 服务重启/写库失败会留下"标着在线、其实连接早没了"的座位，牌局会一直等他 → 改回掉线，走正常托管/关桌 */
async function reconcileSeats(ioNs, roomsTbl, seatsTbl) {
  const rows = await query(
    `SELECT s.id, s.socket_id FROM ${seatsTbl} s JOIN ${roomsTbl} r ON r.id=s.room_id
      WHERE r.status IN ('waiting','playing') AND s.is_connected=TRUE AND s.socket_id IS NOT NULL`);
  for (const s of rows) {
    const live = await ioNs.in(s.socket_id).fetchSockets();
    if (!live.length) await query(
      `UPDATE ${seatsTbl} SET is_connected=FALSE, disconnected_at=NOW() WHERE id=$1 AND socket_id=$2`, [s.id, s.socket_id]);
  }
}

async function sweep(ioNs, prefix, roomsTbl, seatsTbl) {
  await reconcileSeats(ioNs, roomsTbl, seatsTbl).catch(e => console.error('[房间守护·校正]', e.message));
  /* ① 兜底：已开赛(started_at 非空)的房间只要"全部座位掉线(全AI托管)"→ 立即关闭、不再进人。
     仅限已开赛：未开赛的私人房/等候房正常会短暂只有1人或建房者socket瞬断，不能误关。*/
  const dead = await query(
    `SELECT r.id, r.room_code FROM ${roomsTbl} r
      WHERE r.status IN ('waiting','playing')
        AND r.started_at IS NOT NULL
        AND (SELECT COUNT(*) FROM ${seatsTbl} s WHERE s.room_id=r.id) > 0
        AND NOT EXISTS (SELECT 1 FROM ${seatsTbl} s JOIN gdo_players p ON p.id=s.player_id
                         WHERE s.room_id=r.id AND s.is_connected=TRUE AND p.player_token NOT LIKE 'botfill:%')
        AND (/* 有补位机器人的桌：真人刚断线 60 秒内不关，给他回来的时间 */
             NOT EXISTS (SELECT 1 FROM ${seatsTbl} s JOIN gdo_players p ON p.id=s.player_id
                          WHERE s.room_id=r.id AND p.player_token LIKE 'botfill:%')
             OR NOT EXISTS (SELECT 1 FROM ${seatsTbl} s
                             WHERE s.room_id=r.id AND s.disconnected_at > NOW() - INTERVAL '60 seconds'))`
  );
  for (const r of dead) {
    await query(`UPDATE ${roomsTbl} SET status='abandoned', is_full=FALSE WHERE id=$1`, [r.id]);
    engine(prefix).dropState(r.room_code);        // 内存牌局一并撤掉，不让它在后台继续打
    ioNs.to(r.room_code).emit('room:closed', {});
    console.log(`[房间守护] 🚪 全部托管(无人在线)，立即关闭 · ${r.room_code}`);
  }

  /* ② 卡房恢复：已开赛、有人在场，却既没有进行中的牌局、也没续上下一局（发牌中途服务重启等）→ 退回等候并重新发牌 */
  const roundsTbl = roomsTbl.replace('rooms', 'rounds');
  const stuck = await query(
    `SELECT r.id, r.room_code FROM ${roomsTbl} r
      WHERE r.status IN ('waiting','playing')
        AND (r.status='playing' OR r.started_at IS NOT NULL
             OR (SELECT COUNT(*) FROM ${seatsTbl} s WHERE s.room_id=r.id) >= ${prefix === 'g6' ? 6 : 4})   /* 满员却从未发牌 */
        AND EXISTS (SELECT 1 FROM ${seatsTbl} s WHERE s.room_id=r.id AND s.is_connected=TRUE)
        AND NOT EXISTS (SELECT 1 FROM (SELECT finished_at FROM ${roundsTbl} WHERE room_id=r.id
                                        ORDER BY round_number DESC, id DESC LIMIT 1) d      /* 只看最新一局 */
                         WHERE d.finished_at IS NULL OR d.finished_at > NOW() - INTERVAL '45 seconds')`);
  const now = new Set(stuck.map(r => prefix + ':' + r.room_code));
  for (const r of stuck) {
    if (!suspects.has(prefix + ':' + r.room_code)) continue;
    console.error(`[房间守护] ⚠️ ${r.room_code} 停在局间，自动恢复发牌`);
    engine(prefix).dropState(r.room_code);
    await query(`UPDATE ${roomsTbl} SET status='waiting' WHERE id=$1 AND status='playing'`, [r.id]);
    const filler = require('./botFill').get(prefix === 'g6' ? '6p' : '4p');
    if (filler) filler.ensureNext(ioNs, r.room_code, 0);
  }
  for (const k of [...suspects]) if (k.startsWith(prefix + ':')) suspects.delete(k);
  now.forEach(k => suspects.add(k));

  const rooms = await query(
    `SELECT r.id, r.room_code,
            (SELECT COUNT(*) FROM ${seatsTbl} s WHERE s.room_id=r.id) AS total,
            (SELECT COUNT(*) FROM ${seatsTbl} s WHERE s.room_id=r.id AND s.is_connected=FALSE) AS offline
       FROM ${roomsTbl} r
      WHERE r.status IN ('waiting','playing')
        AND r.created_at < NOW() - INTERVAL '1 hour'`
  );
  for (const r of rooms) {
    const total   = parseInt(r.total, 10);
    const offline = parseInt(r.offline, 10);
    const key     = prefix + ':' + r.room_code;
    if (total > 0 && offline * 2 > total) {          // 过半掉线
      if (!closing.has(key)) {
        closing.add(key);
        ioNs.to(r.room_code).emit('room:closing', { seconds: GRACE_S, message: AFK_MSG });
        setTimeout(function() {
          finalizeClose(ioNs, roomsTbl, seatsTbl, r.id, r.room_code, key)
            .catch(e => console.error('[房间守护·关闭]', e.message));
        }, GRACE_S * 1000);
      }
    }
  }
}

/* 120 秒后复检：仍活跃且仍过半掉线才真正关闭；否则取消 */
async function finalizeClose(ioNs, roomsTbl, seatsTbl, roomId, roomCode, key) {
  closing.delete(key);
  const rows = await query(
    `SELECT (SELECT status FROM ${roomsTbl} WHERE id=$1) AS status,
            (SELECT COUNT(*) FROM ${seatsTbl} s WHERE s.room_id=$1) AS total,
            (SELECT COUNT(*) FROM ${seatsTbl} s WHERE s.room_id=$1 AND s.is_connected=FALSE) AS offline`,
    [roomId]
  );
  const row = rows[0];
  if (!row) return;
  const total   = parseInt(row.total, 10);
  const offline = parseInt(row.offline, 10);
  const active  = row.status === 'waiting' || row.status === 'playing';
  if (active && total > 0 && offline * 2 > total) {
    await query(`UPDATE ${roomsTbl} SET status='abandoned', is_full=FALSE WHERE id=$1`, [roomId]);
    engine(key.split(':')[0]).dropState(roomCode);
    ioNs.to(roomCode).emit('room:closed', {});
    console.log(`[房间守护] 🚪 满1h且过半掉线，关闭 · ${roomCode}`);
  } else {
    ioNs.to(roomCode).emit('room:closing_cancel', {});   // 有人回来了 → 解除警告
  }
}

module.exports = { startRoomMonitor };
