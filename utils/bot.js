/* 掼蛋 · 机器人入口（4人/6人 托管与测试机器人共用）
   策略在 botBrain.js（依据训练手册），参数在 botParams.json（由 scripts/bot-train.js 对局训练得出）。
   安全约定：新策略若抛异常或给出未通过规则校验的牌，自动退回旧策略 botLegacy.js；
   返回 null = 不出 / 无牌可出，调用方已有兜底，绝不会卡死回合。*/
'use strict';
const legacy = require('./botLegacy');
const brain = require('./botBrain');
const { detectType, canBeat, detectType6p, canBeat6p } = require('./cardTypes');

/* 残局推演与游戏服同进程：每秒最多占用 250ms，超出就只用逐手打分，避免房间多时拖慢真人 */
let winStart = 0, used = 0;
function simBudget() {
  const now = Date.now();
  if (now - winStart > 1000) { winStart = now; used = 0; }
  return used < 250;
}

let warned = 0;
function pickBotPlay(state, seatObj, opt) {
  try {
    const v = brain.makeView(state, seatObj);
    if (!v.hand.length) return null;
    const o = opt || (simBudget() ? {} : { simCards: 0 });
    const t0 = Date.now();
    const { move } = brain.decide(v, o);
    used += Date.now() - t0;
    if (!move) {
      if (state.lastPlay) return null;
      throw new Error('领出时没有给出牌');
    }
    const is6 = state.gameMode === '6p';
    const pt = (is6 ? detectType6p : detectType)(move.cards, state.levelCard);
    if (!pt || (state.lastPlay && !(is6 ? canBeat6p : canBeat)(pt, state.lastPlay.playType)))
      throw new Error('出牌未通过规则校验: ' + move.cards.join(','));
    return move.cards;
  } catch (e) {
    if (warned++ < 20) console.error('[bot] 新策略异常，本手退回旧策略：', e && e.message);
    return legacy.pickBotPlay(state, seatObj);
  }
}

/* 还贡：在合法牌里选"还掉以后整手最好走"的那张；异常退回旧逻辑 */
function pickReturnCard(hand, level, is6) {
  try {
    const wild = level ? 'H' + ['', '', '2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'][level] : null;
    const { rankVal } = require('./cards');
    const legal = (hand || []).filter(c => c !== wild && rankVal(c) !== level && rankVal(c) <= 10);
    if (!legal.length) return legacy.pickReturnCard(hand, level);
    const P = brain.DEFAULT_PARAMS[is6 ? '6p' : '4p'];
    let best = null, bs = Infinity;
    for (const c of new Set(legal)) {
      const rest = hand.slice(); rest.splice(rest.indexOf(c), 1);
      const s = brain.planCost(rest, level, P, !!is6) + rankVal(c) * 0.001;
      if (s < bs) { bs = s; best = c; }
    }
    return best;
  } catch (e) { return legacy.pickReturnCard(hand, level); }
}

module.exports = { pickBotPlay, pickReturnCard };
