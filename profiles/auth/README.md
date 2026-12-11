# 形态 A：登录版

有邮箱注册、验证码登录、密码登录，API Key 只存在服务端。适合对外提供服务的完整站点。

```bash
cd profiles/auth
cp .env.example .env      # 填 DEEPSEEK_API_KEY、APP_SECRET、SMTP_*
docker compose up -d --build
curl http://127.0.0.1:8080/api/health
```

- 容器名 `deepchat-auth`，端口 `127.0.0.1:8080`，数据卷 `deepchat-data-auth`
- 反代示例（Nginx/Caddy，SSE 必须关缓冲）见 [../../docs/DEPLOY.md](../../docs/DEPLOY.md)
- 验证码邮件怎么配见 [../../docs/VERIFICATION.md](../../docs/VERIFICATION.md)

**首次使用**：打开首页 → 点「登录 / 注册」→ 填邮箱收验证码 → 设密码。
`DEVELOPER_EMAIL` 填你的邮箱，登录后设置里会出现「开发者后台」。
