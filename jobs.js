'use strict';
/**
 * 可续传的聊天任务
 * ------------------------------------------------------------
 * 一次生成不再绑定某一条 HTTP 连接：
 *  - 客户端断线/刷新页面，任务继续在上游生成，内容保存在内存里；
 *  - 重新连接时从上次收到的序号继续，不重复、不丢失；
 *  - 服务重启（部署新代码）时，登录用户的任务已落盘，重启后会标记为可恢复，
 *    客户端重连时自动续写；游客任务只在内存中，不落盘（遵守“游客记录不存服务器”）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const JOB_DIR = path.join(DATA_DIR, 'chat-jobs');
const JOB_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_JOBS = 120;
const MAX_CHUNKS = 8000;
const MAX_JOB_CHARS = 16 * 1024 * 1024;
const PERSIST_DELAY = 700;

let PROVIDERS = {};
let artifacts = null;
let releaseFn = null;
let formatUpstreamError = null;
let logger = console.log;
let bound = false;
const jobs = new Map();

function ensureDir() {
  try { fs.mkdirSync(JOB_DIR, { recursive: true }); } catch (e) { /* 忽略 */ }
}

function safeWrite(res, text) {
  try {
    if (!res.destroyed && !res.writableEnded) res.write(text);
  } catch (e) { /* 客户端已断开 */ }
}

function sse(obj) {
  return 'data: ' + JSON.stringify(obj) + '\n\n';
}

function publicState(job) {
  return {
    id: job.id,
    providerId: job.providerId,
    model: job.model,
    messages: job.messages,
    latestUserText: job.latestUserText,
    maxTokens: job.maxTokens,
    ownerUserId: job.ownerUserId,
    guest: job.guest,
    ip: job.ip,
    status: job.status,
    text: job.text,
    reasoning: job.reasoning,
    seq: job.seq,
    chunks: job.chunks,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    doneAt: job.doneAt || 0,
    error: job.error || null,
    finalFiles: job.finalFiles || null,
    resumeAttempts: job.resumeAttempts || 0,
  };
}

function persistNow(job) {
  if (job.guest || !job.dirty) return;
  job.dirty = false;
  const payload = JSON.stringify(publicState(job));
  const file = path.join(JOB_DIR, job.id + '.json');
  const tmp = file + '.tmp';
  job.writeChain = (job.writeChain || Promise.resolve())
    .then(() => fs.promises.writeFile(tmp, payload))
    .then(() => fs.promises.rename(tmp, file))
    .catch((e) => console.error('[jobs] 保存失败', e.message));
}

function schedulePersist(job) {
  if (job.guest) return;
  job.dirty = true;
  if (job.persistTimer) return;
  job.persistTimer = setTimeout(() => {
    job.persistTimer = null;
    persistNow(job);
  }, PERSIST_DELAY);
  if (job.persistTimer.unref) job.persistTimer.unref();
}

function emit(job, payload) {
  if (job.chunks.length >= MAX_CHUNKS || job.chars > MAX_JOB_CHARS) {
    // 超长任务直接收尾，避免把内存和磁盘撑爆。
    if (job.status === 'running') {
      job.status = 'error';
      job.error = { message: '单次回答过长，已停止生成', code: 'too_long' };
      const ev = { seq: ++job.seq, error: job.error, done: true };
      job.chunks.push({ seq: ev.seq, data: JSON.stringify(ev) });
      broadcast(job, sse(ev));
    }
    return;
  }
  const seq = ++job.seq;
  const event = Object.assign({ seq }, payload);
  const data = JSON.stringify(event);
  job.chunks.push({ seq, data });
  job.chars += Buffer.byteLength(data);
  job.updatedAt = Date.now();
  broadcast(job, 'data: ' + data + '\n\n');
  schedulePersist(job);
}

function broadcast(job, text) {
  for (const res of job.clients) safeWrite(res, text);
}

