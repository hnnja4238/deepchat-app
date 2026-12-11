#!/usr/bin/env node
/**
 * DeepChat Backend
 * ------------------------------------------------------------
 * Node.js 后端：托管前端页面 + 邮箱账号体系 + 代理 DeepSeek / Kimi 对话请求。
 * API Key 只从环境变量读取，永远不会出现在前端代码、响应或日志里。
 *
 * 环境变量（可写在 .env，docker-compose 会自动读取）：
 *   PORT / HOST                监听地址，默认 8080 / 0.0.0.0
 *   DEEPSEEK_API_KEY           DeepSeek 密钥
 *   KIMI_API_KEY               Kimi（Moonshot）密钥
 *   AUTH_ENABLED               是否启用账号登录，默认 true
 *   ALLOW_REGISTRATION         是否开放注册，默认 true
 *   DB_PATH                    SQLite 文件路径，默认 ./data/deepchat.db
 *   APP_SECRET                 验证码签名密钥（生产必须固定设置）
 *   SESSION_TTL_DAYS           登录有效期，默认 30 天
 *   SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS / MAIL_FROM
 *   MAIL_MODE                  smtp | kakan | console | off，默认有 SMTP_HOST 用 smtp
 *   KAKAN_ADDRESS / KAKAN_KEY  无 SMTP 授权码时的免注册邮件中继
 *   DEV_SHOW_CODE              设为 1 时控制台模式把验证码回传前端（仅本地调试）
 *   ALLOWED_ORIGINS            允许跨域的来源，逗号分隔；默认仅同源
 *   RATE_LIMIT_PER_MIN         每个 IP 每分钟最大请求数，默认 40
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const auth = require('./auth');
const mailer = require('./mailer');
const { DB_PATH, purgeExpired, db } = require('./db');
const userdata = require('./userdata');
const backup = require('./backup');
const firewall = require('./firewall');
const artifacts = require('./artifacts');
const media = require('./media');
const monitor = require('./monitor');
const { webSearch } = require('./search');
const { spawn } = require('child_process');

/* ---------------- 配置 ---------------- */

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const RATE_LIMIT_PER_MIN = Math.max(1, Number(process.env.RATE_LIMIT_PER_MIN || 40));
const SHARED_DAILY_LIMIT = Math.max(0, Number(process.env.SHARED_DAILY_LIMIT || 10000));
const USER_DAILY_LIMIT = Math.max(0, Number(process.env.USER_DAILY_LIMIT || 500));
const IP_DAILY_LIMIT = Math.max(0, Number(process.env.IP_DAILY_LIMIT || 1000));
const GLOBAL_DAILY_LIMIT = Math.max(0, Number(process.env.GLOBAL_DAILY_LIMIT || 20000));
// 游客模式：不登录、不要邮箱，直接对话；历史只留在浏览器，不写服务器。
const GUEST_ENABLED = String(process.env.GUEST_ENABLED || 'true').trim().toLowerCase() !== 'false';
const GUEST_IP_DAILY_LIMIT = Math.max(0, Number(process.env.GUEST_IP_DAILY_LIMIT || 30));
const GUEST_RATE_PER_MIN = Math.max(1, Number(process.env.GUEST_RATE_PER_MIN || 20));
const MAX_CONCURRENT_PER_IP = Math.max(1, Number(process.env.MAX_CONCURRENT_PER_IP || 4));
const MAX_CONCURRENT_GLOBAL = Math.max(1, Number(process.env.MAX_CONCURRENT_GLOBAL || 24));
const MAX_COMPLETION_TOKENS = Math.max(64, Number(process.env.MAX_COMPLETION_TOKENS || 4096));
let sharedDay = '';
let sharedDayCount = 0;
let quotaDay = '';
let quotaGlobal = 0;
const quotaUsers = new Map();
const quotaIps = new Map();
const quotaGuests = new Map();
const inflight = { total: 0, byIp: new Map() };
const UPSTREAM_TIMEOUT_MS = Math.max(5000, Number(process.env.UPSTREAM_TIMEOUT_MS || 180000));
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CHAT_BODY_BYTES = 512 * 1024;
const MAX_AUTH_BODY_BYTES = 64 * 1024;
const MAX_MESSAGES = 60;
const MAX_TOTAL_CHARS = 120000;

// 所有模型共用：要求模型把“交付物”写成后端可生成的文件块，普通聊天不受影响。
const ARTIFACT_INSTRUCTION = [
  '你是一个能直接交付文件的 AI 助手。',
  '当用户明确要求生成、制作、导出、下载、保存、整理成文件，或要求表格、文档、PPT、PDF、Word、Excel、CSV、代码、脚本、网页、SVG、压缩包等交付物时，你必须在回答末尾附上真实、完整、可保存的文件内容，格式严格为：',
  '```file:文件名.扩展名',
  '完整文件内容',
  '```',
  '规则：',
  '1. 文件名要具体，扩展名必须正确（如 .md、.txt、.csv、.json、.html、.svg、.py、.js、.docx、.xlsx、.pptx、.pdf、.zip）。',
  '2. 一次最多输出 3 个文件；每个文件内容必须完整，禁止用“省略”“同上”“见上文”代替。',
  '3. 表格优先输出 CSV；如果用户要 Excel，必须输出 .xlsx（禁止用 .xml 或 SpreadsheetML 代替）；PPT 输出 Markdown 大纲（每页用“# 标题”开头，正文用“- ”列表）；Word 用 .docx，PDF 用 .pdf；代码输出对应语言。',
  '4. 需要多个文件或压缩包时，输出多个 file 块；如果要打包，额外输出一个 .zip 文件块表示打包。',
  '5. 文件块之外只用一两句话说明交付了什么，不要重复整篇文件内容。',
  '6. 普通聊天、知识问答、解释说明不要输出 file 块，除非用户明确要文件。',
  '7. 不要声称生成了你并未在 file 块中提供内容的文件。',
  '8. 不要输出“我无法生成二进制文件”，也不要让用户运行 Python/脚本去生成文件；直接把文件内容写进 file 块，后端会转换成真实的 .xlsx/.docx/.pptx/.pdf。',
].join('\n');

const PROVIDERS = {
  deepseek: {
    label: 'DeepSeek',
    baseURL: String(process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, ''),
    apiKey: String(process.env.DEEPSEEK_API_KEY || '').trim(),
    models: ['deepseek-v4-pro', 'deepseek-flash'],
  },
  kimi: {
    label: 'Kimi',
    baseURL: String(process.env.KIMI_BASE_URL || 'https://api.moonshot.cn/v1').replace(/\/+$/, ''),
    apiKey: String(process.env.KIMI_API_KEY || '').trim(),
    models: ['kimi-k3.1-pro', 'kimi-k3'],
  },
};

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/* ---------------- 基础工具 ---------------- */

