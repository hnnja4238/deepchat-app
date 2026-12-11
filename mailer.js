'use strict';
/**
 * 邮件发送：SMTP（nodemailer）或无账号中继（KanKan），未配置时退回控制台模式（仅开发用）。
 * 日志里永远不会出现 SMTP 密码。
 */

const APP_NAME = String(process.env.APP_NAME || 'DeepChat').trim() || 'DeepChat';
const SMTP_HOST = String(process.env.SMTP_HOST || '').trim();
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);
const SMTP_SECURE = String(process.env.SMTP_SECURE || '').trim()
  ? String(process.env.SMTP_SECURE).toLowerCase() === 'true'
  : SMTP_PORT === 465;
const SMTP_USER = String(process.env.SMTP_USER || '').trim();
const SMTP_PASS = String(process.env.SMTP_PASS || '').trim();
const MAIL_FROM = String(process.env.MAIL_FROM || '').trim()
  || (SMTP_USER ? `${APP_NAME} <${SMTP_USER}>` : '')
  || (process.env.KAKAN_ADDRESS ? `${APP_NAME} <${String(process.env.KAKAN_ADDRESS).trim()}>` : '');
const MAIL_MODE = String(process.env.MAIL_MODE || '').trim().toLowerCase()
  || (SMTP_HOST ? 'smtp' : 'console');
const DEV_SHOW_CODE = String(process.env.DEV_SHOW_CODE || '').trim() === '1';

// 无账号邮件中继（KanKan.Email，底层经 Brevo 投递），用于没有 SMTP 授权码的场景
const KAKAN_API = String(process.env.KAKAN_API || 'https://kankan.email/api/v1/send').trim();
const KAKAN_ADDRESS = String(process.env.KAKAN_ADDRESS || '').trim();
const KAKAN_KEY = String(process.env.KAKAN_KEY || '').trim();

const CODE_TTL_MINUTES = 10;

let transporter = null;

function smtpConfigured() {
  return Boolean(SMTP_HOST && MAIL_FROM);
}

function kakanConfigured() {
  return Boolean(KAKAN_ADDRESS && KAKAN_KEY);
}

function mailerReady() {
  if (MAIL_MODE === 'smtp') return smtpConfigured();
  if (MAIL_MODE === 'kakan') return kakanConfigured();
  return MAIL_MODE === 'console';
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getTransport() {
  if (transporter) return transporter;
  let nodemailer;
  try {
    nodemailer = require('nodemailer');
  } catch (e) {
    const err = new Error('缺少邮件依赖，请先在项目目录执行 npm install');
    err.code = 'mailer_dependency_missing';
    throw err;
  }
  transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
    tls: { minVersion: 'TLSv1.2' },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  });
  return transporter;
}

function template(code, purpose) {
  const action = purpose === 'register' ? '注册账号' : purpose === 'reset' ? '重置密码' : '登录';
  const safeCode = escapeHtml(code);
  const safeApp = escapeHtml(APP_NAME);
  return {
    subject: `【${APP_NAME}】${action}验证码`,
    text: [
      `${APP_NAME} ${action}验证码：${code}`,
      '',
      `验证码 ${CODE_TTL_MINUTES} 分钟内有效，请勿转发给他人。`,
      `如果不是你本人操作，忽略本邮件即可，你的账号不会被改变。`,
    ].join('\n'),
    html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Type" content="text/html; charset=utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${safeApp} ${action}验证码</title></head><body style="margin:0;padding:32px 16px;background:#f5f6fa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;">
  <div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e8eaf2;border-radius:16px;overflow:hidden;">
    <div style="padding:22px 26px;background:#4d6bfe;color:#fff;">
      <div style="font-size:16px;font-weight:700;letter-spacing:.3px;">${safeApp}</div>
      <div style="margin-top:4px;font-size:12px;opacity:.85;">AI 对话助手</div>
    </div>
    <div style="padding:26px;">
      <p style="margin:0 0 16px;font-size:14px;color:#3b4258;">你正在${action}，验证码是：</p>
      <div style="margin:0 0 16px;padding:14px 0;text-align:center;font-size:30px;font-weight:700;letter-spacing:8px;color:#4d6bfe;background:#f3f5ff;border-radius:12px;">${safeCode}</div>
      <p style="margin:0 0 8px;font-size:12.5px;color:#6b7280;line-height:1.7;">验证码 ${CODE_TTL_MINUTES} 分钟内有效，请勿转发给他人。</p>
      <p style="margin:0;font-size:12.5px;color:#6b7280;line-height:1.7;">如果不是你本人操作，忽略本邮件即可，你的账号不会被改变。</p>
    </div>
    <div style="padding:14px 26px;border-top:1px solid #eef0f6;font-size:11px;color:#9aa1b2;">
      此邮件由系统自动发送，请勿直接回复。
    </div>
  </div>
</body></html>`,
  };
}

/**
 * 发送验证码。返回 { delivered, devCode? }
 * - SMTP 模式：真实投递
 * - console 模式：只打印到服务端日志；DEV_SHOW_CODE=1 时把验证码回传前端，便于本地联调
 */
async function sendVerificationCode({ to, code, purpose }) {
  if (MAIL_MODE === 'off') {
    const err = new Error('邮件服务未启用');
    err.code = 'mail_disabled';
    throw err;
  }

  if (MAIL_MODE === 'console') {
    console.log(`[mail] 控制台模式 -> ${to}（${purpose}）验证码: ${code}`);
    return { delivered: false, devCode: DEV_SHOW_CODE ? code : undefined };
  }

  const t = template(code, purpose);

  if (MAIL_MODE === 'kakan') {
    if (!kakanConfigured()) {
      const err = new Error('邮件中继未配置完整（需要 KAKAN_ADDRESS / KAKAN_KEY）');
      err.code = 'kakan_not_configured';
      throw err;
    }
    let res;
    try {
      res = await fetch(KAKAN_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: KAKAN_ADDRESS,
          key: KAKAN_KEY,
          to,
          subject: t.subject,
          text: t.text,
          html: t.html,
        }),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      const err = new Error('邮件中继请求失败');
      err.code = 'kakan_network';
      throw err;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.delivered !== true) {
      const err = new Error('邮件中继拒绝投递');
      err.code = res.status === 429 ? 'kakan_rate_limited' : 'kakan_rejected';
      throw err;
    }
    return { delivered: true };
  }

  if (!smtpConfigured()) {
    const err = new Error('SMTP 未配置完整（需要 SMTP_HOST / MAIL_FROM）');
    err.code = 'smtp_not_configured';
    throw err;
  }
  await getTransport().sendMail({
    from: MAIL_FROM,
    to,
    subject: t.subject,
    text: t.text,
    html: t.html,
    headers: { 'X-Entity-Ref-ID': `${Date.now()}` },
  });
  return { delivered: true };
}

module.exports = {
  APP_NAME,
  MAIL_MODE,
  MAIL_FROM,
  DEV_SHOW_CODE,
  CODE_TTL_MINUTES,
  smtpConfigured,
  kakanConfigured,
  mailerReady,
  sendVerificationCode,
};