function notice(job, text) {
  broadcast(job, sse({ notice: text }));
}

function finish(job) {
  if (job.finished) return;
  job.finished = true;
  job.status = 'done';
  job.doneAt = Date.now();
  emit(job, { done: true });
  schedulePersist(job);
  setTimeout(() => closeClients(job), 60);
  release(job);
  scheduleCleanup(job);
}

function fail(job, message, code) {
  if (job.finished) return;
  job.finished = true;
  job.status = code === 'stopped' ? 'canceled' : 'error';
  job.error = { message, code: code || 'error' };
  emit(job, { error: job.error, done: true });
  schedulePersist(job);
  setTimeout(() => closeClients(job), 60);
  release(job);
  scheduleCleanup(job);
}

function release(job) {
  if (job.released) return;
  job.released = true;
  try { if (releaseFn) releaseFn(job); } catch (e) { /* 忽略 */ }
}

function closeClients(job) {
  for (const res of job.clients) {
    try { res.end(); } catch (e) { /* 忽略 */ }
  }
  job.clients.clear();
}

function scheduleCleanup(job) {
  const timer = setTimeout(() => {
    job.clients.clear();
    jobs.delete(job.id);
    try { fs.unlinkSync(path.join(JOB_DIR, job.id + '.json')); } catch (e) { /* 忽略 */ }
  }, JOB_TTL_MS);
  if (timer.unref) timer.unref();
}

function mapUpstreamError(status, detail, label) {
  if (formatUpstreamError) {
    try { return formatUpstreamError(status, detail, label); } catch (e) { /* 忽略 */ }
  }
  if (status === 401) return label + ' 密钥无效或已失效（401）';
  if (status === 402) return label + ' 账户余额不足（402）';
  if (status === 429) return label + ' 触发限流（429），请稍后再试';
  return label + ' 接口错误（' + status + '）' + (detail ? '：' + detail : '');
}

