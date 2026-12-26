/* 机器人对打场（纯逻辑，不连数据库/网络）：同一副牌换边各打一次，抵消牌运。
   用法：node scripts/bot-arena.js [4p|6p] [秒数] [残局推演 1|0]
   新策略 vs 旧策略；多核并行，默认约 50 秒。*/
'use strict';
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const os = require('os');
const CT = require('../utils/cardTypes');
const { createDoubleDeck, createTripleDeck, shuffle, deal4, deal6 } = require('../utils/cards');
const brain = require('../utils/botBrain');
const legacy = require('../utils/botLegacy');

/* 打一副：players[team](state, seatObj) → 牌数组或 null。规则流程与 socket/game.js 一致 */
function playDeal(mode, level, dealt, starter, players, onAct) {
  const six = mode === '6p', total = six ? 6 : 4;
  const detect = six ? CT.detectType6p : CT.detectType;
  const seats = dealt.map((_, i) => ({ seat: i + 1, team: i % 2 ? 2 : 1, playerId: 'p' + (i + 1) }));
  const hands = {}; dealt.forEach((h, i) => { hands['p' + (i + 1)] = h.slice(); });
  const st = { gameMode: mode, levelCard: level, levelTeam1: level, levelTeam2: level, bankerTeam: 1, seats, hands,
    lastPlay: null, passCount: 0, finishOrder: [], seatLastType: {}, playLog: [] };
  let turn = starter, lead = starter, guard = 0;
  const done = () => new Set(st.finishOrder.map(f => f.seat));
  const next = (s, team) => { const d = done(); for (let k = 1; k <= total; k++) { const x = (s - 1 + k) % total + 1; if (!d.has(x) && (!team || seats[x - 1].team === team)) return x; } return null; };
  while (true) {
    const fo = st.finishOrder, hd = fo.length ? fo.filter(f => f.team === fo[0].team).length : 0;
    if (hd >= total / 2 || fo.length >= total - 1) break;
    if (guard++ > 3000) throw new Error('死循环');
    const so = seats[turn - 1], cards = players[so.team](st, so);
    if (onAct) onAct(st, so, cards);
    if (cards && cards.length) {
      const pt = detect(cards, level);
      if (!pt) throw new Error('非法牌型 ' + cards);
      if (st.lastPlay && !CT.canBeat(pt, st.lastPlay.playType)) throw new Error('压不过 ' + cards + ' vs ' + st.lastPlay.cards);
      const h = CT.removeCards(hands[so.playerId], cards);
      if (!h) throw new Error('手里没有 ' + cards);
      hands[so.playerId] = h;
      st.playLog.push({ seat: turn, cards: cards.slice(), lead: !st.lastPlay, type: pt.type });
      st.lastPlay = { seat: turn, cards, playType: pt }; st.seatLastType[turn] = pt.type; st.passCount = 0; lead = turn;
      if (!h.length) fo.push({ position: fo.length + 1, seat: turn, playerId: so.playerId, team: so.team });
      turn = next(turn);
    } else {
      if (!st.lastPlay) throw new Error('领出却不出');
      st.passCount++;
      const d = done(), alive = !d.has(lead), active = total - d.size;
      if (st.passCount >= (alive ? active - 1 : active)) {
        st.lastPlay = null; st.passCount = 0;
        if (!alive) lead = next(lead, seats[lead - 1].team) || next(lead);
        turn = lead;
      } else turn = next(turn);
    }
  }
  const d = done();
  seats.forEach(s => { if (!d.has(s.seat)) st.finishOrder.push({ position: st.finishOrder.length + 1, seat: s.seat, playerId: s.playerId, team: s.team }); });
  const r = (six ? CT.settle6p : CT.settle)(st.finishOrder, level, level);
  return { winner: r.winnerTeam, delta: r.delta, state: st };
}

const brainPlayer = (opt) => (st, so) => { const r = brain.decide(brain.makeView(st, so), opt); return r.move && r.move.cards; };
const legacyPlayer = (st, so) => legacy.pickBotPlay(st, so) || (st.lastPlay ? null : [st.hands[so.playerId].slice().sort()[0]]);
function randomDeal(mode) { return mode === '6p' ? deal6(shuffle(createTripleDeck())) : deal4(shuffle(createDoubleDeck())); }

/* 混编：本队只有 1 个新机器人，其余(含队友)都是旧策略——模拟单个座位被接管 */
const mixed = (P) => (st, so) => so.seat <= 2 ? P(st, so) : legacyPlayer(st, so);

/* 换边对打一副牌；返回 A 方的净升级数与头游次数(两局) */
function duel(mode, A, B) {
  const dealt = randomDeal(mode), level = 2 + Math.floor(Math.random() * 13), s = 1 + Math.floor(Math.random() * dealt.length);
  const x = playDeal(mode, level, dealt, s, { 1: A, 2: B }), y = playDeal(mode, level, dealt, s, { 1: B, 2: A });
  return { net: (x.winner === 1 ? x.delta : -x.delta) + (y.winner === 2 ? y.delta : -y.delta), heads: (x.winner === 1) + (y.winner === 2),
    deltas: [x.winner === 1 ? x.delta : -x.delta, y.winner === 2 ? y.delta : -y.delta] };
}

module.exports = { playDeal, duel, brainPlayer, legacyPlayer, randomDeal };

if (require.main === module || (!isMainThread && workerData && workerData.arena)) {
  if (isMainThread) {
    const mode = process.argv[2] || '4p', secs = +(process.argv[3] || 50), sim = process.argv[4] !== '0';
    const N = Math.max(1, Math.min(os.cpus().length - 2, +(process.env.WORKERS || 12))), all = [];
    let left = N, err = 0;
    for (let i = 0; i < N; i++) {
      const w = new Worker(__filename, { workerData: { arena: 1, mode, secs, sim } });
      w.on('message', m => all.push(...m)); w.on('error', e => { err++; console.error(e); });
      w.on('exit', () => {
        if (--left) return;
        const n = all.length, nets = all.map(r => r.net / 2), mean = nets.reduce((a, b) => a + b, 0) / n;
        const se = Math.sqrt(nets.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) / n);
        const heads = all.reduce((a, r) => a + r.heads, 0) / (2 * n), cnt = {};
        all.forEach(r => r.deltas.forEach(d => { cnt[d] = (cnt[d] || 0) + 1; }));
        console.log(`${mode}${process.env.MIXED ? ' 混编' : ''} 推演=${sim ? '开' : '关'}  ${2 * n} 局：头游率 ${(heads * 100).toFixed(1)}%  每局净升级 ${mean.toFixed(3)} ±${(1.96 * se).toFixed(3)}  升级分布 ${JSON.stringify(cnt)}`);
        const t = all.map(r => r.ms).sort((a, b) => a - b); console.log(`每手最长耗时 中位 ${t[n >> 1]}ms  最大 ${t[n - 1]}ms`);
        if (err) process.exit(1);
      });
    }
  } else {
    const { mode, secs, sim } = workerData, end = Date.now() + secs * 1000, out = [];
    let mx = 0; const base = brainPlayer(sim ? {} : { simCards: 0 });
    const A = (s, o) => { const t = Date.now(), r = base(s, o); mx = Math.max(mx, Date.now() - t); return r; };
    while (Date.now() < end) { mx = 0; const r = duel(mode, process.env.MIXED ? mixed(A) : A, legacyPlayer); r.ms = mx; out.push(r); }
    parentPort.postMessage(out);
  }
}
