import { readFile, writeFile, mkdir, copyFile, access, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { loadSources, ROOT } from './source-registry.mjs';
import MarkdownIt from 'markdown-it';
import anchor from 'markdown-it-anchor';
import container from 'markdown-it-container';
import hljs from 'highlight.js';
import yaml from 'yaml';

const args = process.argv.slice(2);
const flag = name => args.includes(`--${name}`);
const option = (name, fallback = null) => {
  const hit = args.find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const CHECK = flag('check');
const STRICT = flag('strict');
const ONLY = option('chapter');
const BUILD_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());

const errors = [];
const warnings = [];
const log = (...a) => console.log(...a);
function error(doc, message) { errors.push({ doc, message }); }
function warn(doc, message) { warnings.push({ doc, message }); }

const escHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = s => escHtml(s).replace(/"/g, '&quot;');
const escRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function slugify(str) {
  const clean = String(str).replace(/<[^>]*>/g, '').replace(/[`*_~]/g, '').trim().toLowerCase();
  return clean.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'section';
}

const CALLOUTS = {
  note:      { label: '说明',       icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>' },
  tip:       { label: '实践提示',   icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18h6M10 21h4M8.5 14.5A6 6 0 1 1 15.5 14.5c-.9.7-1.5 1.7-1.5 2.5h-4c0-.8-.6-1.8-1.5-2.5Z"/></svg>' },
  warning:   { label: '易错点',     icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 2.8 19h18.4L12 3Z"/><path d="M12 9v5M12 17h.01"/></svg>' },
  danger:    { label: '高风险',     icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.2 2.8h7.6l5.4 5.4v7.6l-5.4 5.4H8.2l-5.4-5.4V8.2l5.4-5.4Z"/><path d="M12 8v5M12 16.5h.01"/></svg>' },
  bridge:    { label: '从裸机迁移', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2"/><path d="M9 1v4M15 1v4M9 19v4M15 19v4M1 9h4M1 15h4M19 9h4M19 15h4"/><path d="M9 12h6M12 9l3 3-3 3"/></svg>' },
  insight:   { label: '架构洞察',   icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/></svg>' },
  lab:       { label: '动手验证',   icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/></svg>' },
  takeaway:  { label: '本章速记',   icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12v18l-6-4-6 4V3Z"/><path d="M9 8h6M9 12h6"/></svg>' },
};
const CALLOUT_TYPES = Object.keys(CALLOUTS);

const LANG_LABELS = {
  c: 'C', cpp: 'C++', h: 'C header', bash: 'Shell', sh: 'Shell', shell: 'Shell', console: 'Shell',
  makefile: 'Makefile', dts: 'DTS', kconfig: 'Kconfig', yaml: 'YAML', json: 'JSON', python: 'Python',
  xml: 'XML', diff: 'Diff', plaintext: 'Text', text: 'Text', asm: 'Assembly', ini: 'INI',
};
const HL_ALIAS = { sh: 'bash', shell: 'bash', console: 'bash', kconfig: 'ini', text: 'plaintext', txt: 'plaintext', 'device-tree': 'dts', dts: 'dts' };

function safeHighlight(code, lang) {
  let hl = HL_ALIAS[lang] || lang;
  if (!hljs.getLanguage(hl)) hl = 'plaintext';
  if (hl === 'plaintext') return { html: escHtml(code), lang: 'plaintext' };
  try { return { html: hljs.highlight(code, { language: hl, ignoreIllegals: true }).value, lang: hl }; }
  catch { return { html: escHtml(code), lang: 'plaintext' }; }
}

function inlinePlain(token) {
  if (!token) return '';
  if (token.type === 'code_inline' || token.type === 'text') return token.content || '';
  if (token.type === 'softbreak' || token.type === 'hardbreak') return ' ';
  if (token.type === 'image') return token.content || '';
  if (token.type === 'citation') return '';
  if (token.children && token.children.length) return token.children.map(inlinePlain).join('');
  if (token.content && token.type !== 'html_inline') return token.content;
  return '';
}

function buildRenderer(sourcesById, docsById) {
  const md = new MarkdownIt({ html: true, linkify: false, typographer: false, breaks: false });
  md.use(anchor, { level: [2, 3], slugify });
  md.use(container, 'diagram', {
    validate: params => /^diagram(?:\s*\[.*\])?\s*$/.test(params.trim()),
    render(tokens, idx, options, env, self) {
      const info = tokens[idx].info.trim();
      const m = info.match(/^diagram\s*(?:\[(.*)\])?\s*$/);
      const title = (m && m[1] ? m[1] : '结构图').trim();
      if (tokens[idx].nesting === 1) {
        env.figureCount = (env.figureCount || 0) + 1;
        return `<figure class="diagram"><figcaption><span class="diagram-kicker">FIG. ${String(env.figureCount).padStart(2, '0')}</span><span>${md.renderInline(title, env)}</span></figcaption><div class="diagram-body">\n`;
      }
      return `</div></figure>\n`;
    },
  });
  for (const type of CALLOUT_TYPES) {
    md.use(container, type, {
      validate: params => new RegExp(`^${type}(?:\\s*\\[.*\\]|\\s+[^\\n]+)?\\s*$`).test(params.trim()),
      render(tokens, idx, options, env, self) {
        const info = tokens[idx].info.trim();
        const meta = CALLOUTS[type];
        const m = info.match(new RegExp(`^${escRe(type)}\\s*(?:\\[(.*)\\]|(.*))?\\s*$`));
        const title = ((m && (m[1] ?? m[2])) || '').trim();
        if (tokens[idx].nesting === 1) {
          env.calloutCount = (env.calloutCount || 0) + 1;
          return `<aside class="callout callout-${type}" data-callout="${type}"><div class="callout-head"><span class="callout-icon">${meta.icon}</span><span class="callout-label">${meta.label}</span>${title ? `<span class="callout-title">${md.renderInline(title, env)}</span>` : ''}</div><div class="callout-body">\n`;
        }
        return `</div></aside>\n`;
      },
    });
  }

  md.inline.ruler.before('link', 'citation', function citationRule(state, silent) {
    const start = state.pos;
    if (state.src.charCodeAt(start) !== 0x7b) return false;
    const m = /^\{\{src:([a-z0-9][a-z0-9-]*)\}\}/.exec(state.src.slice(start, start + 120));
    if (!m) return false;
    if (!silent) {
      const token = state.push('citation', 'sup', 0);
      token.meta = { id: m[1] };
      token.content = m[1];
    }
    state.pos = start + m[0].length;
    return true;
  });

  md.renderer.rules.citation = function citationRender(tokens, idx, options, env) {
    const id = tokens[idx].meta.id;
    const source = sourcesById.get(id);
    if (!source) throw new Error(`unknown source id "${id}" in ${env.docId} — add it to src/data/sources.d/ or use an existing id`);
    if (!env.usedSources) env.usedSources = [];
    let n = env.usedSources.indexOf(id);
    if (n === -1) { n = env.usedSources.length; env.usedSources.push(id); }
    return `<sup class="citation"><a href="#/sources?focus=${encodeURIComponent(id)}" title="${escAttr(source.title)}" aria-label="来源 ${n + 1}：${escAttr(source.title)}">[${n + 1}]</a></sup>`;
  };

  md.renderer.rules.fence = function fenceRender(tokens, idx, options, env) {
    const token = tokens[idx];
    const info = (token.info || '').trim();
    const titleMatch = info.match(/(?:^|\s)title="([^"]*)"/);
    const title = titleMatch ? titleMatch[1] : '';
    let lang = info.replace(/(?:^|\s)title="[^"]*"/g, '').trim().split(/\s+/)[0] || 'text';
    lang = lang.replace(/^\{.*\}$/, '') || 'text';
    const rawLang = lang.toLowerCase();
    const label = LANG_LABELS[rawLang] || rawLang.toUpperCase();
    const { html, lang: hlLang } = safeHighlight(token.content, rawLang);
    env.codeBlocks = (env.codeBlocks || 0) + 1;
    env.codeLines = (env.codeLines || 0) + token.content.split('\n').length;
    return `<div class="codeblock" data-lang="${escAttr(label)}">` +
      `<div class="code-head"><span class="code-lang">${escHtml(label)}</span>${title ? `<span class="code-title">${escHtml(title)}</span>` : ''}` +
      `<button class="copy-btn" type="button" data-copy-code aria-label="复制这段代码" title="复制代码"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg><span>复制</span></button></div>` +
      `<pre tabindex="0"><code class="hljs language-${escAttr(hlLang)}">${html}</code></pre></div>\n`;
  };

  md.renderer.rules.link_open = function linkOpen(tokens, idx, options, env, self) {
    const href = tokens[idx].attrGet('href') || '';
    if (/^https?:\/\//i.test(href)) {
      tokens[idx].attrSet('target', '_blank');
      tokens[idx].attrSet('rel', 'noopener noreferrer');
      tokens[idx].attrJoin('class', 'ext-link');
    }
    return self.renderToken(tokens, idx, options);
  };

  md.renderer.rules.table_open = () => '<div class="table-wrap"><table>\n';
  md.renderer.rules.table_close = () => '</table></div>\n';

  return md;
}

function routeFor(kind, id) {
  if (kind === 'chapter') return `/chapter/${id}`;
  if (kind === 'lab') return `/lab/${id}`;
  if (id === 'roadmap') return '/roadmap';
  if (id === 'reference') return '/reference';
  return `/page/${id}`;
}

function collectDocMeta(tokens, env) {
  const outline = [];
  const chunks = [];
  let cur = { heading: '', anchor: '', parts: [] };
  let skipInlineAt = -1;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'heading_open') {
      const level = Number(t.tag.slice(1));
      const inline = tokens[i + 1] && tokens[i + 1].type === 'inline' ? tokens[i + 1] : null;
      const text = inline ? inlinePlain(inline).replace(/\s+/g, ' ').trim() : '';
      const id = t.attrGet('id') || '';
      if (level === 2 || level === 3) {
        outline.push({ level, text, id });
        if (level === 2) {
          if (cur.parts.length) chunks.push(cur);
          cur = { heading: text, anchor: id, parts: [text] };
        } else {
          cur.parts.push(' ' + text + ' ');
        }
      }
      if (inline) skipInlineAt = i + 1;
      continue;
    }
    if (i === skipInlineAt) { skipInlineAt = -1; continue; }
    if (t.type === 'inline') {
      const text = inlinePlain(t);
      if (text) cur.parts.push(text);
    } else if (t.type === 'fence' || t.type === 'code_block') {
      if (t.content) cur.parts.push(' ' + t.content + ' ');
    } else if (t.type === 'html_block') {
      const text = String(t.content || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      if (text) cur.parts.push(' ' + text + ' ');
    }
  }
  if (cur.parts.length) chunks.push(cur);
  const clean = s => s.replace(/\s+/g, ' ').trim();
  return {
    outline,
    chunks: chunks.map(c => ({ heading: clean(c.heading), anchor: c.anchor, text: clean(c.parts.join(' ')) })).filter(c => c.text.length > 0),
  };
}

const KIND_CN = {
  'official-doc': '官方文档', 'source-code': '内核源码', specification: '规范', standard: '标准',
  'project-doc': '项目文档', training: '系统培训', article: '技术文章', manual: 'man 页',
};

function sourceFooter(routeBase, usedIds, sourcesById, docKind = 'chapter') {
  if (!usedIds.length) return '';
  const title = docKind === 'lab' ? '实验依据' : docKind === 'page' ? '本页依据' : '本章依据';
  const items = usedIds.map((id, i) => {
    const s = sourcesById.get(id);
    return `<li id="cite-${escAttr(id)}"><span class="source-num">[${i + 1}]</span><div class="source-foot-main"><a class="source-foot-title" href="${escAttr(s.url)}" target="_blank" rel="noopener noreferrer">${escHtml(s.title)}</a><div class="source-foot-meta">${escHtml(s.publisher)} · ${escHtml(KIND_CN[s.kind] || s.kind)}</div><p class="source-foot-scope">${escHtml(s.scope)}</p><a class="source-foot-link" href="#/sources?focus=${encodeURIComponent(id)}">在来源库查看核验记录 →</a></div></li>`;
  }).join('\n');
  return `<section class="doc-sources" aria-labelledby="doc-sources-title">` +
    `<div class="section-eyebrow"><span>EVIDENCE BASE</span><span class="rule"></span><span>可回溯依据</span></div>` +
    `<h2 id="doc-sources-title">${title}</h2>` +
    `<p class="doc-sources-note">正文中的上标编号与下列资料一一对应。优先采用内核官方文档、规范与 v6.18 源码，其次为长期维护的培训材料、man 页与 LWN 技术文章。</p>` +
    `<ol class="source-foot-list">${items}</ol>` +
    `<p class="doc-sources-foot">阅读源码时请以 <a href="https://github.com/torvalds/linux/tree/v6.18" target="_blank" rel="noopener noreferrer">Linux v6.18</a> 或你的 BSP 内核树为准；不同版本 API 与文档路径可能变化。</p>` +
    `</section>`;
}

function processDoc(doc, md, sourcesById) {
  const env = {
    docId: doc.id, docKind: doc.kind, title: doc.title, sourceMap: null, sourcesById,
    usedSources: [], codeBlocks: 0, codeLines: 0, figureCount: 0, calloutCount: 0,
  };
  const tokens = md.parse(doc.body || '', env);
  const meta = collectDocMeta(tokens, env);
  let html = md.renderer.render(tokens, md.options, env);
  const routeBase = routeFor(doc.kind, doc.id);
  html = html.replace(/<h([23]) id="([^"]+)">([\s\S]*?)<\/h\1>/g, (m, lvl, id, inner) => {
    return `<h${lvl} id="${id}">${inner}<a class="heading-link" href="#${routeBase}?h=${encodeURIComponent(id)}" aria-label="本节链接" title="复制本节链接">#</a></h${lvl}>`;
  });
  const used = [...env.usedSources];
  return {
    html, sourcesHtml: sourceFooter(routeBase, used, sourcesById, doc.kind), outline: meta.outline, chunks: meta.chunks,
    usedSources: used,
    metrics: {
      codeBlocks: env.codeBlocks, codeLines: env.codeLines, callouts: env.calloutCount,
      figures: env.figureCount, chars: (doc.body || '').replace(/\s/g, '').length,
      chineseChars: ((doc.body || '').match(/[\u4e00-\u9fff]/g) || []).length,
      readingMinutes: Math.max(1, Math.round(((doc.body || '').match(/[\u4e00-\u9fff]/g) || []).length / 350 + env.codeLines / 45)),
    },
  };
}

async function readJSONMaybe(file, fallback = null) {
  try { return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')); } catch (e) { if (existsSync(file)) warn(null, `无法解析 ${path.relative(ROOT, file)}: ${e.message}`); return fallback; }
}

async function main() {
  const curriculum = JSON.parse((await readFile(path.join(ROOT, 'src/data/curriculum.json'), 'utf8')).replace(/^\uFEFF/, ''));
  const sourcesRaw = await loadSources(ROOT);
  const sources = sourcesRaw.sources;
  const sourcesById = new Map(sources.map(s => [s.id, s]));

  // Attach generated verification metadata when a report exists.
  let verificationReport = null;
  const reportPath = path.join(ROOT, 'verification/sources-report.json');
  if (existsSync(reportPath)) {
    try { verificationReport = JSON.parse((await readFile(reportPath, 'utf8')).replace(/^\uFEFF/, '')); } catch (e) { warn(null, `来源核验报告解析失败: ${e.message}`); }
  }
  if (verificationReport && verificationReport.results) {
    for (const s of sources) {
      const r = verificationReport.results[s.id];
      if (r) s.verification = r;
    }
  }

  // Verify all source ids are unique already enforced; check URL duplicates (warn only).
  const urlCount = new Map();
  for (const s of sources) urlCount.set(s.url, (urlCount.get(s.url) || 0) + 1);
  for (const [url, n] of urlCount) if (n > 1) warn(null, `来源 URL 重复 ${n} 次: ${url}`);

  const md = buildRenderer(sourcesById, new Map());
  const allDocs = [];
  const quizMap = {};
  const searchIndex = [];
  const seenSlugs = new Set();

  const compile = async (kind, meta, bodyFile, missingMessage) => {
    let body = '';
    let present = true;
    try { body = await readFile(bodyFile, 'utf8'); } catch { present = false; }
    if (!present) {
      warn(meta.id, missingMessage);
      body = `> 本章正在编写中。\n\n内容将围绕：${(meta.objectives || []).map(o => `**${o}**`).join('；')}。`;
    }
    body = body.replace(/\r\n/g, '\n').trim() + '\n';
    // Ignore fenced code (shell comments start with "#", which is not an H1) for prose warnings.
    const proseOnly = body.replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '');
    if (/\bTODO\b|待补充|占位内容|Lorem ipsum/i.test(proseOnly)) warn(meta.id, '正文仍含 TODO/待补充/占位标记');
    if (/^#\s/m.test(proseOnly)) warn(meta.id, '正文中出现 H1（#）；章节标题由页面生成，正文请从 ## 开始');
    let processed;
    try {
      processed = processDoc({ id: meta.id, kind, title: meta.title, body }, md, sourcesById);
    } catch (e) {
      error(meta.id, e.message);
      processed = { html: `<div class="callout callout-danger"><div class="callout-head"><span class="callout-label">构建失败</span></div><div class="callout-body"><p>${escHtml(e.message)}</p></div></div>`, sourcesHtml: '', outline: [], chunks: [], usedSources: [], metrics: { codeBlocks: 0, codeLines: 0, callouts: 0, figures: 0, chars: 0, chineseChars: 0, readingMinutes: 1 } };
    }
    const { html, sourcesHtml, outline, usedSources, metrics } = processed;
    const route = routeFor(kind, meta.id);
    const docOut = {
      ...meta, kind, route, html, sourcesHtml, outline, sourceIds: usedSources,
      metrics,
      ...(meta.id === 'reference' ? {} : {}),
    };
    allDocs.push(docOut);
    for (const c of processed.chunks) {
      searchIndex.push({ docId: meta.id, docKind: kind, route, anchor: c.anchor, heading: c.heading, text: c.text });
    }
    if (!present) return docOut;
    if (kind !== 'page' && usedSources.length < 3) warn(meta.id, `引用来源仅 ${usedSources.length} 个（建议至少 3 个）`);
    // Validate internal links in the rendered content (excluding the sources page markers).
    const hrefRe = /href="#(\/[^"]*)"/g;
    let m;
    while ((m = hrefRe.exec(html + sourcesHtml))) {
      const h = m[1];
      if (h.startsWith('/sources')) continue;
      if (h.startsWith('/chapter/') || h.startsWith('/lab/') || h.startsWith('/page/') || h === '/labs' || h === '/roadmap' || h === '/reference' || h === '/') continue;
      warn(meta.id, `疑似无效页内链接 href="#${h}"；站内链接请使用 #/chapter/<id> 或 #/lab/<id>`);
    }
    return docOut;
  };

  // Chapters
  for (const ch of curriculum.chapters) {
    const quiz = await readJSONMaybe(path.join(ROOT, `src/data/quizzes/${ch.id}.json`));
    if (quiz) {
      const problems = validateQuiz(quiz, ch.id);
      problems.forEach(p => warn(ch.id, p));
      quizMap[ch.id] = quiz;
    } else if (!CHECK) warn(ch.id, '缺少自测题 src/data/quizzes/<id>.json');
    if (CHECK && ONLY && ch.id !== ONLY) continue;
    const file = path.join(ROOT, `src/content/chapters/${ch.id}.md`);
    const doc = await compile('chapter', ch, file, '正文文件缺失（构建占位内容）');
    if (CHECK && ONLY) {
      if (quiz) log(`  ✓ 自测题：${quiz.questions?.length || 0} 题`);
      const s = doc.sourceIds;
      log(`  ✓ 来源：${s.length} 个 → ${s.map(id => id).join(', ') || '（无）'}`);
      log(`  ✓ 规模：${doc.metrics.chineseChars} 汉字 · ${doc.metrics.codeBlocks} 个代码块 · ${doc.metrics.callouts} 个提示框 · ${doc.metrics.figures} 个图注 · 约 ${doc.metrics.readingMinutes} 分钟`);
    }
  }

  // Labs
  const labDocs = [];
  for (const lab of curriculum.labs) {
    if (CHECK && ONLY) continue;
    const file = path.join(ROOT, `src/content/labs/${lab.id}.md`);
    const doc = await compile('lab', lab, file, '实验正文缺失（构建占位内容）');
    labDocs.push(doc);
  }

  // Pages
  const pageDocs = [];
  for (const page of curriculum.pages) {
    if (CHECK && ONLY) continue;
    const file = path.join(ROOT, `src/content/pages/${page.id}.md`);
    const doc = await compile('page', page, file, '页面正文缺失（构建占位内容）');
    pageDocs.push(doc);
  }

  // Re-check internal links against known routes after all docs are loaded.
  const validRoutes = new Set(['/', '/labs', '/sources', '/roadmap', '/reference', ...typeRoutes('chapter', curriculum.chapters), ...typeRoutes('lab', curriculum.labs)]);
  for (const doc of [...allDocs, ...labDocs, ...pageDocs]) {
    const hrefRe = /href="#(\/[^"?]*)/g;
    let m;
    while ((m = hrefRe.exec(doc.html + (doc.sourcesHtml || '')))) {
      if (!validRoutes.has(m[1])) warn(doc.id, `站内链接目标不存在：${m[1]}`);
    }
  }

  // Quiz strictness / correctness for selected docs.
  if (CHECK && ONLY) {
    const ch = curriculum.chapters.find(c => c.id === ONLY);
    if (!ch) { error(ONLY, '该章节 id 不在 curriculum.json 中'); }
    else if (!quizMap[ch.id]) error(ch.id, '缺少自测题文件');
    if (!existsSync(path.join(ROOT, `src/content/chapters/${ONLY}.md`))) error(ONLY, '正文文件不存在');
    reportAndExit();
    return;
  }

  // Load auxiliary data.
  const glossary = await readJSONMaybe(path.join(ROOT, 'src/data/glossary.json'), []);
  const troubleshooting = await readJSONMaybe(path.join(ROOT, 'src/data/troubleshooting.json'), []);
  const roadmapExtra = await readJSONMaybe(path.join(ROOT, 'src/data/roadmap.json'), {});
  const roadmap = { routes: curriculum.routes, ...roadmapExtra };

  // Stats and completeness checks.
  const chaptersOut = allDocs.filter(d => d.kind === 'chapter');
  const pagesOut = allDocs.filter(d => d.kind === 'page');
  const missingChapters = curriculum.chapters.filter(c => !existsSync(path.join(ROOT, `src/content/chapters/${c.id}.md`))).map(c => c.id);
  const missingLabs = curriculum.labs.filter(c => !existsSync(path.join(ROOT, `src/content/labs/${c.id}.md`))).map(c => c.id);
  const missingQuizzes = curriculum.chapters.filter(c => !quizMap[c.id]).map(c => c.id);
  if (STRICT) {
    for (const id of missingChapters) error(id, 'strict: 章节正文缺失');
    for (const id of missingLabs) error(id, 'strict: 实验正文缺失');
    for (const id of missingQuizzes) error(id, 'strict: 自测题缺失');
    for (const c of curriculum.chapters) {
      const d = chaptersOut.find(x => x.id === c.id);
      if (d && d.metrics.chineseChars < 1200) error(c.id, `strict: 正文过短（${d.metrics.chineseChars} 汉字）`);
      if (d && d.sourceIds.length < 3) error(c.id, `strict: 来源少于 3 个`);
      const q = quizMap[c.id];
      if (q && q.questions?.length < 3) error(c.id, `strict: 自测题少于 3 道`);
    }
    const cited = new Set([...chaptersOut, ...labDocs, ...pagesOut].flatMap(d => d.sourceIds));
    if (verificationReport?.results) {
      for (const id of cited) {
        const r = verificationReport.results[id];
        if (!r || !r.ok) error(null, `strict: 引用来源未通过链接核验: ${id}${r ? ` (${r.httpStatus || r.note || ''})` : ''}`);
      }
    } else {
      error(null, 'strict: 尚未生成 verification/sources-report.json，请先运行 npm run verify-sources');
    }
  }

  const totalCodeBlocks = [...chaptersOut, ...labDocs, ...pagesOut].reduce((a, d) => a + (d.metrics.codeBlocks || 0), 0);
  const totalChars = [...chaptersOut].reduce((a, d) => a + (d.metrics.chineseChars || 0), 0);
  const stats = {
    chapters: curriculum.chapters.length,
    stages: curriculum.stages.length,
    labs: curriculum.labs.length,
    sources: sources.length,
    citedSources: new Set([...chaptersOut, ...labDocs, ...pagesOut].flatMap(d => d.sourceIds)).size,
    codeBlocks: totalCodeBlocks,
    chineseChars: totalChars,
    quizzes: Object.keys(quizMap).length,
    glossaryTerms: glossary.length,
    labsReady: curriculum.labs.length - missingLabs.length,
    chaptersReady: curriculum.chapters.length - missingChapters.length,
  };

  // Attach sources map and stats for client.
  const quizOut = {};
  for (const c of curriculum.chapters) if (quizMap[c.id]) quizOut[c.id] = quizMap[c.id];

  const data = {
    meta: { ...curriculum.meta, buildDate: BUILD_DATE },
    stages: curriculum.stages,
    chapters: chaptersOut.sort((a, b) => a.order - b.order),
    labs: labDocs.sort((a, b) => a.order - b.order),
    pages: pagesOut,
    sources,
    sourceKinds: { 'official-doc': '内核/项目官方文档', 'source-code': '内核源码', specification: '规范/标准', standard: '标准', 'project-doc': '项目官方文档', training: '系统培训', article: '技术文章', manual: 'man 页' },
    quizzes: quizOut,
    glossary,
    troubleshooting,
    roadmap,
    searchIndex,
    stats,
    verification: verificationReport ? { checkedAt: verificationReport.checkedAt, total: verificationReport.total, ok: verificationReport.ok, failed: verificationReport.failed } : null,
    additions: sourcesRaw.additions,
  };

  // Helper diagnostics output.
  if (CHECK) {
    printDiagnostics();
    reportAndExit();
    return;
  }

  // Write assets.
  await mkdir(path.join(ROOT, 'assets'), { recursive: true });
  const css = await readFile(path.join(ROOT, 'src/assets/styles.css'), 'utf8');
  const js = await readFile(path.join(ROOT, 'src/assets/app.js'), 'utf8');
  let template;
  try { template = await readFile(path.join(ROOT, 'src/index.template.html'), 'utf8'); }
  catch { template = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>嵌入式 Linux 全景手册</title><link rel="stylesheet" href="assets/styles.css"></head><body><div id="app"></div><script src="assets/content.js"></script><script src="assets/app.js"></script></body></html>'; }
  const dataJson = JSON.stringify(data).replace(/</g, '\\u003c');
  const version = createHash('sha1').update(css + js + dataJson).digest('hex').slice(0, 10);
  await writeFile(path.join(ROOT, 'assets/styles.css'), css);
  await writeFile(path.join(ROOT, 'assets/app.js'), js);
  await writeFile(path.join(ROOT, 'assets/content.js'), `/* Generated by tools/build.mjs — do not edit. */\nwindow.__EL_DATA__ = ${dataJson};\n`);
  const html = template.replaceAll('__ASSET_VERSION__', version).replaceAll('__BUILD_DATE__', BUILD_DATE);
  await writeFile(path.join(ROOT, 'index.html'), html);

  if (existsSync(path.join(ROOT, 'src/assets/fonts'))) {
    await mkdir(path.join(ROOT, 'assets/fonts'), { recursive: true });
    for (const f of await readdir(path.join(ROOT, 'src/assets/fonts'))) {
      await copyFile(path.join(ROOT, 'src/assets/fonts', f), path.join(ROOT, 'assets/fonts', f));
    }
  }

  printDiagnostics();
  log(`\n构建完成 → index.html · ${stats.chaptersReady}/${stats.chapters} 章 · ${stats.labsReady}/${stats.labs} 实验 · ${stats.sources} 个来源 · ${stats.codeBlocks} 个代码块 · ${stats.chineseChars.toLocaleString()} 汉字 · v${version}`);
  if (errors.length) process.exitCode = 1;
}

