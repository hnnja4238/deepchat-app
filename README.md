# DeepChat

一个可以自己部署、也能放进 U 盘里双击打开的 AI 聊天站：**单文件前端 + 零框架 Node.js 后端**。支持 DeepSeek / Kimi 以及任意 OpenAI 兼容接口，自带邮箱账号体系、断线续传、文件交付和开发者监控。

![DeepChat 界面](docs/preview.png)

在线免登录试用（BYOK，填自己的 Key 就能用）：<https://hnnja4238.github.io/deepchat-app/>

GitHub 仓库：<https://github.com/hnnja4238/deepchat-app>（备用镜像 <https://deepchat-open-2026.surge.sh/>）

前端是一个约 200KB 的 `public/index.html`，没有构建步骤、没有 npm 依赖；后端只用 Node 22 内置的 `node:sqlite`，不依赖任何数据库服务。

## 免登录单文件版（推荐先试）

仓库根目录的 `index.html` 就是免登录版，双击即用，也可以直接托管到 GitHub Pages / Surge / 任意静态空间：

- **不用注册、不用后端**，打开就能聊；对话自动存在浏览器 `localStorage`，关掉再开还在。
- **默认不预置任何 API**：地址、Key、模型全部留空，由使用者自己添加；没有 Key 之前不会发任何请求。
- **常见服务商一键填地址**：DeepSeek、OpenAI、Claude（Anthropic）、Kimi（Moonshot）、通义千问（DashScope）、豆包（火山方舟）、本机 Ollama、硅基流动；也可以直接填「自定义 BASE URL」，接入中转站、代理或任意 OpenAI 兼容接口，设置里会实时显示最终请求地址。
- **Claude 原生支持**：不是套一层兼容层，直接走 Anthropic Messages API（带 `anthropic-dangerous-direct-browser-access`，浏览器可直连）。
- **可保存多个 API**：填好后点「加入常用」，以后在设置里一键切换；Key 只存本机浏览器。
- **子智能体也能用**：顶栏打开后，浏览器会依次完成「规划 → 分步执行 → 汇总」，每步显示耗时和 token。
- **断流自动续写**：网络抖动导致流被截断时，自动带上已写内容请求续写，不从头再来。
- **token 与费用**：每条回复显示 `tokens · 预估费用 · 耗时`；顶栏显示本机累计花费，点开可看输入/输出 token、单价，填了账户余额还能显示「预估剩余」。
- **零请求启动**：没填 Key 之前不会发任何网络请求。
- **自动识别任务**：写代码/长任务自动开子智能体，问天气/新闻/价格自动联网，不用手动点开关。
- **余额保护**：填了账户余额后，预估花完会直接拦截发送；自建后端还会在服务端查 DeepSeek/Kimi 余额，≤0 返回 402 终止。
- **任意文件交付**：回复里的 ` ```file:demo.html``` `、` ```file:cube.glb``` `（base64）会变成文件卡片，HTML 可在应用内直接预览，GLB 解码后下载。

这个文件由 `public/index.html` 生成，改完前端后执行：

```bash
node scripts/build-standalone.js     # 或 npm run build:standalone
```

> 注意：Key 存在浏览器本地，公共电脑上用完请点「退出/清除」；部分服务商不开放浏览器跨域（CORS），这种情况需要改用下面的自建后端形态。费用是按你填的单价估算，精确账单以服务商控制台为准。

## 三种形态，按需选

| 形态 | 登录系统 | 谁出 API Key | 适合谁 |
| --- | --- | --- | --- |
| [`profiles/auth`](profiles/auth) | 邮箱注册 + 验证码登录 | 服务端环境变量 | 多人共用、对外提供服务的完整站 |
| [`profiles/open`](profiles/open) | 无登录，直接游客使用 | 服务端环境变量，或使用者自带 | 内部工具、临时演示（注意额度被别人用光） |
| [`profiles/local`](profiles/local) | 无 | 不需要 | 纯静态展示：不连后端、不发任何请求 |

三种形态共用同一份前后端代码，区别只在 `.env` 和部署方式。

## 设置里的三种接入方式

打开页面右上角「设置 → 接入方式」，任何形态都能切换：

1. **自建后端**（默认）：请求发到自己的 Node 后端，API Key 只存在服务端环境变量，浏览器从头到尾拿不到。
2. **自带 API Key（BYOK）**：浏览器直接请求你填的接口，支持任何 OpenAI 兼容服务（DeepSeek、Moonshot、OpenAI、硅基流动、vLLM、Ollama…）。Key 只写进本机 `localStorage`，不经过任何服务器，换设备需要重填。适合不想搭后端、或者只想临时用自己额度的人。
3. **本地演示**：完全离线，不发送任何网络请求，回复来自页面内置文本。双击 `public/index.html` 打开时默认就是这个模式（也可以在地址后加 `?access=local`）。

