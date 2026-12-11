'use strict';
/**
 * SQLite 数据层（Node 22 内置 node:sqlite，无需第三方依赖）
 * 只存账号、验证码、会话；API Key 永远不落库。
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_DB_PATH = path.join(__dirname, 'data', 'deepchat.db');
const PERSIST_DB_PATH = '/data/deepchat.db';
// 生产环境优先使用 /data 持久库；本地开发没有 /data 时回退到项目 data 目录。
// 这样可避免宿主注入环境变量失败时误用一份空库。
const DB_PATH = path.resolve(
  process.env.DB_PATH || (fs.existsSync(PERSIST_DB_PATH) ? PERSIST_DB_PATH : DEFAULT_DB_PATH)
);

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
try { fs.chmodSync(DB_PATH, 0o600); } catch (e) { /* Windows 或不支持时忽略 */ }
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email         TEXT    NOT NULL UNIQUE,
    password_hash TEXT    NOT NULL,
    password_salt TEXT    NOT NULL,
    email_verified INTEGER NOT NULL DEFAULT 0,
    status        TEXT    NOT NULL DEFAULT 'active',
    created_at    INTEGER NOT NULL,
    last_login_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS email_codes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    email       TEXT    NOT NULL,
    purpose     TEXT    NOT NULL,
    code_hash   TEXT    NOT NULL,
    expires_at  INTEGER NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    consumed_at INTEGER,
    created_at  INTEGER NOT NULL,
    ip          TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_codes_lookup
    ON email_codes (email, purpose, created_at DESC);

  CREATE TABLE IF NOT EXISTS sessions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      INTEGER NOT NULL,
    token_hash   TEXT    NOT NULL UNIQUE,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    ip           TEXT,
    ua           TEXT,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_exp  ON sessions (expires_at);

  CREATE TABLE IF NOT EXISTS user_data (
    user_id    INTEGER PRIMARY KEY,
    payload    TEXT    NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS artifacts (
    id         TEXT    PRIMARY KEY,
    user_id    INTEGER NOT NULL,
    name       TEXT    NOT NULL,
    mime       TEXT    NOT NULL,
    size       INTEGER NOT NULL,
    path       TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_artifacts_user ON artifacts (user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_artifacts_exp  ON artifacts (expires_at);

  CREATE TABLE IF NOT EXISTS media_jobs (
    id                TEXT    PRIMARY KEY,
    user_id           INTEGER NOT NULL,
    type              TEXT    NOT NULL,
    provider          TEXT    NOT NULL,
    model             TEXT    NOT NULL,
    prompt            TEXT    NOT NULL,
    params            TEXT    NOT NULL DEFAULT '{}',
    status            TEXT    NOT NULL DEFAULT 'queued',
    progress          INTEGER NOT NULL DEFAULT 0,
    stage             TEXT    NOT NULL DEFAULT '',
    input_path        TEXT,
    output_path       TEXT,
    output_mime       TEXT,
    output_size       INTEGER NOT NULL DEFAULT 0,
    remote_project_id TEXT,
    remote_node_id    TEXT,
    remote_submit_id  TEXT,
    error             TEXT,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    expires_at        INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_media_user ON media_jobs (user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_media_status ON media_jobs (status);
  CREATE INDEX IF NOT EXISTS idx_media_exp ON media_jobs (expires_at);
`);

const stmts = {
  insertUser: db.prepare(
    `INSERT INTO users (email, password_hash, password_salt, email_verified, created_at)
     VALUES (?, ?, ?, 1, ?)`
  ),
  userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  touchLogin: db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?'),
  updatePassword: db.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?'),

  insertCode: db.prepare(
    `INSERT INTO email_codes (email, purpose, code_hash, expires_at, created_at, ip)
     VALUES (?, ?, ?, ?, ?, ?)`
  ),
  latestCode: db.prepare(
    `SELECT * FROM email_codes
     WHERE email = ? AND purpose = ? AND consumed_at IS NULL
     ORDER BY id DESC LIMIT 1`
  ),
  bumpAttempts: db.prepare('UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?'),
  consumeCode: db.prepare('UPDATE email_codes SET consumed_at = ? WHERE id = ?'),
  consumeAllCodes: db.prepare(
    'UPDATE email_codes SET consumed_at = ? WHERE email = ? AND purpose = ? AND consumed_at IS NULL'
  ),
  lastCodeAt: db.prepare(
    'SELECT created_at FROM email_codes WHERE email = ? AND purpose = ? ORDER BY id DESC LIMIT 1'
  ),
  countCodesSince: db.prepare(
    'SELECT COUNT(*) AS n FROM email_codes WHERE email = ? AND created_at > ?'
  ),
  countIpSince: db.prepare(
    'SELECT COUNT(*) AS n FROM email_codes WHERE ip = ? AND created_at > ?'
  ),
  deleteCode: db.prepare('DELETE FROM email_codes WHERE id = ?'),

  insertSession: db.prepare(
    `INSERT INTO sessions (user_id, token_hash, created_at, expires_at, last_seen_at, ip, ua)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ),
  sessionByHash: db.prepare(
    `SELECT s.id AS sid, s.expires_at, s.last_seen_at, u.id, u.email, u.status,
            u.created_at, u.last_login_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`
  ),
  touchSession: db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  deleteUserSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
  trimUserSessions: db.prepare(
    `DELETE FROM sessions WHERE id IN (
       SELECT id FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT -1 OFFSET ?
     )`
  ),
  purgeExpired: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
  purgeCodes: db.prepare('DELETE FROM email_codes WHERE expires_at < ?'),
};

function purgeExpired() {
  const now = Date.now();
  stmts.purgeExpired.run(now);
  stmts.purgeCodes.run(now - 24 * 3600 * 1000);
}

module.exports = { db, stmts, DB_PATH, purgeExpired };
