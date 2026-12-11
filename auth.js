'use strict';
/**
 * 账号体系：邮箱注册 / 密码登录 / 邮箱验证码登录 / 重置密码 / 会话
 * 密码 scrypt 加盐哈希，验证码 HMAC 后入库，会话只存 token 的 SHA-256。
 */

const crypto = require('crypto');
const { stmts } = require('./db');
const mailer = require('./mailer');
const { validateRecipient } = require('./email-check');
const AUTH_ENABLED = String(process.env.AUTH_ENABLED || 'true').trim().toLowerCase() !== 'false';
const ALLOW_REGISTRATION = String(process.env.ALLOW_REGISTRATION || 'true').trim().toLowerCase() !== 'false';
const SESSION_TTL_DAYS = Math.min(365, Math.max(1, Number(process.env.SESSION_TTL_DAYS || 30)));
const SESSION_TTL_MS = SESSION_TTL_DAYS * 24 * 3600 * 1000;
const SHARED_SESSION_TTL_HOURS = Math.max(1, Number(process.env.SHARED_SESSION_TTL_HOURS || 24));
const SHARED_SESSION_TTL_MS = SHARED_SESSION_TTL_HOURS * 3600 * 1000;
const APP_SECRET = String(process.env.APP_SECRET || '').trim()
  || crypto.randomBytes(32).toString('hex');
const APP_SECRET_FROM_ENV = Boolean(String(process.env.APP_SECRET || '').trim());
const FALLBACK_CODE = String(process.env.FALLBACK_CODE || '').trim();
const FALLBACK_EMAIL = String(process.env.FALLBACK_EMAIL || '').trim().toLowerCase();
const SHOW_CODE_EMAIL = String(process.env.SHOW_CODE_EMAIL || '').trim().toLowerCase();
const SHOW_CODE_ALL = String(process.env.SHOW_CODE_ALL || '').trim() === '1';
const REGISTRATION_INVITE = String(process.env.REGISTRATION_INVITE || '').trim();
const ALLOWED_DOMAINS = String(process.env.ALLOWED_EMAIL_DOMAINS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const SHARED_EMAIL_RE = /^share[1-9]\d*@deepchat\.local$/i;
function isSharedEmail(email) {
  return SHARED_EMAIL_RE.test(String(email || '').trim().toLowerCase());
}
// 共享体验号已下线：公开站点改用“免登录游客模式”。
const SHARED_ACCOUNTS_ENABLED = String(process.env.SHARED_ACCOUNTS_ENABLED || 'false').trim().toLowerCase() === 'true';

const CODE_TTL_MS = mailer.CODE_TTL_MINUTES * 60 * 1000;
const CODE_MAX_ATTEMPTS = 5;
const CODE_RESEND_MS = 60 * 1000;
const CODE_PER_EMAIL_HOUR = 5;
const CODE_PER_IP_HOUR = 30;
const LOGIN_FAIL_LIMIT = 10;
const LOGIN_FAIL_WINDOW_MS = 15 * 60 * 1000;
const MAX_SESSIONS_PER_USER = Math.max(1, Number(process.env.MAX_SESSIONS_PER_USER || 20));

class AuthError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || 'auth_error';
  }
}

/* ---------------- 基础校验 ---------------- */

function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

function assertEmail(email) {
  if (!email || email.length > 254) throw new AuthError(400, '请输入有效的邮箱地址', 'bad_email');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    throw new AuthError(400, '请输入有效的邮箱地址', 'bad_email');
  }
}

// 可选邀请码：设置后，注册必须先通过邀请码校验，防止公开地址被陌生人生成账号
function assertInvite(invite) {
  if (!REGISTRATION_INVITE) return;
  const a = Buffer.from(String(invite || ''));
  const b = Buffer.from(REGISTRATION_INVITE);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new AuthError(403, '邀请码不正确', 'bad_invite');
  }
}

