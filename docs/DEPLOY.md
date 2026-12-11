# 部署指南

三种形态的部署方式、反代配置和运维操作。所有命令都在仓库根目录执行。

## 0. 三种形态怎么选

| 形态 | 一句话 | 入口 |
| --- | --- | --- |
| 登录版 | 有邮箱账号体系，多个人共用一个后端 | [`../profiles/auth`](../profiles/auth) |
| 无登录版 | 打开就能聊，没有注册/登录 | [`../profiles/open`](../profiles/open) |
| 纯静态版 | 没有后端，不发任何请求，只展示界面 | [`../profiles/local`](../profiles/local) |

## 1. 本机跑起来

```bash
cp .env.example .env
# 至少填 DEEPSEEK_API_KEY 或 KIMI_API_KEY；生产再填 APP_SECRET
npm install
MAIL_MODE=console DEV_SHOW_CODE=1 npm start   # 验证码打到终端
```

`server.js` 不会自动读 `.env`，要么用 `start.sh`，要么：

```bash
set -a; . ./.env; set +a; node server.js
```

健康检查：`curl http://127.0.0.1:8080/api/health`，返回 `{"ok":true,...}` 即正常。

## 2. Docker（推荐）

```bash
cp .env.example .env
docker compose up -d --build
docker compose logs -f --tail=100
```

镜像以非 root 用户运行，数据在 `deepchat-data` 卷，端口默认只绑 `127.0.0.1:8080`，由反代对外。

无登录版：

```bash
cd profiles/open && cp .env.example .env   # 编辑密钥
docker compose up -d --build               # 容器名 deepchat-open，端口 8081
```

## 3. 反向代理（SSE 关键配置）

流式输出依赖 `text/event-stream`，**必须关闭代理缓冲**，否则会变成“最后一次性吐出来”。

### Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name chat.example.com;

    ssl_certificate     /etc/letsencrypt/live/chat.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/chat.example.com/privkey.pem;

    client_max_body_size 20m;

    location / {
        proxy_pass         http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header   Host              $host;
        proxy_set_header   X-Real-IP         $remote_addr;
        proxy_set_header   X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header   X-Forwarded-Proto $scheme;

        # SSE
        proxy_buffering    off;
        proxy_cache        off;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        chunked_transfer_encoding on;
    }
}
```

### Caddy

```caddyfile
chat.example.com {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
        header_up X-Forwarded-For {remote_host}
    }
    encode gzip
}
```

### 用 systemd 直接跑

```ini
[Unit]
Description=DeepChat
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/deepchat
EnvironmentFile=/opt/deepchat/.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3
User=deepchat
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

注意 `EnvironmentFile` 里的值不要加引号包空格，`APP_SECRET` 用单行随机串。

## 4. 前端单独静态托管

`public/index.html` 是不依赖构建的完整前端，可以单独丢到 Surge、Cloudflare Pages、对象存储或任意静态空间。

两种接法：

1. **同源**（后端也托管前端，推荐）：什么都不用改。
2. **跨域**：把文件里的

   ```js
   var PUBLIC_BACKEND = 'https://deepchat-api.fadehost.app';
   ```

   改成你的后端地址，并在后端 `.env` 里把前端来源加进 `ALLOWED_ORIGINS`，例如：

   ```
   ALLOWED_ORIGINS=https://chat.example.com,http://localhost:5173
   ```

   注意：`PUBLIC_BACKEND` 只在 `*.surge.sh`、`*.doubao.link`、`*.feishu.link` 这类托管域名下生效，自定义域名默认走同源。

不想搭后端，也可以直接让别人用 **BYOK**：设置里选「自带 API Key」，填自己的接口地址即可。

## 4.1 开发者面板要改的两个占位符

公开仓库里没有真实邮箱，用之前改这两处：

| 文件 | 占位符 | 改成 |
| --- | --- | --- |
| `public/index.html`、`public/developer.html` | `dev@example.com` | 你的开发者邮箱（和后端 `DEVELOPER_EMAIL` 一致） |
| `public/developer.html` | `API_BASE` 里的 `https://deepchat-api.fadehost.app` | 你的后端地址；前后端同源可留空字符串 |

后端 `monitor.js` 的 `DEVELOPER_EMAIL` 默认是空字符串——**不填就没有任何人能看监控数据**，这是有意的安全默认值。

## 5. 数据与备份

| 路径 | 内容 |
| --- | --- |
| `data/deepchat.db` | 账号、会话、加密后的对话 |
| `data/backups/` | 每 6 小时自动备份，保留 14 份 |
| `data/artifacts/` | 模型生成的文件（按用户隔离） |
| `data/chat-jobs/` | 断线续传的任务快照 |

手动备份：

```bash
sqlite3 data/deepchat.db ".backup '/backup/deepchat-$(date +%F).db'"
```

恢复时停服务、替换 `deepchat.db`、确认 `.env` 里的 `APP_SECRET` 与备份时一致，再启动。

## 6. 升级

```bash
git pull
npm install            # 依赖有变化时
docker compose up -d --build   # 或 systemctl restart deepchat
```

升级会短暂重启后端。登录用户的进行中回答会落盘并在重连后继续；游客的进行中回答只在内存里，重启会丢（这是“游客记录不落服务器”的代价）。

## 7. 常见问题

**验证码收不到**
先看 `MAIL_MODE`：`console` 只打印到日志；`smtp` 检查授权码（不是登录密码）和 465/587 的 `SMTP_SECURE`；QQ 邮箱对不存在地址返回 550，项目会做 RCPT 预检并提示。

**流式变成一次性输出**
反代没关 `proxy_buffering`，或中间层（CDN）缓存了 SSE。

**502 / 504**
后端没起来或上游超时。`UPSTREAM_TIMEOUT_MS` 默认 180000，长回答可调大。

**登录后看不到开发者面板**
`DEVELOPER_EMAIL` 要和你登录的邮箱完全一致（大小写不敏感），改完重启后端。

## 6. 发布到 GitHub Pages（免登录主页）

1. 新建一个公开仓库（不要提交 `.env`、`data/`、任何数据库文件）。
2. 把本目录除 `.git/`、`node_modules/`、`data/` 外的文件推上去，根目录的 `index.html` 就是免登录主页。
3. 仓库 **Settings → Pages → Build and deployment** 选 `Deploy from a branch`，分支 `main`、目录 `/ (root)`，保存。
4. 等 Actions 构建完成，访问 `https://<用户名>.github.io/<仓库名>/`。

这个主页默认不连后端、不预置任何 API，使用者在「设置 → 接入方式 → 自带 API Key」里填自己的地址和 Key 即可。需要登录/多人共用时，按第 1–3 节单独部署 Node 后端，再把前端设置里的「自建后端地址」指向它。

