'use strict';
/**
 * 收件地址预检（只对 QQ / Foxmail 做 SMTP RCPT 探测）。
 *
 * 背景：QQ 邮箱对不存在的地址会返回 550 Mailbox not found；
 * 而部分邮件中继只返回“已接收”，会造成页面显示发送成功、用户却永远收不到。
 * 这里在真正发信前做一次轻量 RCPT 探测，只读取 SMTP 应答，不发送邮件正文。
 *
 * 注意：探测失败 / 超时 / 对方拒答一律视为 unknown，不阻断正常发信。
 */

const dns = require('dns').promises;
const net = require('net');

const QQ_DOMAINS = new Set(['qq.com', 'foxmail.com', 'vip.qq.com']);
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 500;
const cache = new Map();

function isQqRecipient(email) {
  const domain = String(email || '').split('@')[1] || '';
  return QQ_DOMAINS.has(domain.toLowerCase());
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, { at: Date.now(), value });
}

function smtpRcpt(host, email) {
  return new Promise((resolve) => {
    let socket;
    let buffer = '';
    let step = 0;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch (e) { /* ignore */ }
      resolve(result);
    };

    try {
      socket = net.createConnection({ host, port: 25 });
    } catch (e) {
      resolve({ status: 'unknown', reason: 'connect_error' });
      return;
    }

    socket.setTimeout(7000);
    socket.on('timeout', () => finish({ status: 'unknown', reason: 'timeout' }));
    socket.on('error', () => finish({ status: 'unknown', reason: 'network_error' }));
    socket.on('close', () => finish({ status: 'unknown', reason: 'closed' }));

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        // SMTP 多行应答：250-xxx 是中间行，250 xxx 才是最后一行
        if (/^\d{3}-/.test(line)) continue;
        const code = parseInt(line.slice(0, 3), 10);
        const text = line.slice(4);

        if (step === 0) {
          if (code !== 220) return finish({ status: 'unknown', reason: `greeting_${code}` });
          socket.write('EHLO deepchat.local\r\n');
          step = 1;
          continue;
        }
        if (step === 1) {
          if (code !== 250) return finish({ status: 'unknown', reason: `ehlo_${code}` });
          socket.write('MAIL FROM:<noreply@deepchat.local>\r\n');
          step = 2;
          continue;
        }
        if (step === 2) {
          if (code !== 250) return finish({ status: 'unknown', reason: `mail_from_${code}` });
          socket.write(`RCPT TO:<${email}>\r\n`);
          step = 3;
          continue;
        }
        if (step === 3) {
          if (code === 250 || code === 251) {
            return finish({ status: 'valid' });
          }
          if (code === 550 && /mailbox not found|user not found|no such user|不存在/i.test(text)) {
            return finish({ status: 'invalid', reason: 'mailbox_not_found' });
          }
          return finish({ status: 'unknown', reason: `rcpt_${code}` });
        }
      }
    });
  });
}

/**
 * @returns {Promise<{status:'valid'|'invalid'|'unknown', reason?:string, checked?:boolean}>}
 */
async function validateRecipient(email) {
  const address = String(email || '').trim().toLowerCase();
  const domain = address.split('@')[1] || '';

  if (!isQqRecipient(address)) {
    // 非 QQ 系：只做域名级“有没有邮件路由”的检查，避免把 test.com 这类
    // 根本没有 MX/A 记录的地址当成已发送。
    try {
      const mx = await dns.resolveMx(domain);
      const usable = (mx || []).some((r) => r && r.exchange && r.exchange !== '.');
      if (usable) return { status: 'unknown', checked: true };
    } catch (e) {
      if (!['ENODATA', 'ENOTFOUND'].includes(e.code)) {
        return { status: 'unknown', checked: true, reason: 'dns_error' };
      }
    }
    try {
      const a = await dns.resolve4(domain);
      if (a && a.length) return { status: 'unknown', checked: true };
    } catch (e) { /* ignore */ }
    try {
      const aaaa = await dns.resolve6(domain);
      if (aaaa && aaaa.length) return { status: 'unknown', checked: true };
    } catch (e) { /* ignore */ }
    return { status: 'invalid', reason: 'no_mx', checked: true };
  }

  const cached = cacheGet(address);
  if (cached) return { ...cached, checked: true, cached: true };

  let result;
  try {
    const records = await dns.resolveMx(domain);
    const mx = (records || [])
      .filter((r) => r && r.exchange && r.exchange !== '.')
      .sort((a, b) => (a.priority || 0) - (b.priority || 0))[0];
    if (!mx) {
      result = { status: 'invalid', reason: 'no_mx' };
    } else {
      result = await smtpRcpt(mx.exchange, address);
    }
  } catch (e) {
    result = { status: 'unknown', reason: 'dns_error' };
  }

  // 只有明确结论才缓存，网络抖动不缓存
  if (result.status === 'valid' || result.status === 'invalid') cacheSet(address, result);
  return { ...result, checked: true };
}

module.exports = { validateRecipient, isQqRecipient };
