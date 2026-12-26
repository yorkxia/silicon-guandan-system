/* 机器人参数训练（自我对弈，纯逻辑，不连数据库/网络）
   做法：每组随机扰动 ε，让"参数+ε"与"参数−ε"用同一副牌换边对打，赢的方向累积成更新方向。
   用法：node scripts/bot-train.js [4p|6p] [分钟] → 写出 bot-params-<mode>.json 候选文件(放系统临时目录)；
   候选必须经 --check 与现用参数对打胜出后，由管理员确认才写入 utils/botParams.json。
         node scripts/bot-train.js --check 4p <候选文件> [秒数]*/
'use strict';
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const fs = require('fs'), os = require('os'), path = require('path');
const { duel, brainPlayer } = require('./bot-arena');
const cur = require('../utils/botParams.json');
const FIXED = new Set(['simCards', 'simMargin', 'simPrior', 'simT']);
const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());

if (!isMainThread) {
  const { mode, sigma } = workerData;
  parentPort.on('message', ({ theta, ms, vs }) => {
    const end = Date.now() + ms;
    if (vs) {
      const nets = [], simMs = +(process.env.SIM_MS || 45), A = brainPlayer({ params: theta, simMs }), B = brainPlayer({ params: vs, simMs })   /* SIM_MS 调小可模拟较慢的服务器 */;
      while (Date.now() < end) nets.push(duel(mode, A, B).net / 2);
      return parentPort.postMessage({ nets });
    }
    const keys = Object.keys(theta).filter(k => !FIXED.has(k)), g = {}; keys.forEach(k => { g[k] = 0; });
    let n = 0;
    while (Date.now() < end) {
      const a = Object.assign({}, theta), b = Object.assign({}, theta), e = {};
      for (const k of keys) { e[k] = gauss(); a[k] *= Math.exp(sigma * e[k]); b[k] *= Math.exp(-sigma * e[k]); }
      const A = brainPlayer({ params: a, simCards: 0 }), B = brainPlayer({ params: b, simCards: 0 });
      let net = 0; for (let i = 0; i < 2; i++) net += duel(mode, A, B).net;
      for (const k of keys) g[k] += net * e[k];
      n++;
    }
    parentPort.postMessage({ g, n });
  });
} else (async () => {
  const check = process.argv[2] === '--check', mode = check ? process.argv[3] : process.argv[2] || '4p';
  const N = Math.max(1, Math.min(os.cpus().length - 2, +(process.env.WORKERS || 7)));
  const ws = Array.from({ length: N }, () => new Worker(__filename, { workerData: { mode, sigma: 0.18 } }));
  ws.forEach(w => w.on('error', e => { console.error(e); process.exit(1); }));
  const all = (msg) => Promise.all(ws.map(w => new Promise((res, rej) => { w.once('message', res); w.postMessage(msg); })));
  if (check) {
    const cand = JSON.parse(fs.readFileSync(process.argv[4], 'utf8'));
    const nets = (await all({ theta: cand, vs: cur[mode], ms: +(process.argv[5] || 50) * 1000 })).flatMap(r => r.nets);
    const m = nets.reduce((a, b) => a + b, 0) / nets.length, se = Math.sqrt(nets.reduce((a, b) => a + (b - m) ** 2, 0) / nets.length / (nets.length - 1));
    console.log(`${mode} 候选 vs 现用：${nets.length * 2} 局，每局净升级 ${m.toFixed(3)} ±${(1.96 * se).toFixed(3)} → ${m - 1.96 * se > 0 ? '显著更强，可提交管理员确认' : '未显著更强，不替换'}`);
  } else {
    let th = Object.assign({}, cur[mode]);
    const vel = {}, end = Date.now() + +(process.argv[3] || 5) * 60000; let it = 0, tot = 0;
    const avg = {}; let na = 0;
    while (Date.now() < end) {
      const rs = await all({ theta: th, ms: 8000 }), n = rs.reduce((a, r) => a + r.n, 0); tot += n; it++;
      const late = Date.now() > end - +(process.argv[3] || 5) * 30000;
      for (const k in rs[0].g) {
        const z = rs.reduce((a, r) => a + r.g[k], 0) / n / 5 * Math.sqrt(n);      // 约为标准分数
        vel[k] = 0.6 * (vel[k] || 0) + 0.4 * z;
        th[k] = +(th[k] * Math.exp(Math.max(-0.12, Math.min(0.12, 0.05 * vel[k])))).toFixed(4);
        if (late) avg[k] = (avg[k] || 0) + Math.log(th[k]);
      }
      if (late) na++;
    }
    for (const k in avg) th[k] = +Math.exp(avg[k] / na).toFixed(4);               // 取后半程平均，压低噪声
    const f = path.join(os.tmpdir(), `bot-params-${mode}.json`);
    fs.writeFileSync(f, JSON.stringify(th, null, 1));
    console.log(`${mode} 训练 ${it} 轮 / ${tot * 4} 局 → ${f}\n${JSON.stringify(th)}`);
  }
  ws.forEach(w => w.terminate());
})();
