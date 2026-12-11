# 安全说明

这个项目的核心假设是：**密钥永远只在服务端**，浏览器拿到的只有会话 token。下面是具体做法和上线前要检查的清单。

## 密钥边界

| 位置 | 有没有 API Key |
| --- | --- |
| 前端 HTML / JS | 没有。所有对话请求都发到后端 `/api/chat*` |
| 接口响应 / 日志 | 没有。`/api/health` 只返回 `configured: true/false` |
| 数据库 | 没有。SQLite 里只有账号、验证码哈希、会话哈希、加密后的对话 |
| 服务端环境变量 / `.env` | 有。这是唯一的存放位置 |
| 浏览器 `localStorage` | 仅在「自带 API Key（BYOK）」模式下有你手动填入的 Key，不会上传 |

BYOK 模式的 Key 存在 `localStorage`，同域脚本可读。不要在公共电脑上使用；清空浏览器数据即清除。

## 账号与验证码

- 密码用 `scrypt` + 每用户随机盐，只存哈希。
- 验证码：6 位数字，10 分钟有效，一次性消费；入库前用 `HMAC-SHA256(email|purpose|code, APP_SECRET)` 摘要，库被拖走也无法反推验证码。
- 会话：只存 token 的 `SHA-256`，原始 token 只在浏览器；默认 30 天过期。
- 验证码请求有频率限制，并按邮箱/用途区分；注册、登录、重置三条路径分开校验。
- 同一邮箱连续发信会被节流，避免被当成短信轰炸机。

## 数据

- 每个账号的对话是 `userdata` 表里的一行，落库前 `AES-256-GCM` 加密，密钥由 `APP_SECRET` 派生。
- **换 `APP_SECRET` 会导致历史对话无法解密**，升级前请先备份并确认知晓后果。
- 所有查询强制带 `user_id`，越权读取在 SQL 层就被挡住。
- 数据库文件权限 `600`，备份目录 `700`，备份保留 14 份。

## 网络与访问控制

- 默认只允许同源请求，跨域必须显式配置 `ALLOWED_ORIGINS`；带 `Origin` 的预检失败会直接 403。
- `firewall.js` 按真实客户端 IP 统计请求频率、错误率、异常路径，超阈值临时封禁；IP 取 `X-Forwarded-For` 最右侧公网地址，防止客户端伪造绕过。
- 统一安全响应头：`X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options` 等；不返回 `Server` 版本信息。
- 上传/生成的文件用随机 id 存放，下载必须带同一账号的登录态。

## 上线清单

- [ ] `APP_SECRET` 设置为 `openssl rand -hex 32` 的随机值，并且写进部署环境（不要每次重启重新生成）
- [ ] `AUTH_ENABLED=true`（公开站点不要关）
- [ ] 只通过 HTTPS 暴露；反代透传 `X-Forwarded-For`，SSE 关闭缓冲
- [ ] `.env`、`data/`、`*.db`、日志不要提交到仓库（仓库自带 `.gitignore`）
- [ ] 定期把 `data/deepchat.db` 备份到另一台机器（自带 6 小时本地备份不能防磁盘损坏）
- [ ] 关注 `/api/health` 与开发者面板的封禁记录
- [ ] 图片/视频模块如果不是必须，保持 `MEDIA_ENABLED=false`

## 已知限制

- SQLite + 内存任务队列只支持**单实例**；多副本部署需要改造数据层与任务队列。
- 游客对话不落盘，但仍在浏览器 `localStorage` 里，公用电脑请手动清空。
- 邮件送达率取决于 SMTP 提供方；`MAIL_MODE=console` 只适合本地调试，别用在生产。

## 报告漏洞

请通过仓库的 Security Advisory（或邮件联系维护者）私下报告，不要先开公开 issue。请附复现步骤、影响范围和版本；确认后会在修复版本中致谢。