async function run(job, resume) {
  if (job.finished || job.running) return;
  const provider = PROVIDERS[job.providerId];
  if (!provider || !provider.apiKey) {
    return fail(job, '后端未配置该服务商的 API Key', 'missing_server_key');
  }

  job.running = true;
  job.status = 'running';
  job.error = null;
  schedulePersist(job);

  const controller = new AbortController();
  job.controller = controller;
  // 聊天任务不设总时长上限：除非用户主动停止，否则一直生成到交付为止。
  const timeout = job.timeoutMs > 0
    ? setTimeout(() => controller.abort(new Error('upstream_timeout')), job.timeoutMs)
    : null;
  if (timeout && timeout.unref) timeout.unref();

  let messages = job.messages;
  if (resume) {
    job.resumeAttempts += 1;
    if (job.text && job.text.trim()) {
      messages = job.messages.concat([
        { role: 'assistant', content: job.text },
        {
          role: 'user',
          content: '【系统】上一条回答因服务重启被中断。请从中断处直接继续写，严格衔接最后一句，不要重复已经写过的内容，不要重新开头，不要解释这条指令。',
        },
      ]);
    } else {
      messages = job.messages.concat([
        { role: 'user', content: '【系统】上一条回答被中断了，请直接继续完成它，不要重新开头。' },
      ]);
    }
    notice(job, '连接中断，正在从断点继续生成…');
  }

  let upstream;
  try {
    upstream = await fetch(provider.baseURL + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + provider.apiKey,
      },
      body: JSON.stringify(Object.assign(
        { model: job.model, messages, stream: true, max_tokens: job.maxTokens },
        // 只有 DeepSeek 确认支持 stream_options；其他家不传，避免 400
        job.providerId === 'deepseek' ? { stream_options: { include_usage: true } } : {}
      )),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timeout);
    job.running = false;
    job.controller = null;
    return onRunError(job, e, resume);
  }

  if (!upstream.ok) {
    clearTimeout(timeout);
    job.running = false;
    job.controller = null;
    let detail = '';
    try {
      const text = await upstream.text();
      try {
        const j = JSON.parse(text);
        detail = (j.error && (j.error.message || j.error)) || j.message || '';
      } catch (e) { detail = text.slice(0, 300); }
    } catch (e) { /* 忽略 */ }
    const status = upstream.status;
    const message = mapUpstreamError(status, detail, provider.label);
    // 密钥/余额/参数问题重试也没用，直接告知；限流和服务端故障则一直重试到成功。
    if ([400, 401, 402, 403, 404].indexOf(status) >= 0) {
      return fail(job, message, 'upstream_error');
    }
    return retryUpstream(job, message, status === 429 ? 15000 : 5000);
  }

  if (!upstream.body) {
    clearTimeout(timeout);
    job.running = false;
    job.controller = null;
    return retryUpstream(job, '上游未返回流式响应，正在重试…', 3000);
  }

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let sawDone = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '').trim();
        buffer = buffer.slice(nl + 1);
        if (!line || line.charAt(0) === ':' || line.indexOf('data:') !== 0) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let json;
        try { json = JSON.parse(payload); } catch (e) { continue; }
        if (json && json.usage) {
          job.usage = json.usage;
          emit(job, { usage: json.usage });
        }
        const delta = json && json.choices && json.choices[0] && json.choices[0].delta;
        if (!delta) continue;
        const content = typeof delta.content === 'string' ? delta.content : '';
        const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
        if (!content && !reasoning) continue;
        if (content) job.text += content;
        if (reasoning) job.reasoning += reasoning;
        emit(job, { choices: [{ delta: { content, reasoning_content: reasoning } }] });
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().indexOf('data:') === 0) {
      // 极少数上游最后一行没有换行，补处理一次。
      try {
        const j = JSON.parse(buffer.trim().slice(5).trim());
        const delta = j && j.choices && j.choices[0] && j.choices[0].delta;
        if (delta && (delta.content || delta.reasoning_content)) {
          job.text += delta.content || '';
          job.reasoning += delta.reasoning_content || '';
          emit(job, { choices: [{ delta: { content: delta.content || '', reasoning_content: delta.reasoning_content || '' } }] });
        }
      } catch (e) { /* 忽略 */ }
    }
    sawDone = true;
  } catch (e) {
    clearTimeout(timeout);
    try { reader.releaseLock(); } catch (_) {}
    job.running = false;
    job.controller = null;
    if (job.stopRequested) return fail(job, '已停止生成', 'stopped');
    console.error('[jobs] 流式中断', e && e.message);
    return onRunError(job, e, true);
  }

  clearTimeout(timeout);
  try { reader.releaseLock(); } catch (_) {}
  job.running = false;
  job.controller = null;

  if (job.stopRequested) return fail(job, '已停止生成', 'stopped');
  if (!sawDone) return onRunError(job, new Error('stream_ended'), true);

  // 交付物转换：文件块落成真实文件，在同一条流里补发。
  if (job.text.trim()) {
    try {
      const made = await artifacts.extractAndCreate({
        userId: job.ownerUserId || 0,
        content: job.text,
        userText: job.latestUserText,
      });
      if (made.files && made.files.length) {
        job.finalFiles = made.files;
        job.text = made.content;
        emit(job, { deepchat_files: made.files, content: made.content });
      }
    } catch (e) {
      console.error('[jobs] 交付物生成失败', e.message);
    }
  }
  finish(job);
}

function retryUpstream(job, message, baseDelay) {
  if (job.finished) return;
  job.running = false;
  job.controller = null;
  job.status = 'interrupted';
  schedulePersist(job);
  notice(job, message + '，正在自动恢复…');
  if (job.clients.size === 0) return; // 没有客户端在线时保持断点，等重连再续
  if (job.retryTimer) clearTimeout(job.retryTimer);
  job.retryCount = (job.retryCount || 0) + 1;
  const delay = Math.min((baseDelay || 2000) * Math.pow(2, Math.min(job.retryCount, 4)), 60000);
  job.retryTimer = setTimeout(() => {
    job.retryTimer = null;
    if (!job.finished && job.clients.size > 0) run(job, true);
  }, delay);
  if (job.retryTimer.unref) job.retryTimer.unref();
}