// 域名白名单只限制「新注册」，老用户换域名策略后仍能登录
function assertDomainAllowed(email) {
  if (!ALLOWED_DOMAINS.length) return;
  const domain = email.split('@')[1] || '';
  if (!ALLOWED_DOMAINS.includes(domain)) {
    throw new AuthError(400, '该邮箱域名不在允许注册的范围内', 'email_domain_forbidden');
  }
}

function assertPassword(pwd) {
  if (typeof pwd !== 'string' || pwd.length < 8) {
    throw new AuthError(400, '密码至少 8 位', 'weak_password');
  }
  if (pwd.length > 128) {
    throw new AuthError(400, '密码不能超过 128 位', 'password_too_long');
  }
}

function assertCode(code) {
  if (!/^\d{6}$/.test(String(code || ''))) {
    throw new AuthError(400, '请输入 6 位数字验证码', 'bad_code_format');
  }
}

/* ---------------- 密码 ---------------- */

function scrypt(password, salt) {
  return crypto.scryptSync(password, salt, 64, {
    N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024,
  }).toString('hex');
}

// 异步 scrypt：登录/注册不阻塞 Node 事件循环，避免大量假登录把服务 CPU 打满。
function scryptAsync(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, {
      N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024,
    }, (err, key) => {
      if (err) reject(err);
      else resolve(key.toString('hex'));
    });
  });
}

const DUMMY_SALT = crypto.randomBytes(16).toString('hex');
const DUMMY_HASH = scrypt('dummy-password-for-timing', DUMMY_SALT);

async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scryptAsync(password, salt);
  return { hash, salt };
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

async function verifyPassword(password, row) {
  if (!row) {
    // 邮箱不存在时也跑一次 scrypt，避免用响应时间探测账号是否存在
    const dummy = await scryptAsync(password, DUMMY_SALT);
    safeEqual(dummy, DUMMY_HASH);
    return false;
  }
  const hash = await scryptAsync(password, row.password_salt);
  return safeEqual(hash, row.password_hash);
}

/* ---------------- 验证码 ---------------- */

function hashCode(email, purpose, code) {
  return crypto.createHmac('sha256', APP_SECRET)
    .update(`${email}|${purpose}|${code}`)
    .digest('hex');
}

function generateCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function maskEmail(email) {
  const [name, domain] = String(email).split('@');
  if (!domain) return '***';
  const head = name.slice(0, 1) || '*';
  return `${head}***@${domain}`;
}

