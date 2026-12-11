'use strict';
/**
 * 子智能体（Agent 模式）
 * ------------------------------------------------------------
 * 一次任务拆成「规划 → 若干子智能体并行/串行执行 → 主智能体汇总」，
 * 每个环节都通过 SSE 推送状态、耗时和 token 用量。
 *
 * 与聊天任务一样，运行不绑定 HTTP 连接：
 *  - 客户端断线/刷新，run 继续执行，事件存在内存里；
 *  - 重新连接时带 from 序号续传，不重复、不丢失；
 *  - 只有用户主动停止才会中断。
 */

const crypto = require('crypto');

const RUN_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_RUNS = 40;
const MAX_STEPS = 4;

let PROVIDERS = {};
const runs = new Map();

function sse(obj) {
  return 'data: ' + JSON.stringify(obj) + '\n\n';
}

function safeWrite(res, text) {
  try {
    if (!res.destroyed && !res.writableEnded) res.write(text);
  } catch (e) { /* 客户端已断开 */ }
}

function cleanup() {
  const now = Date.now();
  for (const [id, run] of runs) {
    if (run.status !== 'running' && now - run.createdAt > RUN_TTL_MS) runs.delete(id);
  }
  if (runs.size <= MAX_RUNS) return;
  const old = [...runs.values()].sort((a, b) => a.createdAt - b.createdAt);
  for (const r of old) {
    if (runs.size <= MAX_RUNS) break;
    if (r.status !== 'running') runs.delete(r.id);
  }
}

function emit(run, obj) {
  run.seq += 1;
  obj.seq = run.seq;
  run.events.push(obj);
  // 只保留最近 4000 条，防止超长任务吃内存
  if (run.events.length > 4000) run.events.splice(0, run.events.length - 4000);
  for (const res of run.subscribers) safeWrite(res, sse(obj));
}

function addUsage(run, usage) {
  if (!usage) return;
  run.usage.prompt += Number(usage.prompt_tokens || 0);
  run.usage.completion += Number(usage.completion_tokens || 0);
  run.usage.total += Number(usage.total_tokens || (Number(usage.prompt_tokens || 0) + Number(usage.completion_tokens || 0)));
}

function estimateTokens(text) {
  // 上游没回 usage 时的兜底估算：中文约 1 字 1 token，英文约 4 字符 1 token
  const s = String(text || '');
  const cjk = (s.match(/[\u4e00-\u9fa5]/g) || []).length;
  return Math.ceil(cjk + (s.length - cjk) / 4);
}

async function callModel(provider, model, messages, opts) {
  opts = opts || {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('upstream_timeout')), opts.timeoutMs || 180000);
  try {
    const res = await fetch(provider.baseURL + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + provider.apiKey,
      },
      body: JSON.stringify({
        model,
        messages,
        stream: Boolean(opts.stream),
        ...(opts.stream && /deepseek/i.test(provider.baseURL) ? { stream_options: { include_usage: true } } : {}),
        max_tokens: opts.maxTokens || 4096,
        temperature: opts.temperature == null ? 0.3 : opts.temperature,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 300); } catch (e) {}
      const err = new Error(`HTTP ${res.status}${detail ? ' · ' + detail : ''}`);
      err.status = res.status;
      throw err;
    }
    if (!opts.stream) {
      const data = await res.json();
      const choice = (data.choices && data.choices[0]) || {};
      return {
        content: (choice.message && choice.message.content) || '',
        reasoning: (choice.message && choice.message.reasoning_content) || '',
        usage: data.usage || null,
      };
    }
    if (!res.body) throw new Error('上游未返回流式响应，重试一次');
    return { stream: res.body };
  } finally {
    clearTimeout(timer);
  }
}

function parsePlan(text) {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(raw.slice(start, end + 1));
    if (!obj || !Array.isArray(obj.steps) || !obj.steps.length) return null;
    return obj.steps
      .map((s, i) => ({
        title: String((s && (s.title || s.name)) || `子任务 ${i + 1}`).slice(0, 60),
        role: String((s && (s.role || s.system)) || '').slice(0, 400),
        task: String((s && (s.task || s.prompt || s.title)) || '').slice(0, 2000),
      }))
      .slice(0, MAX_STEPS);
  } catch (e) {
    return null;
  }
}

