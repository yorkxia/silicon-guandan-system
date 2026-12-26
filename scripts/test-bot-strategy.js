/* 训练手册牌例验收 + 机器人安全性测试（离线）。用法：node scripts/test-bot-strategy.js */
'use strict';
const brain = require('../utils/botBrain');
const CT = require('../utils/cardTypes');
const { pickBotPlay, pickReturnCard } = require('../utils/bot');
const { buildRecord } = require('../utils/botRecord');
const { playDeal, randomDeal, brainPlayer } = require('./bot-arena');
let pass = 0; const bad = [];
const ok = (name, c, got) => { if (c) pass++; else bad.push(name + (got !== undefined ? '  实际：' + JSON.stringify(got) : '')); };
const seats = [1, 2, 3, 4].map(s => ({ seat: s, team: s % 2 ? 1 : 2, playerId: 'p' + s }));   // 我=1 下家=2 队友=3 上家=4
const ranks = (cs) => cs ? cs.map(c => c.slice(-1)).sort().join('') : 'pass';
const SIM = { simMs: 5000 };                                      // 测试不受机器快慢影响
function st(hand, cnt, o = {}) {
  return { gameMode: '4p', levelCard: 2, seats, finishOrder: [], playLog: o.log || [], passCount: o.pass || 0, seatLastType: {},
    hands: { p1: hand, p2: Array(cnt[0]).fill('X'), p3: Array(cnt[1]).fill('X'), p4: Array(cnt[2]).fill('X') },
    lastPlay: o.last ? { seat: o.last[0], cards: o.last[1], playType: CT.detectType(o.last[1], 2) } : null };
}
const play = (hand, cnt, o) => pickBotPlay(st(hand, cnt, o), seats[0], SIM);
/* 造出牌记录：除 keep 与我手牌外全部视为已出 */
function logExcept(hand, keep) {
  const deck = []; for (let d = 0; d < 2; d++) { for (const s of 'SHDC') for (const r of '23456789TJQKA') deck.push(s + r); deck.push('LJ', 'BJ'); }
  for (const c of [...hand, ...keep]) deck.splice(deck.indexOf(c), 1);
  return deck.map(c => ({ seat: 1, cards: [c], type: 'none' }));
}

/* 第5页 残局A */
const A = ['S4', 'D4', 'SK', 'DK', 'C9'];
const pairs3 = [1, 2, 3].map(() => ({ seat: 3, cards: ['S5', 'D5'], type: 'pair' }));
let r = play(A, [1, 2, 7], { log: pairs3 }); ok('残局A 队友多次接对→发44', ranks(r) === '44', r);
r = play(A, [1, 2, 7]); ok('残局A 无接对记录也不送单', ranks(r) === '44' || ranks(r) === 'KK', r);
{ /* 外面唯一的对子是55：先44后KK 与 先KK后44 风险相同，关键是不发单9，且 KK 不劣于所选 */
  const o = { simMs: 9e9, simRounds: 200, debug: true };
  const d = brain.decide(brain.makeView(st(A, [2, 2, 1], { log: logExcept(A, ['S5', 'H5', 'SA', 'D7', 'D8']) }), seats[0]), o);
  const val = {}; (o.out || []).forEach(x => { const m = x.match(/^(.*) (-?[\d.]+) n=/); val[ranks(m[1].split(' '))] = +m[2]; });
  ok('残局A变化 不发单9，KK与所选路线等值', d.move && ranks(d.move.cards) !== '9' && val.KK >= Math.max(...Object.values(val)) - 0.3, val);
}
/* 第5页 残局B */
const B = ['S7', 'H7', 'D7', 'C7', 'S3', 'D3', 'C6'];
r = play(B, [1, 10, 10], { last: [2, ['SA', 'DA']], pass: 2 }); ok('残局B 下家剩一张→7777炸', ranks(r) === '7777', r);
r = play(['S3', 'D3', 'C6'], [1, 10, 10]); ok('残局B 收住后发33不发单6', ranks(r) === '33', r);
r = play(B, [1, 10, 10], { last: [3, ['S2', 'D2']], pass: 1 }); ok('残局B 队友已压住→过', r === null, r);
/* 第2页 例牌01（按手册所列牌面，实为28张）*/
const E = ['S3', 'H3', 'D3', 'C3', 'S4', 'D5', 'C6', 'S7', 'D8', 'S9', 'D9', 'ST', 'DT', 'SJ', 'DJ', 'SQ', 'HQ', 'DQ', 'H4', 'D4', 'SK', 'DK', 'SA', 'DA', 'LJ', 'BJ', 'C5', 'C8'];
/* 手册拆法为10手并注明并非最少；这里要求拆法不差于手册，且首发不动炸弹、王和 AA。
   机器人实际找到 8 手：3333|44455|678910|8910JQ|QQKKAA|J|小王|大王 */
