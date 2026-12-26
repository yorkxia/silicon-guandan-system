/* 掼蛋 · 机器人策略大脑（四人 / 六人共用）
   依据《掼蛋四人赛进阶训练手册》：先定团队目标 → 排整手拆法 → 记牌 → 判断谁冲谁送 →
   沿出牌顺序检查送牌/拦截 → 残局用"合理假设的余牌"推演几条路线再选。

   公平性约定：本模块只接收 makeView() 产出的"公开视图"——自己的手牌 + 各家余张数 + 已出的牌。
   别家的手牌内容在 makeView 里就被丢弃，下游代码无从读取。

   牌面分槽(slot)：2~14=自然点数(不含逢人配)，15=小王，16=大王，17=逢人配(红桃级牌)。
   记牌一律按实体牌记账，配牌代出的点数不会重复扣减。*/
'use strict';
const { rankVal } = require('./cards');
const { bombScore, detectType, detectType6p } = require('./cardTypes');
const DEFAULT_PARAMS = require('./botParams.json');

const RCH = ['', '', '2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'];
const SUITS = ['S', 'H', 'D', 'C'];
const WILD = 17;

const win = (from, to, len) => {
  const out = [];
  for (let r = from; r <= to; r++) out.push({ ranks: Array.from({ length: len }, (_, i) => r + i), top: r + len - 1 });
  /* A 作最小：A2345 / AA2233 / AAA222 */
  out.push({ ranks: [14].concat(Array.from({ length: len - 1 }, (_, i) => 2 + i)), top: len });
  return out;
};
const W5 = win(2, 10, 5), W3 = win(2, 12, 3), W2 = win(2, 13, 2);
const SHAPES = [
  ...W2.map(w => ({ type: 'triple_straight', need: 3, size: 2, ...w })),
  ...W3.map(w => ({ type: 'dbl_straight', need: 2, size: 3, ...w })),
  ...W5.map(w => ({ type: 'straight', need: 1, size: 5, ...w }))
];
const BOMB_TYPES = new Set(['bomb', 'flush_bomb', 'flush_straight', 'joker_bomb', 'triple_bj', 'triple_lj']);
const isB = (t) => BOMB_TYPES.has(t);

const wildCard = (level) => level ? 'H' + RCH[level] : null;
const slotOf = (c, wild) => c === wild ? WILD : rankVal(c);
const valOf = (slot, level) => slot === WILD || slot === level ? 14.5 : slot;

function beats(a, b) {
  if (!b) return true;
  const ba = isB(a.type), bb = isB(b.type);
  if (ba !== bb) return ba;
  if (ba) return bombScore(a) > bombScore(b);
  return a.type === b.type && a.value > b.value;
}

/* ══════════ 一、整手拆牌：最少还要几次"重新上手"才能走完 ══════════
   每组牌的代价 ≈ 需要别人配合或重新拿权的次数：小散牌≈1，大牌接近 0，炸弹为负(能换回牌权)。*/
function costFns(P) {
  if (P._c) return P._c;
  const curve = (lo, hi, k) => (v) => { const x = Math.max(0, (v - lo) / (hi - lo)); return 1 - k * x * x; };
  const tab = (f) => { const t = {}; for (let v = 1; v <= 16; v++) t[v] = f(v); t[14.5] = f(14.5); return t; };
  const c = {
    single: tab(curve(5, 16, P.kSingle)), pair: tab(curve(4, 15, P.kPair)),
    triple: tab(curve(3, 14.5, P.kTriple)), fullhouse: tab(curve(3, 14.5, P.kFull)),
    straight: tab(curve(4, 14, P.kStraight)), dbl_straight: tab(curve(2, 14, P.kStraight)),
    triple_straight: tab(curve(2, 14, P.kStraight)),
    bomb: (score) => -P.bombBase - P.bombSlope * Math.min(6, Math.max(0, (score - 400) / 100))
  };
  Object.defineProperty(P, '_c', { value: c });
  Object.defineProperty(P, '_memo', { value: new Map() });
  return c;
}