function validateQuiz(quiz, id) {
  const problems = [];
  if (!quiz || !Array.isArray(quiz.questions)) return [`自测题 ${id}: 缺少 questions 数组`];
  if (quiz.questions.length < 3) problems.push(`自测题 ${id}: 只有 ${quiz.questions.length} 题（至少 3 题）`);
  quiz.questions.forEach((q, i) => {
    if (!q.q || typeof q.q !== 'string') problems.push(`自测题 ${id}[${i + 1}]: 缺少题干 q`);
    if (!Array.isArray(q.options) || q.options.length !== 4) problems.push(`自测题 ${id}[${i + 1}]: options 必须为 4 项`);
    if (!Number.isInteger(q.answer) || q.answer < 0 || q.answer > 3) problems.push(`自测题 ${id}[${i + 1}]: answer 必须是 0–3 的整数`);
    if (!q.explain || typeof q.explain !== 'string') problems.push(`自测题 ${id}[${i + 1}]: 缺少 explain`);
    if (q.options && new Set(q.options).size !== q.options.length) problems.push(`自测题 ${id}[${i + 1}]: 选项重复`);
  });
  return problems;
}

function typeRoutes(kind, items) { return items.map(x => routeFor(kind, x.id)); }

function printDiagnostics() {
  if (warnings.length) {
    log(`\n提示 / 警告（${warnings.length}）`);
    for (const w of warnings) log(`  ~ ${w.doc ? `[${w.doc}] ` : ''}${w.message}`);
  }
  if (errors.length) {
    log(`\n错误（${errors.length}）`);
    for (const e of errors) log(`  ✗ ${e.doc ? `[${e.doc}] ` : ''}${e.message}`);
  } else {
    log('\n校验通过：未发现阻断性问题。');
  }
}
function reportAndExit() { printDiagnostics(); if (errors.length) process.exitCode = 1; }

await main();