async function requestCode({ email: rawEmail, purpose, ip, invite }) {
  const email = normalizeEmail(rawEmail);
  assertEmail(email);
  if (!['register', 'login', 'reset'].includes(purpose)) {
    throw new AuthError(400, '未知的验证码用途', 'bad_purpose');
  }

  const user = stmts.userByEmail.get(email);

  if (purpose === 'register') {
    if (!ALLOW_REGISTRATION) throw new AuthError(403, '当前已关闭注册', 'registration_closed');
    assertInvite(invite);
    assertDomainAllowed(email);
    if (user) throw new AuthError(409, '该邮箱已注册，请直接登录', 'email_exists');
  }

  const now = Date.now();
  if (stmts.countIpSince.get(ip || '', now - 3600 * 1000).n >= CODE_PER_IP_HOUR) {
    throw new AuthError(429, '请求过于频繁，请稍后再试', 'code_rate_limited');
  }

  // login / reset：邮箱不存在时明确提示先注册（本站为私有部署，不做账号探测隐藏）
  if (purpose !== 'register' && !user) {
    console.log(`[auth] send-code 跳过（账号不存在） ${maskEmail(email)} purpose=${purpose}`);
    throw new AuthError(
      404,
      purpose === 'login'
        ? '这个邮箱还没有注册，请先点「注册」创建账号'
        : '这个邮箱还没有注册，请先注册后再重置密码',
      'email_not_found'
    );
  }

  // QQ / Foxmail 常见坑：地址拼错或邮箱不存在时，中继仍返回“已接收”，用户永远收不到。
  // 只对 QQ 系域名做一次 SMTP RCPT 预检；探测失败不阻断发信。
  if (purpose === 'register' || user) {
    const recipient = await validateRecipient(email);
    if (recipient.status === 'invalid') {
      console.log(`[auth] send-code 拒绝（收件地址不存在） ${maskEmail(email)} reason=${recipient.reason || 'invalid'}`);
      const isQq = /@(qq\.com|foxmail\.com|vip\.qq\.com)$/i.test(email);
      throw new AuthError(
        400,
        isQq
          ? '这个 QQ 邮箱地址不存在，请检查完整地址（例如：你的QQ号@qq.com）后重试'
          : '这个邮箱地址不存在或无法接收邮件，请检查完整地址后重试',
        'email_invalid'
      );
    }
  }

  const last = stmts.lastCodeAt.get(email, purpose);
  if (last && now - last.created_at < CODE_RESEND_MS) {
    const wait = Math.ceil((CODE_RESEND_MS - (now - last.created_at)) / 1000);
    throw new AuthError(429, `发送过于频繁，请 ${wait} 秒后再试`, 'code_cooldown');
  }
  if (stmts.countCodesSince.get(email, now - 3600 * 1000).n >= CODE_PER_EMAIL_HOUR) {
    throw new AuthError(429, '该邮箱今日验证码次数过多，请稍后再试', 'code_rate_limited');
  }

  const code = generateCode();
  const codeHash = hashCode(email, purpose, code);

  stmts.consumeAllCodes.run(now, email, purpose);
  const info = stmts.insertCode.run(email, purpose, codeHash, now + CODE_TTL_MS, now, ip || '');

  try {
    const result = await mailer.sendVerificationCode({ to: email, code, purpose });
    console.log(`[auth] send-code ${maskEmail(email)} purpose=${purpose} delivered=${result.delivered}`);
    return {
      sent: true,
      generic: false,
      delivered: result.delivered,
      expiresIn: CODE_TTL_MS / 1000,
      devCode: result.devCode || (purpose === 'register' && (SHOW_CODE_ALL || (SHOW_CODE_EMAIL && email.toLowerCase() === SHOW_CODE_EMAIL)) ? code : undefined),
    };
  } catch (e) {
    stmts.deleteCode.run(info.lastInsertRowid);
    console.error(`[mail] 发送失败 ${maskEmail(email)}: ${e.code || e.message}`);
    const msg = e.code === 'mailer_dependency_missing'
      ? '邮件服务缺少依赖，请在项目目录执行 npm install'
      : e.code === 'mail_disabled'
        ? '邮件服务未启用，请联系管理员'
        : e.code === 'smtp_not_configured'
          ? '邮件服务未配置，请联系管理员'
          : '验证码邮件发送失败，请稍后再试';
    throw new AuthError(502, msg, 'mail_failed');
  }
}

function verifyCode(email, purpose, code) {
  // 临时备用注册码：邮箱通道被 QQ 拦截时用于开通账号，仅限注册，配置在 .env
  if (purpose === 'register' && FALLBACK_CODE && email.toLowerCase() === FALLBACK_EMAIL && String(code).length === FALLBACK_CODE.length && safeEqual(FALLBACK_CODE, String(code))) {
    console.log('[auth] 使用备用注册码', maskEmail(email));
    return;
  }
  const row = stmts.latestCode.get(email, purpose);
  if (!row) throw new AuthError(400, '验证码无效或已过期，请重新获取', 'code_invalid');
  if (row.attempts >= CODE_MAX_ATTEMPTS) {
    throw new AuthError(400, '验证码尝试次数过多，请重新获取', 'code_attempts');
  }
  if (row.expires_at < Date.now()) {
    throw new AuthError(400, '验证码已过期，请重新获取', 'code_expired');
  }
  const expected = hashCode(email, purpose, String(code));
  if (!safeEqual(expected, row.code_hash)) {
    stmts.bumpAttempts.run(row.id);
    throw new AuthError(400, '验证码不正确', 'code_wrong');
  }
  stmts.consumeCode.run(Date.now(), row.id);
}