function countsOf(hand, wild) {
  const c = new Int8Array(18);
  for (let i = 0; i < hand.length; i++) c[slotOf(hand[i], wild)]++;
  return c;
}
/* 手里能凑出的同花顺(含逢人配补缺)，用于拆牌与保护花色 */
function flushRuns(hand, wild, w) {
  const by = { S: 0, H: 0, D: 0, C: 0 };
  for (const c of hand) if (c !== wild && c !== 'LJ' && c !== 'BJ') by[c[0]] |= 1 << rankVal(c);
  const out = [];
  for (const s of SUITS) for (const W of W5) {
    let miss = 0;
    for (const r of W.ranks) if (!(by[s] & (1 << r))) miss++;
    if (miss <= w) out.push({ suit: s, mask: by[s], ranks: W.ranks, top: W.top, miss });
  }
  return out;
}

function leafCost(c, w, level, C, six) {
  let cost = 0, trip = 0;
  const pairs = [], fullGain = [];
  /* 剩余逢人配：逐张放到最划算的位置 */
  let extra = null;
  if (w > 0) {
    extra = new Int8Array(15);
    for (let k = 0; k < w; k++) {
      let best = C.single[14.5], at = 0;
      for (let r = 2; r <= 14; r++) {
        const n = c[r] + extra[r]; if (!n) continue;
        const d = rankCost(n + 1, valOf(r, level), C) - rankCost(n, valOf(r, level), C);
        if (d < best) { best = d; at = r; }
      }
      if (at) extra[at]++; else cost += best;
    }
  }
  for (let r = 2; r <= 14; r++) {
    const n = c[r] + (extra ? extra[r] : 0);
    if (!n) continue;
    const v = valOf(r, level);
    if (n === 3) { trip++; cost += C.triple[v]; fullGain.push(C.fullhouse[v] - C.triple[v]); }
    else if (n === 2) { const p = C.pair[v]; cost += p; pairs.push(p); }
    else cost += rankCost(n, v, C);
  }
  if (trip && pairs.length) {
    pairs.sort((a, b) => b - a); fullGain.sort((a, b) => a - b);
    for (let i = 0; i < trip && i < pairs.length; i++) {
      const d = fullGain[i] - pairs[i]; if (d < 0) cost += d;
    }
  }
  const lj = c[15], bj = c[16], full = six ? 3 : 2;
  if (lj === full && bj === full) return cost + C.bomb(1000);
  if (six && bj === 3) cost += C.bomb(460); else if (bj === 2) cost += C.pair[16]; else if (bj) cost += bj * C.single[16];
  if (six && lj === 3) cost += C.bomb(450); else if (lj === 2) cost += C.pair[15]; else if (lj) cost += lj * C.single[15];
  return cost;
}
function rankCost(n, v, C) {
  if (n >= 4) return C.bomb(n * 100 + v);
  return n === 1 ? C.single[v] : n === 2 ? C.pair[v] : C.triple[v];
}

/* 返回整手代价(越低越好)。带缓存，节点数有上限，保证耗时可控。*/
function planCost(hand, level, P, six) {
  if (!hand.length) return 0;
  const C = costFns(P), wild = wildCard(level), c = countsOf(hand, wild), w0 = c[WILD];
  const sf = hand.length >= 5 ? flushRuns(hand, wild, w0) : [];
  let key = level + (six ? 's' : 'f') + String.fromCharCode.apply(null, c);
  for (const f of sf) key += f.suit + f.top + (f.miss ? 'w' + (f.mask) : '');
  const memo = P._memo, hit = memo.get(key);
  if (hit !== undefined) return hit;

  let best = Infinity, nodes = 0;
  const CAP = 260;
  const rec = (idx, w, acc) => {
    const t = acc + leafCost(c, w, level, C, six);
    if (t < best) best = t;
    if (++nodes > CAP) return;
    for (let i = idx; i < SHAPES.length; i++) {
      const S = SHAPES[i];
      let miss = 0, fit = 0, bad = 0;
      for (const r of S.ranks) {
        const n = c[r];
        if (n < S.need) { miss += S.need - n; if (miss > w) break; }
        else if (n === S.need) fit++;
        else if (n >= 4) bad++;
      }
      if (miss > w || bad > 1 || (S.need === 1 && fit + miss < 3) || (S.need === 2 && fit + miss < 2)) continue;
      const took = S.ranks.map(r => { const n = Math.min(c[r], S.need); c[r] -= n; return n; });
      rec(i, w - miss, acc + C[S.type][S.top]);
      S.ranks.forEach((r, k) => { c[r] += took[k]; });
      if (nodes > CAP) return;
    }
  };
  rec(0, w0, 0);
  for (let i = 0; i < sf.length && i < 8; i++) {
    const f = sf[i], took = [];
    for (const r of f.ranks) if (f.mask & (1 << r)) { c[r]--; took.push(r); }
    nodes = 0;
    rec(0, w0 - f.miss, C.bomb(550 + f.top));
    for (const r of took) c[r]++;
  }
  if (memo.size > 30000) memo.clear();
  memo.set(key, best);
  return best;
}