function onRunError(job, e, duringStream) {
  if (job.stopRequested) return fail(job, '已停止生成', 'stopped');
  const timeout = e && e.name === 'AbortError';
  const message = timeout ? '上游响应超时' : '上游连接中断';
  console.error('[jobs] ' + job.providerId + ' ' + message, e && e.message);
  // 不设重试上限：只要用户没点停止，就退避重试直到任务交付。
  return retryUpstream(job, message, 2000);
}

function stop(job) {
  if (!job || job.finished) return false;
  job.stopRequested = true;
  if (job.controller) {
    try { job.controller.abort(new Error('stopped')); } catch (e) { /* 忽略 */ }
  }
  if (!job.running) fail(job, '已停止生成', 'stopped');
  return true;
}

function attach(job, req, res, from) {
  if (!job) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: { message: '任务不存在或已结束', code: 'job_not_found' } }));
  }
  const start = Math.max(0, Number(from) || 0);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
    'X-Chat-Job': job.id,
  });
  res.write(': connected\n\n');
  res.write(sse({
    job_id: job.id,
    status: job.status,
    seq: job.seq,
    // 重连时如果服务端落盘进度落后于浏览器，以服务端快照为准，避免续写时序号错位重复。
    text: job.text,
    reasoning: job.reasoning,
  }));
  for (const chunk of job.chunks) {
    if (chunk.seq >= start) safeWrite(res, 'data: ' + chunk.data + '\n\n');
  }
  if (job.finished) {
    // 重连到一个已经收尾的任务：把尾部（含 done）补完就关。
    setTimeout(() => { try { res.end(); } catch (e) {} }, 30);
    return;
  }
  job.clients.add(res);

  const heartbeat = setInterval(() => safeWrite(res, ': ping\n\n'), 15000);
  if (heartbeat.unref) heartbeat.unref();
  const cleanup = () => {
    clearInterval(heartbeat);
    job.clients.delete(res);
  };
  res.once('close', cleanup);
  res.once('finish', cleanup);

  if (job.status === 'interrupted' && !job.running) {
    const timer = setTimeout(() => {
      if (!job.finished && !job.running && job.clients.size > 0) run(job, true);
    }, 50);
    if (timer.unref) timer.unref();
  }
}

function create(opts) {
  ensureDir();
  const id = crypto.randomBytes(18).toString('hex');
  const now = Date.now();
  const job = {
    id,
    providerId: opts.providerId,
    model: opts.model,
    messages: opts.messages,
    latestUserText: opts.latestUserText || '',
    maxTokens: opts.maxTokens,
    ownerUserId: opts.ownerUserId || 0,
    guest: Boolean(opts.guest),
    ip: opts.ip || '',
    timeoutMs: opts.timeoutMs,
    status: 'pending',
    text: '',
    reasoning: '',
    seq: 0,
    chunks: [],
    chars: 0,
    createdAt: now,
    updatedAt: now,
    clients: new Set(),
    guest: Boolean(opts.guest),
    release: opts.release || null,
    dirty: false,
  };
  jobs.set(id, job);
  cleanup();
  run(job, false);
  return job;
}

function get(id) {
  return jobs.get(String(id || ''));
}

function handleStream(req, res, started, log) {
  const url = new URL(req.url, 'http://localhost');
  const job = get(url.searchParams.get('job'));
  if (!job) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: { message: '任务不存在或已结束', code: 'job_not_found' } }));
  }
  const from = Number(url.searchParams.get('from') || 1);
  attach(job, req, res, from);
  log(req.method, '/api/chat/stream', 200, Date.now() - started);
}