/* ---------------- 登录失败限制（内存） ---------------- */

const loginFails = new Map(); // key: email|ip -> {count, resetAt}

function failKey(email, ip) {
  return `${email}|${ip || ''}`;
}

function isLoginLocked(email, ip) {
  const rec = loginFails.get(failKey(email, ip));
  if (!rec) return false;
  if (Date.now() > rec.resetAt) {
    loginFails.delete(failKey(email, ip));
    return false;
  }
  return rec.count >= LOGIN_FAIL_LIMIT;
}

function recordLoginFail(email, ip) {
  const key = failKey(email, ip);
  const now = Date.now();
  const rec = loginFails.get(key);
  if (!rec || now > rec.resetAt) {
    loginFails.set(key, { count: 1, resetAt: now + LOGIN_FAIL_WINDOW_MS });
    return;
  }
  rec.count += 1;
  if (loginFails.size > 5000) {
    for (const [k, v] of loginFails) if (now > v.resetAt) loginFails.delete(k);
  }
}

function clearLoginFail(email, ip) {
  loginFails.delete(failKey(email, ip));
}

/* ---------------- 会话 ---------------- */

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at || null,
    shared: isSharedEmail(row.email),
  };
}

function createSession(userId, ip, ua) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const owner = stmts.userById.get(userId);
  const ttl = owner && isSharedEmail(owner.email) ? SHARED_SESSION_TTL_MS : SESSION_TTL_MS;
  const expiresAt = now + ttl;
  // 每个账号只保留最近 N 个会话，防止公开共享号被脚本灌爆 sessions 表。
  stmts.trimUserSessions.run(userId, Math.max(0, MAX_SESSIONS_PER_USER - 1));
  stmts.insertSession.run(
    userId, sha256(token), now, expiresAt, now,
    String(ip || '').slice(0, 64), String(ua || '').slice(0, 300)
  );
  return { token, expiresAt };
}

function bearerToken(req) {
  const raw = String(req.headers.authorization || '');
  const m = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/i.exec(raw.trim());
  return m ? m[1] : '';
}

function sessionUser(req) {
  const token = bearerToken(req);
  if (!token) return null;
  const row = stmts.sessionByHash.get(sha256(token));
  if (!row) return null;
  const now = Date.now();
  if (row.expires_at < now || row.status !== 'active') {
    stmts.deleteSession.run(sha256(token));
    return null;
  }
  if (now - row.last_seen_at > 60 * 1000) {
    stmts.touchSession.run(now, row.sid);
  }
  return {
    id: row.id,
    email: row.email,
    sessionId: row.sid,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    shared: isSharedEmail(row.email),
  };
}

function logout(req) {
  const token = bearerToken(req);
  if (token) stmts.deleteSession.run(sha256(token));
}

/* ---------------- 业务流程 ---------------- */

async function register({ email: rawEmail, password, code, ip, ua, invite }) {
  if (!ALLOW_REGISTRATION) throw new AuthError(403, '当前已关闭注册', 'registration_closed');
  assertInvite(invite);
  const email = normalizeEmail(rawEmail);
  assertEmail(email);
  assertDomainAllowed(email);
  assertPassword(password);
  assertCode(code);
  if (stmts.userByEmail.get(email)) {
    throw new AuthError(409, '该邮箱已注册，请直接登录', 'email_exists');
  }

  verifyCode(email, 'register', String(code));

  const { hash, salt } = await hashPassword(password);
  let info;
  try {
    info = stmts.insertUser.run(email, hash, salt, Date.now());
  } catch (e) {
    if (String(e.message || '').includes('UNIQUE')) {
      throw new AuthError(409, '该邮箱已注册，请直接登录', 'email_exists');
    }
    throw e;
  }
  const user = stmts.userById.get(info.lastInsertRowid);
  const session = createSession(user.id, ip, ua);
  console.log(`[auth] 注册成功 ${maskEmail(email)} id=${user.id}`);
  return { user: publicUser(user), ...session };
}

