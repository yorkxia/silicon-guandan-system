/* 掼蛋 · 匿名牌谱（供机器人复盘训练）
   只存座位号、牌和名次；不存玩家ID、昵称、房间号。actors 标明每个座位是真人(h)/测试机器人(b)，
   被托管接手后打出的每一手在 plays 里带 b:1。全机器人的局不存。只保留最近 KEEP 局。
   写库失败只记日志，绝不影响结算。*/
'use strict';
const { query } = require('../db/init');
const KEEP = 3000;
let count = 0;

/* 由对局状态整理出匿名牌谱（纯函数，便于测试）；记录不完整(如重启丢失)返回 null */
function buildRecord(state, result, botIds) {
  const log = state.playLog || [], hands = {}, actors = {};
  for (const s of state.seats) {
    hands[s.seat] = (state.hands[String(s.playerId)] || []).slice();
    actors[s.seat] = botIds.has(String(s.playerId)) ? 'b' : 'h';
  }
  for (const p of log) hands[p.seat].push(...p.cards);
  if (Object.values(hands).some(h => h.length !== 27)) return null;
  return {
    mode: state.gameMode, level: state.levelCard, banker: state.bankerTeam || null,
    levels: [state.levelTeam1, state.levelTeam2],
    hands, actors,
    plays: log.map(p => Object.assign({ s: p.seat, c: p.cards }, p.lead ? { l: 1 } : null, p.bot ? { b: 1 } : null)),
    order: state.finishOrder.map(f => f.seat), delta: result.delta, winner: result.winnerTeam
  };
}

async function saveRound(state, result) {
  try {
    const ids = state.seats.map(s => s.playerId);
    const r = await query('SELECT id FROM gdo_players WHERE id = ANY($1::int[]) AND is_bot IS TRUE', [ids]);
    const bots = new Set((Array.isArray(r) ? r : (r && r.rows) || []).map(x => String(x.id)));
    if (bots.size === ids.length) return;
    const rec = buildRecord(state, result, bots);
    if (!rec) return;
    await query('INSERT INTO gd_bot_rounds(game_mode, record) VALUES($1,$2)', [rec.mode, JSON.stringify(rec)]);
    if (++count % 50 === 0)
      await query('DELETE FROM gd_bot_rounds WHERE id <= (SELECT MAX(id) FROM gd_bot_rounds) - $1', [KEEP]);
  } catch (e) { console.error('[bot-record] 牌谱未保存（不影响对局）：', e && e.message); }
}

module.exports = { saveRound, buildRecord };
