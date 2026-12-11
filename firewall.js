'use strict';
/**
 * 应用层防火墙（WAF 轻量版）
 * - 每个真实客户端 IP 的请求频率、错误率、异常路径检测
 * - 自动临时封禁 + 手动 IP 黑白名单
 * - 统一安全响应头
 * 说明：ngrok 会把真实客户端 IP 放在 X-Forwarded-For 末尾；这里取最后一个公网地址，
 * 避免客户端伪造 XFF 绕过限流。
 */

const fs = require('fs');
const path = require('path');

const ENABLED = String(process.env.FIREWALL_ENABLED || 'true').trim().toLowerCase() !== 'false';
const RPM = Math.max(10, Number(process.env.FIREWALL_RPM || 180));
const BAD_LIMIT = Math.max(5, Number(process.env.FIREWALL_BAD_LIMIT || 20));
const BAD_WINDOW_MS = Math.max(60 * 1000, Number(process.env.FIREWALL_BAD_WINDOW_MS || 5 * 60 * 1000));
const BAN_MS = Math.max(60 * 1000, Number(process.env.FIREWALL_BAN_MS || 30 * 60 * 1000));
const MAX_URL = 4096;

const ALLOW = new Set(String(process.env.FIREWALL_ALLOW_IPS || '').split(',').map((s) => s.trim()).filter(Boolean));
const BLOCK = new Set(String(process.env.FIREWALL_BLOCK_IPS || '').split(',').map((s) => s.trim()).filter(Boolean));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const BAN_FILE = path.join(DATA_DIR, 'firewall-bans.json');

const hits = new Map(); // ip -> { start, count }
const bad = new Map(); // ip -> { start, count }
const bans = new Map(); // ip -> { until, reason, strikes }

function normalizeIp(raw) {
  let ip = String(raw || '').trim();
  if (!ip) return '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip.includes('%')) ip = ip.split('%')[0];
  return ip;
}


function expandIPv6(ip) {
  if (!ip.includes(':')) return ip;
  if (ip.includes('::')) {
    const [left, right] = ip.split('::');
    const l = left ? left.split(':') : [];
    const r = right ? right.split(':') : [];
    const fill = Math.max(0, 8 - l.length - r.length);
    return [...l, ...Array(fill).fill('0'), ...r].map((x) => String(x || '0').padStart(4, '0')).join(':');
  }
  return ip.split(':').map((x) => String(x || '0').padStart(4, '0')).join(':');
}

function ipKey(ip) {
  if (!ip || !ip.includes(':')) return ip;
  const full = expandIPv6(ip);
  return full.split(':').slice(0, 4).join(':') + '::/64';
}

function isPublicIp(ip) {
  if (!ip) return false;
  if (ip === '::1' || ip === '127.0.0.1') return false;
  if (/^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return false;
  if (/^169\.254\./.test(ip)) return false;
  if (/^fc|^fd|^fe80:/i.test(ip)) return false;
  return true;
}

function clientIp(req) {
  // 不要信任客户端可伪造的 X-Real-IP；ngrok 会把真实地址追加到 XFF 末尾。
  const xff = String(req.headers['x-forwarded-for'] || '')
    .split(',').map(normalizeIp).filter(Boolean);
  const publicIps = xff.filter(isPublicIp);
  if (publicIps.length) return publicIps[publicIps.length - 1];
  return normalizeIp(req.socket && req.socket.remoteAddress) || 'unknown';
}

function loadBans() {
  try {
    const raw = JSON.parse(fs.readFileSync(BAN_FILE, 'utf8'));
    const now = Date.now();
    for (const [ip, v] of Object.entries(raw || {})) {
      if (v && Number(v.until) > now) bans.set(ip, v);
    }
  } catch (e) { /* 首次运行或文件损坏时忽略 */ }
}
function saveBans() {
  try {
    const out = {};
    const now = Date.now();
    for (const [ip, v] of bans) if (v.until > now) out[ip] = v;
    fs.mkdirSync(path.dirname(BAN_FILE), { recursive: true });
    fs.writeFileSync(BAN_FILE, JSON.stringify(out), { mode: 0o600 });
  } catch (e) { /* 不阻塞请求 */ }
}
loadBans();

function secHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()',
    'Strict-Transport-Security': 'max-age=31536000',
    'X-Permitted-Cross-Domain-Policies': 'none',
    'X-DNS-Prefetch-Control': 'off',
  };
}

function applySecurityHeaders(res) {
  const h = secHeaders();
  for (const [k, v] of Object.entries(h)) {
    if (!res.getHeader(k)) res.setHeader(k, v);
  }
}

function suspiciousPath(pathname) {
  const p = String(pathname || '').toLowerCase();
  if (p.includes('\0') || p.includes('..') || p.includes('%00')) return true;
  if (p.length > MAX_URL) return true;
  if (/(^|\/)(\.env|\.git|wp-admin|wp-login|phpmyadmin|adminer|xmlrpc\.php|server-status|actuator|console)(\/|$)/.test(p)) return true;
  if (/\.(php|asp|aspx|jsp|cgi|sh|bak|sql|old|zip|tar|gz|env)$/.test(p)) return true;
  return false;
}

