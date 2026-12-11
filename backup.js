'use strict';
/**
 * 数据库自动备份：启动时一次，之后每 6 小时一次，保留最近 14 份。
 * 备份文件与数据库同权限（600），目录 700，只在本机。
 */

const fs = require('fs');
const path = require('path');
const { db, DB_PATH } = require('./db');

const DIR = path.join(path.dirname(DB_PATH), 'backups');
const KEEP = 14;

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function backupOnce() {
  try {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(DIR, 0o700); } catch (e) { /* 忽略 */ }
    const dest = path.join(DIR, `deepchat-${stamp()}.db`);
    // VACUUM INTO 生成一致性快照（包含 WAL 中已提交的数据）；失败时退回复制主库
    let made = false;
    try {
      db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}';`);
      made = true;
    } catch (e) {
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (e2) { /* 忽略 */ }
      fs.copyFileSync(DB_PATH, dest);
      made = true;
    }
    if (!made) throw new Error('backup snapshot failed');
    try { fs.chmodSync(dest, 0o600); } catch (e) { /* 忽略 */ }
    const files = fs.readdirSync(DIR)
      .filter((f) => /^deepchat-\d{8}-\d{6}\.db$/.test(f))
      .sort()
      .reverse();
    for (const old of files.slice(KEEP)) {
      try { fs.unlinkSync(path.join(DIR, old)); } catch (e) { /* 忽略 */ }
    }
    console.log(`[backup] 已备份 ${path.basename(dest)}（保留 ${Math.min(files.length, KEEP)} 份）`);
    return dest;
  } catch (e) {
    console.error('[backup] 备份失败: ' + (e.message || e));
    return null;
  }
}

function start() {
  backupOnce();
  const timer = setInterval(backupOnce, 6 * 3600 * 1000);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = { backupOnce, start, DIR };
