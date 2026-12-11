# 形态 C：纯静态、零请求

没有后端、没有登录、**不发送任何网络请求**。适合放在静态托管上做演示，或者直接发给别人看界面。

## 用法

1. 把 `public/index.html` 复制出来，改名为 `index.html`
2. 用浏览器打开：

   ```
   index.html?access=local
   ```

   直接双击（`file://`）且从未保存过设置时，也会自动进本地演示模式。

3. 想改默认模式，编辑文件顶部的 `defaultSettings()`，把 `access` 改成 `'local'` 即可。

## 它会做什么

- 界面、Markdown 渲染、侧栏、主题切换全部正常
- 发消息会返回一段页面内置的固定文本，并逐字显示
- 除了加载自身文件，不发起任何 `fetch`、不连接任何后端

## 部署到静态托管

Surge / Cloudflare Pages / GitHub Pages / 对象存储都行，上传一个 HTML 文件即可：

```bash
surge ./ deepchat-demo.surge.sh
```

需要真正的对话能力时，再切回形态 A/B，或在页面里用「自带 API Key」。
