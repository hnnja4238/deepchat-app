'use strict';
/**
 * 图片 / 视频生成（即梦画布 CLI）
 * ------------------------------------------------------------
 * 只用服务端已授权的即梦账号调用 Seedream / Seedance；
 * 前端永远拿不到 CLI token、项目 ID 或任何上游凭据。
 * 生成任务串行执行，避免同一个账号并发提交导致画布/积分冲突。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { db } = require('./db');

const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'media'));
const UPLOAD_DIR = path.join(MEDIA_DIR, 'uploads');
const OUTPUT_DIR = path.join(MEDIA_DIR, 'outputs');
const CONFIG_PATH = path.join(MEDIA_DIR, 'config.json');
const CLI = process.env.MEDIA_CLI || 'dreamina-canvas';
const ENABLED = String(process.env.MEDIA_ENABLED || 'true').toLowerCase() !== 'false';
const IMAGE_MODELS = ['seedream_5.0_lite', 'seedream_5.5'];
const VIDEO_MODELS = ['seedance_2.5', 'seedance_2.0_mini', 'seedance_1.0_fast'];
const IMAGE_DAILY = clampInt(process.env.MEDIA_IMAGE_DAILY, 3, 0, 100);
const VIDEO_DAILY = clampInt(process.env.MEDIA_VIDEO_DAILY, 1, 0, 100);
const SHARED_IMAGE_DAILY = clampInt(process.env.MEDIA_SHARED_IMAGE_DAILY, 1, 0, 100);
const SHARED_VIDEO_DAILY = clampInt(process.env.MEDIA_SHARED_VIDEO_DAILY, 0, 0, 100);
const MAX_PROMPT = clampInt(process.env.MEDIA_MAX_PROMPT, 2000, 20, 8000);
const MAX_INPUT_BYTES = clampInt(process.env.MEDIA_MAX_INPUT_BYTES, 8 * 1024 * 1024, 0, 20 * 1024 * 1024);
const JOB_TIMEOUT_MS = clampInt(process.env.MEDIA_JOB_TIMEOUT_MS, 12 * 60 * 1000, 30000, 30 * 60 * 1000);
const IMAGE_CREDIT_CEILING = clampInt(process.env.MEDIA_CREDIT_CEILING_IMAGE, 80, 0, 100000);
const VIDEO_CREDIT_CEILING = clampInt(process.env.MEDIA_CREDIT_CEILING_VIDEO, 800, 0, 100000);
const JOB_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_JOBS_PER_USER = 30;

function clampInt(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

for (const dir of [MEDIA_DIR, UPLOAD_DIR, OUTPUT_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
  try { fs.chmodSync(dir, 0o700); } catch (e) { /* ignore */ }
}

const stmts = {
  insert: db.prepare(`
    INSERT INTO media_jobs
      (id,user_id,type,provider,model,prompt,params,status,progress,stage,
       input_path,output_path,output_mime,output_size,remote_project_id,
       remote_node_id,remote_submit_id,error,created_at,updated_at,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `),
  byId: db.prepare('SELECT * FROM media_jobs WHERE id = ?'),
  byIdUser: db.prepare('SELECT * FROM media_jobs WHERE id = ? AND user_id = ?'),
  byUser: db.prepare('SELECT * FROM media_jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?'),
  countDay: db.prepare("SELECT COUNT(*) AS n FROM media_jobs WHERE user_id = ? AND type = ? AND created_at >= ? AND status != 'error'"),
  active: db.prepare("SELECT COUNT(*) AS n FROM media_jobs WHERE user_id = ? AND status IN ('queued','running')"),
  update: db.prepare(`
    UPDATE media_jobs SET status=?, progress=?, stage=?, input_path=?, output_path=?,
      output_mime=?, output_size=?, remote_project_id=?, remote_node_id=?,
      remote_submit_id=?, error=?, updated_at=? WHERE id=?
  `),
  expired: db.prepare('SELECT id, output_path FROM media_jobs WHERE expires_at < ? LIMIT 200'),
  delete: db.prepare('DELETE FROM media_jobs WHERE id = ?'),
};

const queue = [];
let running = false;
let statusCache = { at: 0, value: null };
let projectCache = null;

function now() { return Date.now(); }
function randomId() { return crypto.randomBytes(20).toString('hex'); }
function isImageModel(m) { return IMAGE_MODELS.includes(String(m)); }
function isVideoModel(m) { return VIDEO_MODELS.includes(String(m)); }
function isShared(user) { return Boolean(user && user.shared); }