## 子智能体与用量显示

顶栏的「子智能体」按钮打开后，一次提问会先经过规划阶段：模型把任务拆成 2–4 个步骤（JSON），后端逐步调用同一模型执行，最后交给主智能体流式汇总。事件通过 SSE 推送（`plan / phase / step / delta / usage / done`），带自增 `seq`，刷新页面会用 `?id=&from=` 从断点重放，不丢步骤。

- **计时**：前端每 500ms 刷新一次计时器，步骤卡显示单步耗时，回复底部显示总耗时。
- **token**：仅 DeepSeek 支持流式 `stream_options.include_usage`，Kimi 等其它服务商不返回用量时显示耗时、不显示 token。
- **余额**：`GET /api/balance` 由服务端代查 DeepSeek 余额接口，浏览器不接触 API Key；未配置 Key 时该接口返回 `configured:false`，前端隐藏余额。

## 功能

| 模块 | 说明 |
| --- | --- |
| 对话 | SSE 流式输出、思考过程展示、多模型切换、停止生成、重新生成、Markdown 与代码高亮 |
| 文件交付 | 回复里的 ` ```file:名称.ext``` ` 会变成真实文件卡片，任意文本格式（HTML/SVG/MD/JSON/JS/Python/CSV…）都能直接下载；HTML/SVG 带沙箱内预览；GLB/GLTF 支持 base64 内容解码成二进制模型；服务端还支持 Word/Excel/PPT/PDF/CSV/ZIP |
| 网页预览 | HTML 文件在应用内沙箱 iframe 打开（允许脚本、禁止同源），手机也能看；也可点「新窗口打开」 |
| 自动模式 | 默认开启：识别到写代码/多步骤任务自动启用子智能体，识别到时效性问题自动联网；设置里可关 |
| 余额保护 | 发送前查余额，≤0 直接拒发并提示；低于 ¥1 提醒；服务端在每次聊天/子智能体请求前再校验一次 DeepSeek/Kimi 余额，耗尽返回 402 终止 |
| 联网搜索 | 输入框的「联网」开关：发送前先搜网页，结果作为上下文注入，回答末尾列出来源；服务端支持 Tavily / SearXNG，未配置时用 Bing；自带 API 模式可填支持 CORS 的 SearXNG |
| 子智能体 | 顶栏「子智能体」开关：先把任务拆成 2–4 步，逐步执行再汇总成最终回答；每一步显示状态、耗时与 token 数，断线可重连续播 |
| 用量与余额 | 每条回复底部显示 `N tokens · Xs`；顶栏实时显示 DeepSeek 账户余额（点一下刷新，≤¥1 变红） |
| 断线续传 | 一次生成不绑定 HTTP 连接：刷新页面、切后台、服务重启后，登录用户的回答从断点继续，不重复不丢字 |
| 账号体系 | 邮箱注册、密码登录、6 位邮箱验证码登录、重置密码；密码 scrypt 加盐，验证码 HMAC 后入库，会话只存 token 的 SHA-256 |
| 游客模式 | 可关闭注册、免登录直接对话；游客对话只留在浏览器，不写入服务器 |
| 数据隔离 | 每个账号的对话一行记录，落库前 AES-256-GCM 加密，所有 SQL 强制带 `user_id` |
| 文件交付 | 模型输出的 ` ```file:名称.ext``` ` 代码块会转成真实文件（Word/Excel/PPT/PDF/CSV/压缩包等），按用户隔离，下载校验登录态 |
| 图片 / 视频生成 | 可选模块，服务端调用即梦画布 CLI（Seedream / Seedance），前端拿不到上游凭据，带每日额度与积分上限 |
| 开发者面板 | 只对 `DEVELOPER_EMAIL` 开放：CPU/内存/磁盘、请求量、活跃会话、任务队列、封禁记录，2 秒刷新 |
| 应用层防火墙 | 按真实客户端 IP 做频率/错误率/异常路径检测，自动临时封禁 + 黑白名单 + 统一安全响应头 |
| 运维 | `/api/health` 健康检查、SQLite 每 6 小时自动备份保留 14 份、Docker 镜像自带 HEALTHCHECK |

## 快速开始

需要 Node.js **≥ 22.13**（用到内置 `node:sqlite`）。

```bash
git clone https://github.com/hnnja4238/deepchat-app.git deepchat && cd deepchat
cp .env.example .env      # 填 DEEPSEEK_API_KEY 等
npm install               # 只有文件/图片生成模块需要第三方依赖
./start.sh                # 或 node server.js
```

打开 <http://localhost:8080>，第一次启动自动建库建表。

本地没有 SMTP 时，用控制台模式把验证码打到终端：

