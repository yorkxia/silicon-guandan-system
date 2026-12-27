const express = require('express');
const router = express.Router();
const { query, queryOne } = require('../db/init');
const { encrypt, decrypt } = require('../utils/crypto');
const { geoLocate, ipHash } = require('../utils/geo');
const { rateLimit } = require('../middleware/httpRateLimit');
const crypto = require('crypto');
const QRCode = require('qrcode');
const bcrypt = require('bcryptjs');

/* 限流器：报名(表单) + 掼蛋计分器付款登记(会发邮件，防轰炸) */
const registerLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 20,
  message: '报名过于频繁，请稍后再试 | Too many registrations, please try again later' });
const gdRegisterLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 10,
  message: '提交过于频繁，请稍后再试 | Too many submissions, please try again later' });

/* 网上掼蛋 play 页访问埋点（写共享库 gdo_visits，供监控台"网上掼蛋赛事控制台"地域统计）
   fire-and-forget：不阻塞渲染、失败静默 */
function trackPlayVisit(req, page, gameMode) {
  try {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip;
    Promise.resolve(geoLocate(ip)).then(function (geo) {
      geo = geo || {};
      query(
        `INSERT INTO gdo_visits (ip_hash, country, region_code, city, game_mode, page, user_agent)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [ipHash(ip), geo.country, geo.region_code, geo.city, gameMode, page, (req.headers['user-agent'] || '').slice(0, 200)]
      ).catch(function () {});
    }).catch(function () {});
  } catch (e) { /* 静默 */ }
}

function amountToDays(amount) {
  if (!amount) return 31;
  if (/永久|lifetime|42\.99/i.test(amount)) return 9999;
  if (/年|year|128|18\.99/i.test(amount)) return 365;
  return 31;
}

async function sendConfirmEmail(user, payment, token) {
  const confirmUrl = `${process.env.APP_BASE_URL || 'https://silicon-guandan-system.onrender.com'}/api/gd/confirm/${token}`;
  const amountDisplay = payment.amount || '(未知)';
  const days = amountToDays(amountDisplay);
  const daysLabel = days === 9999 ? '永久' : days + '天';

  const html = `
<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;background:#fff;">
  <h2 style="color:#C0392B;">🃏 掼蛋计分器 · 付款通知</h2>
  <table style="width:100%;border-collapse:collapse;margin:16px 0;">
    <tr><td style="padding:6px;color:#555;width:120px;">用户姓名</td><td style="padding:6px;font-weight:bold;">${user.name}</td></tr>
    <tr style="background:#f9f9f9"><td style="padding:6px;color:#555;">联系方式</td><td style="padding:6px;">${user.contact || '(未填)'}</td></tr>
    <tr><td style="padding:6px;color:#555;">付款金额</td><td style="padding:6px;font-weight:bold;color:#C0392B;">${amountDisplay}</td></tr>
    <tr style="background:#f9f9f9"><td style="padding:6px;color:#555;">付款方式</td><td style="padding:6px;">${payment.payment_method}</td></tr>
    <tr><td style="padding:6px;color:#555;">激活天数</td><td style="padding:6px;">${daysLabel}</td></tr>
    <tr style="background:#f9f9f9"><td style="padding:6px;color:#555;">设备ID</td><td style="padding:6px;font-size:0.85em;color:#888;">${user.device_id || '(未知)'}</td></tr>
  </table>
  <div style="text-align:center;margin:28px 0;">
    <a href="${confirmUrl}" style="display:inline-block;background:#27AE60;color:#fff;padding:14px 32px;border-radius:8px;text-decoration:none;font-size:1.1em;font-weight:bold;">
      ✅ 确认收到付款 · 立即激活
    </a>
  </div>
  <p style="color:#888;font-size:0.85em;text-align:center;">点击后将自动为该设备开通 ${daysLabel} 使用权限</p>
  <p style="color:#aaa;font-size:0.8em;text-align:center;">此链接仅可使用一次 · 硅谷掼蛋协会</p>
</div>`;

  try {
    if (process.env.RESEND_API_KEY) {
      const { Resend } = require('resend');
      const resend = new Resend(process.env.RESEND_API_KEY);
      await resend.emails.send({
        from: process.env.EMAIL_FROM || 'noreply@siliconguandan.com',
        to: 'siliconguandan@gmail.com',
        subject: `💰 掼蛋付款：${user.name} · ${amountDisplay}`,
        html,
      });
    }
  } catch (e) {
    console.error('GD email send error:', e.message);
  }
}

/* 按访客地区取广告（与计分器/首页共用 sb_ads 广告池：本区 + GLOBAL，高频广告优先）
   在监控台"广告管理"发布的广告，三端按地区同时展示。*/
async function fetchRegionAds(regionCode) {
  const now = new Date();
  return query(`
    SELECT a.* FROM sb_ads a
    LEFT JOIN sb_regions r ON r.id = a.region_id
    WHERE a.is_active = 1
      AND (a.start_time IS NULL OR a.start_time <= $1)
      AND (a.end_time   IS NULL OR a.end_time   >= $1)
      AND (a.region_ids IS NULL OR a.region_ids = ''
           OR EXISTS (SELECT 1 FROM sb_regions rr
                      WHERE rr.id = ANY(string_to_array(a.region_ids, ',')::int[])
                        AND (rr.area_code = 'GLOBAL' OR rr.area_code = $2)))
      AND (a.placements IS NULL OR a.placements = '' OR 'play' = ANY(string_to_array(a.placements, ',')))
    ORDER BY
      CASE WHEN r.area_code = $2 THEN 0 ELSE 1 END,
      CASE WHEN a.frequency_minutes IS NOT NULL THEN 0 ELSE 1 END,
      a.frequency_minutes ASC NULLS LAST,
      a.created_at DESC
  `, [now, regionCode]).catch(() => []);
}

async function getContent(page) {
  const rows = await query('SELECT key_name, value_zh, value_en FROM page_content WHERE page = $1', [page]);
  const c = {};
  rows.forEach(r => { c[r.key_name] = { zh: r.value_zh, en: r.value_en }; });
  return c;
}

// 计算一个姓名字符串中包含的人数
// 规则：按中文逗号、英文逗号、顿号、分号分割，每段至少2个字符视为1人
function countNamesInStr(str) {
  if (!str || !str.trim()) return 0;
  return str.split(/[，,、；;]+/)
    .map(s => s.trim())
    .filter(s => s.length >= 2)
    .length;
}

// 计算一个赛事当前实际参赛人数（报名人 + 队友）
async function calcPersonCount(tournamentId) {
  const rows = await query(
    'SELECT name_enc, partner_name_enc FROM registrations WHERE tournament_id = $1',
    [tournamentId]
  );
  let total = 0;
  for (const r of rows) {
    total += 1; // 报名者本人
    if (r.partner_name_enc) {
      try {
        const partnerStr = decrypt(r.partner_name_enc);
        total += countNamesInStr(partnerStr);
      } catch { /* ignore decrypt errors */ }
    }
  }
  return total;
}

// 计算备选人数（填了备选队友姓名的报名数）
async function calcBackupCount(tournamentId) {
  const r = await queryOne(
    'SELECT COUNT(*) as c FROM registrations WHERE tournament_id = $1 AND backup_partner_name_enc IS NOT NULL',
    [tournamentId]
  );
  return parseInt(r.c);
}

// Promo poster page
router.get('/promo', (req, res) => res.render('promo'));

// Home page
router.get('/', async (req, res) => {
  try {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip;
    const geo = await geoLocate(ip);
    const now = new Date();
    const [tournaments, content, ads] = await Promise.all([
      query(`
        SELECT t.*, (SELECT COUNT(*) FROM registrations r WHERE r.tournament_id = t.id) as reg_count
        FROM tournaments t WHERE t.status = 'active' ORDER BY t.created_at DESC
      `),
      getContent('home'),
      query(`
        SELECT a.* FROM sb_ads a
        LEFT JOIN sb_regions r ON r.id = a.region_id
        WHERE a.is_active = 1
          AND (a.start_time IS NULL OR a.start_time <= $1)
          AND (a.end_time   IS NULL OR a.end_time   >= $1)
          AND (a.region_ids IS NULL OR a.region_ids = ''
               OR EXISTS (SELECT 1 FROM sb_regions rr
                          WHERE rr.id = ANY(string_to_array(a.region_ids, ',')::int[])
                            AND (rr.area_code = 'GLOBAL' OR rr.area_code = $2)))
          AND (a.placements IS NULL OR a.placements = '' OR 'home' = ANY(string_to_array(a.placements, ',')))
        ORDER BY
          CASE WHEN r.area_code = $2 THEN 0 ELSE 1 END,
          CASE WHEN a.frequency_minutes IS NOT NULL THEN 0 ELSE 1 END,
          a.frequency_minutes ASC NULLS LAST,
          a.created_at DESC
      `, [now, geo.region_code]).catch(() => [])
    ]);
    res.render('index', { tournaments, content, ads });
  } catch (e) {
    console.error(e);
    res.status(500).send('Server Error');
  }
});

// Team name uniqueness check API (for real-time frontend validation)
router.get('/api/check-team-name', async (req, res) => {
  try {
    const { tid, name } = req.query;
    if (!tid || !name || !name.trim()) return res.json({ taken: false });
    const rows = await query('SELECT team_name_enc FROM registrations WHERE tournament_id = $1 AND team_name_enc IS NOT NULL', [tid]);
    const normalized = name.trim().toLowerCase();
    const taken = rows.some(r => {
      try { return decrypt(r.team_name_enc).trim().toLowerCase() === normalized; } catch { return false; }
    });
    res.json({ taken });
  } catch (e) {
    console.error(e);
    res.json({ taken: false });
  }
});

// Tournament live stats API (for dynamic counter)
router.get('/api/tournament-stats/:id', async (req, res) => {
  try {
    const [person_count, backup_count] = await Promise.all([
      calcPersonCount(req.params.id),
      calcBackupCount(req.params.id),
    ]);
    res.json({ reg_count: person_count, backup_count });
  } catch (e) { res.json({ reg_count: 0, backup_count: 0 }); }
});

// Registration page
router.get('/register/:id', async (req, res) => {
  try {
    const tournament = await queryOne('SELECT * FROM tournaments WHERE id = $1 AND status = $2', [req.params.id, 'active']);
    if (!tournament) return res.redirect('/');
    const [content, person_count, backup_count] = await Promise.all([
      getContent('register'),
      calcPersonCount(tournament.id),
      calcBackupCount(tournament.id),
    ]);
    res.render('register', { tournament, content, reg_count: person_count, backup_count });
  } catch (e) {
    console.error(e);
    res.status(500).send('Server Error');
  }
});

// Registration submit
router.post('/register/:id', registerLimiter, async (req, res) => {
  try {
    const tournament = await queryOne('SELECT * FROM tournaments WHERE id = $1 AND status = $2', [req.params.id, 'active']);
    if (!tournament) return res.redirect('/');

    const { name, phone, email, team_name, partner_name, backup_partner_name, random_partner } = req.body;
    if (!name || !phone || !email || !team_name || !team_name.trim()) {
      req.flash('error', '❌ 姓名、电话、邮箱、参赛队名均为必填项 | Name, phone, email, and team name are required.');
      return res.redirect(`/register/${req.params.id}`);
    }

    // 计算当前实际参赛人数，加上本次新增人数，超限则拒绝
    const currentPersons = await calcPersonCount(tournament.id);
    const newPersons = 1 + countNamesInStr(partner_name || '');
    if (currentPersons + newPersons > tournament.max_participants) {
      return res.redirect('/success?status=full');
    }

    // Check team name uniqueness
    if (team_name && team_name.trim()) {
      const existing = await query('SELECT team_name_enc FROM registrations WHERE tournament_id = $1 AND team_name_enc IS NOT NULL', [tournament.id]);
      const normalized = team_name.trim().toLowerCase();
      const taken = existing.some(r => {
        try { return decrypt(r.team_name_enc).trim().toLowerCase() === normalized; } catch { return false; }
      });
      if (taken) {
        req.flash('error', `❌ 队名"${team_name}"已被其他参赛者使用，请更换队名 | Team name "${team_name}" is already taken, please choose another.`);
        return res.redirect(`/register/${req.params.id}`);
      }
    }

    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip;
    const geo = await geoLocate(ip);

    await query(
      `INSERT INTO registrations (tournament_id, name_enc, phone_enc, email_enc, team_name_enc, partner_name_enc, backup_partner_name_enc, random_partner, region_code, channel)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        tournament.id,
        encrypt(name),
        encrypt(phone),
        email ? encrypt(email) : null,
        team_name ? encrypt(team_name) : null,
        partner_name ? encrypt(partner_name) : null,
        backup_partner_name ? encrypt(backup_partner_name) : null,
        random_partner ? 1 : 0,
        geo.region_code,
        'web'
      ]
    );
    res.redirect(`/success?status=ok&tid=${req.params.id}`);
  } catch (e) {
    console.error(e);
    res.status(500).send('Server Error');
  }
});