function limitFor(type, user) {
  if (isShared(user)) return type === 'image' ? SHARED_IMAGE_DAILY : SHARED_VIDEO_DAILY;
  return type === 'image' ? IMAGE_DAILY : VIDEO_DAILY;
}

function publicJob(row) {
  if (!row) return null;
  let params = {};
  try { params = JSON.parse(row.params || '{}'); } catch (e) { params = {}; }
  const done = row.status === 'done' && row.output_path;
  return {
    id: row.id,
    type: row.type,
    provider: row.provider,
    model: row.model,
    prompt: row.prompt,
    params,
    status: row.status,
    progress: row.progress,
    stage: row.stage || '',
    error: row.error || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    name: done ? (row.type === 'video' ? 'deepchat-video.mp4' : 'deepchat-image.png') : '',
    mime: done ? (row.output_mime || (row.type === 'video' ? 'video/mp4' : 'image/png')) : '',
    size: done ? row.output_size : 0,
    resultUrl: done ? '/api/media/files/' + row.id : '',
  };
}

function getJob(id, userId) {
  return stmts.byIdUser.get(String(id), userId);
}

function listJobs(userId) {
  return stmts.byUser.all(userId, MAX_JOBS_PER_USER).map(publicJob);
}

function setJob(row, patch) {
  const next = Object.assign({}, row, patch);
  stmts.update.run(
    next.status, next.progress, next.stage || '', next.input_path || null,
    next.output_path || null, next.output_mime || null, next.output_size || 0,
    next.remote_project_id || null, next.remote_node_id || null,
    next.remote_submit_id || null, next.error || null, now(), row.id
  );
  return Object.assign(row, next);
}

