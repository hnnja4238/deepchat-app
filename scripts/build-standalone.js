#!/usr/bin/env node
/* 由 public/index.html 生成免登录单文件版 index.html（GitHub Pages 首页用）。
   差异只有一行：注入 window.DEEPCHAT_STANDALONE = true，
   前端据此默认走「自带 API Key」、不请求后端、不显示登录。 */
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const src = path.join(root, 'public/index.html');
const out = path.join(root, 'index.html');
let html = fs.readFileSync(src, 'utf8');
const marker = '\n<script>\n/* =========================================================';
const at = html.lastIndexOf(marker);
if (at < 0) throw new Error('找不到主脚本入口');
html = html.slice(0, at) + '\n<script>window.DEEPCHAT_STANDALONE = true;</script>' + html.slice(at);
fs.writeFileSync(out, html);
console.log('已生成 ' + out + '（' + (Buffer.byteLength(html) / 1024).toFixed(0) + ' KB）');