function stats() {
  let active = 0;
  for (const job of jobs.values()) {
    if (!job.finished) active += 1;
  }
  return { active, total: jobs.size };
}

function cleanup() {
  const now = Date.now();
  const finished = [];
  for (const job of jobs.values()) {
    if (!job.finished) continue; // 未交付的任务不清理，等用户停止或重连续写
    if (now - (job.doneAt || job.createdAt) > JOB_TTL_MS) {
      job.clients.clear();
      jobs.delete(job.id);
      try { fs.unlinkSync(path.join(JOB_DIR, job.id + '.json')); } catch (e) { /* 忽略 */ }
    } else {
      finished.push(job);
    }
  }
  finished.sort((a, b) => (a.doneAt || a.createdAt) - (b.doneAt || b.createdAt));
  while (jobs.size > MAX_JOBS && finished.length) {
    const job = finished.shift();
    jobs.delete(job.id);
    try { fs.unlinkSync(path.join(JOB_DIR, job.id + '.json')); } catch (e) { /* 忽略 */ }
  }
}

function load() {
  ensureDir();
  let names = [];
  try { names = fs.readdirSync(JOB_DIR).filter((n) => /^[a-f0-9]{20,80}\.json$/.test(n)); } catch (e) { return; }
  names.sort();
  for (const name of names) {
    let data;
    try { data = JSON.parse(fs.readFileSync(path.join(JOB_DIR, name), 'utf8')); } catch (e) { continue; }
    if (!data || !data.id || !Array.isArray(data.chunks)) continue;
    const loadedFinished = data.status === 'done' || data.status === 'error' || data.status === 'canceled';
    if (loadedFinished && Date.now() - Number(data.doneAt || data.createdAt || 0) > JOB_TTL_MS) {
      try { fs.unlinkSync(path.join(JOB_DIR, name)); } catch (e) { /* 忽略 */ }
      continue;
    }
    const job = {
      id: data.id,
      providerId: data.providerId,
      model: data.model,
      messages: data.messages || [],
      latestUserText: data.latestUserText || '',
      maxTokens: data.maxTokens,
      ownerUserId: data.ownerUserId || 0,
      guest: false,
      ip: data.ip || '',
      status: data.status === 'running' ? 'interrupted' : data.status,
      text: data.text || '',
      reasoning: data.reasoning || '',
      seq: Number(data.seq || 0),
      chunks: data.chunks || [],
      chars: (data.chunks || []).reduce((n, c) => n + String(c.data || '').length, 0),
      createdAt: Number(data.createdAt || Date.now()),
      updatedAt: Number(data.updatedAt || Date.now()),
      doneAt: Number(data.doneAt || 0),
      error: data.error || null,
      finalFiles: data.finalFiles || null,
      resumeAttempts: Number(data.resumeAttempts || 0),
      clients: new Set(),
      dirty: false,
      finished: data.status === 'done' || data.status === 'error' || data.status === 'canceled',
      released: true,
    };
    jobs.set(job.id, job);
  }
  cleanup();
  if (jobs.size) logger('[jobs] 已恢复 ' + jobs.size + ' 个任务记录');
}

function flushAll() {
  if (!bound) return;
  for (const job of jobs.values()) {
    if (job.guest || job.finished) continue;
    try {
      const file = path.join(JOB_DIR, job.id + '.json');
      fs.writeFileSync(file + '.tmp', JSON.stringify(publicState(job)));
      fs.renameSync(file + '.tmp', file);
    } catch (e) { /* 忽略 */ }
  }
}

module.exports = function init(opts) {
  PROVIDERS = opts.providers || {};
  artifacts = opts.artifacts;
  releaseFn = opts.onRelease || null;
  formatUpstreamError = opts.formatUpstreamError || null;
  logger = opts.log || console.log;
  bound = true;
  return { create, get, attach, handleStream, stop, load, cleanup, flushAll, stats };
};