/* ══════════ 二、列出全部有意义的合法出法 ══════════ */
function genMoves(hand, level, cur, six) {
  const wild = wildCard(level), by = Array.from({ length: 18 }, () => []);
  for (const c of hand) by[slotOf(c, wild)].push(c);
  const w = by[WILD].length;
  /* 同点数里，把同花顺用得上的花色排到最后再用 */
  const runs = hand.length >= 5 ? flushRuns(hand, wild, w) : [];
  if (runs.length) {
    const keep = (c) => { let n = 0; const r = rankVal(c); for (const f of runs) if (f.suit === c[0] && f.ranks.includes(r)) n++; return n; };
    for (let r = 2; r <= 14; r++) if (by[r].length > 1) by[r] = by[r].map(c => [keep(c), c]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
  }
  const seen = new Map(), out = [];
  const add = (cards, type, value, size) => {
    const m = { cards, type, value, size, wilds: 0 };
    if (!w && cur && !beats(m, cur)) return;
    const key = cards.slice().sort().join('');
    const old = seen.get(key);
    /* 同一组实体牌取最强解释，与 cardTypes 的裁定一致 */
    if (old) {
      const s = isB(type) ? 1e6 + bombScore(m) : value, o = isB(old.type) ? 1e6 + bombScore(old) : old.value;
      if (s > o) { old.type = type; old.value = value; old.size = size; }
      return;
    }
    for (const c of cards) if (c === wild) m.wilds++;
    seen.set(key, m); out.push(m);
  };
  const take = (r, n) => {              // 取 n 张 r 点，不足用逢人配补；返回 [牌, 用掉的配牌数]
    const nat = Math.min(by[r].length, n); return [by[r].slice(0, nat), n - nat];
  };
  const W = (n, from) => by[WILD].slice(from || 0, (from || 0) + n);
  const ct = cur && cur.type, want = (t) => !cur || ct === t;

  if (want('single')) {
    for (let r = 2; r <= 16; r++) if (by[r].length) add([by[r][0]], 'single', valOf(r, level));
    if (w) add(W(1), 'single', 14.5);
  }
  if (want('pair')) {
    for (let r = 2; r <= 14; r++) { const n = by[r].length; if (n && n + w >= 2) { const [a, m] = take(r, 2); add([...a, ...W(m)], 'pair', valOf(r, level)); } }
    if (w >= 2) add(W(2), 'pair', 14.5);
    for (const j of [15, 16]) if (by[j].length >= 2) add(by[j].slice(0, 2), 'pair', j);
  }
  if (want('triple') || want('fullhouse')) {
    for (let r = 2; r <= 14; r++) {
      const n = by[r].length; if (!n || n + w < 3) continue;
      const [a, m] = take(r, 3), v = valOf(r, level);
      if (want('triple')) add([...a, ...W(m)], 'triple', v);
      if (want('fullhouse')) for (let q = 2; q <= 14; q++) {
        if (q === r || !by[q].length) continue;
        const [b, m2] = take(q, 2); if (m + m2 > w) continue;
        if (m && b.length === 2 && valOf(q, level) > v) continue;   // 该组实体牌会被裁定为更大的那个三张
        add([...a, ...b, ...W(m + m2)], 'fullhouse', v);
      }
    }
  }
  /* 两张逢人配时，同一组牌可能既像钢板又像三连对：两种都生成，由 add() 按裁定规则留最强解释 */
  for (const S of SHAPES) if (want(S.type) || (w >= 2 && S.need > 1 && (ct === 'dbl_straight' || ct === 'triple_straight'))) {
    let miss = 0; for (const r of S.ranks) miss += Math.max(0, S.need - by[r].length);
    if (miss > w) continue;
    const cards = []; for (const r of S.ranks) cards.push(...by[r].slice(0, S.need));
    cards.push(...W(miss));
    let type = S.type, value = S.top;
    if (type === 'straight') {
      const suits = new Set(cards.filter(c => c !== wild).map(c => c[0]));
      if (suits.size === 1) type = 'flush_straight';
    }
    add(cards, type, value, S.size);
  }
  /* 炸弹 */
  for (let r = 2; r <= 14; r++) {
    const n = by[r].length; if (!n) continue;
    for (let k = Math.max(4, n); k <= n + w; k++) add([...by[r], ...W(k - n)], 'bomb', valOf(r, level), k);
    for (let k = 4; k < n; k++) add(by[r].slice(0, k), 'bomb', valOf(r, level), k);
  }
  for (const f of runs) {
    const cards = [];
    for (const r of f.ranks) if (f.mask & (1 << r)) cards.push(f.suit + RCH[r]);
    add([...cards, ...W(f.miss)], 'flush_straight', f.top, 5);
  }
  const full = six ? 3 : 2;
  if (by[15].length === full && by[16].length === full) add([...by[15], ...by[16]], 'joker_bomb', 99999);
  if (six && by[16].length === 3) add(by[16].slice(), 'triple_bj', 160);
  if (six && by[15].length === 3) add(by[15].slice(), 'triple_lj', 150);
  return cur ? out.filter(m => beats(m, cur)) : out;
}

function without(hand, cards) {
  const h = hand.slice();
  for (const c of cards) h.splice(h.indexOf(c), 1);
  return h;
}

/* ══════════ 三、记牌与读牌 ══════════ */
/* u[slot]=外面还没见到的张数；N=外面总张数 */
function unseenOf(hand, seen, level, decks) {
  const wild = wildCard(level), u = new Int16Array(18);
  for (let r = 2; r <= 14; r++) u[r] = r === level ? decks * 3 : decks * 4;
  u[15] = u[16] = u[WILD] = decks;
  for (const c of hand) u[slotOf(c, wild)]--;
  for (let i = 2; i < 18; i++) u[i] = Math.max(0, u[i] - seen[i]);
  let N = 0; for (let i = 2; i < 18; i++) N += u[i];
  return { u, N };
}
/* 某家(占外面牌的比例 p)在 k 张关键牌里至少拿到 need 张的概率 */
function atLeast(k, p, need) {
  if (k < need) return 0;
  const q = 1 - p; let t = Math.pow(q, k), s = t;
  for (let i = 1; i < need; i++) { t = t * (k - i + 1) / i * p / q; s += t; }
  return Math.max(0, 1 - s);
}
const COUNT = { single: 1, pair: 2, triple: 3, fullhouse: 5, straight: 5, dbl_straight: 6, triple_straight: 6 };

/* n 张余牌的一家，压得过(type,value)的概率：普通牌 / 炸弹 分开给出 */
function canBeatProb(m, n, U, level) {
  if (n <= 0 || U.N <= 0) return [0, 0];
  const p = Math.min(0.999, n / U.N), need = COUNT[m.type] || 99;
  let norm = 0;
  if (!isB(m.type) && n >= need) {
    if (need <= 3) {
      let q = 1;
      for (let s = 2; s < 18; s++) if (U.u[s] && valOf(s, level) > m.value) {
        const k = s <= 14 && need > 1 ? U.u[s] + U.u[WILD] * 0.5 : U.u[s];
        q *= 1 - (need === 1 ? 1 - Math.pow(1 - p, k) : atLeast(Math.round(k), p, need));
        if (s > 14 && s < 17 && need === 3) q = Math.min(1, q);
      }
      norm = 1 - q;
    } else if (m.type === 'fullhouse') {
      let q = 1;
      for (let s = 2; s <= 14; s++) if (valOf(s, level) > m.value) q *= 1 - atLeast(U.u[s], p, 3);
      norm = (1 - q) * Math.min(1, n / 9);
    } else norm = Math.max(0, 14 - m.value) * (m.type === 'straight' ? 0.07 : 0.03) * Math.min(1, n / 16);
  }
  let bomb = 0;
  if (n >= 4 && m.type !== 'joker_bomb') {
    const sc = isB(m.type) ? bombScore(m) : 0;
    let q = 1;
    for (let s = 2; s <= 14; s++) {
      const v = valOf(s, level);
      let need4 = 4; while (need4 * 100 + v <= sc) need4++;
      if (n >= need4) q *= 1 - atLeast(U.u[s], p, need4);
    }
    if (sc < 550 && n >= 5) q *= 1 - 0.12 * Math.min(1, n / 20);
    bomb = 1 - q;
  }
  return [norm, bomb];
}
/* 这家剩下的牌"正好一手、且压得过"的概率：直接送走的风险 / 送牌成功的机会 */
function exactOut(m, n, U, level, likesType) {
  if (isB(m.type) || n !== COUNT[m.type] || U.N <= 0) return 0;
  let hi = 0;
  for (let s = 2; s < 18; s++) if (valOf(s, level) > m.value) hi += U.u[s];
  const base = n === 1 ? 1 : n === 2 ? 0.42 : n === 3 ? 0.25 : n === 5 ? 0.3 : 0.12;
  const frac = n === 5 || n === 6 ? Math.max(0, 14 - m.value) / 11 : hi / U.N;
  return Math.min(1, base * (likesType ? 1.6 : 1)) * frac;
}

/* ══════════ 四、公开视图 ══════════ */
function makeView(state, seatObj) {
  const seats = state.seats.map(s => ({ seat: s.seat, team: s.team })).sort((a, b) => a.seat - b.seat);
  const n = {};
  for (const s of state.seats) n[s.seat] = (state.hands[String(s.playerId)] || []).length;   // 只取张数
  const lp = state.lastPlay;
  return {
    six: state.gameMode === '6p', level: state.levelCard || 0, me: seatObj.seat, team: seatObj.team, seats, n,
    hand: (state.hands[String(seatObj.playerId)] || []).slice(),
    cur: lp ? { seat: lp.seat, type: lp.playType.type, value: lp.playType.value, size: lp.playType.size } : null,
    done: (state.finishOrder || []).map(f => ({ seat: f.seat, team: f.team })),
    passCount: state.passCount || 0,
    log: (state.playLog || []).map(p => ({ seat: p.seat, cards: p.cards, lead: !!p.lead, type: p.type || null })),
    /* 过A：庄家打A时，头游且队友不垫底才算成功 */
    mustDouble: { 1: state.bankerTeam === 1 && state.levelTeam1 === 14, 2: state.bankerTeam === 2 && state.levelTeam2 === 14 }
  };
}

/* 由公开出牌记录归纳：已见的牌、各家主动领出次数、各家出过的牌型 */
function readTable(v) {
  const wild = wildCard(v.level), seen = new Int16Array(18), leads = {}, likes = {};
  for (const s of v.seats) { leads[s.seat] = 0; likes[s.seat] = {}; }
  for (const p of v.log) {
    for (const c of p.cards) seen[slotOf(c, wild)]++;
    if (p.lead) leads[p.seat]++;
    const t = p.type || (p.cards.length === 1 ? 'single' : p.cards.length === 2 ? 'pair' : null);
    if (t) likes[p.seat][t] = (likes[p.seat][t] || 0) + 1;
  }
  return { seen, leads, likes };
}
/* 主攻判断：减牌多、又能自己拿回牌权的人分数更高。返回本队当前最像主攻的座位(分不出则 null)。*/
function guessAttacker(v, team, T) {
  T = T || readTable(v);
  const done = new Set(v.done.map(d => d.seat));
  const list = v.seats.filter(s => s.team === team && !done.has(s.seat))
    .map(s => ({ seat: s.seat, sc: (27 - v.n[s.seat]) + 2 * T.leads[s.seat] })).sort((a, b) => b.sc - a.sc);
  if (!list.length) return null;
  return list.length === 1 || list[0].sc - list[1].sc >= 3 ? list[0].seat : null;
}

/* ══════════ 五、逐手四问 → 打分 ══════════
   ctx: {six, level, me, team, order:[me 之后仍在打的座位(含领先者)], n, teamOf, cur, U, leads, likes, doneCnt} */
function scoreMoves(hand, ctx, P) {
  const { n, teamOf, cur, U, level, six } = ctx;
  const moves = genMoves(hand, level, cur, six);
  const H0 = cur ? planCost(hand, level, P, six) : 0;
  const threat = (s, k) => k <= 0 ? P.threat * 1.5 : P.threat * Math.exp(-(k - 1) / P.threatTau) * (1 + P.leadThreat * Math.min(4, ctx.leads[s] || 0));
  const holderMate = cur && teamOf[cur.seat] === ctx.team;
  const out = [];
  for (const m of moves) {
    const k = m.cards.length;
    if (k === hand.length) { out.push({ m, s: 100 - (isB(m.type) ? 0.1 : 0) }); continue; }
    const rest = without(hand, m.cards);
    let s = -planCost(rest, level, P, six) - P.wildCost * m.wilds;
    /* 沿出牌顺序走一遍：谁先看到这手牌、谁能截、谁会被送走 */
    let open = 1, give = 0, danger = 0;
    for (const o of ctx.order) {
      const [a, b] = canBeatProb(m, n[o], U, level);
      const ex = exactOut(m, n[o], U, level, !!(ctx.likes[o] && ctx.likes[o][m.type]));
      if (teamOf[o] === ctx.team) { give += open * ex; continue; }
      const bw = P.oppBomb * (rest.length <= 6 ? 2 : 1);
      const pb = Math.min(0.98, a * P.oppWill + (1 - a * P.oppWill) * b * Math.min(1, bw));
      danger += open * (ex * P.dangerOut + pb * threat(o, n[o] - (isB(m.type) ? 4 : k)) * 0.5);
      open *= 1 - pb;
    }
    s += P.lead * open + P.give * give - danger;
    if (!cur && !isB(m.type)) s += P.looseFirst * Math.max(0, costFns(P)[m.type][m.value]);   // 有回手牌时先处理走不掉的散牌
    if (holderMate) s -= P.overMate + (n[cur.seat] <= 5 ? P.overMateLow : 0);
    out.push({ m, s });
  }
  if (cur) {
    let s = -H0;
    /* 我放过：后面还没表态的人里，队友能否接住、对手能否再压 */
    let hold = 1, mateGets = 0, oppGets = 0;
    const after = ctx.order.slice(0, Math.max(0, ctx.toAct));
    const curM = { type: cur.type, value: cur.value, size: cur.size };
    for (const o of after) {
      if (o === cur.seat) break;
      const [a, b] = canBeatProb(curM, n[o], U, level), mate = teamOf[o] === ctx.team;
      const pr = (mate && holderMate) ? 0 : a * P.oppWill + (1 - a) * b * P.oppBomb;
      if (mate) mateGets += hold * pr; else oppGets += hold * pr * (1 + threat(o, n[o]) * 0.3);
      hold *= 1 - pr;
    }
    if (holderMate) s += P.mateLead * hold;
    else s -= hold * (P.oppLead + threat(cur.seat, n[cur.seat]));
    s += P.mateLead * mateGets - P.oppLead * oppGets * 0.5;
    out.push({ m: null, s });
  }
  out.sort((a, b) => b.s - a.s);
  return out;
}

function ctxFromView(v, T) {
  const done = new Set(v.done.map(d => d.seat)), teamOf = {};
  v.seats.forEach(s => { teamOf[s.seat] = s.team; });
  const seats = v.seats.map(s => s.seat), i = seats.indexOf(v.me), order = [];
  for (let k = 1; k < seats.length; k++) { const s = seats[(i + k) % seats.length]; if (!done.has(s)) order.push(s); }
  const holderAlive = v.cur && !done.has(v.cur.seat);
  const toAct = v.cur ? Math.max(0, order.length + 1 - (holderAlive ? 1 : 0) - v.passCount - 1) : 0;
  return { six: v.six, level: v.level, me: v.me, team: v.team, order, n: v.n, teamOf, cur: v.cur, toAct,
           U: unseenOf(v.hand, T.seen, v.level, v.six ? 3 : 2), leads: T.leads, likes: T.likes };
}

/* ══════════ 六、残局推演 ══════════
   按公开信息随机分配外面的牌(不是真实底牌)，对最好的几种出法各推演到分出名次，取平均。*/
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/* 本队视角的名次价值：按系统真实升级表(四人 3/2/1，六人 4/3/2/1)；打A局头末不算过A */
function finishValue(order, v) {
  const head = order[0].team, tot = order.length;
  let d;
  if (order[tot - 1].team === head) d = 1;
  else { let c = 0; for (let i = 0; i < tot / 2; i++) if (order[i].team === head) c++; d = c + 1; }
  let val = d + 0.5;                                   // 头游本身还带来下局坐庄与受贡
  if (v.mustDouble[head]) val = d >= 2 ? 6 : 0.3;
  else if (v.mustDouble[3 - head]) val += 1;           // 拦住对方过A
  return head === v.team ? val : -val;
}

function unseenCards(v) {
  const left = {};
  const put = (c, k) => { left[c] = (left[c] || 0) + k; };
  const d = v.six ? 3 : 2;
  for (const s of SUITS) for (let r = 2; r <= 14; r++) put(s + RCH[r], d);
  put('LJ', d); put('BJ', d);
  for (const c of v.hand) put(c, -1);
  for (const p of v.log) for (const c of p.cards) put(c, -1);
  const out = [];
  for (const c in left) for (let i = 0; i < left[c]; i++) out.push(c);
  return out;
}

function playout(v, T, hands, first, P) {
  const seats = v.seats.map(s => s.seat), teamOf = {}, done = v.done.slice(), dset = new Set(done.map(d => d.seat));
  v.seats.forEach(s => { teamOf[s.seat] = s.team; });
  const total = seats.length, half = total / 2, seen = Int16Array.from(T.seen), wild = wildCard(v.level);
  const n = Object.assign({}, v.n);
  let turn = v.me, cur = v.cur, pass = v.passCount, force = first, guard = 0;
  const next = (s) => { let i = seats.indexOf(s); for (let k = 1; k <= total; k++) { const x = seats[(i + k) % total]; if (!dset.has(x)) return x; } return s; };
  while (guard++ < 400) {
    const hc = done.length ? done.filter(d => d.team === done[0].team).length : 0;
    if (hc >= half || done.length >= total - 1) break;
    let m;
    if (force !== undefined) { m = force; force = undefined; }
    else {
      const order = []; const i = seats.indexOf(turn);
      for (let k = 1; k < total; k++) { const s = seats[(i + k) % total]; if (!dset.has(s)) order.push(s); }
      const alive = cur && !dset.has(cur.seat);
      const ctx = { six: v.six, level: v.level, me: turn, team: teamOf[turn], order, n, teamOf, cur,
        toAct: cur ? Math.max(0, order.length - (alive ? 1 : 0) - pass) : 0,
        U: unseenOf(hands[turn], seen, v.level, v.six ? 3 : 2), leads: T.leads, likes: T.likes };
      m = scoreMoves(hands[turn], ctx, P)[0].m;
    }
    if (m) {
      hands[turn] = without(hands[turn], m.cards); n[turn] = hands[turn].length;
      for (const c of m.cards) seen[slotOf(c, wild)]++;
      cur = { seat: turn, type: m.type, value: m.value, size: m.size }; pass = 0;
      if (!n[turn]) { done.push({ seat: turn, team: teamOf[turn] }); dset.add(turn); }
      turn = next(turn);
    } else {
      pass++;
      const active = total - dset.size, alive = !dset.has(cur.seat);
      if (pass >= (alive ? active - 1 : active)) {
        if (alive) turn = cur.seat;
        else {                                          // 接风：最近的同队队友领出
          let i = seats.indexOf(cur.seat), r = null;
          for (let k = 1; k <= total && r === null; k++) { const x = seats[(i + k) % total]; if (!dset.has(x) && teamOf[x] === teamOf[cur.seat]) r = x; }
          turn = r === null ? next(cur.seat) : r;
        }
        cur = null; pass = 0;
      } else turn = next(turn);
    }
  }
  for (const s of seats) if (!dset.has(s)) done.push({ seat: s, team: teamOf[s] });
  return finishValue(done, v);
}

/* 手册第5页「队友牌最大时先让」：压队友必须比放过明显更好(以升级数计)，平手一律让 */
const YIELD = 0.4;

function decide(v, opt) {
  opt = opt || {};
  const P = opt.params || DEFAULT_PARAMS[v.six ? '6p' : '4p'];
  const T = readTable(v);
  /* 用到逢人配的出法，再经规则引擎裁定一次，解释不一致的直接剔除 */
  const judge = v.six ? detectType6p : detectType;
  const ranked = scoreMoves(v.hand, ctxFromView(v, T), P);
  while (ranked.length && ranked[0].m && ranked[0].m.wilds && !agrees(ranked[0].m)) ranked.shift();
  function agrees(m) { const pt = judge(m.cards, v.level); return !!pt && pt.value === m.value && (pt.type === m.type || isB(pt.type) && isB(m.type)); }
  if (!ranked.length) return { move: null, ranked };
  let best = ranked[0];
  const simCards = opt.simCards !== undefined ? opt.simCards : P.simCards;
  if (best.s < 99 && ranked.length > 1 && simCards) {
    const done = new Set(v.done.map(d => d.seat));
    const others = v.seats.filter(s => s.seat !== v.me && !done.has(s.seat)).map(s => s.seat);
    const need = others.reduce((a, s) => a + v.n[s], 0);
    if (need + v.hand.length <= simCards) {
      const pool = unseenCards(v);
      if (pool.length >= need) {
        const cand = ranked.filter(r => ranked[0].s - r.s < P.simMargin).slice(0, opt.simTop || 5).filter(r => !r.m || !r.m.wilds || agrees(r.m));
        if (cand.length > 1) {
          const rand = rng(pool.length * 7919 + v.hand.length * 104729 + v.log.length * 31 + v.me);
          const sums = cand.map(() => 0), sq = cand.map(() => 0), t0 = Date.now(), maxMs = opt.simMs || 45, rounds = opt.simRounds || 24;
          let done1 = 0;
          for (let g = 0; g < rounds; g++) {
            for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); const t = pool[i]; pool[i] = pool[j]; pool[j] = t; }
            const deal = { [v.me]: v.hand }; let at = 0;
            for (const s of others) { deal[s] = pool.slice(at, at + v.n[s]); at += v.n[s]; }
            const row = cand.map(c => playout(v, T, Object.assign({}, deal), c.m, P));   // 同一假设下比较所有路线
            row.forEach((x, i) => { sums[i] += x; sq[i] += (x - row[0]) * (x - row[0]); }); done1++;
            if (Date.now() - t0 > maxMs) break;
          }
          if (opt.debug) opt.out = cand.map((c, i) => (c.m ? c.m.cards.join(' ') : 'pass') + ' ' + (sums[i] / done1).toFixed(2) + ' n=' + done1);
          if (done1 >= 3) {
            const mateHolds = v.cur && !done.has(v.cur.seat) && v.seats.some(x => x.seat === v.cur.seat && x.team === v.team);
            /* 推演次数有限、结果带噪声：与原判断逐局配对比较，差距达到 simT 倍标准误才推翻原判断。
               服务器越慢推演越少，门槛自动越高，不会因为机器慢而乱出牌。
               只有 6p 设了 simT：4p 单座接管实测反而略弱(每局 -0.05±0.04)，故不启用。*/
            const sure = (i) => { const d = (sums[i] - sums[0]) / done1, va = Math.max(0.05, sq[i] / done1 - d * d); return d > P.simT * Math.sqrt(va / done1); };
            let bi = 0, bs = -Infinity;
            cand.forEach((c, i) => { if (i && P.simT && !sure(i)) return; const z = sums[i] / done1 + P.simPrior * (c.s - cand[0].s) - (c.m && mateHolds ? YIELD : 0); if (z > bs) { bs = z; bi = i; } });
            best = cand[bi];
          }
        }
      }
    }
  }
  return { move: best.m, ranked };
}

module.exports = { decide, makeView, readTable, guessAttacker, planCost, genMoves, beats, scoreMoves, finishValue, unseenOf, valOf, isB, DEFAULT_PARAMS };
