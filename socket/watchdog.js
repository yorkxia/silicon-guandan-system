/* 牌局看门狗：任何情况下都不允许牌桌停住不动（四人/六人各注册一份）
   正常流程由各自的计时器推进；这里每 3 秒扫一遍内存里的牌局，专抓"计时器丢了/中途报错"的漏网之鱼：
   · 出牌阶段：过了应出牌时间 8 秒还没推进 → 先重启计时；同一手连续卡住 → 用最保守的出法强制推进；
   · 进贡阶段：超过 150 秒还没结束(正常最多约 80 秒) → 按最小代价强制完成，进入出牌；
   · 结算阶段：由 finishSafely 自带重试。
   每一项都单独 try/catch，一桌出问题不影响别的桌。*/
'use strict';
const TICK_MS = 3000, LATE_MS = 8000, NOT_STARTED_MS = 20000, TRIBUTE_MAX_MS = 150000;

function startWatchdog(tag, gameStates, h) {
  const t = setInterval(() => {
    for (const [code, st] of gameStates) {
      try { check(code, st); } catch (e) { console.error(`[看门狗${tag}] ${code}`, e && e.message); }
    }
  }, TICK_MS);
  if (t.unref) t.unref();

  function check(code, st) {
    const now = Date.now();
    if (st.settling) return;
    if (st.tributePhase) {
      st.tributeSince = st.tributeSince || now;
      if (now - st.tributeSince > TRIBUTE_MAX_MS) {
        st.tributeSince = now;
        console.error(`[看门狗${tag}] ${code} 进贡阶段超时，强制完成`);
        Promise.resolve(h.forceTribute(st)).catch(e => console.error(`[看门狗${tag}] 进贡`, e && e.message));
      }
      return;
    }
    if (st.finishOrder.length >= st.totalPlayers - 1) return;
    const due = st.turnDue || (st.createdAt + NOT_STARTED_MS);     // 发牌后一直没人请求手牌 → 也要自动开始
    if (now < due + (st.turnDue ? LATE_MS : 0)) return;
    const key = st.turnSeat + '|' + st.playLog.length + '|' + st.passCount;
    st.stall = st.stallKey === key ? (st.stall || 0) + 1 : 1; st.stallKey = key;
    st.turnDue = now;                                              // 每次介入间隔 ≥ LATE_MS，避免重复推进
    console.error(`[看门狗${tag}] ${code} 座位${st.turnSeat} 停顿，第 ${st.stall} 次介入`);
    if (st.stall === 1) h.restartTurn(st);
    else Promise.resolve(h.forceTurn(st)).catch(e => console.error(`[看门狗${tag}] 强制推进`, e && e.message));
  }
}

/* 给一个操作加时限：超时按失败处理，调用方继续往下走 */
function within(promise, ms, label) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(label + ' 超过 ' + ms + 'ms')), ms); })])
    .finally(() => clearTimeout(t));
}
/* 写库失败只记日志：内存牌局才是对局依据，写库只为重启恢复，绝不能因此停住 */
async function soft(promise, label) {
  try { return await within(promise, 3000, label); } catch (e) { console.error('[写库未成功，对局继续] ' + label + '：', e && e.message); return null; }
}

module.exports = { startWatchdog, within, soft };