async function execute(run) {
  const provider = PROVIDERS[run.providerId];
  const t0 = Date.now();
  const userText = run.userText;
  try {
    if (!provider || !provider.apiKey) throw new Error('后端未配置该服务商的密钥');

    /* ---------- 1. 规划 ---------- */
    const planMessages = [
      {
        role: 'system',
        content:
          '你是任务规划器。把用户的编程/写作任务拆成 2-4 个可以独立完成的子任务，交给子智能体。' +
          '只输出 JSON，不要解释，不要用 Markdown 代码块：{"steps":[{"title":"不超过20字","role":"这个子智能体负责什么",' +
          '"task":"具体要做的事，包含必要的上下文"}]}。' +
          '拆分要围绕可交付物：例如「梳理数据结构与接口」「实现核心逻辑」「补边界情况与错误处理」「自查并给出可运行代码」。' +
          '不要拆出「分析需求」这类空步骤。',
      },
      { role: 'user', content: userText },
    ];
    const planRes = await callModel(provider, run.model, planMessages, { maxTokens: 1400, temperature: 0.2 });
    addUsage(run, planRes.usage || { total_tokens: estimateTokens(planRes.content) });

    let steps = parsePlan(planRes.content);
    if (!steps) {
      steps = [
        { title: '梳理方案', role: '负责拆解问题、确定实现思路与关键接口', task: userText },
        { title: '实现与自查', role: '负责给出完整实现，并检查边界情况', task: userText },
      ];
    }
    run.steps = steps.map((s, i) => ({ i, title: s.title, role: s.role, status: 'pending', ms: 0, tokens: 0 }));
    emit(run, { type: 'plan', steps: run.steps.map((s) => ({ i: s.i, title: s.title, role: s.role })) });
    emit(run, { type: 'phase', phase: 'plan', ms: Date.now() - t0, usage: run.usage });

    /* ---------- 2. 子智能体依次执行 ---------- */
    const results = [];
    for (let i = 0; i < steps.length; i++) {
      if (run.aborted) throw Object.assign(new Error('已停止'), { aborted: true });
      const step = steps[i];
      const info = run.steps[i];
      info.status = 'running';
      emit(run, { type: 'step', i, status: 'running', at: Date.now() - t0 });

      const context = results.length
        ? '已有子任务的产出（供参考，不要重复）：\n' + results.map((r, k) => `【${steps[k].title}】\n${r.text.slice(0, 3000)}`).join('\n\n')
        : '这是第一个子任务。';
      const stepMessages = [
        { role: 'system', content: step.role ? `${step.role}。只输出这一步的产出，不要写客套话，不要重复其他步骤的内容。` : '只输出这一步的产出，不要写客套话。' },
        { role: 'user', content: `${context}\n\n总任务：${userText}\n\n你这一步要做：${step.task}` },
      ];
      const stepStart = Date.now();
      let out;
      try {
        out = await callModel(provider, run.model, stepMessages, { maxTokens: 1800, temperature: 0.25 });
        addUsage(run, out.usage || { total_tokens: estimateTokens(out.content) });
        info.status = 'done';
        info.ms = Date.now() - stepStart;
        info.tokens = (out.usage && out.usage.total_tokens) || estimateTokens(out.content);
        info.preview = String(out.content || '').slice(0, 160);
        results.push({ text: out.content || '' });
        emit(run, { type: 'step', i, status: 'done', ms: info.ms, tokens: info.tokens, preview: info.preview });
      } catch (e) {
        info.status = 'error';
        info.ms = Date.now() - stepStart;
        info.error = e.message;
        results.push({ text: `（子任务失败：${e.message}）` });
        emit(run, { type: 'step', i, status: 'error', ms: info.ms, error: e.message });
      }
    }
    if (run.aborted) throw Object.assign(new Error('已停止'), { aborted: true });

    /* ---------- 3. 主智能体汇总（流式） ---------- */
    emit(run, { type: 'phase', phase: 'merge', at: Date.now() - t0 });
    const mergeMessages = [
      {
        role: 'system',
        content:
          '你是主智能体。把子智能体的产出整合成给用户的最终答复：直接给结果，不要复述过程。' +
          '代码必须完整可运行、带必要注释；有文件交付时用 ```file:名称.扩展名``` 代码块。' +
          '子智能体之间如果有冲突，以更完整、更可运行的那份为准。',
      },
      {
        role: 'user',
        content:
          `用户任务：${userText}\n\n子智能体产出：\n` +
          results.map((r, k) => `【${steps[k].title}】\n${r.text}`).join('\n\n') +
          '\n\n请整合成最终答复。',
      },
    ];
    const finalRes = await callModel(provider, run.model, mergeMessages, { stream: true, maxTokens: 4096 });
    const reader = finalRes.stream.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (run.aborted) throw Object.assign(new Error('已停止'), { aborted: true });
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line || line.charAt(0) === ':' || line.indexOf('data:') !== 0) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let json;
        try { json = JSON.parse(payload); } catch (e) { continue; }
        if (json.usage) addUsage(run, json.usage);
        const delta = json.choices && json.choices[0] && json.choices[0].delta;
        if (!delta) continue;
        if (delta.reasoning_content) emit(run, { type: 'reasoning', text: delta.reasoning_content });
        if (typeof delta.content === 'string' && delta.content) {
          run.text += delta.content;
          emit(run, { type: 'delta', text: delta.content });
        }
      }
    }

    run.status = 'done';
    emit(run, { type: 'usage', usage: run.usage, steps: run.steps, ms: Date.now() - t0 });
    emit(run, { type: 'done', ms: Date.now() - t0 });
  } catch (e) {
    run.status = run.aborted ? 'stopped' : 'error';
    run.error = e.message || '运行失败';
    emit(run, { type: 'error', message: run.error, aborted: Boolean(run.aborted) });
    emit(run, { type: 'done', ms: Date.now() - t0, aborted: Boolean(run.aborted) });
  } finally {
    for (const res of run.subscribers) {
      try { res.end(); } catch (e) {}
    }
    run.subscribers.clear();
  }
}