function parseJsonOutput(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith('{')) continue;
    try { return JSON.parse(line); } catch (e) { /* next */ }
  }
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function runCli(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(CLI, args, {
        cwd: __dirname,
        env: Object.assign({}, process.env, {
          HOME: process.env.HOME || '/home/user',
          PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return reject(new Error('生成服务启动失败'));
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
      reject(new Error('生成服务响应超时'));
    }, Math.max(10000, Number(timeoutMs) || 60000));

    function append(buf, target) {
      const s = buf.toString('utf8');
      if (target === 'out') {
        if (stdout.length < 3 * 1024 * 1024) stdout += s;
      } else if (stderr.length < 512 * 1024) {
        stderr += s;
      }
    }
    child.stdout.on('data', (b) => append(b, 'out'));
    child.stderr.on('data', (b) => append(b, 'err'));
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('无法启动生成服务'));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function cliError(result) {
  const json = parseJsonOutput(result.stdout);
  const msg = (json && json.error && (json.error.message || json.error.code)) ||
    (result.stderr || '').split(/\r?\n/).filter(Boolean).slice(-1)[0] ||
    '生成服务返回错误';
  return safeError(msg);
}

function safeError(value) {
  return String(value == null ? '' : value)
    .replace(/https?:\/\/\S+/gi, '[链接已隐藏]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/gi, 'sk-***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

async function probeStatus(force) {
  const at = now();
  if (!force && statusCache.value && at - statusCache.at < 20000) return statusCache.value;
  if (!ENABLED) {
    statusCache = { at, value: { enabled: false, authenticated: false, ready: false, message: '图片/视频生成已关闭' } };
    return statusCache.value;
  }
  let authenticated = false;
  let account = '';
  try {
    const r = await runCli(['auth', 'account', '--format', 'json'], 10000);
    const j = parseJsonOutput(r.stdout);
    if (r.code === 0 && j && j.ok === true) {
      authenticated = true;
      const d = j.data || {};
      account = d.email || d.account || d.nickname || d.name || '';
    }
  } catch (e) { /* 未授权或服务不可用 */ }

  const value = {
    enabled: ENABLED,
    authenticated,
    ready: false,
    account,
    imageModels: IMAGE_MODELS.slice(),
    videoModels: VIDEO_MODELS.slice(),
    quotas: { image: IMAGE_DAILY, video: VIDEO_DAILY },
    message: authenticated ? '生成服务已就绪' : '生成服务还没绑定即梦账号',
  };
  statusCache = { at, value };
  return value;
}

function readConfig() {
  try {
    const j = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch (e) { return {}; }
}

function writeConfig(value) {
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_PATH);
}

async function ensureProject() {
  if (process.env.MEDIA_PROJECT_ID) return process.env.MEDIA_PROJECT_ID;
  if (projectCache) return projectCache;
  const cfg = readConfig();
  if (cfg.projectId) { projectCache = cfg.projectId; return projectCache; }
  const r = await runCli(['canvas', 'create', 'DeepChat 创作空间', '--use', '--non-interactive', '--format', 'json'], 120000);
  const j = parseJsonOutput(r.stdout);
  const projectId = j && j.data && j.data.project && j.data.project.projectId;
  if (r.code !== 0 || !projectId) throw new Error('无法创建生成画布：' + cliError(r));
  writeConfig(Object.assign({}, cfg, { projectId }));
  projectCache = projectId;
  return projectId;
}

function findResourceId(json) {
  const d = (json && json.data) || {};
  const pools = [
    d.submission && d.submission.resources,
    d.node && d.node.resources,
    d.resources,
  ];
  for (const pool of pools) {
    if (!Array.isArray(pool)) continue;
    for (const item of pool) {
      if (item && item.resourceId && (!item.type || item.type === 'image' || item.type === 'video')) {
        return { resourceId: item.resourceId, type: item.type || '', nodeId: (d.node && d.node.nodeId) || '', submitId: (d.submission && d.submission.submitId) || '' };
      }
    }
  }
  return null;
}

function findNodeId(json) {
  const d = (json && json.data) || {};
  return (d.node && d.node.nodeId) || (d.submission && d.submission.nodeId) || '';
}

async function downloadResource(projectId, resourceId, outputPath) {
  const r = await runCli([
    'resource', 'download', String(resourceId),
    '--project-id', projectId,
    '--output', outputPath,
    '--non-interactive', '--format', 'json',
  ], 180000);
  const j = parseJsonOutput(r.stdout);
  if (r.code !== 0) throw new Error('下载生成结果失败：' + cliError(r));
  return (j && j.data && j.data.path) || outputPath;
}

async function generateImage(row, projectId) {
  const params = JSON.parse(row.params || '{}');
  const args = [
    'node', 'create', 'image',
    '--project-id', projectId,
    '--mode', 't2i',
    '--model', row.model,
    '--ratio', params.ratio || '1:1',
    '--resolution', params.resolution || '2K',
    '--count', '1',
    '--prompt', row.prompt,
    '--title', String(row.prompt || 'DeepChat 图片').slice(0, 60),
    '--run', '--non-interactive', '--format', 'json',
    '--wait', '--timeout', '10m',
  ];
  if (IMAGE_CREDIT_CEILING > 0) args.push('--credit-ceiling', String(IMAGE_CREDIT_CEILING));
  const r = await runCli(args, JOB_TIMEOUT_MS);
  const j = parseJsonOutput(r.stdout);
  if (r.code !== 0 || !j || j.ok !== true) throw new Error(cliError(r));
  const found = findResourceId(j);
  if (!found) throw new Error('生成已完成，但没有拿到图片资源');
  const file = path.join(OUTPUT_DIR, row.id + '.png');
  const actual = await downloadResource(projectId, found.resourceId, file);
  const stat = fs.statSync(actual);
  return {
    output_path: actual,
    output_mime: 'image/png',
    output_size: stat.size,
    remote_project_id: projectId,
    remote_node_id: findNodeId(j),
    remote_submit_id: found.submitId,
  };
}

async function uploadReference(projectId, filePath) {
  const r = await runCli([
    'resource', 'upload',
    '--file', filePath,
    '--type', 'image',
    '--project-id', projectId,
    '--name', 'DeepChat 参考图',
    '--non-interactive', '--format', 'json',
  ], 180000);
  const j = parseJsonOutput(r.stdout);
  if (r.code !== 0 || !j || j.ok !== true) throw new Error('上传参考图失败：' + cliError(r));
  const d = j.data || {};
  if (!d.resourceId) throw new Error('上传参考图失败：没有拿到资源 ID');
  return { resourceId: d.resourceId, projectId: d.sourceProjectId || projectId };
}

async function generateVideo(row, projectId) {
  const params = JSON.parse(row.params || '{}');
  let mode = 't2v';
  const refs = [];
  const sources = [];
  if (row.input_path && fs.existsSync(row.input_path)) {
    const uploaded = await uploadReference(projectId, row.input_path);
    refs.push('res:' + uploaded.resourceId);
    sources.push(uploaded.resourceId + '@' + uploaded.projectId);
    mode = 'first_last_frame';
  }
  const args = [
    'node', 'create', 'video',
    '--project-id', projectId,
    '--mode', mode,
    '--model', row.model,
    '--ratio', params.ratio || '16:9',
    '--resolution', params.resolution || '720P',
    '--duration', String(params.duration || 5),
    '--count', '1',
    '--prompt', row.prompt,
    '--title', String(row.prompt || 'DeepChat 视频').slice(0, 60),
    '--run', '--non-interactive', '--format', 'json',
    '--wait', '--timeout', '12m',
  ];
  for (const ref of refs) args.push('--ref', ref);
  for (const source of sources) args.push('--resource-source', source);
  if (VIDEO_CREDIT_CEILING > 0) args.push('--credit-ceiling', String(VIDEO_CREDIT_CEILING));
  const r = await runCli(args, JOB_TIMEOUT_MS);
  const j = parseJsonOutput(r.stdout);
  if (r.code !== 0 || !j || j.ok !== true) throw new Error(cliError(r));
  const found = findResourceId(j);
  if (!found) throw new Error('生成已完成，但没有拿到视频资源');
  const file = path.join(OUTPUT_DIR, row.id + '.mp4');
  const actual = await downloadResource(projectId, found.resourceId, file);
  const stat = fs.statSync(actual);
  return {
    output_path: actual,
    output_mime: 'video/mp4',
    output_size: stat.size,
    remote_project_id: projectId,
    remote_node_id: findNodeId(j),
    remote_submit_id: found.submitId,
  };
}

async function processJob(id) {
  const row = stmts.byId.get(id);
  if (!row || !['queued', 'running'].includes(row.status)) return;
  setJob(row, { status: 'running', progress: 5, stage: '正在准备生成服务', error: '' });
  try {
    if (!ENABLED) throw new Error('图片/视频生成已关闭');
    const status = await probeStatus(true);
    if (!status.authenticated) throw new Error('生成服务还没绑定即梦账号，请先在服务端完成一次授权');
    const projectId = await ensureProject();
    setJob(row, { progress: 15, stage: '提交生成任务', remote_project_id: projectId });
    const result = row.type === 'image'
      ? await generateImage(row, projectId)
      : await generateVideo(row, projectId);
    setJob(row, Object.assign({ status: 'done', progress: 100, stage: '已完成' }, result));
  } catch (e) {
    const message = safeError((e && e.message) || '生成失败');
    setJob(row, { status: 'error', progress: 100, stage: '生成失败', error: message });
    console.error('[media] ' + id + ' 失败: ' + message);
  } finally {
    running = false;
    pump();
  }
}

function pump() {
  if (running) return;
  const next = queue.shift();
  if (!next) return;
  running = true;
  processJob(next).catch((e) => {
    console.error('[media] worker 异常', e && e.message);
    running = false;
    pump();
  });
}

function createJob(user, body) {
  if (!user) return { error: { status: 401, code: 'login_required', message: '请先登录' } };
  if (!ENABLED) return { error: { status: 503, code: 'media_disabled', message: '图片/视频生成暂未开启' } };
  const type = String(body.type || '').toLowerCase();
  if (type !== 'image' && type !== 'video') {
    return { error: { status: 400, code: 'bad_type', message: '生成类型必须是 image 或 video' } };
  }
  const prompt = String(body.prompt || '').trim();
  if (!prompt || prompt.length > MAX_PROMPT) {
    return { error: { status: 400, code: 'bad_prompt', message: '提示词不能为空，且不能超过 ' + MAX_PROMPT + ' 个字符' } };
  }
  const model = String(body.model || (type === 'image' ? IMAGE_MODELS[0] : VIDEO_MODELS[0]));
  if ((type === 'image' && !isImageModel(model)) || (type === 'video' && !isVideoModel(model))) {
    return { error: { status: 400, code: 'bad_model', message: '该模型不支持当前生成类型' } };
  }
  const limit = limitFor(type, user);
  const since = new Date(); since.setHours(0, 0, 0, 0);
  const used = stmts.countDay.get(user.id, type, since.getTime()).n || 0;
  if (limit <= 0) {
    return { error: { status: 403, code: 'media_not_allowed', message: isShared(user) ? '共享体验号暂不支持生成，请使用自己的账号' : '当前账号暂未开放生成权限' } };
  }
  if (used >= limit) {
    return { error: { status: 429, code: 'media_daily_limit', message: '今日' + (type === 'image' ? '图片' : '视频') + '生成次数已用完，请明天再来' } };
  }
  const active = stmts.active.get(user.id).n || 0;
  if (active >= 1) {
    return { error: { status: 429, code: 'media_busy', message: '你已有一个生成任务在排队，请等它完成' } };
  }

  let inputPath = null;
  if (type === 'video') {
    const sourceJobId = String(body.sourceJobId || '').trim();
    if (sourceJobId) {
      const source = stmts.byIdUser.get(sourceJobId, user.id);
      if (!source || source.type !== 'image' || source.status !== 'done' || !source.output_path || !fs.existsSync(source.output_path)) {
        return { error: { status: 400, code: 'bad_source', message: '参考图不存在或已过期，请重新生成图片' } };
      }
      inputPath = source.output_path;
    } else if (body.imageData) {
      const data = String(body.imageData || '');
      const m = data.match(/^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/i);
      if (!m) return { error: { status: 400, code: 'bad_image', message: '参考图格式只支持 PNG/JPG/WebP' } };
      const buf = Buffer.from(m[2], 'base64');
      if (!buf.length || buf.length > MAX_INPUT_BYTES) {
        return { error: { status: 413, code: 'image_too_large', message: '参考图不能超过 8MB' } };
      }
      const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
      const uploadId = randomId();
      inputPath = path.join(UPLOAD_DIR, user.id + '-' + uploadId + '.' + ext);
      fs.writeFileSync(inputPath, buf, { mode: 0o600 });
    }
  }

  const params = {};
  if (type === 'image') {
    params.ratio = ['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '21:9'].includes(body.ratio) ? body.ratio : '1:1';
    params.resolution = String(body.resolution || '2K').toUpperCase() === '1K' ? '1K' : '2K';
  } else {
    params.ratio = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'].includes(body.ratio) ? body.ratio : '16:9';
    params.resolution = String(body.resolution || '720P').toUpperCase() === '1080P' ? '1080P' : '720P';
    const duration = Number(body.duration);
    params.duration = Number.isFinite(duration) ? Math.min(30, Math.max(5, Math.floor(duration))) : 5;
  }

  const id = randomId();
  const ts = now();
  stmts.insert.run(
    id, user.id, type, 'dreamina', model, prompt, JSON.stringify(params),
    'queued', 0, '排队中', inputPath, null, null, 0, null, null, null, null,
    ts, ts, ts + JOB_TTL_MS
  );
  queue.push(id);
  setImmediate(pump);
  return { job: publicJob(stmts.byId.get(id)) };
}

function quotaInfo(user) {
  const since = new Date(); since.setHours(0, 0, 0, 0);
  const imageUsed = stmts.countDay.get(user.id, 'image', since.getTime()).n || 0;
  const videoUsed = stmts.countDay.get(user.id, 'video', since.getTime()).n || 0;
  return {
    image: { limit: limitFor('image', user), used: imageUsed },
    video: { limit: limitFor('video', user), used: videoUsed },
  };
}

async function getStatus(user) {
  const base = await probeStatus(false);
  return Object.assign({}, base, {
    account: base.authenticated ? '已绑定' : '',
    ready: Boolean(base.enabled && base.authenticated),
    quotas: user ? quotaInfo(user) : { image: { limit: IMAGE_DAILY, used: 0 }, video: { limit: VIDEO_DAILY, used: 0 } },
  });
}

function cleanup() {
  const cutoff = now();
  for (const row of stmts.expired.all(cutoff)) {
    try { if (row.output_path) fs.unlinkSync(row.output_path); } catch (e) { /* ignore */ }
    try { stmts.delete.run(row.id); } catch (e) { /* ignore */ }
  }
}

function fileForJob(id, userId) {
  const row = stmts.byIdUser.get(String(id), userId);
  if (!row || row.status !== 'done' || !row.output_path) return null;
  try {
    const stat = fs.statSync(row.output_path);
    if (!stat.isFile()) return null;
    return { row, stat };
  } catch (e) { return null; }
}

module.exports = {
  ENABLED,
  IMAGE_MODELS,
  VIDEO_MODELS,
  createJob,
  getStatus,
  getJob,
  listJobs,
  publicJob,
  fileForJob,
  cleanup,
  probeStatus,
  quotaInfo,
};
