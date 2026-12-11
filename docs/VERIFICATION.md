# 验证码、邮件与短信

注册、验证码登录、重置密码共用一套验证码。这里说明它怎么工作、怎么配好邮件，以及**如果你要接短信**需要改哪里。

## 1. 验证码是怎么走的

```
前端「获取验证码」 → POST /api/auth/login-code（或 register / reset-password）
                          ↓
                    auth.js requestCode()
                          ↓ 生成 6 位数字
              HMAC-SHA256(email|purpose|code, APP_SECRET) 入库
                          ↓
                mailer.sendVerificationCode({to, code, purpose})
                          ↓
             smtp / kakan / console 三种发信方式之一
                          ↓
          用户填验证码 → POST /api/auth/... 校验哈希、一次性消费
```

固定规则（`mailer.js` / `auth.js`）：

- **6 位数字**，`randomInt` 生成
- **10 分钟有效**（`CODE_TTL_MINUTES`）
- **一次性**：校验成功后同一用途的旧码全部作废
- 同一邮箱同一用途有**重发冷却**，每小时还有次数上限
- 库里只有哈希，拖库也反推不出验证码

## 2. 邮件三种模式

在 `.env` 里用 `MAIL_MODE` 切换。

### 2.1 SMTP（生产推荐）

```ini
MAIL_MODE=smtp
SMTP_HOST=smtp.qq.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=you@qq.com
SMTP_PASS=你的授权码          # 不是 QQ 登录密码
MAIL_FROM="DeepChat <you@qq.com>"
```

- QQ 邮箱：设置 → 账户 → 开启 SMTP → 生成**授权码**，填到 `SMTP_PASS`
- 163 邮箱同理，也是授权码
- 465 端口用 `SMTP_SECURE=true`；587 用 `false`（STARTTLS）
- `MAIL_FROM` 的邮箱要和 `SMTP_USER` 一致，否则 QQ/163 会拒发

项目内置了 **QQ 邮箱 RCPT 预检**（`email-check.js`）：发信前先探测地址是否存在，避免“页面提示发送成功、用户永远收不到”。

### 2.2 KanKan 中继（没有 SMTP 授权码时）

```ini
MAIL_MODE=kakan
KAKAN_ADDRESS=your-name-xxxx@kankan.email
KAKAN_KEY=kk_xxxxxxxx
MAIL_FROM="DeepChat <your-name-xxxx@kankan.email>"
```

免费额度有限（约 30 天试用 + 每天 50 封），适合内测，不适合长期生产。

### 2.3 控制台（本地调试）

```ini
MAIL_MODE=console
DEV_SHOW_CODE=1
```

验证码只打印在服务端日志，`DEV_SHOW_CODE=1` 时会同时回传前端自动填入。**生产环境务必关掉 `DEV_SHOW_CODE`。**

### 2.4 关闭

```ini
MAIL_MODE=off
```

不能注册、不能验证码登录，只能用密码登录已有账号。

## 3. 送达率

- 自建域名发信请配好 **SPF / DKIM / DMARC**，否则容易进垃圾箱
- 新域名先少量发信养信誉；一次群发大量验证码会被限流
- 邮件里不要放短链接和营销词，验证码邮件保持纯文本 + 简单 HTML
- 用户收不到时，先查服务端日志的 `[mail]` 行，再看垃圾箱

## 4. 短信：现状与改法

**这个项目本身不发短信。** 验证码走邮件，账号标识是邮箱。原因很实际：

- 国内短信需要企业实名、签名报备、模板报备，个人开发者走不通
- 成本按条计费，验证码是最容易被刷的接口
- 现有 `users` 表、登录表单、加密键值都基于邮箱

如果你确实要短信，有三条路，按改造成本从低到高：

### 方案 A：短信只做“转发”（不改账号体系，最省事）

保留邮箱账号，把验证码同时推一条短信。在 `mailer.js` 里加一个通道，`sendVerificationCode` 内并行调用：

```js
// mailer.js 末尾，sendVerificationCode 里 smtp 分支之后
async function sendSmsCode(phone, code) {
  // 以阿里云短信为例（需 npm i @alicloud/dysmsapi20170525）
  const Dysmsapi = require('@alicloud/dysmsapi20170525');
  const client = new Dysmsapi.default({
    accessKeyId: process.env.SMS_AK_ID,
    accessKeySecret: process.env.SMS_AK_SECRET,
    endpoint: 'dysmsapi.aliyuncs.com'
  });
  await client.sendSms({
    phoneNumbers: phone,
    signName: process.env.SMS_SIGN,          // 已报备的签名
    templateCode: process.env.SMS_TEMPLATE,  // 已报备的模板，如 SMS_123456
    templateParam: JSON.stringify({ code })
  });
}
```

然后在 `requestCode()`（`auth.js`）里，用户有手机号时额外调一次。适合“邮箱为主、短信为辅”。

### 方案 B：邮箱 + 手机号双字段（推荐给正式产品）

1. `db.js` 的 `users` 表加 `phone TEXT UNIQUE`、`phone_verified INTEGER`
2. `auth.js` 的 `requestCode` 增加 `channel: 'email' | 'sms'` 参数，短信通道校验手机号格式并按手机号限流
3. 前端 `public/index.html` 的注册/登录表单加一个「邮箱 / 手机号」切换，提交时带上 `channel`
4. 短信验证码同样走 HMAC 入库，`purpose` 复用 `register/login/reset`

改造量大约 200 行，主要在 `auth.js` 和前端表单。

### 方案 C：完全改成手机号注册

把 `users.email` 换成 `phone`，`email-check.js` 的 RCPT 预检删掉，`MAIL_FROM` 相关配置可以全部移除。适合纯国内产品，但会丢掉“邮箱找回”这条路。

### 短信通道的通用注意事项

- **限流要比邮件更严**：按手机号 + IP 双维度，单号每天 ≤ 5 条，单 IP 每小时 ≤ 10 条
- **验证码不要回显**，日志里对手机号做掩码（项目里的 `maskEmail` 可以照着写一个 `maskPhone`）
- 短信模板里不要带链接，否则容易被运营商拦截
- 先用邮件跑通，再上短信；短信是成本项，不是必需品

## 5. 相关环境变量速查

```ini
MAIL_MODE=smtp|kakan|console|off
SMTP_HOST= SMTP_PORT= SMTP_SECURE= SMTP_USER= SMTP_PASS=
MAIL_FROM="DeepChat <no-reply@example.com>"
KAKAN_ADDRESS= KAKAN_KEY=
DEV_SHOW_CODE=0
APP_SECRET=            # 验证码哈希与对话加密都依赖它
```

改完 `.env` 要重启进程才生效（`docker compose restart` 或 `systemctl restart deepchat`）。
