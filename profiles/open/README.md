# 形态 B：无登录版

没有账号体系，打开页面直接对话。API Key 仍然只在服务端（或者使用者自己在设置里填）。

```bash
cd profiles/open
cp .env.example .env      # 填 DEEPSEEK_API_KEY
docker compose up -d --build
curl http://127.0.0.1:8081/api/health
```

- 容器名 `deepchat-open`，端口 `127.0.0.1:8081`，数据卷 `deepchat-data-open`
- `AUTH_ENABLED=false`：前端不显示登录入口，`/api/auth/*` 全部关闭
- 对话记录仍按浏览器保存在 `localStorage`；服务端不落游客记录
- 公开部署时请把 `RATE_LIMIT_PER_MIN` 调低，否则额度可能被刷光

## 提示

无登录版有两种“谁出钱”的用法：

1. **站点方出钱**：`.env` 里配好 Key，所有人共用。要防刷。
2. **使用者出钱**：`.env` 里不配 Key，页面提示用户「设置 → 自带 API Key」，浏览器直连自己的接口，后端只负责发静态页面。
