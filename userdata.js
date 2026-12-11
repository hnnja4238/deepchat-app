'use strict';
/**
 * 每个账号的对话数据：按 user_id 单独一行，落库前 AES-256-GCM 加密。
 * - 读取/写入都必须带当前登录用户，SQL 永远带 user_id 条件
 * - 数据库文件 600，备份文件 600；密钥只来自服务端 APP_SECRET，不落库
 */

const crypto = require('crypto');
const { db } = require('./db');

const APP_SECRET = String(process.env.APP_SECRET || '').trim();
const KEY = crypto.createHash('sha256')
  .update('deepchat:user-data:v1:' + (APP_SECRET || 'dev-only-do-not-use'))
  .digest();

if (!APP_SECRET) {
  console.warn('[userdata] 未设置 APP_SECRET，账号数据加密密钥不稳定，重启后旧数据将无法解密');
}

function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), body.toString('base64url')].join('.');
}

function decrypt(payload) {
  const parts = String(payload || '').split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('bad payload');
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const body = Buffer.from(parts[3], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(body), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

const stmts = {
  get: db.prepare('SELECT payload, updated_at FROM user_data WHERE user_id = ?'),
  upsert: db.prepare(
    `INSERT INTO user_data (user_id, payload, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
  ),
};

function get(userId) {
  const row = stmts.get.get(Number(userId));
  if (!row) return { sessions: [], currentId: null, updatedAt: 0 };
  try {
    const data = decrypt(row.payload);
    return {
      sessions: Array.isArray(data.sessions) ? data.sessions : [],
      currentId: data.currentId || null,
      updatedAt: Number(row.updated_at) || 0,
    };
  } catch (e) {
    console.error('[userdata] 解密失败 user_id=' + userId + ': ' + (e.message || e));
    return { sessions: [], currentId: null, updatedAt: Number(row.updated_at) || 0 };
  }
}

function save(userId, data) {
  const updatedAt = Date.now();
  const payload = encrypt({
    sessions: Array.isArray(data.sessions) ? data.sessions : [],
    currentId: data.currentId || null,
  });
  stmts.upsert.run(Number(userId), payload, updatedAt);
  return updatedAt;
}

module.exports = { get, save };
