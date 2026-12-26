/* 真实牌局复盘报告（只读数据库，不改线上打法）。用法：DATABASE_URL=... node scripts/bot-review.js [最近N局]
   按手册第6页的三个指标：主攻预测、送牌效果、名次成绩。*/
'use strict';
const { query } = require('../db/init');
const brain = require('../utils/botBrain');
const CT = require('../utils/cardTypes');

function analyse(rec, R) {
  const six = rec.mode === '6p', total = six ? 6 : 4, team = s => s % 2 ? 1 : 2;
  const seats = Object.keys(rec.hands).map(s => ({ seat: +s, team: team(+s) }));
  const n = {}, bots = {}, log = []; seats.forEach(s => { n[s.seat] = 27; bots[s.seat] = rec.actors[s.seat] === 'b'; });
  let tricks = 0, give = null, guessed = false;
  for (const p of rec.plays) {
    if (p.l) {
      tricks++; give = null;
      if (tricks === 4 && !guessed) {                       // 三轮结束时预测
        guessed = true;
        for (const t of [1, 2]) {
          const g = brain.guessAttacker({ level: rec.level, seats, n, done: [], log }, t);
          R.pred.all++; if (g) { R.pred.made++; if (rec.order.find(s => team(s) === t) === g) R.pred.first++; }
        }
      }
      const mates = seats.filter(s => s.team === team(p.s) && s.seat !== p.s && n[s.seat] === p.c.length);
      if (mates.length && p.c.length <= 3) { give = p.s; R.give.all++; }   // 张数正好等于队友余张 = 送牌
    } else if (give) {
      if (n[p.s] === p.c.length) { if (team(p.s) === team(give)) R.give.mate++; else R.give.opp++; }
      give = null;
    }
    n[p.s] -= p.c.length; if (p.b) bots[p.s] = true;
    log.push({ seat: p.s, cards: p.c, lead: !!p.l, type: (CT[six ? 'detectType6p' : 'detectType'](p.c, rec.level) || {}).type });
  }
  /* 机器人多的一方 vs 真人多的一方 */
  const c = { 1: 0, 2: 0 }; seats.forEach(s => { if (bots[s.seat]) c[s.team]++; });
  if (c[1] !== c[2]) { const b = c[1] > c[2] ? 1 : 2, d = rec.winner === b ? rec.delta : -rec.delta; R.vs.n++; R.vs.net += d; if (d > 0) R.vs.win++; R.vs.dist[d] = (R.vs.dist[d] || 0) + 1; }
}
const pc = (a, b) => b ? (100 * a / b).toFixed(1) + '%' : '—';

module.exports = { analyse };
if (require.main === module) (async () => {
  for (const mode of ['4p', '6p']) {
    const q = await query('SELECT record FROM gd_bot_rounds WHERE game_mode=$1 ORDER BY id DESC LIMIT $2', [mode, +(process.argv[2] || 1000)]);
    const rows = Array.isArray(q) ? q : q.rows, R = { pred: { all: 0, made: 0, first: 0 }, give: { all: 0, mate: 0, opp: 0 }, vs: { n: 0, win: 0, net: 0, dist: {} } };
    rows.forEach(x => analyse(typeof x.record === 'string' ? JSON.parse(x.record) : x.record, R));
    console.log(`\n【${mode}】${rows.length} 局${rows.length < 100 ? '（样本少，只用于找错）' : ''}`);
    console.log(`① 主攻预测：第三轮作出判断 ${pc(R.pred.made, R.pred.all)}，其中该人在本队先走 ${pc(R.pred.first, R.pred.made)}`);
    console.log(`② 送牌：${R.give.all} 次，队友直接走完 ${R.give.mate}，误送对手走完 ${R.give.opp}`);
    console.log(`③ 机器人较多一方：${R.vs.n} 局，头游率 ${pc(R.vs.win, R.vs.n)}，每局净升级 ${R.vs.n ? (R.vs.net / R.vs.n).toFixed(2) : '—'}，分布 ${JSON.stringify(R.vs.dist)}`);
  }
  process.exit(0);
})().catch(e => { console.error('复盘失败：', e.message); process.exit(1); });