const flat = Object.assign({}, brain.DEFAULT_PARAMS['4p'], { kSingle: 0, kPair: 0, kTriple: 0, kFull: 0, kStraight: 0, bombBase: -1, bombSlope: 0 });
ok('例牌01 拆法不多于手册的10手', brain.planCost(E, 2, flat, false) <= 10, brain.planCost(E, 2, flat, false));
r = play(E, [27, 27, 27]); ok('例牌01 首发不动炸弹/王/AA', r && !r.some(c => /^[LB]J$/.test(c) || '3A'.includes(c[1])), r);
r = play(E, [1, 27, 27]); ok('例牌01 下家剩一张→不发单', r && r.length > 1, r);
ok('例牌01 首发不拆3333', !(r || []).some(c => c[1] === '3'), r);
ok('小王+大王不是对子', !brain.genMoves(E, 2, null, false).some(m => m.type === 'pair' && m.cards.includes('LJ')));
/* 第2页 红桃级牌 */
const Wd = ['S6', 'D6', 'C6', 'S9', 'D9', 'H2', 'S3', 'D4', 'C5', 'S7'];
r = play(Wd, [10, 10, 10]); ok('配牌 有领出权→走两手路线', ['24' + '357', '66699'].map(x => x.split('').sort().join('')).includes(ranks(r)) || ranks(r) === '34567', r);
r = play(['S6', 'D6', 'C6', 'H2', 'S9', 'D9', 'SK', 'DK'], [1, 10, 10], { last: [2, ['SA', 'DA']], pass: 2 }); ok('配牌 急需拦截→6666', ranks(r) === '2666', r);
r = play(['S3', 'D4', 'C5', 'H2', 'S7'], [10, 10, 10]); ok('配牌顺子一手走完', r && r.length === 5, r);
r = play(['S4', 'H4', 'D4', 'C4'], [5, 5, 5]); ok('只剩炸弹→整手走完', r && r.length === 4, r);
/* 第3页 记牌：手中KK，桌面已见5张K → 外面1张 */
const seen = new Int16Array(18); seen[13] = 5;
ok('记牌 外面只剩1张K', brain.unseenOf(['SK', 'DK'], seen, 2, 2).u[13] === 1);
/* 第4页 例牌02：第三轮后暂定队友主攻；第四轮后优先盯下家 */
const L = [[1, 5, 1], [2, 5], [3, 5], [3, 5, 1], [4, 5], [2, 4], [2, 2, 1], [3, 2], [4, 2]].map(([seat, k, lead]) => ({ seat, cards: Array(k).fill('S3'), lead: !!lead }));
const V = (n, log) => ({ level: 2, seats, n, done: [], log });
ok('例牌02 第三轮后队友主攻', brain.guessAttacker(V({ 1: 22, 2: 16, 3: 15, 4: 20 }, L), 1) === 3);
ok('例牌02 第四轮后盯下家', brain.guessAttacker(V({ 1: 22, 2: 10, 3: 15, 4: 14 }, [...L, { seat: 4, cards: Array(6).fill('S3'), lead: true }, { seat: 2, cards: Array(6).fill('S3') }]), 2) === 2);

/* 绝不偷看：把别家手牌全换成占位符，决策必须逐手相同（4人/6人各若干局） */
for (const mode of ['4p', '6p']) {
  const opt = { simMs: 1e9, simRounds: 4 }, P = brainPlayer(opt); let same = 0, n = 0;
  for (let g = 0; g < 4; g++) {
    const res = playDeal(mode, 2 + g * 3, randomDeal(mode), 1, { 1: P, 2: P }, (s, so, cards) => {
      const hands = {}; for (const k in s.hands) hands[k] = k === so.playerId ? s.hands[k] : s.hands[k].map(() => 'X');
      n++; if (JSON.stringify(P(Object.assign({}, s, { hands }), so)) === JSON.stringify(cards)) same++;
    });
    /* 匿名牌谱：能完整还原 27 张，且不含身份信息 */
    res.state.seats.forEach(s => { s.name = '张三'; });
    const rec = buildRecord(res.state, res, new Set(['p2']));
    ok(mode + ' 牌谱完整', !!rec && Object.values(rec.hands).every(h => h.length === 27) && rec.actors[2] === 'b');
    ok(mode + ' 牌谱匿名', !!rec && !/张三|"p\d"/.test(JSON.stringify(rec)));
  }
  ok(mode + ' 不偷看别家手牌', same === n, { same, n });
}
/* 规则一致：随机手牌(含多张逢人配)所有出法与规则引擎裁定一致；还贡合法 */
let mism = 0, tot = 0;
for (let i = 0; i < 60; i++) {
  const six = i % 2 === 1, lv = 2 + i % 13, h = randomDeal(six ? '6p' : '4p')[0].slice(0, 12);
  const w = 'H' + '..23456789TJQKA'[lv]; if (i % 3 === 0) { h[0] = w; if (i % 6 === 0) h[1] = w; }
  for (const m of brain.genMoves(h, lv, null, six)) { tot++; const pt = (six ? CT.detectType6p : CT.detectType)(m.cards, lv); if (!pt || (!m.wilds && (pt.value !== m.value || (pt.type !== m.type && !brain.isB(pt.type))))) mism++; }
  const c = pickReturnCard(randomDeal('4p')[0], lv); ok('还贡合法', c && c !== w && '23456789T'.includes(c[1]) && '..23456789TJQKA'.indexOf(c[1]) !== lv, c);
}
ok('出法与规则引擎一致', mism === 0, { mism, tot });

console.log(`通过 ${pass} 项，失败 ${bad.length} 项`); bad.forEach(b => console.log('  ❌ ' + b));
process.exit(bad.length ? 1 : 0);
