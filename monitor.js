'use strict';

/**
 * 开发者实时监控数据采集。
 * 只读 /proc 与本地 HTTP 健康检查，不执行任何用户输入的命令。
 * 鉴权在 server.js 的 handleDeveloper 中完成，本模块不直接暴露给公网。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { db, DB_PATH } = require('./db');

const APP_DIR = __dirname;
const OPS_DIR = path.join(APP_DIR, 'ops');
const STATE_DIR = path.join(OPS_DIR, 'state');
const KEEPALIVE_STATE = path.join(STATE_DIR, 'keepalive.json');
const DEVELOPER_EMAIL = String(process.env.DEVELOPER_EMAIL || '').trim().toLowerCase();
const RECOMMENDED_MODEL = String(process.env.OLLAMA_MODEL || 'deepseek-r1:1.5b').trim();
const BACKEND_PORT = Number(process.env.PORT || 8090);
const OLLAMA_PORT = Number(process.env.OLLAMA_PORT || 11434);

function readText(file, fallback = '') {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { return fallback; }
}

function readCpu() {
  const line = readText('/proc/stat').split('\n')[0].trim();
  const parts = line.split(/\s+/).slice(1).map(Number);
  const idle = (parts[3] || 0) + (parts[4] || 0);
  const total = parts.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  return { idle, total };
}

function readMem() {
  const out = {};
  for (const line of readText('/proc/meminfo').split('\n')) {
    const m = /^([A-Za-z_]+):\s+(\d+)\s+kB/.exec(line);
    if (m) out[m[1]] = Number(m[2]);
  }
  const total = out.MemTotal || 1;
  const available = out.MemAvailable || out.MemFree || 0;
  const used = Math.max(0, total - available);
  const swapTotal = out.SwapTotal || 0;
  const swapFree = out.SwapFree || 0;
  return {
    totalKb: total,
    availableKb: available,
    usedKb: used,
    percent: Math.round((used / total) * 1000) / 10,
    swapTotalKb: swapTotal,
    swapUsedKb: Math.max(0, swapTotal - swapFree),
    swapPercent: swapTotal ? Math.round(((swapTotal - swapFree) / swapTotal) * 1000) / 10 : 0,
  };
}

function readNet() {
  let rx = 0;
  let tx = 0;
  for (const line of readText('/proc/net/dev').split('\n')) {
    const m = /^\s*([^:]+):\s*(.+)$/.exec(line);
    if (!m) continue;
    const iface = m[1].trim();
    if (iface === 'lo') continue;
    const cols = m[2].trim().split(/\s+/).map(Number);
    rx += cols[0] || 0;
    tx += cols[8] || 0;
  }
  return { rx, tx };
}

function readProc(pid) {
  const stat = readText(`/proc/${pid}/stat`);
  if (!stat) return null;
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const comm = stat.slice(stat.indexOf('(') + 1, close);
  const rest = stat.slice(close + 2).trim().split(/\s+/);
  const state = rest[0] || '?';
  const utime = Number(rest[11] || 0);
  const stime = Number(rest[12] || 0);
  const status = readText(`/proc/${pid}/status`);
  const rssMatch = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
  const rssKb = rssMatch ? Number(rssMatch[1]) : 0;
  const argvRaw = readText(`/proc/${pid}/cmdline`).split('\0').filter(Boolean);
  let label = comm;
  if (argvRaw.length) {
    const base = argvRaw.map((x) => {
      const leaf = path.basename(x);
      return leaf || x;
    }).slice(0, 3).join(' ');
    label = base || comm;
  }
  // 进程参数里可能出现令牌，做最小化脱敏，不把完整命令行暴露到页面。
  label = label
    .replace(/(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1***')
    .replace(/(token=)[^&\s]+/gi, '$1***')
    .slice(0, 120);
  return {
    pid: Number(pid),
    name: comm,
    label,
    state,
    rssKb,
    jiffies: utime + stime,
  };
}

function listModels() {
  const root = path.join(os.homedir(), '.ollama', 'models', 'manifests');
  const found = [];
  function walk(dir, depth) {
    if (depth > 6) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile()) {
        const rel = path.relative(root, full).replace(/\\/g, '/');
        const m = /^registry\.ollama\.ai\/library\/(.+)\/([^/]+)$/.exec(rel);
        if (m) found.push(`${m[1]}:${m[2]}`);
      }
    }
  }
  walk(root, 0);
  return [...new Set(found)].sort();
}

function readKeepalive() {
  try {
    const d = JSON.parse(fs.readFileSync(KEEPALIVE_STATE, 'utf8'));
    return d && typeof d === 'object' ? d : null;
  } catch (e) {
    return null;
  }
}

function diskInfo() {
  try {
    const s = fs.statfsSync('/');
    const total = s.blocks * s.bsize;
    const free = s.bfree * s.bsize;
    const used = Math.max(0, total - free);
    return {
      totalBytes: total,
      usedBytes: used,
      freeBytes: free,
      percent: total ? Math.round((used / total) * 1000) / 10 : 0,
    };
  } catch (e) {
    return { totalBytes: 0, usedBytes: 0, freeBytes: 0, percent: 0 };
  }
}

function httpJson(url, timeoutMs = 900) {
  return new Promise((resolve) => {
    const started = Date.now();
    const req = require('http').get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'DeepChat-Monitor/1.0', 'Accept': 'application/json' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (body.length < 65536) body += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (e) {}
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, status: res.statusCode, ms: Date.now() - started, json });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, ms: Date.now() - started, json: null }); });
    req.on('error', () => resolve({ ok: false, status: 0, ms: Date.now() - started, json: null }));
  });
}

let prevCpu = readCpu();
let prevNet = readNet();
let prevNetAt = Date.now();
let prevProc = new Map();
let cache = null;
let cacheAt = 0;
let inflight = null;

async function buildOverview() {
  const now = Date.now();
  const mem = readMem();
  const disk = diskInfo();

  const cpuNow = readCpu();
  const cpuDelta = cpuNow.total - prevCpu.total;
  const idleDelta = cpuNow.idle - prevCpu.idle;
  const cpuPercent = cpuDelta > 0 ? Math.max(0, Math.min(100, (1 - idleDelta / cpuDelta) * 100)) : 0;
  prevCpu = cpuNow;

  const net = readNet();
  const netElapsed = Math.max(0.001, (now - prevNetAt) / 1000);
  const rxBps = Math.max(0, (net.rx - prevNet.rx) / netElapsed);
  const txBps = Math.max(0, (net.tx - prevNet.tx) / netElapsed);
  prevNet = net;
  prevNetAt = now;

  const cores = Math.max(1, os.cpus().length || 1);
  const all = [];
  const nextProc = new Map();
  let entries = [];
  try { entries = fs.readdirSync('/proc', { withFileTypes: true }); } catch (e) {}
  for (const ent of entries) {
    if (!ent.isDirectory() || !/^\d+$/.test(ent.name)) continue;
    const p = readProc(ent.name);
    if (!p) continue;
    nextProc.set(p.pid, p);
    const old = prevProc.get(p.pid);
    const delta = old ? Math.max(0, p.jiffies - old.jiffies) : 0;
    const cpu = cpuDelta > 0 ? (delta / cpuDelta) * 100 * cores : 0;
    const memoryPct = mem.totalKb ? (p.rssKb / mem.totalKb) * 100 : 0;
    all.push({ ...p, cpu: Math.round(cpu * 10) / 10, mem: Math.round(memoryPct * 10) / 10 });
  }
  prevProc = nextProc;

  const processes = all
    .filter((p) => p.pid !== process.pid || p.cpu >= 0)
    .sort((a, b) => (b.cpu - a.cpu) || (b.rssKb - a.rssKb))
    .slice(0, 15)
    .map((p) => ({
      pid: p.pid,
      name: p.name,
      label: p.label,
      state: p.state,
      cpu: p.cpu,
      mem: p.mem,
      rssMb: Math.round((p.rssKb / 1024) * 10) / 10,
    }));

  const has = (needle) => all.some((p) => p.label.toLowerCase().includes(needle) || p.name.toLowerCase().includes(needle));
  const [backendHealth, ollamaHealth] = await Promise.all([
    httpJson(`http://127.0.0.1:${BACKEND_PORT}/api/health`),
    httpJson(`http://127.0.0.1:${OLLAMA_PORT}/api/version`),
  ]);

  const services = [
    {
      key: 'backend',
      name: 'DeepChat 后端',
      running: backendHealth.ok || has('server.js'),
      pid: (all.find((p) => p.label.includes('server.js')) || {}).pid || null,
      health: backendHealth.ok,
      detail: backendHealth.ok ? '健康检查通过' : '未响应或进程未运行',
      latencyMs: backendHealth.ms,
    },
    {
      key: 'ollama',
      name: 'Ollama',
      running: ollamaHealth.ok || has('ollama'),
      pid: (all.find((p) => p.name === 'ollama') || {}).pid || null,
      health: ollamaHealth.ok,
      detail: ollamaHealth.ok ? `版本 ${(ollamaHealth.json && ollamaHealth.json.version) || '可用'}` : '未响应或进程未运行',
      latencyMs: ollamaHealth.ms,
    },
    {
      key: 'keepalive',
      name: '保活守护',
      running: has('keepalive-daemon'),
      pid: (all.find((p) => p.label.includes('keepalive-daemon')) || {}).pid || null,
      health: false,
      detail: '每 30 秒心跳 / 定时短推理 / 掉线拉起',
      latencyMs: null,
    },
    {
      key: 'ngrok',
      name: '公网隧道',
      running: has('ngrok'),
      pid: (all.find((p) => p.name === 'ngrok' || p.label.includes('ngrok')) || {}).pid || null,
      health: false,
      detail: '当前会话的入站隧道',
      latencyMs: null,
    },
  ];

  const keepalive = readKeepalive();
  if (keepalive && keepalive.updatedAt) {
    const svc = services.find((s) => s.key === 'keepalive');
    if (svc) svc.health = now - Number(keepalive.updatedAt) < 120000;
  }

  const models = listModels();
  return {
    ok: true,
    timestamp: now,
    serverTime: new Date(now).toISOString(),
    developerEmail: DEVELOPER_EMAIL,
    host: {
      hostname: os.hostname(),
      platform: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      cores,
      uptimeSec: Math.round(os.uptime()),
      load1: Math.round(os.loadavg()[0] * 100) / 100,
      load5: Math.round(os.loadavg()[1] * 100) / 100,
      load15: Math.round(os.loadavg()[2] * 100) / 100,
    },
    cpu: {
      percent: Math.round(cpuPercent * 10) / 10,
      cores,
      load1: Math.round(os.loadavg()[0] * 100) / 100,
    },
    memory: mem,
    disk,
    network: {
      rxBps: Math.round(rxBps),
      txBps: Math.round(txBps),
      rxTotal: net.rx,
      txTotal: net.tx,
      rxMbps: Math.round((rxBps * 8 / 1e6) * 100) / 100,
      txMbps: Math.round((txBps * 8 / 1e6) * 100) / 100,
    },
    processes,
    services,
    ollama: {
      endpoint: `http://127.0.0.1:${OLLAMA_PORT}`,
      openaiEndpoint: `http://127.0.0.1:${OLLAMA_PORT}/v1`,
      running: ollamaHealth.ok,
      version: ollamaHealth.json ? ollamaHealth.json.version : null,
      installedModels: models,
      recommendedModel: RECOMMENDED_MODEL,
      modelInstalled: models.some((m) => m === RECOMMENDED_MODEL),
      note: models.length ? '' : '尚未拉取模型；按当前要求不下载 DeepSeek，接口已就绪。',
    },
    keepalive,
    accounts: accountStats(),
  };
}

// 只返回聚合数量，不返回任何邮箱、密码哈希、IP 或 token。
function accountStats() {
  const now = Date.now();
  try {
    const total = db.prepare('SELECT COUNT(*) AS n FROM users').get().n || 0;
    const active = db.prepare("SELECT COUNT(*) AS n FROM users WHERE status = 'active'").get().n || 0;
    const sessions = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?').get(now).n || 0;
    const new24h = db.prepare('SELECT COUNT(*) AS n FROM users WHERE created_at > ?').get(now - 86400000).n || 0;
    const logins24h = db.prepare('SELECT COUNT(*) AS n FROM users WHERE last_login_at > ?').get(now - 86400000).n || 0;
    let dbBytes = 0;
    try { dbBytes = fs.statSync(DB_PATH).size; } catch (e) { /* 忽略 */ }
    return { total, active, sessions, new24h, logins24h, dbBytes };
  } catch (e) {
    return { total: 0, active: 0, sessions: 0, new24h: 0, logins24h: 0, dbBytes: 0, error: e.message };
  }
}

async function overview() {
  const now = Date.now();
  if (cache && now - cacheAt < 900) return cache;
  if (inflight) return inflight;
  inflight = buildOverview()
    .then((data) => { cache = data; cacheAt = Date.now(); return data; })
    .finally(() => { inflight = null; });
  return inflight;
}

module.exports = {
  overview,
  developerEmail: DEVELOPER_EMAIL,
  recommendedModel: RECOMMENDED_MODEL,
};
