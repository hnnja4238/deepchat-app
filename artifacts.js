'use strict';
/**
 * 文件交付模块
 * ------------------------------------------------------------
 * 模型本身只能输出文本，这里把模型按约定输出的 ```file:名称.扩展名``` 块
 * 转成真实文件（Word/Excel/PPT/PDF/CSV/代码/压缩包等），按用户隔离存储，
 * 前端只拿到随机文件 id，下载时再校验登录账号。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db } = require('./db');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ARTIFACT_DIR = path.join(DATA_DIR, 'artifacts');
const MAX_FILES_PER_REPLY = 3;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 3 * 1024 * 1024;
const TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_FILES_PER_USER = 120;
const MAX_BYTES_PER_USER = 24 * 1024 * 1024;
const PDF_FONT = '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc';
const PDF_FONT_FAMILY = 'NotoSansCJKsc-Regular';

fs.mkdirSync(ARTIFACT_DIR, { recursive: true, mode: 0o700 });
try { fs.chmodSync(ARTIFACT_DIR, 0o700); } catch (e) { /* 忽略 */ }

const FILE_RE = /```(?:file|filename|文件)\s*[:：]\s*([^\n`]+)\r?\n([\s\S]*?)```/gi;

const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'html', 'htm', 'css', 'js', 'jsx',
  'ts', 'tsx', 'py', 'java', 'c', 'cpp', 'h', 'hpp', 'go', 'rs', 'php', 'rb', 'sh',
  'bash', 'sql', 'xml', 'svg', 'yaml', 'yml', 'ini', 'conf', 'log', 'toml', 'env',
]);

const MIME = {
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  tsv: 'text/tab-separated-values; charset=utf-8',
  json: 'application/json; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  jsx: 'text/javascript; charset=utf-8',
  ts: 'text/plain; charset=utf-8',
  tsx: 'text/plain; charset=utf-8',
  py: 'text/x-python; charset=utf-8',
  java: 'text/x-java-source; charset=utf-8',
  c: 'text/x-c; charset=utf-8',
  cpp: 'text/x-c++; charset=utf-8',
  h: 'text/x-c; charset=utf-8',
  hpp: 'text/x-c++; charset=utf-8',
  go: 'text/x-go; charset=utf-8',
  rs: 'text/x-rust; charset=utf-8',
  php: 'text/x-php; charset=utf-8',
  rb: 'text/x-ruby; charset=utf-8',
  sh: 'text/x-shellscript; charset=utf-8',
  bash: 'text/x-shellscript; charset=utf-8',
  sql: 'text/x-sql; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml; charset=utf-8',
  yaml: 'text/yaml; charset=utf-8',
  yml: 'text/yaml; charset=utf-8',
  ini: 'text/plain; charset=utf-8',
  conf: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  toml: 'text/plain; charset=utf-8',
  env: 'text/plain; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf',
  zip: 'application/zip',
};

function safeName(raw, fallbackExt) {
  let name = String(raw || '').replace(/[\u0000-\u001f<>:"/\\|?*]/g, '').trim();
  name = name.replace(/^\.+/, '').replace(/\s+/g, ' ').slice(0, 120);
  if (!name) name = '交付文件';
  let ext = path.extname(name).slice(1).toLowerCase();
  if (!ext) {
    ext = fallbackExt || 'txt';
    name += '.' + ext;
  }
  if (!MIME[ext] && !TEXT_EXT.has(ext)) {
    name = name.replace(/\.[^.]+$/, '') + '.txt';
    ext = 'txt';
  }
  return { name, ext };
}

function uniqueName(used, name) {
  let out = name;
  let i = 2;
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  while (used.has(out)) {
    out = base + '-' + i + ext;
    i += 1;
  }
  used.add(out);
  return out;
}

function textBuffer(body, ext) {
  let text = String(body == null ? '' : body);
  if (ext === 'csv' || ext === 'tsv') text = '\uFEFF' + text.replace(/^\uFEFF/, '');
  return Buffer.from(text, 'utf8');
}

function markdownLines(body) {
  return String(body || '').replace(/\r\n/g, '\n').split('\n');
}

function cleanInline(text) {
  return String(text || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_~`#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function buildDocx(body, name) {
  const docx = require('docx');
  const { Document, Packer, Paragraph, TextRun, HeadingLevel } = docx;
  const children = [];
  for (const raw of markdownLines(body)) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      children.push(new Paragraph({ text: '' }));
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4][heading[1].length - 1];
      children.push(new Paragraph({ text: cleanInline(heading[2]), heading: level }));
      continue;
    }
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    if (bullet) {
      children.push(new Paragraph({ text: cleanInline(bullet[1]), bullet: { level: 0 } }));
      continue;
    }
    const num = line.match(/^\s*\d+\.\s+(.*)$/);
    if (num) {
      children.push(new Paragraph({ text: cleanInline(num[1]), numbering: { reference: 'dc-numbering', level: 0 } }));
      continue;
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      children.push(new Paragraph({ text: '────────────────────' }));
      continue;
    }
    children.push(new Paragraph({ children: [new TextRun({ text: cleanInline(line), size: 24 })] }));
  }
  if (!children.length) children.push(new Paragraph({ text: '' }));
  const doc = new Document({
    creator: 'DeepChat',
    title: name.replace(/\.[^.]+$/, ''),
    numbering: {
      config: [{
        reference: 'dc-numbering',
        levels: [{ level: 0, format: 'decimal', text: '%1.', alignment: 'left' }],
      }],
    },
    sections: [{ properties: {}, children }],
  });
  return Packer.toBuffer(doc);
}