function log(method, pathname, status, ms) {
  const time = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[${time}] ${method} ${pathname} ${status} ${ms}ms`);
}

function sendJson(res, status, obj) {
  if (res.writableEnded || res.destroyed) return;
  firewall.applySecurityHeaders(res);
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function redactSecrets(value) {
  return String(value == null ? '' : value)
    .replace(/sk-ms-[A-Za-z0-9_-]{8,}/g, 'sk-ms-***')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***');
}

/** 统一错误结构，绝不含密钥 */
function sendError(res, status, message, code) {
  sendJson(res, status, { error: { message: redactSecrets(message), code: code || 'error' } });
}

function mapUpstreamError(status, detail, label) {
  if (status === 401) return `${label} 密钥无效或已失效（401）`;
  if (status === 402) return `${label} 账户余额不足（402）`;
  if (status === 429) return `${label} 触发限流（429），请稍后再试`;
  return `${label} 接口错误（${status}）${detail ? '：' + detail : ''}`;
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin) return null;
  const normalized = origin.replace(/\/+$/, '');
  const allowed =
    ALLOWED_ORIGINS.length === 0
      ? false
      : ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(normalized);
  if (!allowed) return false;
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes('*') ? '*' : normalized,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, ngrok-skip-browser-warning',
    'Access-Control-Expose-Headers': 'X-Chat-Job',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function applyCors(req, res) {
  const headers = corsHeaders(req);
  if (headers) Object.entries(headers).forEach(([k, v]) => res.setHeader(k, v));
  return headers;
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // 同源请求 / curl 等无 Origin 场景
  const normalized = origin.replace(/\/+$/, '');
  if (ALLOWED_ORIGINS.includes('*') || ALLOWED_ORIGINS.includes(normalized)) return true;
  try {
    // 页面与后端同源时，浏览器也会带 Origin，这里直接放行
    return new URL(origin).host === req.headers.host;
  } catch (e) {
    return false;
  }
}

/* ---------------- 限流 ---------------- */

const buckets = new Map();

function rateLimited(key, limit, windowMs) {
  const max = limit || RATE_LIMIT_PER_MIN;
  const span = windowMs || 60000;
  const now = Date.now();
  const windowStart = now - span;
  let entry = buckets.get(key);
  if (!entry || entry.start < windowStart) {
    entry = { start: now, count: 0 };
    buckets.set(key, entry);
  }
  entry.count += 1;
  if (buckets.size > 10000) {
    for (const [k, val] of buckets) {
      if (val.start < windowStart) buckets.delete(k);
    }
  }
  return entry.count > max;
}

function clientIp(req) {
  return firewall.clientIp(req);
}

/* ---------------- API 请求保护 ---------------- */

// POST/PUT 只接受 JSON，挡掉表单型 CSRF、文本 payload 和一批低级脚本。
function requireJson(req, res) {
  if (req.method !== 'POST' && req.method !== 'PUT') return true;
  const raw = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (raw === 'application/json') return true;
  sendError(res, 415, '请求必须使用 application/json', 'unsupported_media_type');
  return false;
}

function rollDailyQuota() {
  const day = new Date().toISOString().slice(0, 10);
  if (day !== quotaDay) {
    quotaDay = day;
    quotaGlobal = 0;
    quotaUsers.clear();
    quotaIps.clear();
    quotaGuests.clear();
  }
}

// 返回空字符串表示放行；否则返回错误码。
function consumeChatQuota(user, ip) {
  rollDailyQuota();
  if (GLOBAL_DAILY_LIMIT > 0 && quotaGlobal >= GLOBAL_DAILY_LIMIT) return 'global_daily_limit';
  if (IP_DAILY_LIMIT > 0 && (quotaIps.get(ip) || 0) >= IP_DAILY_LIMIT) return 'ip_daily_limit';
  if (USER_DAILY_LIMIT > 0 && user && !user.shared && (quotaUsers.get(user.id) || 0) >= USER_DAILY_LIMIT) {
    return 'user_daily_limit';
  }
  quotaGlobal += 1;
  quotaIps.set(ip, (quotaIps.get(ip) || 0) + 1);
  if (user && !user.shared) quotaUsers.set(user.id, (quotaUsers.get(user.id) || 0) + 1);
  return '';
}

// 限制同时在跑的对话数，防止一个脚本开几百条流把后端和上游打满。
function acquireChatSlot(ip) {
  if (inflight.total >= MAX_CONCURRENT_GLOBAL) return null;
  const n = inflight.byIp.get(ip) || 0;
  if (n >= MAX_CONCURRENT_PER_IP) return null;
  inflight.total += 1;
  inflight.byIp.set(ip, n + 1);
  let released = false;
  return function release() {
    if (released) return;
    released = true;
    inflight.total = Math.max(0, inflight.total - 1);
    const left = (inflight.byIp.get(ip) || 1) - 1;
    if (left <= 0) inflight.byIp.delete(ip);
    else inflight.byIp.set(ip, left);
  };
}

function quotaMessage(code) {
  if (code === 'global_daily_limit') return '今日全站对话额度已用完，请明天再来';
  if (code === 'ip_daily_limit') return '当前网络今日对话次数已达上限，请明天再来';
  return '当前账号今日对话次数已达上限，请明天再来';
}

/* ---------------- 可续传聊天任务 ---------------- */
// 生成与 HTTP 连接解耦：断线重连继续、部署重启后续写。
const chatJobs = require('./jobs')({
  providers: PROVIDERS,
  artifacts,
  formatUpstreamError: mapUpstreamError,
  onRelease: (job) => { if (job && typeof job.release === 'function') job.release(); },
  log: (msg) => console.log(msg),
});

/* ---------------- 子智能体 ---------------- */
const agentRuns = require('./agent')({ providers: PROVIDERS });

/* ---------------- 请求体 ---------------- */

function readJsonBody(req, maxBytes) {
  const limit = Number(maxBytes) > 0 ? Number(maxBytes) : MAX_BODY_BYTES;
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const err = new Error('请求体过大');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        const err = new Error('请求体不是合法 JSON');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', (e) => reject(e));
  });
}

/* ---------------- 对话代理 ---------------- */

function normalizeMessages(input) {
  if (!Array.isArray(input) || input.length === 0) {
    const err = new Error('messages 不能为空');
    err.status = 400;
    throw err;
  }
  if (input.length > MAX_MESSAGES) {
    const err = new Error('对话轮次过多');
    err.status = 400;
    throw err;
  }
  let total = 0;
  const out = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role;
    const content = item.content;
    if (!['system', 'user', 'assistant'].includes(role)) continue;
    if (typeof content !== 'string' || !content.trim()) continue;
    total += content.length;
    if (total > MAX_TOTAL_CHARS) {
      const err = new Error('对话内容过长');
      err.status = 413;
      throw err;
    }
    out.push({ role, content });
  }
  if (!out.some((m) => m.role === 'user')) {
    const err = new Error('缺少用户消息');
    err.status = 400;
    throw err;
  }
  return out;
}

async function handleChat(req, res, started, release) {
  if (!originAllowed(req)) return sendError(res, 403, '该来源不在允许列表中', 'origin_forbidden');

  let user = null;
  let guest = false;
  if (auth.AUTH_ENABLED) {
    user = auth.sessionUser(req);
    if (!user) {
      if (!GUEST_ENABLED) return sendError(res, 401, '请先登录', 'login_required');
      guest = true;
    }
  }
  const ip = clientIp(req);
  if (rateLimited(ip)) return sendError(res, 429, '请求过于频繁，请稍后再试', 'rate_limited');
  if (guest && rateLimited('guest:' + ip, GUEST_RATE_PER_MIN)) {
    return sendError(res, 429, '游客请求过于频繁，请稍后再试或登录', 'rate_limited');
  }
  if (user && !user.shared && rateLimited('user:' + user.id, 30)) {
    return sendError(res, 429, '当前账号请求过于频繁，请稍后再试', 'rate_limited');
  }
  // 共享号不能按账号限流（所有人共用一个 user id），改为按登录会话限流。
  if (user && user.shared && rateLimited('session:' + user.sessionId, 30)) {
    return sendError(res, 429, '当前登录会话请求过于频繁，请稍后再试', 'rate_limited');
  }

  let body;
  try {
    body = await readJsonBody(req, MAX_CHAT_BODY_BYTES);
  } catch (e) {
    return sendError(res, e.status || 400, e.message, 'bad_request');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendError(res, 400, '请求体必须是 JSON 对象', 'bad_request');
  }

  const providerId = String(body.provider || 'deepseek');
  const provider = PROVIDERS[providerId];
  if (!provider) return sendError(res, 400, '不支持的服务商', 'bad_provider');
  if (!provider.apiKey) {
    return sendError(res, 503, `后端未配置 ${provider.label} 的 API Key`, 'missing_server_key');
  }
  const model = String(body.model || provider.models[0]);
  if (!provider.models.includes(model)) {
    return sendError(res, 400, '该服务商不支持此模型', 'bad_model');
  }
  const budget = await budgetGuard(providerId);
  if (budget && budget.msg) return sendError(res, 402, budget.msg, 'insufficient_balance');
  if (budget && budget.low) res.setHeader('X-Balance-Low', String(budget.balance));

  let messages;
  try {
    messages = normalizeMessages(body.messages);
  } catch (e) {
    return sendError(res, e.status || 400, e.message, 'bad_messages');
  }
  const latestUserText = (messages.filter((m) => m.role === 'user').slice(-1)[0] || {}).content || '';
  const upstreamMessages = [{ role: 'system', content: ARTIFACT_INSTRUCTION }].concat(messages);

  // 只对真正要发往上游的请求扣额度，避免用非法参数把额度刷掉。
  if (user && user.shared && SHARED_DAILY_LIMIT > 0) {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== sharedDay) { sharedDay = day; sharedDayCount = 0; }
    if (sharedDayCount >= SHARED_DAILY_LIMIT) {
      return sendError(res, 429, '今日共享号额度已用完，请明天再来', 'shared_daily_limit');
    }
    sharedDayCount += 1;
  }
  // 游客按 IP 单独限量，避免免登录入口被脚本刷爆 API 额度。
  if (guest && GUEST_IP_DAILY_LIMIT > 0) {
    const used = quotaGuests.get(ip) || 0;
    if (used >= GUEST_IP_DAILY_LIMIT) {
      return sendError(res, 429, '游客今日体验额度已用完，登录后可继续使用', 'guest_daily_limit');
    }
    quotaGuests.set(ip, used + 1);
  }
  const quotaError = consumeChatQuota(user, ip);
  if (quotaError) {
    return sendError(res, 429, quotaMessage(quotaError), quotaError);
  }

  const wantStream = body.stream !== false;
  const requestedMax = Number(body.max_tokens);
  const maxTokens = Number.isFinite(requestedMax) && requestedMax > 0
    ? Math.min(Math.max(Math.floor(requestedMax), 64), MAX_COMPLETION_TOKENS)
    : MAX_COMPLETION_TOKENS;

  if (wantStream) {
    // 流式请求改成独立任务：HTTP 连接只负责订阅，断了不影响生成。
    if (release) {
      res.removeListener('finish', release);
      res.removeListener('close', release);
    }
    const job = chatJobs.create({
      providerId,
      model,
      messages: upstreamMessages,
      latestUserText,
      maxTokens,
      ownerUserId: user ? user.id : 0,
      guest,
      ip,
      // 0 = 不设总时长上限：生成到交付为止，只有用户点停止才中断。
      timeoutMs: 0,
      release,
    });
    return chatJobs.attach(job, req, res, 1);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('upstream_timeout')), UPSTREAM_TIMEOUT_MS);
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      controller.abort(new Error('client_closed'));
    }
  });

  const upstreamURL = provider.baseURL + '/chat/completions';
  let upstream;
  try {
    upstream = await fetch(upstreamURL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify({ model, messages: upstreamMessages, stream: wantStream, max_tokens: maxTokens }),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timeout);
    if (clientGone) return;
    const reason = e && e.name === 'AbortError' ? '上游请求超时' : '无法连接上游服务';
    console.error(`[upstream] ${providerId} ${reason}: ${e && e.message}`);
    return sendError(res, 504, reason, 'upstream_unreachable');
  }

  if (!upstream.ok) {
    clearTimeout(timeout);
    let detail = '';
    try {
      const text = await upstream.text();
      try {
        const j = JSON.parse(text);
        detail = (j.error && (j.error.message || j.error)) || j.message || '';
      } catch (e) {
        detail = text.slice(0, 300);
      }
    } catch (e) { /* 忽略 */ }
    detail = redactSecrets(detail);
    const status = upstream.status;
    const label = provider.label;
    let message;
    if (status === 401) message = `${label} 密钥无效或已失效（401）`;
    else if (status === 402) message = `${label} 账户余额不足（402）`;
    else if (status === 429) message = `${label} 触发限流（429），请稍后再试`;
    else message = `${label} 接口错误（${status}）${detail ? '：' + detail : ''}`;
    console.error(`[upstream] ${providerId} status=${status}`);
    return sendError(res, status, message, 'upstream_error');
  }

  if (!wantStream) {
    clearTimeout(timeout);
    try {
      const data = await upstream.json();
      const content = data && data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content
        : '';
      if (content) {
        try {
          const made = await artifacts.extractAndCreate({
            userId: user ? user.id : 0,
            content: String(content),
            userText: latestUserText,
          });
          if (made.files.length) {
            data.deepchat_files = made.files;
            data.choices[0].message.content = made.content;
          }
        } catch (e) {
          console.error(`[artifact] 非流式交付失败: ${e.message}`);
        }
      }
      return sendJson(res, 200, data);
    } catch (e) {
      return sendError(res, 502, '上游返回格式异常', 'bad_upstream_response');
    }
  }

  if (!upstream.body) {
    clearTimeout(timeout);
    return sendError(res, 502, '上游未返回流式响应', 'no_stream');
  }

  // 流式透传
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  });
  res.write(': connected\n\n');

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let sseBuffer = '';
  let assistantText = '';

  function takeUpstreamLine(rawLine) {
    const line = String(rawLine || '').replace(/\r$/, '').trim();
    if (!line || line.charAt(0) === ':' || line.indexOf('data:') !== 0) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    try {
      const json = JSON.parse(payload);
      const delta = json && json.choices && json.choices[0] && json.choices[0].delta;
      if (delta && typeof delta.content === 'string') assistantText += delta.content;
    } catch (e) { /* 忽略无法解析的 SSE 行 */ }
  }

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (clientGone || res.writableEnded) break;
      res.write(Buffer.from(value));
      sseBuffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = sseBuffer.indexOf('\n')) >= 0) {
        takeUpstreamLine(sseBuffer.slice(0, nl));
        sseBuffer = sseBuffer.slice(nl + 1);
      }
    }
    sseBuffer += decoder.decode();
    if (sseBuffer) takeUpstreamLine(sseBuffer);
  } catch (e) {
    if (!clientGone && !res.writableEnded) {
      // 已开始 SSE，只能以事件告知前端
      try {
        res.write(`data: ${JSON.stringify({ error: { message: '上游连接中断', code: 'stream_interrupted' } })}\n\n`);
      } catch (_) { /* 忽略 */ }
    }
    console.error(`[stream] ${providerId} 中断: ${e && e.message}`);
  } finally {
    clearTimeout(timeout);
    try { reader.releaseLock(); } catch (_) {}

    // 上游结束后，把模型输出的文件块落成真实文件，并在同一条 SSE 里补发文件元数据。
    if (!clientGone && !res.writableEnded && assistantText.trim()) {
      try {
        const made = await artifacts.extractAndCreate({
          userId: user ? user.id : 0,
          content: assistantText,
          userText: latestUserText,
        });
        if (made.files.length) {
          res.write(`data: ${JSON.stringify({ deepchat_files: made.files, content: made.content })}\n\n`);
        }
      } catch (e) {
        console.error(`[artifact] 流式交付失败: ${e.message}`);
      }
    }

    if (!res.writableEnded) res.end();
    log(req.method, '/api/chat', 200, Date.now() - started);
  }
}

/* ---------------- 聊天任务订阅 / 停止 ---------------- */

function jobOwnedBy(job, req) {
  if (!auth.AUTH_ENABLED || job.guest || !job.ownerUserId) return true;
  const user = auth.sessionUser(req);
  return Boolean(user && user.id === job.ownerUserId);
}

/* ---------------- 子智能体接口 ---------------- */

async function handleAgent(req, res, started, release) {
  if (!originAllowed(req)) return sendError(res, 403, '该来源不在允许列表中', 'origin_forbidden');

  let user = null;
  let guest = false;
  if (auth.AUTH_ENABLED) {
    user = auth.sessionUser(req);
    if (!user) {
      if (!GUEST_ENABLED) return sendError(res, 401, '请先登录', 'login_required');
      guest = true;
    }
  }
  const ip = clientIp(req);
  if (rateLimited(ip)) return sendError(res, 429, '请求过于频繁，请稍后再试', 'rate_limited');
  if (guest && rateLimited('agent:guest:' + ip, GUEST_RATE_PER_MIN)) {
    return sendError(res, 429, '游客请求过于频繁，请稍后再试或登录', 'rate_limited');
  }

  let body;
  try {
    body = await readJsonBody(req, MAX_CHAT_BODY_BYTES);
  } catch (e) {
    return sendError(res, e.status || 400, e.message, 'bad_request');
  }
  const providerId = String(body.provider || 'deepseek');
  const provider = PROVIDERS[providerId];
  if (!provider) return sendError(res, 400, '不支持的服务商', 'bad_provider');
  if (!provider.apiKey) return sendError(res, 503, `后端未配置 ${provider.label} 的 API Key`, 'missing_server_key');
  const model = String(body.model || provider.models[0]);
  if (!provider.models.includes(model)) return sendError(res, 400, '该服务商不支持此模型', 'bad_model');
  const budgetA = await budgetGuard(providerId);
  if (budgetA && budgetA.msg) return sendError(res, 402, budgetA.msg, 'insufficient_balance');
  if (budgetA && budgetA.low) res.setHeader('X-Balance-Low', String(budgetA.balance));

  let messages;
  try {
    messages = normalizeMessages(body.messages);
  } catch (e) {
    return sendError(res, e.status || 400, e.message, 'bad_messages');
  }
  const userText = (messages.filter((m) => m.role === 'user').slice(-1)[0] || {}).content || '';
  if (!userText.trim()) return sendError(res, 400, '缺少用户消息', 'bad_messages');

  const quotaError = consumeChatQuota(user, ip);
  if (quotaError) return sendError(res, 429, quotaMessage(quotaError), quotaError);

  if (release) {
    res.removeListener('finish', release);
    res.removeListener('close', release);
  }
  const run = agentRuns.create({ providerId, model, userText, ownerUserId: user ? user.id : 0, guest, ip });
  return agentRuns.attach(run, req, res, 0);
}

function handleAgentStream(req, res) {
  if (!originAllowed(req)) return sendError(res, 403, '该来源不在允许列表中', 'origin_forbidden');
  let qs;
  try { qs = new URL(req.url, 'http://local').searchParams; } catch (e) { qs = new URLSearchParams(); }
  const run = agentRuns.get(qs.get('id'));
  const from = Number(qs.get('from') || 0) || 0;
  return agentRuns.attach(run, req, res, from);
}

async function handleAgentStop(req, res) {
  let body = {};
  try { body = await readJsonBody(req, 4096); } catch (e) { body = {}; }
  const ok = agentRuns.stop(body && body.run);
  return sendJson(res, 200, { ok, ...agentRuns.stats() });
}

async function fetchJsonShort(url, headers, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(new Error('timeout')), ms || 8000);
  try {
    const r = await fetch(url, { headers, signal: ctl.signal });
    if (!r.ok) return { ok: false, status: r.status };
    return { ok: true, data: await r.json() };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'unreachable' };
  } finally {
    clearTimeout(t);
  }
}

// 余额查询：只读，密钥不出服务端
const budgetCache = new Map();
async function providerBudget(providerId) {
  const hit = budgetCache.get(providerId);
  if (hit && Date.now() - hit.at < 30000) return hit.value;
  const p = PROVIDERS[providerId];
  let value = null;
  try {
    if (providerId === 'deepseek') {
      const r = await fetchJsonShort('https://api.deepseek.com/user/balance', { Authorization: 'Bearer ' + p.apiKey });
      if (r.ok && r.data) {
        const list = Array.isArray(r.data.balance_infos) ? r.data.balance_infos : [];
        const b = list.find((x) => x.currency === 'CNY') || list[0] || {};
        value = { balance: b.total_balance != null ? Number(b.total_balance) : null, available: r.data.is_available !== false };
      }
    } else if (providerId === 'kimi') {
      const r = await fetchJsonShort('https://api.moonshot.cn/v1/users/me/balance', { Authorization: 'Bearer ' + p.apiKey });
      if (r.ok && r.data) {
        const d = r.data.data || r.data;
        value = { balance: d.available_balance != null ? Number(d.available_balance) : null, available: true };
      }
    }
  } catch (e) { value = null; }
  budgetCache.set(providerId, { at: Date.now(), value });
  return value;
}

async function budgetGuard(providerId) {
  const b = await providerBudget(providerId);
  if (!b) return null;
  if (b.available === false || (b.balance != null && b.balance <= 0)) {
    return { msg: `${PROVIDERS[providerId].label} 余额不足（¥${b.balance == null ? '0' : Number(b.balance).toFixed(2)}），已终止请求`, balance: b.balance };
  }
  return { low: b.balance != null && b.balance < 1, balance: b.balance };
}

async function handleSearch(req, res) {
  const q = new URL(req.url, 'http://localhost').searchParams.get('q') || '';
  const out = await webSearch(q);
  sendJson(res, out.ok ? 200 : 502, out);
}

async function handleBalance(req, res) {
  const out = {};
  const ds = PROVIDERS.deepseek;
  const km = PROVIDERS.kimi;

  if (ds && ds.apiKey) {
    const r = await fetchJsonShort('https://api.deepseek.com/user/balance', { Authorization: 'Bearer ' + ds.apiKey });
    if (r.ok && r.data) {
      const list = Array.isArray(r.data.balance_infos) ? r.data.balance_infos : [];
      const b = list.find((x) => x.currency === 'CNY') || list[0] || {};
      out.deepseek = {
        configured: true,
        available: r.data.is_available !== false,
        balance: b.total_balance != null ? Number(b.total_balance) : null,
        currency: b.currency || 'CNY',
        granted: b.granted_balance != null ? Number(b.granted_balance) : null,
        topped: b.topped_up_balance != null ? Number(b.topped_up_balance) : null,
      };
    } else {
      out.deepseek = { configured: true, error: r.error || ('HTTP ' + r.status) };
    }
  } else {
    out.deepseek = { configured: false };
  }

  if (km && km.apiKey) {
    const r = await fetchJsonShort('https://api.moonshot.cn/v1/users/me/balance', { Authorization: 'Bearer ' + km.apiKey });
    if (r.ok && r.data) {
      const d = r.data.data || r.data;
      out.kimi = { configured: true, balance: d.available_balance != null ? Number(d.available_balance) : null, currency: 'CNY' };
    } else {
      out.kimi = { configured: true, error: r.error || ('HTTP ' + r.status) };
    }
  } else {
    out.kimi = { configured: false };
  }

  return sendJson(res, 200, { ok: true, providers: out, at: Date.now() });
}

function handleChatStream(req, res, started) {
  if (!originAllowed(req)) return sendError(res, 403, '该来源不在允许列表中', 'origin_forbidden');
  const url = new URL(req.url, 'http://localhost');
  const job = chatJobs.get(url.searchParams.get('job'));
  if (!job) return sendError(res, 404, '任务不存在或已结束', 'job_not_found');
  if (!jobOwnedBy(job, req)) return sendError(res, 403, '无权访问该任务', 'job_forbidden');
  const from = Math.max(1, Number(url.searchParams.get('from') || 1) || 1);
  chatJobs.attach(job, req, res, from);
  log(req.method, '/api/chat/stream', 200, Date.now() - started);
}

async function handleChatStop(req, res) {
  if (!originAllowed(req)) return sendError(res, 403, '该来源不在允许列表中', 'origin_forbidden');
  let body;
  try {
    body = await readJsonBody(req, 16 * 1024);
  } catch (e) {
    return sendError(res, 400, '请求体格式错误', 'bad_request');
  }
  const job = chatJobs.get(body && body.job);
  if (!job) return sendError(res, 404, '任务不存在或已结束', 'job_not_found');
  if (!jobOwnedBy(job, req)) return sendError(res, 403, '无权操作该任务', 'job_forbidden');
  chatJobs.stop(job);
  sendJson(res, 200, { ok: true });
}

/* ---------------- 文件下载 ---------------- */

function handleFile(req, res, pathname, started) {
  if (!originAllowed(req)) return sendError(res, 403, '该来源不在允许列表中', 'origin_forbidden');
  let user = null;
  if (auth.AUTH_ENABLED) {
    user = auth.sessionUser(req);
    if (!user) return sendError(res, 401, '请先登录', 'login_required');
  }
  const id = pathname.slice('/api/files/'.length);
  if (!/^[a-f0-9]{20,80}$/i.test(id)) return sendError(res, 404, '文件不存在或已过期', 'file_not_found');
  const row = artifacts.getArtifact(id, user ? user.id : 0);
  if (!row) return sendError(res, 404, '文件不存在或已过期', 'file_not_found');

  let stat;
  try {
    stat = fs.statSync(row.path);
  } catch (e) {
    return sendError(res, 404, '文件不存在或已过期', 'file_not_found');
  }
  if (!stat.isFile()) return sendError(res, 404, '文件不存在或已过期', 'file_not_found');

  const ext = path.extname(row.name).toLowerCase();
  const asciiFallback = 'deepchat-file' + (ext || '.bin');
  res.writeHead(200, {
    'Content-Type': row.mime || 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(row.name)}`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') {
    res.end();
    return log(req.method, pathname, 200, Date.now() - started);
  }
  const stream = fs.createReadStream(row.path);
  stream.on('error', () => { try { res.destroy(); } catch (e) { /* 忽略 */ } });
  stream.pipe(res);
  res.on('finish', () => log(req.method, pathname, 200, Date.now() - started));
}