```bash
MAIL_MODE=console DEV_SHOW_CODE=1 node server.js
```

### Docker

```bash
cp .env.example .env
docker compose up -d --build      # 登录版
```

无登录版、纯静态版见 [`profiles/`](profiles)。

## 验证码 / 邮件（以及短信）

注册、验证码登录、重置密码都走 **6 位数字验证码，10 分钟有效**，默认用邮件发送：

| 方式 | 需要的配置 | 说明 |
| --- | --- | --- |
| SMTP | `SMTP_HOST/PORT/USER/PASS` | QQ 邮箱填「授权码」不是登录密码；推荐 465 + `SMTP_SECURE=true` |
| KanKan 中继 | `MAIL_MODE=kakan` + `KAKAN_ADDRESS/KAKAN_KEY` | 没有 SMTP 时用，免费额度有限 |
| 控制台 | `MAIL_MODE=console` | 只打印到服务端日志，`DEV_SHOW_CODE=1` 时验证码回传前端，仅本地调试 |
| 关闭 | `MAIL_MODE=off` | 不能注册/验证码登录，只能密码登录 |

项目本身**不发短信**。国内短信（阿里云/腾讯云 SMS）需要实名、模板报备和签名，且当前账号标识是邮箱；要改成手机号注册，得动 `users` 表和前端表单。具体做法、以及「邮件 + 短信双通道」的改法见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。

## 配置

完整清单见 [`.env.example`](.env.example)，常用的几项：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 监听端口 |
| `DEEPSEEK_API_KEY` / `KIMI_API_KEY` | 空 | 至少填一个；两个都填就能在界面里切换 |
| `AUTH_ENABLED` | `true` | 改成 `false` 即「无登录版」，任何人拿到地址就能对话 |
| `ALLOW_REGISTRATION` | `true` | 是否开放注册 |
| `APP_SECRET` | 空 | 验证码签名与对话加密密钥，**生产必须固定**（`openssl rand -hex 32`） |
| `DEVELOPER_EMAIL` | 空 | 该邮箱登录后可见开发者面板 |
| `MAIL_MODE` | `smtp` | `smtp` / `kakan` / `console` / `off` |
| `ALLOWED_ORIGINS` | 空 | 前端和后端不同源时填前端地址，逗号分隔 |
| `MEDIA_ENABLED` | `false` | 打开图片/视频生成（需要本机已授权即梦 CLI） |

## 部署

三种形态的部署步骤、Nginx / Caddy 反代配置（SSE 必须关缓冲）、systemd、静态托管、备份与升级，都在 [docs/DEPLOY.md](docs/DEPLOY.md)。

要点：

- **单实例**：SQLite + 内存任务队列，同一份数据库只能跑一个后端进程；要横向扩容得换 Postgres/Redis。
- **反代**：透传 `X-Forwarded-For`，防火墙取最右侧公网地址作为真实 IP。
- **前端单独静态托管**：把 `public/index.html` 放到任意静态空间，`PUBLIC_BACKEND` 改成你的后端地址（只在 `*.surge.sh`、`*.doubao.link` 等托管域名下生效，其他域名默认同源）。

## 目录结构

```
server.js          HTTP 服务、路由、SSE 转发
jobs.js            可续传的聊天任务（内存 + 落盘）
auth.js            注册 / 登录 / 验证码 / 会话
db.js              SQLite 数据层（node:sqlite）
userdata.js        对话记录的 AES-256-GCM 加密存取
artifacts.js       把模型输出转成真实文件并按用户隔离
media.js           图片 / 视频生成（即梦 CLI 封装）
mailer.js          SMTP / 邮件中继 / 控制台三种发信方式
email-check.js     QQ 邮箱 RCPT 预检，避免「发送成功但收不到」
firewall.js        应用层防火墙与安全响应头
monitor.js         开发者面板的数据采集
backup.js          数据库定时备份
index.html         免登录单文件版（由 public/index.html 生成，GitHub Pages 首页）
public/index.html  完整单文件前端（无构建）
scripts/build-standalone.js  生成免登录版
public/developer.html  开发者监控页
public/offline.html    浏览器本地推理的离线页（Transformers.js）
profiles/          三种形态的部署配置
docs/              部署、验证码/短信、安全说明
```

## 安全

密钥边界、账号与验证码设计、加密方式、生产上线清单见 [SECURITY.md](SECURITY.md)。发现漏洞请按里面的方式私下报告。

## 第三方组件

- `public/transformers.min.js`：Transformers.js 打包文件（Apache-2.0），只给离线页在浏览器本地推理用
- 后端依赖见 `package.json`（nodemailer、docx、xlsx、pptxgenjs、pdfkit、jszip 等，均为 MIT/Apache-2.0）

## License

MIT