function parseMarkdownTable(body) {
  const lines = markdownLines(body).filter((l) => l.trim());
  const rows = [];
  for (const line of lines) {
    if (!line.includes('|')) return null;
    if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line)) continue;
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((x) => x.trim());
    rows.push(cells);
  }
  return rows.length ? rows : null;
}

function parseCsvLine(line, sep) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

async function buildXlsx(body, name) {
  const XLSX = require('xlsx');
  let rows = null;
  const text = String(body || '').replace(/^\uFEFF/, '');
  const trimmed = text.trim();
  // 兼容模型偶尔输出的 Excel 2003 SpreadsheetML，把它转成真正的 .xlsx。
  if (/^<\?xml[\s\S]*schemas-microsoft-com:office:spreadsheet/i.test(trimmed)) {
    const wbXml = XLSX.read(text, { type: 'string' });
    return XLSX.write(wbXml, { type: 'buffer', bookType: 'xlsx' });
  }
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      const ws0 = XLSX.utils.json_to_sheet(arr);
      const wb0 = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb0, ws0, 'Sheet1');
      return XLSX.write(wb0, { type: 'buffer', bookType: 'xlsx' });
    } catch (e) { /* 继续按表格文本处理 */ }
  }
  rows = parseMarkdownTable(text);
  if (!rows) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (!lines.length) rows = [['内容']];
    else {
      const sep = lines.some((l) => l.includes('\t')) ? '\t' : ',';
      rows = lines.map((l) => parseCsvLine(l, sep));
    }
  }
  const ws = XLSX.utils.aoa_to_sheet(rows);
  if (rows[0]) ws['!cols'] = rows[0].map(() => ({ wch: 20 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function parseSlides(body, fallbackTitle) {
  const lines = markdownLines(body);
  const slides = [];
  let cur = null;
  for (const line of lines) {
    const h = line.match(/^#{1,3}\s+(.*)$/);
    if (h) {
      if (cur) slides.push(cur);
      cur = { title: cleanInline(h[1]) || fallbackTitle, lines: [] };
      continue;
    }
    if (/^\s*---+\s*$/.test(line)) {
      if (cur) slides.push(cur);
      cur = { title: fallbackTitle, lines: [] };
      continue;
    }
    if (!cur) cur = { title: fallbackTitle, lines: [] };
    if (line.trim()) cur.lines.push(line);
  }
  if (cur) slides.push(cur);
  if (!slides.length) slides.push({ title: fallbackTitle, lines: [''] });
  return slides;
}

async function buildPptx(body, name) {
  const PptxGenJS = require('pptxgenjs');
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.author = 'DeepChat';
  pptx.subject = name;
  pptx.title = name.replace(/\.[^.]+$/, '');
  pptx.theme = { headFontFace: 'Microsoft YaHei', bodyFontFace: 'Microsoft YaHei', lang: 'zh-CN' };
  const fallbackTitle = name.replace(/\.[^.]+$/, '');
  const slides = parseSlides(body, fallbackTitle).slice(0, 40);
  slides.forEach((s, idx) => {
    const slide = pptx.addSlide();
    slide.background = { color: idx === 0 ? 'F4F7FF' : 'FFFFFF' };
    slide.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 13.33, h: 0.14, fill: { color: '4D6BFE' }, line: { color: '4D6BFE' } });
    slide.addText(s.title || fallbackTitle, {
      x: 0.7, y: 0.45, w: 11.9, h: 0.9,
      fontSize: idx === 0 ? 30 : 26, bold: true, color: '1F2937',
      fontFace: 'Microsoft YaHei', breakLine: false,
    });
    const bullets = s.lines
      .map((l) => l.replace(/^\s*[-*+]\s+/, '').replace(/^\s*\d+\.\s+/, '').trim())
      .filter(Boolean);
    if (bullets.length) {
      slide.addText(bullets.map((t) => ({ text: cleanInline(t), options: { bullet: true, breakLine: true } })), {
        x: 0.9, y: 1.55, w: 11.6, h: 5.3,
        fontSize: 18, color: '334155', fontFace: 'Microsoft YaHei',
        lineSpacingMultiple: 1.2, valign: 'top',
      });
    } else {
      slide.addText(' ', { x: 0.9, y: 1.55, w: 11.6, h: 5.3 });
    }
    slide.addText(`${idx + 1} / ${slides.length}`, {
      x: 11.5, y: 6.9, w: 1.1, h: 0.3, fontSize: 10, color: '94A3B8', align: 'right',
    });
  });
  return pptx.write({ outputType: 'nodebuffer' });
}

async function buildPdf(body, name) {
  const PDFDocument = require('pdfkit');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: name.replace(/\.[^.]+$/, ''), Author: 'DeepChat' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    if (fs.existsSync(PDF_FONT)) doc.font(PDF_FONT, PDF_FONT_FAMILY);
    const lines = markdownLines(body);
    let first = true;
    for (const raw of lines) {
      const line = raw.trimEnd();
      if (!line.trim()) {
        if (!first) doc.moveDown(0.5);
        continue;
      }
      first = false;
      const heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) {
        const sizes = [22, 18, 15, 13];
        doc.moveDown(0.4).fontSize(sizes[heading[1].length - 1]).fillColor('#1F2937')
          .text(cleanInline(heading[2]), { lineGap: 4 });
        doc.moveDown(0.3);
        continue;
      }
      const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
      if (bullet) {
        doc.fontSize(11).fillColor('#334155').text('• ' + cleanInline(bullet[1]), { indent: 10, lineGap: 3 });
        continue;
      }
      const num = line.match(/^\s*(\d+)\.\s+(.*)$/);
      if (num) {
        doc.fontSize(11).fillColor('#334155').text(`${num[1]}. ${cleanInline(num[2])}`, { indent: 10, lineGap: 3 });
        continue;
      }
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        doc.moveDown(0.5).strokeColor('#CBD5E1').lineWidth(0.5)
          .moveTo(50, doc.y).lineTo(545, doc.y).stroke().moveDown(0.5);
        continue;
      }
      doc.fontSize(11).fillColor('#334155').text(cleanInline(line), { lineGap: 3 });
    }
    doc.end();
  });
}