/* ---------------- 图片 / 视频生成 ---------------- */

function mediaMime(row) {
  if (row.output_mime) return row.output_mime;
  const ext = path.extname(row.output_path || '').toLowerCase();
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  return 'image/png';
}

function handleMediaFile(req, res, pathname, started) {
  if (!originAllowed(req)) return sendError(res, 403, '该来源不在允许列表中', 'origin_forbidden');
  const user = auth.sessionUser(req);
  if (!user) return sendError(res, 401, '请先登录', 'login_required');
  const id = pathname.slice('/api/media/files/'.length);
  if (!/^[a-f0-9]{20,80}$/i.test(id)) return sendError(res, 404, '文件不存在或已过期', 'file_not_found');
  const found = media.fileForJob(id, user.id);
  if (!found) return sendError(res, 404, '文件不存在或已过期', 'file_not_found');

  const { row, stat } = found;
  const ext = path.extname(row.output_path).toLowerCase() || (row.type === 'video' ? '.mp4' : '.png');
  const name = row.type === 'video' ? 'deepchat-video.mp4' : ('deepchat-image' + ext);
  res.writeHead(200, {
    'Content-Type': mediaMime(row),
    'Content-Length': stat.size,
    'Content-Disposition': `inline; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') {
    res.end();
    return log(req.method, pathname, 200, Date.now() - started);
  }
  const stream = fs.createReadStream(row.output_path);
  stream.on('error', () => { try { res.destroy(); } catch (e) { /* 忽略 */ } });
  stream.pipe(res);
  res.on('finish', () => log(req.method, pathname, 200, Date.now() - started));
}

async function handleMedia(req, res, pathname, started) {
  if (!originAllowed(req)) return sendError(res, 403, '该来源不在允许列表中', 'origin_forbidden');
  const user = auth.sessionUser(req);
  if (!user) return sendError(res, 401, '请先登录', 'login_required');

  if (pathname === '/api/media/status' && (req.method === 'GET' || req.method === 'HEAD')) {
    if (rateLimited('media-status:' + user.id, 120)) return sendError(res, 429, '请求过于频繁', 'rate_limited');
    return sendJson(res, 200, { ok: true, media: await media.getStatus(user) });
  }

  if (pathname === '/api/media/jobs' && req.method === 'GET') {
    if (rateLimited('media-list:' + user.id, 120)) return sendError(res, 429, '请求过于频繁', 'rate_limited');
    return sendJson(res, 200, { ok: true, jobs: media.listJobs(user.id), media: await media.getStatus(user) });
  }

  if (pathname === '/api/media/jobs' && req.method === 'POST') {
    if (rateLimited('media-create:' + user.id, 10)) return sendError(res, 429, '提交太频繁，请稍后再试', 'rate_limited');
    const mediaStatus = await media.getStatus(user);
    if (!mediaStatus.enabled) return sendError(res, 503, '图片 / 视频生成暂未开启', 'media_disabled');
    if (!mediaStatus.authenticated) {
      return sendError(res, 503, '生成服务还没绑定即梦账号，请先完成一次服务端授权', 'media_not_ready');
    }
    let body;
    try {
      body = await readJsonBody(req, 12 * 1024 * 1024);
    } catch (e) {
      return sendError(res, e.status || 400, e.message, 'bad_request');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(res, 400, '请求体必须是 JSON 对象', 'bad_request');
    }
    const result = media.createJob(user, body);
    if (result.error) return sendError(res, result.error.status, result.error.message, result.error.code);
    log(req.method, pathname, 200, Date.now() - started);
    return sendJson(res, 200, { ok: true, job: result.job, media: await media.getStatus(user) });
  }

  const jobMatch = pathname.match(/^\/api\/media\/jobs\/([a-f0-9]{20,80})$/i);
  if (jobMatch && req.method === 'GET') {
    if (rateLimited('media-job:' + user.id, 240)) return sendError(res, 429, '请求过于频繁', 'rate_limited');
    const row = media.getJob(jobMatch[1], user.id);
    if (!row) return sendError(res, 404, '生成任务不存在或已过期', 'job_not_found');
    return sendJson(res, 200, { ok: true, job: media.publicJob(row) });
  }

  return sendError(res, 404, '接口不存在', 'not_found');
}

/* ---------------- 健康检查 ---------------- */

function handleHealth(req, res) {
  if (!originAllowed(req)) return sendError(res, 403, '该来源不在允许列表中', 'origin_forbidden');
  const providers = {};
  for (const [id, p] of Object.entries(PROVIDERS)) {
    providers[id] = { label: p.label, configured: Boolean(p.apiKey), models: p.models };
  }
  sendJson(res, 200, {
    ok: true,
    name: 'deepchat-backend',
    time: Date.now(),
    authEnabled: auth.AUTH_ENABLED,
    registrationEnabled: auth.ALLOW_REGISTRATION,
    inviteRequired: auth.REGISTRATION_INVITE_REQUIRED,
    guestEnabled: GUEST_ENABLED,
    sharedLoginEnabled: auth.SHARED_ACCOUNTS_ENABLED,
    firewall: firewall.stats().enabled,
    providers,
    media: { enabled: media.ENABLED },
    chatJobs: chatJobs.stats(),
  });
}

/* ---------------- 用户私有数据（按账号隔离） ---------------- */

async function handleUserData(req, res) {
  if (!originAllowed(req)) return sendError(res, 403, '该来源不在允许列表中', 'origin_forbidden');
  const user = auth.sessionUser(req);
  if (!user) {
    if (!GUEST_ENABLED) return sendError(res, 401, '请先登录', 'login_required');
    // 游客不落库：历史只留在浏览器本地。
    if (req.method === 'GET') {
      return sendJson(res, 200, { ok: true, guest: true, localOnly: true, sessions: [], currentId: null, updatedAt: 0 });
    }
    if (req.method === 'PUT') {
      return sendJson(res, 200, { ok: true, guest: true, localOnly: true });
    }
    return sendError(res, 405, 'Method Not Allowed', 'method_not_allowed');
  }

  // 共享体验号：不落库，历史只保存在各自浏览器，避免多人互相看到对话。
  if (user.shared) {
    if (req.method === 'GET') {
      return sendJson(res, 200, { ok: true, shared: true, sessions: [], currentId: null, updatedAt: 0 });
    }
    if (req.method === 'PUT') {
      return sendJson(res, 200, { ok: true, shared: true, localOnly: true });
    }
    return sendError(res, 405, 'Method Not Allowed', 'method_not_allowed');
  }

  if (req.method === 'GET') {
    const data = userdata.get(user.id);
    return sendJson(res, 200, { ok: true, ...data });
  }

  if (req.method === 'PUT') {
    if (rateLimited('data:' + user.id, 60)) {
      return sendError(res, 429, '保存过于频繁，请稍后再试', 'rate_limited');
    }
    let body;
    try {
      body = await readJsonBody(req, 4 * 1024 * 1024);
    } catch (e) {
      return sendError(res, e.status || 400, e.message, 'bad_request');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(res, 400, '请求体必须是 JSON 对象', 'bad_request');
    }
    const sessions = Array.isArray(body.sessions) ? body.sessions : [];
    if (sessions.length > 80) {
      return sendError(res, 400, '对话数量超出上限', 'too_many_sessions');
    }
    const payload = { sessions, currentId: typeof body.currentId === 'string' ? body.currentId : null };
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > 4 * 1024 * 1024) {
      return sendError(res, 413, '对话数据过大，请清理部分历史记录', 'payload_too_large');
    }
    const updatedAt = userdata.save(user.id, payload);
    return sendJson(res, 200, { ok: true, updatedAt });
  }

  return sendError(res, 405, 'Method Not Allowed', 'method_not_allowed');
}

/* ---------------- 开发者监控（仅指定邮箱） ---------------- */

function isDeveloper(user) {
  return Boolean(user && String(user.email || '').trim().toLowerCase() === monitor.developerEmail);
}

async function handleDeveloper(req, res, pathname) {
  if (!originAllowed(req)) return sendError(res, 403, '该来源不在允许列表中', 'origin_forbidden');
  const user = auth.sessionUser(req);
  if (!user) return sendError(res, 401, '请先登录', 'login_required');
  if (!isDeveloper(user)) {
    return sendError(res, 403, '仅开发者邮箱可以访问监控页', 'developer_only');
  }

  if (pathname === '/api/developer/overview' && (req.method === 'GET' || req.method === 'HEAD')) {
    const data = await monitor.overview();
    return sendJson(res, 200, data);
  }

  if (pathname === '/api/developer/whoami' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      developer: true,
      email: user.email,
      developerEmail: monitor.developerEmail,
    });
  }

  if (pathname === '/api/developer/action' && req.method === 'POST') {
    if (rateLimited('developer:' + user.id, 20)) {
      return sendError(res, 429, '操作过于频繁，请稍后再试', 'rate_limited');
    }
    let body;
    try {
      body = await readJsonBody(req, 8 * 1024);
    } catch (e) {
      return sendError(res, e.status || 400, e.message, 'bad_request');
    }
    const action = body && typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
    if (!['start', 'stop', 'restart', 'status'].includes(action)) {
      return sendError(res, 400, 'action 只支持 start / stop / restart / status', 'bad_action');
    }

    const script = path.join(__dirname, 'ops', 'devstack.sh');
    if (action === 'status') {
      const { execFile } = require('child_process');
      return execFile('/bin/bash', [script, 'status'], { timeout: 12000, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
        if (err) return sendError(res, 500, '状态脚本执行失败', 'status_failed');
        return sendJson(res, 200, { ok: true, action, output: String(stdout || '').trim(), error: String(stderr || '').trim() });
      });
    }

    // 不在请求线程里等待启动/停止完成，避免手机端请求超时。
    const child = spawn('/bin/bash', [script, action], {
      cwd: __dirname,
      env: { ...process.env, APP_DIR: __dirname },
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return sendJson(res, 202, { ok: true, action, message: '操作已下发，几秒后刷新状态' });
  }

  return sendError(res, 404, '接口不存在', 'not_found');
}

/* ---------------- 账号接口 ---------------- */

async function handleAuth(req, res, pathname, started) {
  if (!originAllowed(req)) return sendError(res, 403, '该来源不在允许列表中', 'origin_forbidden');
  const ip = clientIp(req);
  if (rateLimited('auth:' + ip, 30)) {
    return sendError(res, 429, '请求过于频繁，请稍后再试', 'rate_limited');
  }

  const route = pathname.slice('/api/auth/'.length);
  const meta = { ip, ua: req.headers['user-agent'] || '' };

  if (route === 'register' && rateLimited('register:' + ip, 10, 3600 * 1000)) {
    return sendError(res, 429, '当前网络注册次数过多，请稍后再试', 'register_rate_limited');
  }

  try {
    if (route === 'me' && req.method === 'GET') {
      const user = auth.sessionUser(req);
      if (!user) return sendError(res, 401, '未登录', 'login_required');
      const publicUser = auth.publicUser(user);
      publicUser.developer = String(user.email || '').toLowerCase() === monitor.developerEmail;
      return sendJson(res, 200, { ok: true, user: publicUser });
    }

    if (req.method !== 'POST') return sendError(res, 405, 'Method Not Allowed', 'method_not_allowed');

    let body = {};
    try {
      body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    } catch (e) {
      return sendError(res, e.status || 400, e.message, 'bad_request');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(res, 400, '请求体必须是 JSON 对象', 'bad_request');
    }

    if (route === 'send-code') {
      const result = await auth.requestCode({ email: body.email, purpose: body.purpose, invite: body.invite, ip });
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (route === 'register') {
      const result = await auth.register({
        email: body.email, password: body.password, code: body.code, invite: body.invite, ...meta,
      });
      log(req.method, '/api/auth/register', 200, Date.now() - started);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (route === 'login') {
      const result = await auth.loginPassword({
        email: body.email, password: body.password, ...meta,
      });
      log(req.method, '/api/auth/login', 200, Date.now() - started);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (route === 'login-code') {
      const result = await auth.loginCode({ email: body.email, code: body.code, ...meta });
      log(req.method, '/api/auth/login-code', 200, Date.now() - started);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (route === 'reset-password') {
      const result = await auth.resetPassword({
        email: body.email, code: body.code, password: body.password, ...meta,
      });
      log(req.method, '/api/auth/reset-password', 200, Date.now() - started);
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (route === 'logout') {
      auth.logout(req);
      return sendJson(res, 200, { ok: true });
    }
    return sendError(res, 404, '接口不存在', 'not_found');
  } catch (e) {
    if (e instanceof auth.AuthError) {
      log(req.method, pathname, e.status, Date.now() - started);
      return sendError(res, e.status, e.message, e.code);
    }
    console.error(`[auth] ${pathname} 异常: ${e && e.stack ? e.stack : e}`);
    return sendError(res, 500, '服务端异常，请稍后再试', 'internal_error');
  }
}

/* ---------------- 静态文件 ---------------- */

function serveStatic(req, res, pathname) {
  let rel = pathname;
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel === '/developer') rel = '/developer.html';
  const safe = path.normalize(rel).replace(/^(\.\.[\/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safe);
  if (!filePath.startsWith(PUBLIC_DIR)) return sendError(res, 403, 'Forbidden', 'forbidden');

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // SPA 兜底
      const fallback = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(fallback, (e2, buf) => {
        if (e2) return sendError(res, 404, 'Not Found', 'not_found');
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(buf);
      });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

/* ---------------- 路由 ---------------- */

function runAsync(handler, res) {
  Promise.resolve()
    .then(handler)
    .catch((e) => {
      console.error(`[api] 未捕获异常: ${e && e.stack ? e.stack : e}`);
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
      } else {
        sendError(res, 500, '服务端异常，请稍后再试', 'internal_error');
      }
    });
}

const server = http.createServer((req, res) => {
  const started = Date.now();
  res.on('error', () => {}); // 客户端提前断开时不抛出未捕获错误
  let pathname = '/';
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch (e) {
    pathname = '/';
  }

  firewall.applySecurityHeaders(res);
  const fw = firewall.inspect(req, pathname);
  res.on('finish', () => firewall.record(req, res.statusCode, pathname));
  if (!fw.ok) {
    if (fw.retryAfter) res.setHeader('Retry-After', String(fw.retryAfter));
    return sendError(res, fw.status, fw.message, fw.code);
  }

  if (pathname.startsWith('/api/')) {
    applyCors(req, res);
    if (req.method === 'OPTIONS') {
      const h = corsHeaders(req);
      if (h === false) return sendError(res, 403, '该来源不在允许列表中', 'origin_forbidden');
      res.writeHead(204);
      return res.end();
    }
    if (!requireJson(req, res)) return;
    if (pathname === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      return handleHealth(req, res);
    }
    if (pathname.startsWith('/api/developer/')) {
      return runAsync(() => handleDeveloper(req, res, pathname), res);
    }
    if (pathname.startsWith('/api/auth/')) {
      return runAsync(() => handleAuth(req, res, pathname, started), res);
    }
    if (pathname === '/api/data/sessions') {
      return runAsync(() => handleUserData(req, res), res);
    }
    if (pathname.startsWith('/api/media/') && (req.method === 'GET' || req.method === 'HEAD' || req.method === 'POST')) {
      if (pathname.startsWith('/api/media/files/')) {
        return runAsync(() => handleMediaFile(req, res, pathname, started), res);
      }
      return runAsync(() => handleMedia(req, res, pathname, started), res);
    }
    if (pathname.startsWith('/api/files/') && (req.method === 'GET' || req.method === 'HEAD')) {
      return runAsync(() => handleFile(req, res, pathname, started), res);
    }
    if (pathname === '/api/balance' && (req.method === 'GET' || req.method === 'HEAD')) {
      return runAsync(() => handleBalance(req, res), res);
    }
    if (pathname === '/api/search' && (req.method === 'GET' || req.method === 'HEAD')) {
      return runAsync(() => handleSearch(req, res), res);
    }
    if (pathname === '/api/agent/stream' && req.method === 'POST') {
      const release = acquireChatSlot(clientIp(req));
      if (!release) {
        return sendError(res, 429, '当前并发对话过多，请稍后再试', 'too_many_concurrent');
      }
      res.once('finish', release);
      res.once('close', release);
      return runAsync(() => handleAgent(req, res, started, release), res);
    }
    if (pathname === '/api/agent/stream' && req.method === 'GET') {
      return handleAgentStream(req, res);
    }
    if (pathname === '/api/agent/stop' && req.method === 'POST') {
      return runAsync(() => handleAgentStop(req, res), res);
    }
    if (pathname === '/api/chat/stream' && req.method === 'GET') {
      return handleChatStream(req, res, started);
    }
    if (pathname === '/api/chat/stop' && req.method === 'POST') {
      return runAsync(() => handleChatStop(req, res), res);
    }
    if (pathname === '/api/chat' && req.method === 'POST') {
      const release = acquireChatSlot(clientIp(req));
      if (!release) {
        return sendError(res, 429, '当前并发对话过多，请稍后再试', 'too_many_concurrent');
      }
      res.once('finish', release);
      res.once('close', release);
      return runAsync(() => handleChat(req, res, started, release), res);
    }
    return sendError(res, 404, '接口不存在', 'not_found');
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStatic(req, res, pathname);
  }
  return sendError(res, 405, 'Method Not Allowed', 'method_not_allowed');
});

server.maxHeadersCount = 100;
server.maxConnections = 1000;
server.headersTimeout = 15000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 5000;
server.on('clientError', (err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch (e) {}
});

server.listen(PORT, HOST, () => {
  const enabled = Object.entries(PROVIDERS)
    .filter(([, p]) => p.apiKey)
    .map(([id]) => id)
    .join(', ') || '无';
  console.log('');
  console.log('  DeepChat Backend 已启动');
  console.log(`  地址:      http://localhost:${PORT}`);
  console.log(`  已配置服务商: ${enabled}`);
  console.log(`  账号体系:  ${auth.AUTH_ENABLED ? '已启用（注册' + (auth.ALLOW_REGISTRATION ? '开放' : '关闭') + '）' : '已关闭（任何人可调用）'}`);
  console.log(`  数据库:    ${DB_PATH}`);
  console.log(`  邮件模式:  ${mailer.MAIL_MODE}${mailer.MAIL_MODE === 'console' ? '（验证码只打印在服务端日志，生产请配置 SMTP）' : ''}`);
  console.log(`  跨域来源:  ${ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS.join(', ') : '仅同源'}`);
  if (!auth.APP_SECRET_FROM_ENV) {
    console.log('  提示:      未设置 APP_SECRET，重启后验证码会失效；生产请固定配置');
  }
  console.log('');

  purgeExpired();
  chatJobs.load();
  backup.start();
  try { artifacts.cleanupExpired(); } catch (e) { console.error('[artifact] 清理失败', e.message); }
  try { media.cleanup(); } catch (e) { console.error('[media] 清理失败', e.message); }
  setInterval(() => {
    try { artifacts.cleanupExpired(); } catch (e) { console.error('[artifact] 清理失败', e.message); }
    try { media.cleanup(); } catch (e) { console.error('[media] 清理失败', e.message); }
  }, 3600 * 1000).unref();
  setInterval(() => {
    try { auth.cleanup(); } catch (e) { console.error('[auth] cleanup 失败', e.message); }
    try { chatJobs.cleanup(); } catch (e) { console.error('[jobs] cleanup 失败', e.message); }
  }, 3600 * 1000).unref();
});

function shutdown() {
  try { chatJobs.flushAll(); } catch (e) { /* 忽略 */ }
  server.close(() => {
    try { db.close(); } catch (e) { /* 忽略 */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 8000);
}
process.on('SIGTERM', () => { console.log('收到 SIGTERM，正在关闭…'); shutdown(); });
process.on('SIGINT', shutdown);
process.on('unhandledRejection', (reason) => {
  console.error('[process] unhandledRejection:', reason && reason.stack ? reason.stack : reason);
});