function allowedPath(pathname) {
  if (pathname === '/' || pathname === '/index.html' || pathname === '/developer' || pathname === '/developer.html' || pathname === '/favicon.ico') return true;
  if (pathname === '/api/health') return true;
  if (pathname === '/api/chat') return true;
  if (pathname === '/api/chat/stream') return true;
  if (pathname === '/api/chat/stop') return true;
  if (pathname === '/api/data/sessions') return true;
  if (pathname === '/api/balance') return true;
  if (pathname === '/api/agent/stream') return true;
  if (pathname === '/api/agent/stop') return true;
  if (pathname.startsWith('/api/developer/')) return true;
  if (pathname.startsWith('/api/files/')) return true;
  if (pathname.startsWith('/api/media/')) return true;
  if (pathname.startsWith('/api/auth/')) return true;
  return false;
}

function isBanned(ip) {
  const b = bans.get(ip);
  if (!b) return null;
  if (b.until <= Date.now()) { bans.delete(ip); saveBans(); return null; }
  return b;
}

function ban(ip, reason) {
  const b = { until: Date.now() + BAN_MS, reason: reason || 'abuse', strikes: (bad.get(ip) || {}).count || 0 };
  bans.set(ip, b);
  saveBans();
  console.warn(`[firewall] ban ${ip} reason=${b.reason} until=${new Date(b.until).toISOString()}`);
}

function cleanupMaps() {
  const now = Date.now();
  for (const [ip, e] of hits) if (now - e.start > 2 * 60 * 1000) hits.delete(ip);
  for (const [ip, e] of bad) if (now - e.start > BAD_WINDOW_MS * 2) bad.delete(ip);
  for (const [ip, e] of bans) if (e.until <= now) bans.delete(ip);
}

function bump(map, ip, windowMs) {
  if (hits.size > 20000 || bad.size > 20000) cleanupMaps();
  const now = Date.now();
  let e = map.get(ip);
  if (!e || now - e.start > windowMs) { e = { start: now, count: 0 }; map.set(ip, e); }
  e.count += 1;
  return e.count;
}

function inspect(req, pathname) {
  if (!ENABLED) return { ok: true };
  const ip = clientIp(req);
  const key = ipKey(ip);
  if (ALLOW.has(ip) || ALLOW.has(key)) return { ok: true, ip };

  const b = isBanned(key);
  if (b) {
    return { ok: false, ip, status: 403, code: 'firewall_banned',
      message: '访问已被防火墙临时拦截，请稍后再试', retryAfter: Math.ceil((b.until - Date.now()) / 1000) };
  }
  if (BLOCK.has(ip) || BLOCK.has(key)) {
    return { ok: false, ip, status: 403, code: 'firewall_blocked', message: '访问被拒绝' };
  }

  const url = String(req.url || '');
  if (url.length > MAX_URL) {
    bump(bad, key, BAD_WINDOW_MS);
    return { ok: false, ip, status: 414, code: 'uri_too_long', message: '请求地址过长' };
  }
  if (suspiciousPath(pathname) || !allowedPath(pathname)) {
    const n = bump(bad, key, BAD_WINDOW_MS);
    if (n >= BAD_LIMIT) ban(key, 'bad_path');
    return { ok: false, ip, status: 404, code: 'not_found', message: 'Not Found' };
  }
  if (['GET', 'HEAD', 'POST', 'PUT', 'OPTIONS'].indexOf(req.method) < 0) {
    bump(bad, key, BAD_WINDOW_MS);
    return { ok: false, ip, status: 405, code: 'method_not_allowed', message: 'Method Not Allowed' };
  }
  const ua = String(req.headers['user-agent'] || '');
  if (!ua || /(sqlmap|nikto|nmap|masscan|zgrab|gobuster|dirbuster|wpscan|nuclei|acunetix|netsparker|semrush|ahrefsbot)/i.test(ua)) {
    bump(bad, key, BAD_WINDOW_MS);
    return { ok: false, ip, status: 403, code: 'firewall_ua', message: '访问被拒绝' };
  }
  const cl = Number(req.headers['content-length'] || 0);
  if (cl && cl > 4 * 1024 * 1024) {
    bump(bad, key, BAD_WINDOW_MS);
    return { ok: false, ip, status: 413, code: 'payload_too_large', message: '请求体过大' };
  }
  const n = bump(hits, key, 60 * 1000);
  if (n > RPM) {
    bump(bad, key, BAD_WINDOW_MS);
    return { ok: false, ip, status: 429, code: 'firewall_rate_limited',
      message: '请求过于频繁，请稍后再试', retryAfter: 60 };
  }
  return { ok: true, ip };
}

function record(req, status, pathname) {
  if (!ENABLED) return;
  const ip = clientIp(req);
  const key = ipKey(ip);
  if (ALLOW.has(ip) || ALLOW.has(key)) return;
  if (status >= 400 && status !== 429 && status !== 413) {
    const n = bump(bad, key, BAD_WINDOW_MS);
    if (n >= BAD_LIMIT && !isBanned(key)) ban(key, 'http_' + status + ' ' + pathname);
  }
}

function stats() {
  return { enabled: ENABLED, bans: bans.size, tracked: hits.size, blocklist: BLOCK.size, allowlist: ALLOW.size, rpm: RPM };
}

module.exports = { inspect, record, applySecurityHeaders, clientIp, stats, secHeaders };