async function buildZip(files, zipName, readme) {
  const JSZip = require('jszip');
  const zip = new JSZip();
  const used = new Set();
  for (const f of files) {
    zip.file(uniqueName(used, f.name), f.buffer);
  }
  if (!files.length) zip.file('README.txt', readme || '文件内容为空。');
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

async function buildOne(body, name, ext) {
  if (ext === 'docx') return buildDocx(body, name);
  if (ext === 'xlsx') return buildXlsx(body, name);
  if (ext === 'pptx') return buildPptx(body, name);
  if (ext === 'pdf') return buildPdf(body, name);
  if (ext === 'zip') return buildZip([], name, body);
  return textBuffer(body, ext);
}

function cleanupUserArtifacts(userId) {
  const rows = db.prepare('SELECT id, path, size FROM artifacts WHERE user_id = ? ORDER BY created_at ASC').all(userId);
  let count = rows.length;
  let bytes = rows.reduce((n, r) => n + Number(r.size || 0), 0);
  for (const row of rows) {
    if (count <= MAX_FILES_PER_USER && bytes <= MAX_BYTES_PER_USER) break;
    try { fs.unlinkSync(row.path); } catch (e) { /* 忽略 */ }
    db.prepare('DELETE FROM artifacts WHERE id = ?').run(row.id);
    count -= 1;
    bytes -= Number(row.size || 0);
  }
}

function saveArtifact(userId, name, mime, buffer) {
  cleanupUserArtifacts(userId);
  const id = crypto.randomBytes(18).toString('hex');
  const dir = path.join(ARTIFACT_DIR, String(userId || 0));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch (e) { /* 忽略 */ }
  const filePath = path.join(dir, id + path.extname(name).toLowerCase());
  fs.writeFileSync(filePath, buffer, { mode: 0o600 });
  const now = Date.now();
  db.prepare(
    `INSERT INTO artifacts (id, user_id, name, mime, size, path, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, userId || 0, name, mime, buffer.length, filePath, now, now + TTL_MS);
  return { id, name, mime, size: buffer.length, createdAt: now };
}

function detectDelivery(text) {
  const t = String(text || '');
  const wants = {
    xlsx: /excel|xlsx|电子表格/i.test(t),
    csv: /\bcsv\b/i.test(t),
    pptx: /ppt|pptx|幻灯片|演示文稿/i.test(t),
    pdf: /\bpdf\b/i.test(t),
    docx: /word|docx/i.test(t),
    zip: /zip|压缩包|打包/i.test(t),
    code: /代码|脚本|程序|html|网页|javascript|python|java/i.test(t),
    any: /文件|附件|下载|导出|保存|交付|生成|制作|做一|做份|写一|写份|写个|整理|汇总|输出|做成|转成|转换成|报告|方案|简历|周报|计划书|表格|ppt|pdf|word|excel|csv|文档|代码|脚本|网页|翻译|改写|润色|总结|分析|提取|提炼|编写|修改|审查|对比|设计|规划|策划/i.test(t),
  };
  const explicitFormat = wants.xlsx || wants.csv || wants.pptx || wants.pdf || wants.docx;
  if (!explicitFormat && /表格/i.test(t)) wants.xlsx = true;
  else if (!explicitFormat && /文档|报告|简历|合同|方案|周报|计划书|总结|教程|攻略|文案/i.test(t)) wants.docx = true;
  if (!explicitFormat && wants.any && !wants.code && !wants.xlsx && !wants.docx) wants.md = true;
  return wants;
}

function findMarkdownTable(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (!lines[i].includes('|')) continue;
    if (!/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) continue;
    const out = [lines[i], lines[i + 1]];
    let j = i + 2;
    while (j < lines.length && lines[j].trim() && lines[j].includes('|')) {
      out.push(lines[j]);
      j += 1;
    }
    return out.join('\n');
  }
  return '';
}

function baseName(name, fallback) {
  const n = String(name || '').replace(/\.[^.]+$/, '').replace(/[\u0000-\u001f<>:"/\\|?*]/g, '').trim();
  return (n || fallback || '交付文件').slice(0, 60);
}

function isWorkaroundScript(block, wants) {
  const ext = path.extname(String(block.name || '')).slice(1).toLowerCase();
  if (!['py', 'js', 'sh', 'bash'].includes(ext)) return false;
  if (!(wants.xlsx || wants.docx || wants.pptx || wants.pdf)) return false;
  if (wants.code) return false;
  return /openpyxl|xlsxwriter|python-pptx|pptxgen|python-docx|reportlab|to_excel|Workbook\s*\(|Presentation\s*\(|Document\s*\(/i.test(String(block.body || ''));
}

function findCodeFiles(text) {
  const map = {
    python: 'py', py: 'py', javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts',
    html: 'html', css: 'css', bash: 'sh', shell: 'sh', sh: 'sh', java: 'java',
    c: 'c', cpp: 'cpp', 'c++': 'cpp', go: 'go', rust: 'rs', sql: 'sql', json: 'json',
    yaml: 'yml', yml: 'yml', xml: 'xml', jsx: 'jsx', tsx: 'tsx', php: 'php', ruby: 'rb',
  };
  const names = { html: 'index', css: 'style', js: 'app', ts: 'app', py: 'main' };
  const re = /```([^\n`]*)\r?\n([\s\S]*?)```/g;
  const out = [];
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const lang = String(m[1] || '').trim().toLowerCase();
    const ext = map[lang];
    if (!ext) continue;
    out.push({ name: (names[ext] || '代码') + '.' + ext, body: m[2] });
    if (out.length >= 3) break;
  }
  return out;
}

async function extractAndCreate({ userId, content, userText }) {
  const text = String(content || '');
  const blocks = [];
  let m;
  FILE_RE.lastIndex = 0;
  while ((m = FILE_RE.exec(text)) !== null) {
    const name = String(m[1] || '').trim();
    const body = String(m[2] || '');
    if (!name) continue;
    blocks.push({ name, body });
    if (blocks.length >= MAX_FILES_PER_REPLY + 2) break;
  }

  const wants = detectDelivery(userText);
  const wantsZip = wants.zip || blocks.some((b) => /\.zip$/i.test(b.name));
  const used = new Set();
  const prepared = [];
  let total = 0;

  function pushPrepared(name, mime, buffer) {
    if (!buffer || !buffer.length) return;
    if (buffer.length > MAX_FILE_BYTES) {
      const ext = path.extname(String(name || '')).slice(1).toLowerCase();
      // 文本可以安全截断；docx/xlsx/pptx/pdf/zip 截断会直接损坏，宁可不交付。
      if (TEXT_EXT.has(ext) || ext === 'csv' || ext === 'tsv') buffer = buffer.slice(0, MAX_FILE_BYTES);
      else return;
    }
    if (prepared.length >= MAX_FILES_PER_REPLY) return;
    if (total + buffer.length > MAX_TOTAL_BYTES) return;
    prepared.push({ name: uniqueName(used, name), mime, buffer });
    total += buffer.length;
  }

  for (const block of blocks) {
    const info = safeName(block.name, 'txt');
    if (info.ext === 'zip') continue;
    if (isWorkaroundScript(block, wants)) continue;
    // 模型有时把 Excel 写成 SpreadsheetML(.xml)，用户要 Excel 时自动转成 .xlsx。
    if (info.ext === 'xml' && (wants.xlsx || /表格/i.test(String(userText || ''))) &&
        /schemas-microsoft-com:office:spreadsheet/i.test(block.body)) {
      info.name = info.name.replace(/\.xml$/i, '.xlsx');
      info.ext = 'xlsx';
    }
    let buffer;
    try {
      buffer = await buildOne(block.body, info.name, info.ext);
    } catch (e) {
      console.error(`[artifact] 生成 ${info.name} 失败，回退为 txt: ${e.message}`);
      buffer = textBuffer(block.body, 'txt');
      pushPrepared(baseName(info.name, '交付文件') + '.txt', MIME.txt, buffer);
      continue;
    }
    pushPrepared(info.name, MIME[info.ext] || MIME.txt, buffer);
  }

  const sourceText = text.replace(FILE_RE, '').trim();
  const mdBlock = blocks.find((b) => ['md', 'markdown', 'txt'].includes(path.extname(b.name).slice(1).toLowerCase()));
  const csvBlock = blocks.find((b) => ['csv', 'tsv'].includes(path.extname(b.name).slice(1).toLowerCase()));
  const markdownSource = mdBlock ? mdBlock.body : sourceText;
  const tableSource = (csvBlock && csvBlock.body) || findMarkdownTable(sourceText) || '';
  const nameBase = baseName(blocks[0] && blocks[0].name, '交付文件');
  const hasExt = (ext) => prepared.some((f) => path.extname(f.name).slice(1).toLowerCase() === ext);

  if (!prepared.length) {
    const zipBlock = blocks.find((b) => /\.zip$/i.test(b.name));
    if (zipBlock) {
      const info = safeName(zipBlock.name, 'zip');
      try { pushPrepared(info.name, MIME.zip, await buildZip([], info.name, zipBlock.body)); }
      catch (e) { console.error(`[artifact] 生成压缩包失败: ${e.message}`); }
    }
  }

  // 用户要代码/网页，但模型只用了普通代码块时，也直接落成文件。
  if (wants.code && !prepared.length) {
    const codeFiles = findCodeFiles(sourceText || text);
    for (const f of codeFiles) {
      const info = safeName(f.name, 'txt');
      pushPrepared(info.name, MIME[info.ext] || MIME.txt, textBuffer(f.body, info.ext));
    }
  }

  // 用户明确要某种格式，但模型只给了文本/CSV/脚本时，后端直接补成真实文件。
  if (wants.xlsx && !hasExt('xlsx') && tableSource) {
    try { pushPrepared(nameBase + '.xlsx', MIME.xlsx, await buildXlsx(tableSource, nameBase + '.xlsx')); }
    catch (e) { console.error(`[artifact] 自动生成 Excel 失败: ${e.message}`); }
  }
  if (wants.csv && !hasExt('csv') && tableSource) {
    pushPrepared(nameBase + '.csv', MIME.csv, textBuffer(tableSource, 'csv'));
  }
  if (wants.docx && !hasExt('docx') && markdownSource) {
    try { pushPrepared(nameBase + '.docx', MIME.docx, await buildDocx(markdownSource, nameBase + '.docx')); }
    catch (e) { console.error(`[artifact] 自动生成 Word 失败: ${e.message}`); }
  }
  if (wants.pdf && !hasExt('pdf') && markdownSource) {
    try { pushPrepared(nameBase + '.pdf', MIME.pdf, await buildPdf(markdownSource, nameBase + '.pdf')); }
    catch (e) { console.error(`[artifact] 自动生成 PDF 失败: ${e.message}`); }
  }
  if (wants.pptx && !hasExt('pptx') && markdownSource) {
    try { pushPrepared(nameBase + '.pptx', MIME.pptx, await buildPptx(markdownSource, nameBase + '.pptx')); }
    catch (e) { console.error(`[artifact] 自动生成 PPT 失败: ${e.message}`); }
  }
  if (wants.md && !prepared.length && markdownSource) {
    pushPrepared(nameBase + '.md', MIME.md, textBuffer(markdownSource, 'md'));
  }

  let output = prepared;
  if (wantsZip && prepared.length) {
    const zipBlock = blocks.find((b) => /\.zip$/i.test(b.name));
    const info = safeName(zipBlock ? zipBlock.name : '交付文件.zip', 'zip');
    try {
      output = [{ name: info.name, mime: MIME.zip, buffer: await buildZip(prepared, info.name, '') }];
    } catch (e) {
      console.error(`[artifact] 打包失败: ${e.message}`);
    }
  }

  if (!output.length) return { files: [], content: text };

  const files = output.map((f) => saveArtifact(userId || 0, f.name, f.mime, f.buffer));
  FILE_RE.lastIndex = 0;
  let cleaned = text.replace(FILE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
  if (/无法.*(二进制|xlsx|excel)|不能.*(二进制|xlsx)|运行.*脚本|执行.*脚本/i.test(cleaned)) cleaned = '';
  return {
    files,
    content: cleaned || '已为你生成以下文件，点击即可下载：',
  };
}

function getArtifact(id, userId) {
  const row = db.prepare('SELECT * FROM artifacts WHERE id = ?').get(String(id || ''));
  if (!row) return null;
  if (Number(row.user_id) !== Number(userId || 0)) return null;
  if (Number(row.expires_at) <= Date.now()) return null;
  const abs = path.resolve(row.path);
  if (!abs.startsWith(ARTIFACT_DIR + path.sep)) return null;
  return row;
}

function cleanupExpired() {
  const now = Date.now();
  const rows = db.prepare('SELECT id, path FROM artifacts WHERE expires_at <= ?').all(now);
  for (const row of rows) {
    try { fs.unlinkSync(row.path); } catch (e) { /* 忽略 */ }
    db.prepare('DELETE FROM artifacts WHERE id = ?').run(row.id);
  }
}

module.exports = {
  ARTIFACT_DIR,
  extractAndCreate,
  getArtifact,
  cleanupExpired,
  MIME,
};