function create(opts) {
  cleanup();
  const run = {
    id: crypto.randomBytes(9).toString('hex'),
    createdAt: Date.now(),
    providerId: opts.providerId,
    model: opts.model,
    userText: opts.userText,
    ownerUserId: opts.ownerUserId || 0,
    guest: Boolean(opts.guest),
    ip: opts.ip || '',
    status: 'running',
    seq: 0,
    events: [],
    subscribers: new Set(),
    steps: [],
    usage: { prompt: 0, completion: 0, total: 0 },
    text: '',
    aborted: false,
    error: null,
  };
  runs.set(run.id, run);
  run.promise = execute(run);
  return run;
}

function get(id) {
  return runs.get(String(id || ''));
}

function stop(id) {
  const run = runs.get(String(id || ''));
  if (!run) return false;
  if (run.status !== 'running') return true;
  run.aborted = true;
  emit(run, { type: 'notice', message: '正在停止…' });
  return true;
}

function attach(run, req, res, from) {
  if (!run) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: '任务不存在或已过期' }));
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
    'X-Agent-Run': run.id,
  });
  res.write(': connected\n\n');
  safeWrite(res, sse({ type: 'hello', id: run.id, status: run.status, from: Number(from) || 0 }));

  const startFrom = Math.max(0, Number(from) || 0);
  for (const ev of run.events) {
    if (ev.seq > startFrom) safeWrite(res, sse(ev));
  }
  if (run.status !== 'running') {
    try { res.end(); } catch (e) {}
    return;
  }
  run.subscribers.add(res);
  const hb = setInterval(() => safeWrite(res, ': ping\n\n'), 15000);
  const drop = () => {
    clearInterval(hb);
    run.subscribers.delete(res);
  };
  req.on('close', drop);
  res.on('close', drop);
}

module.exports = function init(opts) {
  PROVIDERS = (opts && opts.providers) || {};
  return { create, get, attach, stop, stats: () => ({ runs: runs.size, running: [...runs.values()].filter((r) => r.status === 'running').length }) };
};