async function loginPassword({ email: rawEmail, password, ip, ua }) {
  const email = normalizeEmail(rawEmail);
  assertEmail(email);
  if (typeof password !== 'string' || !password) {
    throw new AuthError(400, '请输入邮箱和密码', 'missing_credentials');
  }
  if (isLoginLocked(email, ip)) {
    throw new AuthError(429, '尝试次数过多，请 15 分钟后再试', 'login_locked');
  }

  const row = stmts.userByEmail.get(email);
  const ok = await verifyPassword(password, row);
  if (!ok || !row) {
    recordLoginFail(email, ip);
    console.log(`[auth] 密码登录失败 ${maskEmail(email)}`);
    throw new AuthError(401, '邮箱或密码不正确', 'bad_credentials');
  }
  if (row.status !== 'active') {
    throw new AuthError(403, '账号已被停用', 'account_disabled');
  }
  if (!SHARED_ACCOUNTS_ENABLED && isSharedEmail(row.email)) {
    throw new AuthError(403, '共享体验号已下线，请直接免登录使用', 'shared_disabled');
  }

  clearLoginFail(email, ip);
  stmts.touchLogin.run(Date.now(), row.id);
  const fresh = stmts.userById.get(row.id);
  const session = createSession(row.id, ip, ua);
  console.log(`[auth] 密码登录成功 ${maskEmail(email)} id=${row.id}`);
  return { user: publicUser(fresh), ...session };
}

async function loginCode({ email: rawEmail, code, ip, ua }) {
  const email = normalizeEmail(rawEmail);
  assertEmail(email);
  assertCode(code);
  const row = stmts.userByEmail.get(email);
  if (!row) throw new AuthError(400, '验证码无效或已过期', 'code_invalid');
  if (row.status !== 'active') throw new AuthError(403, '账号已被停用', 'account_disabled');
  if (!SHARED_ACCOUNTS_ENABLED && isSharedEmail(row.email)) {
    throw new AuthError(403, '共享体验号已下线，请直接免登录使用', 'shared_disabled');
  }

  verifyCode(email, 'login', String(code));
  stmts.touchLogin.run(Date.now(), row.id);
  const fresh = stmts.userById.get(row.id);
  const session = createSession(row.id, ip, ua);
  console.log(`[auth] 验证码登录成功 ${maskEmail(email)} id=${row.id}`);
  return { user: publicUser(fresh), ...session };
}

async function resetPassword({ email: rawEmail, code, password, ip, ua }) {
  const email = normalizeEmail(rawEmail);
  assertEmail(email);
  assertCode(code);
  assertPassword(password);
  const row = stmts.userByEmail.get(email);
  if (!row) throw new AuthError(400, '验证码无效或已过期', 'code_invalid');

  verifyCode(email, 'reset', String(code));
  const { hash, salt } = await hashPassword(password);
  stmts.updatePassword.run(hash, salt, row.id);
  stmts.deleteUserSessions.run(row.id);
  const session = createSession(row.id, ip, ua);
  console.log(`[auth] 重置密码成功 ${maskEmail(email)} id=${row.id}`);
  return { user: publicUser(row), ...session };
}

function cleanup() {
  const removed = stmts.purgeExpired.run(Date.now()).changes;
  if (removed) console.log(`[auth] 清理过期会话 ${removed} 条`);
  stmts.purgeCodes.run(Date.now() - 24 * 3600 * 1000);
  const now = Date.now();
  for (const [k, v] of loginFails) if (now > v.resetAt) loginFails.delete(k);
}

module.exports = {
  AUTH_ENABLED,
  ALLOW_REGISTRATION,
  SHARED_ACCOUNTS_ENABLED,
  REGISTRATION_INVITE_REQUIRED: Boolean(REGISTRATION_INVITE),
  SESSION_TTL_DAYS,
  APP_SECRET_FROM_ENV,
  AuthError,
  requestCode,
  register,
  loginPassword,
  loginCode,
  resetPassword,
  sessionUser,
  logout,
  cleanup,
  publicUser,
  isSharedEmail,
};