router.get('/success', async (req, res) => {
  try {
    const tid = req.query.tid;
    let tournamentName = '';
    let venmo = '@yorkxia';
    let fee = 10;
    if (tid) {
      const t = await queryOne('SELECT * FROM tournaments WHERE id = $1', [tid]);
      if (t) {
        tournamentName = t.name;
        venmo = t.venmo || venmo;
        fee = t.fee || fee;
      }
    }
    res.render('success', { status: req.query.status, tournament: tournamentName, venmo, fee });
  } catch (e) {
    console.error(e);
    res.status(500).send('Server Error');
  }
});

// ── 掼蛋计分器 API ────────────────────────────────────

// CORS for API
router.use('/api/gd', (req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Register device + payment submission
router.post('/api/gd/register', gdRegisterLimiter, async (req, res) => {
  try {
    const { name, contact, device_id, device_info, install_ts } = req.body;
    if (!name || !device_id) return res.json({ ok: false, error: 'missing fields' });

    // Upsert user by device_id
    const existing = await queryOne('SELECT id FROM gd_users WHERE device_id = $1', [device_id]);
    let userId;
    if (existing) {
      await query('UPDATE gd_users SET name=$1, contact=$2, device_info=$3, last_seen=NOW() WHERE id=$4',
        [name, contact || '', device_info || '', existing.id]);
      userId = existing.id;
    } else {
      const newUser = await queryOne(
        'INSERT INTO gd_users (name, contact, device_id, device_info, install_ts) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [name, contact || '', device_id, device_info || '', install_ts || 0]
      );
      userId = newUser.id;
    }

    // Create payment record with confirm token
    const { amount, currency, payment_method } = req.body;
    const confirmToken = crypto.randomBytes(24).toString('hex');
    const payment = await queryOne(
      'INSERT INTO gd_payments (user_id, amount, currency, payment_method, status, confirm_token) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, amount, currency, payment_method, confirm_token',
      [userId, amount || '', currency || 'CNY', payment_method || 'wechat', 'pending', confirmToken]
    );

    // Get user info for email
    const userRec = await queryOne('SELECT * FROM gd_users WHERE id=$1', [userId]);
    if (userRec) {
      await sendConfirmEmail(userRec, payment, confirmToken);
    }

    res.json({ ok: true, user_id: userId, payment_id: payment.id });
  } catch (e) {
    console.error('GD register error:', e.message);
    res.json({ ok: false, error: e.message });
  }
});

// Activate with QR code
router.post('/api/gd/activate', async (req, res) => {
  try {
    const { code, device_id } = req.body;
    if (!code) return res.json({ ok: false, error: 'missing code' });

    const act = await queryOne('SELECT * FROM gd_activations WHERE code = $1', [code]);
    if (!act) return res.json({ ok: false, error: '激活码无效' });
    if (act.valid_until && new Date(act.valid_until) < new Date()) return res.json({ ok: false, error: '激活码已过期' });
    if (act.is_used) return res.json({ ok: false, error: '激活码已使用，每个激活码仅限一台设备，请联系管理员重新生成' });

    // 首次使用：绑定设备，立即标记失效（一码一机）
    await query('UPDATE gd_activations SET is_used=1, used_at=NOW(), used_device_id=$1 WHERE id=$2',
      [device_id || '', act.id]);

    res.json({ ok: true, valid_until: act.valid_until, user_id: act.user_id });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// Check device activation status
router.get('/api/gd/status', async (req, res) => {
  try {
    const { device_id } = req.query;
    if (!device_id) return res.json({ ok: false });
    const act = await queryOne(
      'SELECT valid_from, valid_until, activation_days FROM gd_activations WHERE used_device_id=$1 AND valid_until > NOW() ORDER BY valid_until DESC LIMIT 1',
      [device_id]
    );
    res.json({
      ok: true,
      active: !!act,
      valid_until: act ? act.valid_until : null,
      valid_from: act ? act.valid_from : null,
      activation_days: act ? (act.activation_days || 31) : null
    });
  } catch (e) {
    res.json({ ok: false });
  }
});

// ── 计分器全局收费开关（管理员在计分器后台设置，前端据此决定是否收费）──
router.get('/api/gd/billing', async (req, res) => {
  try {
    const en = await queryOne("SELECT sval FROM gd_settings WHERE skey='scorer_billing_enabled'");
    const si = await queryOne("SELECT sval FROM gd_settings WHERE skey='scorer_billing_since'");
    // 默认未开启收费(enabled=0)：管理员未设置前，计分器免费
    res.json({ ok: true, enabled: (en && en.sval === '1') ? 1 : 0, since: si ? si.sval : null });
  } catch (e) {
    res.json({ ok: false, enabled: 0, since: null });
  }
});

// ── 计分器微信登录：开页强制输入微信姓名，记录名册 + IP位置 + 设备 + 登录时间 ──
const gdWxLoginLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 30,
  message: '操作过于频繁，请稍后再试' });
router.post('/api/gd/wxlogin', gdWxLoginLimiter, async (req, res) => {
  try {
    const { device_id, name, visit_id } = req.body || {};
    if (!device_id || !name || !String(name).trim()) return res.json({ ok: false, error: 'missing' });
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip;
    let geo = {};
    try { geo = (await geoLocate(ip)) || {}; } catch (e) { /* 定位失败静默 */ }
    const city = geo.city || '';
    const region = geo.country || geo.region_code || '';
    const deviceInfo = (req.headers['user-agent'] || '').slice(0, 200);
    const nameClean = String(name).trim().slice(0, 40);
    const iph = ipHash(ip);
    await query(
      `INSERT INTO gd_wx_users (device_id, wx_name, user_city, user_region, device_info)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (device_id) DO UPDATE SET
         wx_name       = EXCLUDED.wx_name,
         user_city     = EXCLUDED.user_city,
         user_region   = EXCLUDED.user_region,
         device_info   = EXCLUDED.device_info,
         login_count   = gd_wx_users.login_count + 1,
         last_login_at = NOW()`,
      [String(device_id).slice(0, 80), nameClean,
       city.slice(0, 80), region.slice(0, 40), deviceInfo]
    );
    // 让监控台「最近访问记录」显示"谁在何时何地登陆计分器"：
    // 首选 visit_id 直接按主键回填(页面渲染时服务端已把这次 GET /guandan 的行 id 写进页面，100%精确，
    // 不受移动网络 IP 漂移/多设备共享出口 IP 影响)；没有 visit_id 时(老缓存页面)才退回旧的 IP+2分钟 匹配。
    try {
      let updated = null;
      if (visit_id) {
        updated = await query(
          `UPDATE sb_visits SET wx_name = $1 WHERE id = $2 AND page = 'guandan' RETURNING id`,
          [nameClean, parseInt(visit_id, 10) || 0]
        );
      }
      if (!updated || updated.length === 0) {
        updated = await query(
          `UPDATE sb_visits SET wx_name = $1
           WHERE id = (
             SELECT id FROM sb_visits
             WHERE page = 'guandan' AND ip_hash = $2
               AND (wx_name IS NULL OR wx_name = '')
               AND visited_at > NOW() - INTERVAL '2 minutes'
             ORDER BY visited_at DESC LIMIT 1
           ) RETURNING id`,
          [nameClean, iph]
        );
      }
      if (!updated || updated.length === 0) {
        await query(
          `INSERT INTO sb_visits (ip_hash, country, region_code, city, page, user_agent, wx_name)
           VALUES ($1,$2,$3,$4,'guandan',$5,$6)`,
          [iph, geo.country || '', geo.region_code || '', city.slice(0, 80), deviceInfo, nameClean]
        );
      }
    } catch (e) { /* 访问表回填失败不影响登录记录 */ }
    res.json({ ok: true });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// ── 在线客服：用户发消息给管理员 ──
const gdSupportLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 60,
  message: '发送过于频繁，请稍后再试' });
router.post('/api/gd/support/send', gdSupportLimiter, async (req, res) => {
  try {
    const { device_id, name, body, source } = req.body || {};
    if (!device_id || !body || !String(body).trim()) return res.json({ ok: false, error: 'missing' });
    // 来源App白名单：online=网上赛事大屏(四人/六人)；其余一律按计分器 scorer 处理
    const src = (source === 'online') ? 'online' : 'scorer';
    // IP 自动定位登录位置（免用户授权，城市级）+ 记录设备
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip;
    let city = '', region = '';
    try {
      const geo = (await geoLocate(ip)) || {};
      city = geo.city || '';
      region = geo.country || geo.region_code || '';
    } catch (e) { /* 定位失败静默，不影响发消息 */ }
    const deviceInfo = (req.headers['user-agent'] || '').slice(0, 200);
    await query(
      `INSERT INTO gd_support_messages (device_id, user_name, sender, body, source, user_city, user_region, device_info)
       VALUES ($1,$2,'user',$3,$7,$4,$5,$6)`,
      [String(device_id).slice(0, 80), String(name || '').slice(0, 40), String(body).trim().slice(0, 1000),
       city.slice(0, 80), region.slice(0, 40), deviceInfo, src]
    );
    res.json({ ok: true });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// ── 在线客服：用户轮询自己会话的消息（after=最后已收到的消息id，用于增量拉取）──
router.get('/api/gd/support/messages', async (req, res) => {
  try {
    const { device_id, after } = req.query;
    if (!device_id) return res.json({ ok: false, messages: [] });
    const afterId = parseInt(after, 10) || 0;
    const messages = await query(
      "SELECT id, sender, body, user_name, created_at FROM gd_support_messages WHERE device_id=$1 AND id>$2 ORDER BY id ASC LIMIT 200",
      [String(device_id).slice(0, 80), afterId]
    );
    // 管理员回复标记为"用户已读"
    query("UPDATE gd_support_messages SET read_by_user=1 WHERE device_id=$1 AND sender='admin' AND read_by_user=0",
      [String(device_id).slice(0, 80)]).catch(function () {});
    res.json({ ok: true, messages });
  } catch (e) {
    res.json({ ok: false, messages: [] });
  }
});

// Admin email confirm link → auto-activate device
router.get('/api/gd/confirm/:token', async (req, res) => {
  try {
    const { token } = req.params;
    const payment = await queryOne('SELECT * FROM gd_payments WHERE confirm_token=$1', [token]);
    if (!payment) return res.send('<h2>❌ 链接无效或已过期</h2>');
    if (payment.status === 'confirmed') return res.send('<h2>✅ 已激活（此链接已使用）</h2>');

    const user = await queryOne('SELECT * FROM gd_users WHERE id=$1', [payment.user_id]);
    if (!user) return res.send('<h2>❌ 用户不存在</h2>');

    const days = amountToDays(payment.amount);
    const validUntil = days === 9999
      ? new Date('2099-12-31T23:59:59Z')
      : new Date(Date.now() + days * 86400000);

    // Mark payment confirmed
    await query('UPDATE gd_payments SET status=$1, confirmed_by=$2, confirmed_at=NOW() WHERE id=$3',
      ['confirmed', 'email-link', payment.id]);

    // Create activation record (bind to user's device_id)
    const actCode = crypto.randomBytes(12).toString('hex');
    await query(
      `INSERT INTO gd_activations (user_id, payment_id, code, valid_until, device_id, is_used, used_at, used_device_id, created_by, activation_days)
       VALUES ($1,$2,$3,$4,$5,1,NOW(),$5,'email-confirm',$6)`,
      [user.id, payment.id, actCode, validUntil, user.device_id || '', days]
    );

    const daysLabel = days === 9999 ? '永久' : days + ' 天';
    const untilStr = days === 9999 ? '永久' : validUntil.toLocaleDateString('zh-CN');
    res.send(`<!DOCTYPE html><html><head><meta charset="utf-8">
<style>body{font-family:Arial,sans-serif;max-width:500px;margin:60px auto;text-align:center;padding:20px;}
.box{background:#f0fff4;border:2px solid #27AE60;border-radius:12px;padding:32px;}
h2{color:#27AE60;}p{color:#555;}small{color:#aaa;}</style></head><body>
<div class="box">
  <h2>✅ 已确认付款，激活成功！</h2>
  <p>用户：<strong>${user.name}</strong></p>
  <p>付款：<strong>${payment.amount}</strong></p>
  <p>有效期：<strong>${daysLabel}</strong>（至 ${untilStr}）</p>
  <p>设备将在下次打开计分器时自动更新状态。</p>
  <small>硅谷掼蛋协会 · Silicon Valley Guandan Association</small>
</div></body></html>`);
  } catch (e) {
    console.error('GD confirm error:', e.message);
    res.send('<h2>❌ 服务器错误：' + e.message + '</h2>');
  }
});

// ── PWA 安装落地页 ──────────────────────────────────────────
router.get('/install', (req, res) => {
  const baseUrl = process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`;
  res.render('install', { baseUrl });
});

// 短链：方便粘贴到微信/Messenger（/i → /install）
router.get('/i', (req, res) => res.redirect(301, '/install'));

// ── 四人专用安装落地页（装好后图标直达 /play/4p 四人赛事页） ──
router.get('/install/4p', (req, res) => {
  const baseUrl = process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`;
  res.render('install-4p', { baseUrl });
});

// 短链：/i4 → /install/4p
router.get('/i4', (req, res) => res.redirect(301, '/install/4p'));

// ── 掼蛋计分器专用安装落地页（装好后图标直达 /guandan 计分器） ──
router.get('/install/scorer', (req, res) => {
  const baseUrl = process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`;
  res.render('install-scorer', { baseUrl });
});

// 短链：/is → /install/scorer
router.get('/is', (req, res) => res.redirect(301, '/install/scorer'));

// ── 公开赛事页（无需登录，朋友扫码后直接进入） ──────────────
router.get('/play', async (req, res) => {
  try {
    const ip  = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip;
    const geo = await geoLocate(ip);
    const ads = await fetchRegionAds(geo.region_code);
    res.render('play', { ads });
  } catch (e) {
    console.error('play route error:', e.message);
    res.render('play', { ads: [] });
  }
});

/* 广告曝光/点击统计（本站本地接口，直接累加共享 sb_ads 计数）
   网上赛事底部广告栏 + 计分器广告栏共用（原计分器统计 POST 到未挂载的 /scoreboard 一直 404）*/
router.post('/api/ad/:id/impression', async (req, res) => {
  try { await query('UPDATE sb_ads SET impressions = impressions + 1 WHERE id = $1', [req.params.id]); } catch (e) { /* 静默 */ }
  res.json({ ok: true });
});
router.post('/api/ad/:id/click', async (req, res) => {
  try { await query('UPDATE sb_ads SET clicks = clicks + 1 WHERE id = $1', [req.params.id]); } catch (e) { /* 静默 */ }
  res.json({ ok: true });
});

/* 广告媒体文件（从监控台上传、存共享库 sb_ad_media）→ 供三端广告栏 <img>/<video> 读取 */
router.get('/ad-media/:id', async (req, res) => {
  try {
    const m = await queryOne('SELECT mime, data FROM sb_ad_media WHERE id = $1', [parseInt(req.params.id) || 0]);
    if (!m || !m.data) return res.status(404).end();
    res.setHeader('Content-Type', m.mime || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(m.data);   // bytea → Buffer
  } catch (e) { res.status(500).end(); }
});

router.get('/play/4p', (req, res) => {
  trackPlayVisit(req, 'play-4p', '4p');
  const baseUrl = process.env.APP_BASE_URL || (req.protocol + '://' + req.get('host'));
  res.render('play-4p', { baseUrl });
});

router.get('/play/6p', (req, res) => {
  trackPlayVisit(req, 'play-6p', '6p');
  const baseUrl = process.env.APP_BASE_URL || (req.protocol + '://' + req.get('host'));
  res.render('play-6p', { baseUrl });
});

/* 发给玩家的「立即加入4人/6人赛事」图片页：点一下直接进入随机赛事 */
router.get(['/join/4p', '/join/6p'], (req, res) => {
  const mode = req.path.startsWith('/join/6p') ? '6p' : '4p';
  const baseUrl = process.env.APP_BASE_URL || (req.protocol + '://' + req.get('host'));
  res.render('join-banner', { baseUrl, mode, label: mode === '6p' ? '6人' : '4人' });
});

/* tournaments-online-body 的链接格式是 otBase + /tournaments-4p|6p */
router.get('/play/tournaments-4p', (req, res) => res.redirect('/play/4p'));
router.get('/play/tournaments-6p', (req, res) => res.redirect('/play/6p'));

/* 大屏发话·预设话术：4人/6人共用同一份，管理员账号密码验证后可编辑（见下方 /api/gd/chat-phrases）*/
const DEFAULT_CHAT_PHRASES = ['快点出牌', '好牌！', '再来一局', '谢谢', '不好意思', '加油！', '稳住', '走一个'];
async function getChatPhrases() {
  try {
    const row = await queryOne("SELECT sval FROM gd_settings WHERE skey='chat_quick_phrases'");
    if (row && row.sval) {
      const arr = JSON.parse(row.sval);
      if (Array.isArray(arr) && arr.length) return arr;
    }
  } catch (e) { /* 解析失败降级到默认话术 */ }
  return DEFAULT_CHAT_PHRASES;
}

router.get('/play/game/:code', async (req, res) => {
  const roomCode = req.params.code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (!roomCode) return res.redirect('/play');
  res.render('play-game', { roomCode, chatPhrases: await getChatPhrases() });
});

/* 六人赛事大屏（独立页面 + /g6 命名空间 + gdo6_ 表）*/
router.get('/play/game6/:code', async (req, res) => {
  const roomCode = req.params.code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (!roomCode) return res.redirect('/play/6p');
  res.render('play-game-6p', { roomCode, chatPhrases: await getChatPhrases() });
});

/* ── 大屏发话·预设话术编辑（管理员账号密码校验，无会话状态，每次都重新校验） ── */
const chatPhraseLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 20,
  message: '操作过于频繁，请稍后再试' });

async function checkAdminCred(username, password) {
  if (!username || !password) return false;
  const user = await queryOne('SELECT password_hash, is_locked FROM users WHERE username = $1', [String(username).slice(0, 80)]);
  if (!user || user.is_locked) return false;
  return bcrypt.compareSync(String(password), user.password_hash);
}

router.post('/api/gd/chat-phrases/verify', chatPhraseLimiter, async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!(await checkAdminCred(username, password))) {
      return res.status(401).json({ ok: false, error: '账号或密码错误' });
    }
    res.json({ ok: true, phrases: await getChatPhrases() });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'server_error' });
  }
});

router.post('/api/gd/chat-phrases/save', chatPhraseLimiter, async (req, res) => {
  try {
    const { username, password, phrases } = req.body || {};
    if (!(await checkAdminCred(username, password))) {
      return res.status(401).json({ ok: false, error: '账号或密码错误' });
    }
    if (!Array.isArray(phrases)) return res.status(400).json({ ok: false, error: 'phrases must be an array' });
    const cleaned = phrases
      .map((s) => String(s || '').trim().slice(0, 20))
      .filter((s) => s.length > 0)
      .slice(0, 20);
    if (!cleaned.length) return res.status(400).json({ ok: false, error: '至少保留一条话术' });
    await query(
      `INSERT INTO gd_settings(skey, sval, updated_at) VALUES('chat_quick_phrases', $1, NOW())
       ON CONFLICT (skey) DO UPDATE SET sval = $1, updated_at = NOW()`,
      [JSON.stringify(cleaned)]
    );
    res.json({ ok: true, phrases: cleaned });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'server_error' });
  }
});

router.get('/play/lobby/:code', (req, res) => {
  const roomCode = req.params.code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (!roomCode) return res.redirect('/play');
  const gameMode = req.query.mode || '4p';
  res.render('play-lobby', { roomCode, gameMode });
});

/* ── 扫码加入：按房间模式重定向到对应赛事页 ── */
router.get('/play/join', async (req, res) => {
  const code = (req.query.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (!code) return res.redirect('/play');
  try {
    const room = await queryOne(
      `SELECT game_mode, status FROM gdo_rooms WHERE room_code=$1`, [code]
    );
    if (!room || room.status === 'finished') return res.redirect('/play');
    const page = room.game_mode === '6p' ? '/play/6p' : '/play/4p';
    return res.redirect(`${page}?join=${code}`);
  } catch (e) {
    return res.redirect('/play');
  }
});

/* ── 二维码图片生成（PNG，服务端渲染）── */
router.get('/play/qr', async (req, res) => {
  const code = (req.query.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (!code) return res.status(400).end();
  const host    = req.get('host') || 'silicon-guandan-system.onrender.com';
  const proto   = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const joinUrl = `${proto}://${host}/play/join?code=${code}`;
  try {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=300');
    await QRCode.toFileStream(res, joinUrl, { width: 240, margin: 2,
      color: { dark: '#0d2d0d', light: '#f8fdf8' } });
  } catch (e) {
    res.status(500).end();
  }
});

module.exports = router;
