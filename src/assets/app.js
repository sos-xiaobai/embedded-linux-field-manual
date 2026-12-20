/* 嵌入式 Linux 全景手册 — client runtime (no dependencies, works from file://) */
(function () {
  'use strict';

  const DATA = window.__EL_DATA__;
  if (!DATA) { document.getElementById('app').textContent = '数据文件 assets/content.js 未加载。'; return; }

  const STORE_KEY = 'el-manual:progress:v1';
  const THEME_KEY = 'el-manual:theme';
  const CHAPTERS = DATA.chapters || [];
  const LABS = DATA.labs || [];
  const PAGES = DATA.pages || [];
  const STAGES = DATA.stages || [];
  const SOURCES = DATA.sources || [];
  const SOURCE_MAP = new Map(SOURCES.map(s => [s.id, s]));
  const CHAPTER_MAP = new Map(CHAPTERS.map(c => [c.id, c]));
  const LAB_MAP = new Map(LABS.map(l => [l.id, l]));
  const PAGE_MAP = new Map(PAGES.map(p => [p.id, p]));
  const STAGE_MAP = new Map(STAGES.map(s => [s.id, s]));
  const DOC_MAP = new Map([...CHAPTERS, ...LABS, ...PAGES].map(d => [d.id, d]));
  const QUIZZES = DATA.quizzes || {};
  const REDUCED = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');

  /* ------------------------------------------------------------------ */
  /*  icons + escaping                                                   */
  /* ------------------------------------------------------------------ */
  const ICON = {
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    moon: '<path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11Z"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    arrowLeft: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
    upRight: '<path d="M7 17 17 7M8 7h9v9"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    layers: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 13 9 5 9-5"/><path d="m3 18 9 5 9-5"/>',
    book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21.5v-16Z"/><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/>',
    route: '<circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M8 19h2a4 4 0 0 0 4-4V9a4 4 0 0 1 4-4"/>',
    flask: '<path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3"/><path d="M7.5 15h9"/>',
    library: '<path d="M4 19V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14"/><path d="M4 19h16M8 7h8M8 11h8"/>',
    printer: '<path d="M7 8V3h10v5M7 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2"/><rect x="7" y="14" width="10" height="7" rx="1"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.2 1.2"/><path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.2-1.2"/>',
    shield: '<path d="M12 3 4 6v6c0 4.5 3.2 7.7 8 9 4.8-1.3 8-4.5 8-9V6l-8-3Z"/><path d="m9 12 2 2 4-4"/>',
    cpu: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
    circle: '<circle cx="12" cy="11" r="8"/><path d="M12 15v2"/>',
    terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/>',
    bookmark: '<path d="M6 3h12v18l-6-4-6 4V3Z"/>',
    spark: '<path d="m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3ZM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16Z"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
  };
  function icon(name, cls) {
    return `<svg${cls ? ` class="${cls}"` : ''} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name] || ''}</svg>`;
  }
  function brandMark(cls) {
    return `<svg${cls ? ` class="${cls}"` : ''} viewBox="0 0 40 40" aria-hidden="true"><rect width="40" height="40" rx="9" fill="#18231e"/><path d="M10 13h20M10 20h13M10 27h20" stroke="#f3efe5" stroke-width="2.4" stroke-linecap="round"/><circle cx="28" cy="20" r="3" fill="#d95f36"/><path d="M10 34.5h20" stroke="#d95f36" stroke-width="1.3" stroke-linecap="round" opacity=".65"/></svg>`;
  }
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, ch => ESC[ch]); }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
  function stripTags(s) { return String(s || '').replace(/<[^>]*>/g, ''); }
  function kindCn(kind) { return (DATA.sourceKinds && DATA.sourceKinds[kind]) || kind; }
  function stageOf(doc) { return STAGE_MAP.get(doc.stage) || { color: '#b84a2b', name: '', shortName: '', code: '' }; }
  function chapterLabel(ch) { return `${pad2(ch.order)} · ${ch.shortTitle || ch.title}`; }
  function docKindLabel(doc) { if (doc.kind === 'lab') return '实验'; if (doc.kind === 'page') return doc.id === 'roadmap' ? '学习路线' : '工程速查'; return '章节'; }
  function titleWithBreak(text) { return esc(text).replace('：', '：<br class="title-break">'); }

  /* ------------------------------------------------------------------ */
  /*  progress store                                                    */
  /* ------------------------------------------------------------------ */
  const DEFAULT_STORE = { completedChapters: [], completedLabs: [], lastVisited: null };
  let store = loadStore();

  function loadStore() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return { ...DEFAULT_STORE };
      return {
        completedChapters: Array.isArray(raw.completedChapters) ? raw.completedChapters.filter(id => CHAPTER_MAP.has(id)) : [],
        completedLabs: Array.isArray(raw.completedLabs) ? raw.completedLabs.filter(id => LAB_MAP.has(id)) : [],
        lastVisited: raw.lastVisited && (CHAPTER_MAP.has(raw.lastVisited.id) || LAB_MAP.has(raw.lastVisited.id)) ? raw.lastVisited : null,
      };
    } catch (e) { return { ...DEFAULT_STORE }; }
  }
  function saveStore() { try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch (e) {} }
  function isDone(kind, id) { return (kind === 'chapter' ? store.completedChapters : store.completedLabs).includes(id); }
  function recordVisit(kind, id) {
    store.lastVisited = { kind, id, at: Date.now() };
    saveStore();
  }
  function nextUnfinishedChapter() {
    return CHAPTERS.find(c => !isDone('chapter', c.id)) || null;
  }
  function getResumeChapter() {
    const last = store.lastVisited;
    if (last && last.kind === 'chapter' && CHAPTER_MAP.has(last.id) && !isDone('chapter', last.id)) return CHAPTER_MAP.get(last.id);
    return nextUnfinishedChapter() || CHAPTER_MAP.get(CHAPTERS[0] && CHAPTERS[0].id) || null;
  }
  function nextChapterAfter(id) {
    const idx = CHAPTERS.findIndex(c => c.id === id);
    if (idx < 0) return null;
    return CHAPTERS[idx + 1] || null;
  }

  /* ------------------------------------------------------------------ */
  /*  shared chrome                                                     */
  /* ------------------------------------------------------------------ */
  function sidebarHTML(route) {
    const done = new Set(store.completedChapters);
    const total = CHAPTERS.length;
    const pct = total ? Math.round(done.size / total * 100) : 0;
    const next = nextUnfinishedChapter();
    const resume = getResumeChapter();
    const progHref = next && resume ? `#/chapter/${resume.id}` : '#/roadmap';
    const stageBlocks = STAGES.map(stage => {
      const chs = CHAPTERS.filter(c => c.stage === stage.id);
      const sdone = chs.filter(c => done.has(c.id)).length;
      return `<div class="stage-nav" style="--stage-color:${esc(stage.color)}">
        <div class="stage-nav-head"><span class="stage-nav-code">${esc(stage.code)}</span><span>${esc(stage.shortName)}</span><span class="count">${sdone}/${chs.length}</span></div>
        <div class="stage-nav-list">${chs.map(ch => `<a class="chapter-link${route.path === `/chapter/${ch.id}` ? ' is-active' : ''}${done.has(ch.id) ? ' is-done' : ''}" data-side-chapter="${ch.id}" href="#/chapter/${ch.id}" title="${esc(ch.title)}"><span class="num">${pad2(ch.order)}</span><span class="ttl">${esc(ch.shortTitle || ch.title)}</span><span class="done-dot">${icon('check')}</span></a>`).join('')}</div>
      </div>`;
    }).join('');
    const active = p => route.path === p ? ' is-active' : '';
    return `<aside class="sidebar" id="sidebar" aria-label="手册目录">
      <a class="brand" href="#/" aria-label="嵌入式 Linux 全景手册 · 总览">
        ${brandMark('brand-mark')}
        <span class="brand-text"><span class="brand-en">Embedded Linux</span><span class="brand-name">全景手册</span></span>
        <span class="brand-edition">${esc(DATA.meta.edition)}</span>
      </a>
      <div class="side-scroll">
        <div class="side-label"><span>开始</span><span class="rule"></span></div>
        <a class="side-link${active('/')}" href="#/">${icon('layers', 'ico')}<span>总览</span><span class="tail">HOME</span></a>
        <a class="side-link${active('/roadmap')}" href="#/roadmap">${icon('route', 'ico')}<span>学习路线</span><span class="tail">ROADMAP</span></a>
        <div class="side-label"><span>课程 · ${total} 章</span><span class="rule"></span></div>
        ${stageBlocks}
        <div class="side-label"><span>工具</span><span class="rule"></span></div>
        <a class="side-link${active('/labs')}" href="#/labs">${icon('flask', 'ico')}<span>实验手册</span><span class="tail">${LABS.length} LABS</span></a>
        <a class="side-link${active('/reference')}" href="#/reference">${icon('terminal', 'ico')}<span>工程速查</span><span class="tail">REF</span></a>
        <a class="side-link${active('/sources')}" href="#/sources">${icon('library', 'ico')}<span>来源库</span><span class="tail">${SOURCES.length}</span></a>
      </div>
      <div class="side-foot">
        <div id="side-progress-slot">${sideProgressHTML(done.size, total, pct, next, resume, progHref)}</div>
        <div class="side-foot-links"><a href="#/sources">核验记录</a><a href="VERIFICATION.md" target="_blank" rel="noopener">验证报告</a><a href="README.md" target="_blank" rel="noopener">使用说明</a></div>
      </div>
    </aside>
    <div class="nav-backdrop" data-close-nav aria-hidden="true"></div>`;
  }
  function sideProgressHTML(doneCount, total, pct, next, resume, href) {
    const sub = next ? `下一章 · ${esc(next.shortTitle || next.title)}` : '全部章节已完成';
    return `<a class="progress-card" href="${href}" aria-label="学习进度 ${doneCount}/${total} 章，${next ? '继续学习' : '查看学习路线'}">
      <span class="progress-ring" style="--p:${pct}"><span>${pct}%</span></span>
      <span class="progress-copy"><small>LEARNING PROGRESS</small><strong>${doneCount} / ${total} 章</strong><em>${sub}</em></span>
    </a>`;
  }
  function topbarHTML(route, crumb) {
    const searchLabel = IS_MAC ? '⌘ K' : 'Ctrl K';
    return `<header class="topbar">
      <button class="menu-btn" type="button" data-menu-toggle aria-label="打开目录" aria-controls="sidebar" aria-expanded="false">${icon('menu')}</button>
      <div class="topbar-crumb"><a class="crumb-home" href="#/">总览</a><span class="sep">/</span><span class="current">${esc(crumb)}</span></div>
      <div class="topbar-spacer"></div>
      <div class="topbar-actions">
        <button class="icon-btn search-trigger" type="button" data-open-search aria-label="搜索全站（${searchLabel}）" title="搜索章节与知识点">${icon('search')}<span class="label">搜索</span><kbd>${searchLabel}</kbd></button>
        <button class="icon-btn theme-btn" type="button" data-theme-toggle aria-label="切换明暗主题" title="切换明暗主题">${icon('moon', 'moon')}${icon('sun', 'sun')}</button>
      </div>
      <div class="reading-progress" aria-hidden="true"><span id="reading-progress-fill"></span></div>
    </header>`;
  }
  function footerHTML() {
    return `<footer class="site-footer">
      <div>
        <div class="foot-brand">${brandMark()}<span>嵌入式 Linux 全景手册</span></div>
        <p class="foot-note">为有 STM32 裸机经验的驱动工程师编写。以 Linux 6.18 LTS 为基线，优先引用内核官方文档、规范、v6.18 源码与长期维护的培训材料；代码与硬件相关示例均标出边界。</p>
        <div class="foot-meta">FIELD MANUAL · EDITION ${esc(DATA.meta.edition)} · KERNEL ${esc(DATA.meta.kernelBaseline)} · VERIFIED ${esc(DATA.meta.verifiedAt)}</div>
      </div>
      <div>
        <div class="foot-links"><a href="#/roadmap">学习路线</a><a href="#/labs">实验手册</a><a href="#/reference">工程速查</a><a href="#/sources">来源库</a><a href="VERIFICATION.md" target="_blank" rel="noopener">验证记录</a><a href="README.md" target="_blank" rel="noopener">使用说明</a></div>
        <div class="foot-meta" style="text-align:right">非官方学习资料 · 遇到差异请以目标 BSP 源码与数据手册为准</div>
      </div>
    </footer>`;
  }
  function shellHTML(route, crumb, content) {
    return `<div class="app-shell">${sidebarHTML(route)}
      <div class="shell-main">${topbarHTML(route, crumb)}<div class="view-wrap"><main id="main" tabindex="-1">${content}</main></div>${footerHTML()}</div>
    </div>`;
  }

  /* ------------------------------------------------------------------ */
  /*  small HTML helpers                                                */
  /* ------------------------------------------------------------------ */
  function difficultyDots(n) {
    return `<span class="diff-dots" aria-hidden="true">${[1, 2, 3].map(i => `<i${i <= n ? ' class="on"' : ''}></i>`).join('')}</span>`;
  }
  function prereqLinks(ch) {
    if (!ch.prereqs || !ch.prereqs.length) return '<span class="meta-item"><span>无前置 · 可从本章开始</span></span>';
    return `<span class="meta-item"><span>前置</span>${ch.prereqs.map(id => { const c = CHAPTER_MAP.get(id); return c ? `<a class="pre-link" href="#/chapter/${c.id}">${pad2(c.order)}</a>` : ''; }).join('')}</span>`;
  }
  function chapterMetaHTML(ch) {
    return `<div class="doc-meta">
      <span class="meta-item"><span class="diff-dots-wrap">${difficultyDots(ch.difficulty)}</span><span>难度 ${ch.difficulty}/3</span></span>
      <span class="sep">·</span>
      <span class="meta-item">${icon('clock')}<span>约 ${ch.minutes} 分钟</span></span>
      <span class="sep">·</span>
      ${prereqLinks(ch)}
      <span class="sep">·</span>
      <span class="meta-item"><span>基线 ${esc(DATA.meta.kernelBaseline)}</span></span>
    </div>${ch.tags && ch.tags.length ? `<div class="doc-tags">${ch.tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}`;
  }
  function completeButtonHTML(kind, id, cls) {
    const done = isDone(kind, id);
    const label = done ? (kind === 'chapter' ? '已完成' : '实验已完成') : (kind === 'chapter' ? '标记为已完成' : '标记实验完成');
    return `<button class="btn btn-complete${cls ? ' ' + cls : ''}${done ? ' is-done' : ''}" type="button" data-complete-${kind}="${id}" aria-pressed="${done ? 'true' : 'false'}">${icon(done ? 'check' : 'circle')}<span>${label}</span></button>`;
  }
  function breadcrumbHTML(items) {
    return `<nav class="doc-breadcrumb" aria-label="面包屑">${items.map((it, i) => `${i ? '<span class="sep">/</span>' : ''}${it.href ? `<a href="${it.href}">${esc(it.label)}</a>` : `<span>${esc(it.label)}</span>`}`).join('')}</nav>`;
  }

  /* ------------------------------------------------------------------ */
  /*  HOME                                                              */
  /* ------------------------------------------------------------------ */
  const STACK_LAYERS = [
    { id: 'user', idx: 'L6', name: '用户空间', hint: 'app · shell · systemd · wpa_supplicant', desc: '真正发起系统调用的一方。驱动定义的接口最终要能被它稳定、可观测地使用；ABI 一旦许下，就很难收回。', links: ['12-kernel-interfaces', '02-boot', '23-wifi'] },
    { id: 'abi', idx: 'L5', name: '系统调用边界', hint: 'syscall ABI · VFS · netlink · ioctl', desc: '用户态与内核态之间唯一的正式入口。参数校验、错误码、结构体布局与向后兼容性，都在这里成为契约。', links: ['12-kernel-interfaces', '06-char-device', '15-vfs'] },
    { id: 'core', idx: 'L4', name: '内核核心', hint: 'scheduler · VM · VFS · networking', desc: '把 CPU、内存、文件与数据包抽象成系统资源。驱动很少“直接调内核核心”，而是通过子系统接口与它相遇。', links: ['13-scheduler', '14-vm', '15-vfs', '22-networking'] },
    { id: 'driver', idx: 'L3', name: '驱动框架', hint: 'device model · bus · IRQ · DMA · PM', desc: '驱动工程师的主战场：设备怎样被匹配、资源怎样申请、并发与睡眠边界怎样划、出错后怎样完整回滚。', links: ['07-device-model', '08-interrupts', '09-concurrency', '10-memory-dma', '11-time-pm'] },
    { id: 'subsystem', idx: 'L2', name: '外设子系统', hint: 'GPIO · I2C/SPI · IIO · DRM · V4L2 · netdev', desc: '每个子系统把一类外设的共同模式沉淀为框架。读懂框架的“约定”，比背某个 SoC 的寄存器更有复用价值。', links: ['17-gpio-pinctrl', '18-i2c-spi-regmap', '19-input-iio', '20-audio-display', '21-camera-v4l2', '22-networking', '23-wifi', '24-usb'] },
    { id: 'hw', idx: 'L1', name: '硬件与固件', hint: 'SoC · GIC · PHY · sensor · flash · firmware', desc: '物理世界与固件契约：时钟、复位、引脚复用、时序、总线、固件加载。软件再优雅，也要在这里兑现。', links: ['02-boot', '04-devicetree', '11-time-pm', '18-i2c-spi-regmap', '24-usb'] },
  ];
  const BRIDGES = [
    { from: '寄存器直写', to: '资源 + 子系统模型', title: '外设不再“直接属于你”', body: '裸机里，你同时拥有引脚、时钟、寄存器和中断。Linux 里，这些资源先在设备树里声明，再由子系统按约定分配给你；驱动只负责“这个设备特有的那部分”。', foot: '从 04 设备树、07 设备模型开始', href: '#/chapter/07-device-model', no: '01' },
    { from: 'NVIC 向量表', to: 'GIC → irqdomain → handler', title: '中断不再是一个函数指针', body: '中断线要先经过中断控制器与 irqdomain 映射成 Linux IRQ 号，再经由 generic IRQ 分发。硬中断上半部要短、要原子；会睡眠的工作交给线程化 handler 或工作队列。', foot: '从 08 中断子系统开始', href: '#/chapter/08-interrupts', no: '02' },
    { from: 'while (1) 主循环', to: '抢占 + 多核 + 多种上下文', title: '并发成为默认前提', body: '即使在单核上，进程上下文也可能被中断、软中断、工作队列和另一个 CPU 同时打断。先问“谁可能同时访问”，再问“这里能不能睡”，最后才选锁。', foot: '从 09 并发与同步开始', href: '#/chapter/09-concurrency', no: '03' },
  ];

  function homeHTML() {
    const stats = DATA.stats || {};
    const doneCount = store.completedChapters.length;
    const allDone = doneCount >= CHAPTERS.length && CHAPTERS.length > 0;
    const resume = getResumeChapter();
    const resumeHref = allDone ? '#/roadmap' : (resume ? `#/chapter/${resume.id}` : '#/roadmap');
    const resumeLabel = allDone ? '30 章已完成 · 回看学习路线' : (doneCount > 0 ? (resume ? `继续学习 · 第 ${pad2(resume.order)} 章` : '继续学习') : '从第 1 章开始');
    const last = store.lastVisited;
    const lastDoc = last && DOC_MAP.get(last.id);
    const lastLink = lastDoc ? (lastDoc.kind === 'chapter' ? `#/chapter/${lastDoc.id}` : `#/lab/${lastDoc.id}`) : null;
    const lastNote = lastDoc ? `<a class="hero-note" href="${lastLink}">${icon('bookmark')}<span>上次读到：${lastDoc.kind === 'chapter' ? `第 ${pad2(lastDoc.order)} 章 ` : '实验 '}${esc(lastDoc.shortTitle || lastDoc.title)} · 继续</span><span class="arrow">→</span></a>` : `<span class="hero-note">${icon('shield')}<span>以 Linux 6.18 LTS 为基线 · 资料核验于 ${esc(DATA.meta.verifiedAt)}</span></span>`;

    const stageClasses = { foundation: '', core: '', system: '', subsystems: ' wide', reliability: ' narrow', architecture: ' narrow' };
    const stageCards = STAGES.map(stage => {
      const chs = CHAPTERS.filter(c => c.stage === stage.id);
      const done = chs.filter(c => isDone('chapter', c.id)).length;
      const pct = chs.length ? Math.round(done / chs.length * 100) : 0;
      const minutes = chs.reduce((a, c) => a + c.minutes, 0);
      return `<article class="stage-card${stageClasses[stage.id] || ''}" style="--sc:${esc(stage.color)}" aria-labelledby="stage-${stage.id}-title">
        <div class="stage-top"><span class="stage-badge"><span class="bar"></span>${esc(stage.code)} / ${esc(stage.eyebrow)}</span><span class="stage-count">${done}/${chs.length} DONE</span></div>
        <div class="stage-eyebrow">${esc(stage.eyebrow)}</div>
        <h3 id="stage-${stage.id}-title">${esc(stage.name)}</h3>
        <p>${esc(stage.summary)}</p>
        <div class="stage-progress"><span style="width:${pct}%"></span></div>
        <div class="stage-chapters">${chs.map(ch => `<a class="stage-ch-link${isDone('chapter', ch.id) ? ' is-done' : ''}" href="#/chapter/${ch.id}"><span class="n">${pad2(ch.order)}</span><span class="t">${esc(ch.shortTitle || ch.title)}</span><span class="ok">${icon('check')}</span></a>`).join('')}</div>
        <div class="stage-foot"><span>${chs.length} 章 · 约 ${Math.round(minutes / 60 * 10) / 10} 小时${done ? ` · 已完成 ${done}` : ''}</span><a href="#/roadmap">路线 →</a></div>
      </article>`;
    }).join('');

    const symptoms = (DATA.troubleshooting || []).map(item => {
      const primary = CHAPTER_MAP.get(item.primary) || CHAPTER_MAP.get((item.chapterIds || [])[0]);
      if (!primary) return '';
      const ids = item.chapterIds && item.chapterIds.length ? item.chapterIds : [primary.id];
      return `<a class="symptom-item" href="#/chapter/${primary.id}">
        <span class="s-arrow" aria-hidden="true">↗</span>
        <span class="symptom-main"><strong>${esc(item.symptom)}</strong><span>${esc(item.hint)}</span><span class="symptom-tags">${ids.slice(0, 4).map((id, i) => { const c = CHAPTER_MAP.get(id); return c ? `<em${i === 0 ? ' class="hot"' : ''}>${pad2(c.order)} ${esc(c.shortTitle || c.title)}</em>` : ''; }).join('')}</span></span>
      </a>`;
    }).join('');

    const routes = (DATA.roadmap && DATA.roadmap.routes || []).map(r => {
      const done = (r.order || []).filter(id => isDone('chapter', id)).length;
      return `<a class="route-card" href="#/roadmap#route-${esc(r.id)}" data-route-anchor="${esc(r.id)}">
        <div class="r-top"><span class="r-eyebrow">${esc(r.eyebrow)}</span><span class="r-weeks">${esc(r.weeks)}</span></div>
        <h3>${esc(r.name)}</h3>
        <p>${esc(r.for)}</p>
        <div class="r-foot"><span>${r.order.length} 章 · ${esc(r.hoursPerWeek)}${done ? ` · 已学 ${done}` : ''}</span><span>查看路线 <span class="arrow">→</span></span></div>
      </a>`;
    }).join('');

    const tier1 = SOURCES.filter(s => s.tier === 1).length;
    const tier2 = SOURCES.filter(s => s.tier !== 1).length;
    const verified = SOURCES.filter(s => s.verification && s.verification.ok).length;
    const quizCount = Object.values(QUIZZES).reduce((a, q) => a + ((q.questions && q.questions.length) || 0), 0);
    const codeBlocks = stats.codeBlocks || 0;
    const totalChecks = (DATA.verification && DATA.verification.total) || SOURCES.length;
    const verifiedLabel = verified + '/' + SOURCES.length;

    return `<div class="view-home">
      <section class="hero" aria-labelledby="hero-title">
        <div class="hero-copy">
          <div class="eyebrow"><span class="dot"></span><span>Embedded Linux Field Manual</span><span class="sep">/</span><span>${esc(DATA.meta.edition)} Edition</span></div>
          <h1 id="hero-title">从裸机到系统，<br>把嵌入式 Linux <span class="hl">真正学通</span>。</h1>
          <p class="hero-lead">你已经点亮过 LED、写过串口中断，现在想把 Linux 的整套系统接起来。这里有 <strong>6 个阶段、30 章</strong>：从启动链、设备树与内核模块，到中断、并发、内存、子系统、调试、实时与架构——每个结论都能回到<strong>官方文档、规范或源码</strong>。</p>
          <div class="hero-actions">
            <a class="btn btn-primary" href="${resumeHref}">${esc(resumeLabel)} ${icon('arrow')}</a>
            <a class="btn btn-ghost" href="#/roadmap">先看学习路线</a>
          </div>
          ${lastNote}
          <div class="hero-meta" style="margin-top:26px">
            <div><strong>${stats.chapters || CHAPTERS.length}</strong><span>章 · ${stats.stages || STAGES.length} 个阶段</span></div>
            <div><strong>${SOURCES.length}</strong><span>可回溯来源</span></div>
            <div><strong>${codeBlocks}</strong><span>代码与命令示例</span></div>
            <div><strong>6.18</strong><span>LTS 内核基线</span></div>
          </div>
        </div>
        <div class="hero-visual" aria-label="Linux 系统分层示意">
          <div class="section-board">
            <div class="board-head"><span class="board-title">SYSTEM SECTION / 整机剖面</span><span class="board-hint">点击任一层，展开职责与入口</span></div>
            <div class="stack" role="group" aria-label="系统层次">
              ${STACK_LAYERS.map((l, i) => `<button class="stack-layer${i === 3 ? ' is-active' : ''}" type="button" data-stack-layer="${l.id}" aria-pressed="${i === 3 ? 'true' : 'false'}"><span class="l-idx">${l.idx}</span><span class="l-name">${l.name}</span><span class="l-hint">${l.hint}</span><span class="l-arrow" aria-hidden="true">↗</span></button>`).join('')}
            </div>
            <div class="board-detail" id="board-detail" aria-live="polite">${boardDetailHTML(STACK_LAYERS[3])}</div>
            <span class="board-stamp">REV. 6.18 LTS · 2026.12</span>
          </div>
        </div>
      </section>

      <section class="home-section" aria-labelledby="bridge-title">
        <div class="section-head">
          <div class="sec-copy"><div class="eyebrow"><span class="dot"></span><span>YOUR EXPERIENCE, TRANSLATED</span></div><h2 id="bridge-title">你已有的经验，不是从零开始。</h2><p>裸机经验会帮你更快理解中断、时钟与寄存器；这一页要做的，是把它们准确翻译成 Linux 的约束和抽象。</p></div>
        </div>
        <div class="bridge-grid">${BRIDGES.map(b => `<a class="bridge-card" href="${b.href}"><div class="bridge-top"><span class="b-no">${b.no}</span><span class="tag">经验迁移</span><span class="b-arrow" aria-hidden="true">→</span></div><span class="bridge-from">${esc(b.from)} → ${esc(b.to)}</span><h3>${esc(b.title)}</h3><p>${esc(b.body)}</p><div class="bridge-foot">${esc(b.foot)} <span class="arrow">→</span></div></a>`).join('')}</div>
      </section>

      <section class="home-section" aria-labelledby="map-title">
        <div class="section-head">
          <div class="sec-copy"><div class="eyebrow"><span class="dot"></span><span>CURRICULUM MAP</span></div><h2 id="map-title">30 章，一条从坐标到产品的路。</h2><p>阶段不是目录分组，而是能力台阶：先建地图，再学驱动基座，然后进入系统核心与外设子系统，最后把可靠性、实时与架构放回产品。</p></div>
          <a class="text-link" href="#/roadmap">查看完整学习路线 <span class="arrow">→</span></a>
        </div>
        <div class="stage-grid">${stageCards}</div>
      </section>

      <section class="home-section" aria-labelledby="symptom-title">
        <div class="symptom-panel">
          <div class="section-head">
            <div class="sec-copy"><div class="eyebrow"><span class="dot"></span><span>FIELD NOTES / START FROM A SYMPTOM</span></div><h2 id="symptom-title">先带着问题去读。</h2><p>项目里的知识，通常不是按目录被想起的，而是从一个症状开始。点击一个现场问题，跳到对应章节与排查线索。</p></div>
          </div>
          <div class="symptom-grid">${symptoms}</div>
        </div>
      </section>

      <section class="home-section" aria-labelledby="route-title">
        <div class="section-head">
          <div class="sec-copy"><div class="eyebrow"><span class="dot"></span><span>CHOOSE A TRACK</span></div><h2 id="route-title">不必一次学完所有分支。</h2><p>同一个 30 章底图，按你的目标选择一条主线。驱动工程、系统平台、实时/连接专项，各有不同的最小闭环。</p></div>
        </div>
        <div class="routes-grid">${routes}</div>
      </section>

      <section class="cred-section" aria-labelledby="cred-title">
        <div class="cred-copy">
          <div class="eyebrow"><span class="dot"></span><span>EVIDENCE OVER OPINION</span></div>
          <h2 id="cred-title">可回溯，是这本手册的底线。</h2>
          <p>技术内容会过时，所以每个关键结论都尽量落到可查的文档、规范或源码；每条来源都登记、分级、批量核验。代码区分“教学骨架”与“已验证实验”，不拿硬件相关片段冒充通用答案。</p>
          <div class="cred-list">
            <div class="cred-item"><span class="c-ico">${icon('library')}</span><div><strong>一手依据优先</strong><p>内核官方文档、Arm/IEEE 规范、Linux v6.18 源码；培训、man 页与 LWN 用于解释与串联，不拿来冒充规范。</p></div></div>
            <div class="cred-item"><span class="c-ico">${icon('shield')}</span><div><strong>来源逐条登记与核验</strong><p>${SOURCES.length} 条来源带适用说明、发布方、等级与最近 HTTP 核验记录；文中上标编号与页尾依据一一对应。</p></div></div>
            <div class="cred-item"><span class="c-ico">${icon('terminal')}</span><div><strong>例子服务理解，不伪造现场</strong><p>${quizCount} 道自测题与 ${LABS.length} 个递进实验；代码与实验的验证范围在 <a href="VERIFICATION.md" target="_blank" rel="noopener">验证记录</a> 中公开。</p></div></div>
          </div>
        </div>
        <div class="ledger" aria-label="来源与内容账本">
          <div class="ledger-head"><span class="l-title">EVIDENCE LEDGER / 2026.12</span><span class="l-status">${verified === SOURCES.length ? '全部来源已核验' : `${verified}/${SOURCES.length} 已核验`}</span></div>
          <div class="ledger-rows">
            <div class="ledger-row"><span>一手依据 <small>官方 / 规范 / 源码</small></span><strong>${tier1}<em>条</em></strong></div>
            <div class="ledger-row"><span>权威解读 <small>培训 / LWN / man</small></span><strong>${tier2}<em>条</em></strong></div>
            <div class="ledger-row"><span>正文引用来源</span><strong>${stats.citedSources || '—'}<em>条</em></strong></div>
            <div class="ledger-row"><span>链接可用性</span><strong>${verifiedLabel}</strong></div>
            <div class="ledger-row"><span>章节 · 实验</span><strong>${CHAPTERS.length}<em>章</em> / ${LABS.length}<em>实验</em></strong></div>
            <div class="ledger-row"><span>代码 / 命令示例</span><strong>${codeBlocks}<em>块</em></strong></div>
            <div class="ledger-row"><span>自测题</span><strong>${quizCount}<em>题</em></strong></div>
            <div class="ledger-row"><span>内容核验基准日</span><strong>${esc(DATA.meta.verifiedAt)}</strong></div>
          </div>
          <div class="ledger-foot"><span>${DATA.verification ? `自动核验：${DATA.verification.ok}/${DATA.verification.total} 可访问 · 最近 ${esc(DATA.verification.checkedAt)}` : '来源核验报告待生成'}</span><a href="#/sources">翻来源库 →</a></div>
        </div>
      </section>
    </div>`;
  }
  function boardDetailHTML(layer) {
    const links = (layer.links || []).map(id => { const c = CHAPTER_MAP.get(id); if (!c) return ''; return `<a href="#/chapter/${c.id}"><span>${pad2(c.order)}</span>${esc(c.shortTitle || c.title)}</a>`; }).join('');
    return `<div class="detail-kicker">这一层负责 · ${esc(layer.name)}</div><p>${esc(layer.desc)}</p><div class="detail-links">${links}</div>`;
  }

  /* ------------------------------------------------------------------ */
  /*  ROADMAP PAGE                                                      */
  /* ------------------------------------------------------------------ */
  function roadmapHTML(page) {
    const header = pageHeaderHTML(page, 'STUDY ROADMAP', '把 30 章排成一条可执行的路');
    return `<div class="page-layout">
      ${header}
      <div class="page-prose prose-body" id="page-body">${page.html}</div>
      <div id="roadmap-routes" class="roadmap-block"></div>
      <div id="roadmap-weeks" class="roadmap-block"></div>
      <div id="roadmap-stages" class="roadmap-block"></div>
      <div class="doc-end-cta" style="margin-top:34px"><div class="end-copy"><strong>现在，开始第 01 章。</strong><span>读完一章，就标记完成；进度会保存在这台设备的浏览器里。</span></div><a class="btn btn-primary" href="#/chapter/${CHAPTERS[0] ? CHAPTERS[0].id : '01-map'}">进入第 01 章 ${icon('arrow')}</a></div>
    </div>`;
  }
  function pageHeaderHTML(page, eyebrow, fallbackTitle) {
    return `<header class="page-header"><div class="eyebrow"><span class="dot"></span><span>${esc(eyebrow)}</span><span class="sep">/</span><span>${esc(DATA.meta.edition)}</span></div><h1>${esc(page.title || fallbackTitle)}</h1><p>${esc(page.subtitle || page.lead || '')}</p></header>`;
  }
  function hydrateRoadmap() {
    const routesMount = document.getElementById('roadmap-routes');
    if (routesMount) {
      const routes = (DATA.roadmap && DATA.roadmap.routes || []);
      const cards = routes.map(r => {
        const order = r.order || [];
        const done = order.filter(id => isDone('chapter', id)).length;
        const pct = order.length ? Math.round(done / order.length * 100) : 0;
        const first = order.find(id => !isDone('chapter', id)) || order[0] || CHAPTERS[0].id;
        return `<article class="route-choose" id="route-${esc(r.id)}" style="--sc:var(--accent)" data-route="${esc(r.id)}">
          <div class="rc-top"><span class="rc-kind">${esc(r.eyebrow)}</span><span class="rc-prog">${done}/${order.length} 章</span></div>
          <h3>${esc(r.name)}</h3><p>${esc(r.for)}</p>
          <div class="rc-stats"><span><strong>${esc(r.weeks)}</strong></span><span><strong>${esc(r.hoursPerWeek)}</strong></span><span>${order.length} 核心章</span></div>
          <div class="rc-bar"><span style="width:${pct}%"></span></div>
          <div class="rc-actions"><a class="rc-start" href="#/chapter/${first}">${done ? '继续这条路线' : '从这条路线开始'} <span class="arrow">→</span></a><button class="rc-toggle" type="button" data-route-toggle="${esc(r.id)}" aria-expanded="false">展开章节</button></div>
          <div class="rc-order"><div class="route-order-list">${order.map(id => { const c = CHAPTER_MAP.get(id); return c ? `<a class="${isDone('chapter', c.id) ? 'is-done' : ''}" href="#/chapter/${c.id}">${pad2(c.order)} ${esc(c.shortTitle || c.title)}</a>` : ''; }).join('')}</div>${r.optional && r.optional.length ? `<p style="font-size:10px;color:var(--muted);margin:8px 0 0;line-height:1.7">可选补充：${r.optional.map(id => { const c = CHAPTER_MAP.get(id); return c ? `<a href="#/chapter/${c.id}" style="color:var(--muted)">${pad2(c.order)}</a>` : ''; }).join(' · ')}</p>` : ''}</div>
        </article>`;
      }).join('');
      routesMount.innerHTML = `<div class="block-head"><div><div class="eyebrow"><span class="dot"></span><span>TRACKS</span></div><h2 id="rm-routes">先选一条路线</h2><p>每条路线都给出了一条可完成的最小闭环；“可选补充”可以之后按需展开。</p></div></div><div class="route-choose-grid">${cards}</div>`;
    }
    const weeksMount = document.getElementById('roadmap-weeks');
    if (weeksMount) {
      const weeks = (DATA.roadmap && DATA.roadmap.weeks) || [];
      if (weeks.length) {
        const rows = weeks.map(w => {
          const chs = (w.chapters || []).map(id => CHAPTER_MAP.get(id)).filter(Boolean);
          const done = chs.filter(c => isDone('chapter', c.id)).length;
          const all = chs.length > 0 && done === chs.length;
          const lab = w.lab ? LAB_MAP.get(w.lab) : null;
          return `<div class="week-row" style="${all ? 'border-color:color-mix(in srgb, var(--green) 35%, var(--line))' : ''}">
            <div class="week-no"><strong>W${pad2(w.week)}</strong>${esc(w.hours || '')}</div>
            <div class="week-main"><strong>${esc(w.title)}</strong><span>${esc(w.focus || '')}</span><div class="week-links">${chs.map(c => `<a href="#/chapter/${c.id}">${pad2(c.order)} ${esc(c.shortTitle || c.title)}</a>`).join('')}${lab ? `<a href="#/lab/${lab.id}">LAB · ${esc(lab.shortTitle || lab.title)}</a>` : ''}</div></div>
            <div class="week-state${all ? ' is-done' : ''}">${all ? '已完成' : (chs.length ? `${done}/${chs.length} 章` : '—')}</div>
          </div>`;
        }).join('');
        weeksMount.innerHTML = `<div class="block-head"><div><div class="eyebrow"><span class="dot"></span><span>WEEKLY RHYTHM</span></div><h2 id="rm-weeks">16 周节奏</h2><p>按每周 6–8 小时设计的建议节奏。工作忙时可以拉长，不要跳掉“输出”这一步。</p></div></div><div class="week-timeline">${rows}</div><div class="week-foot">${icon('spark')} 每周至少留一次“合上网页”的输出：画一张自己的调用路径图，或写一段能复现的实验记录。</div>`;
      }
    }
    const stagesMount = document.getElementById('roadmap-stages');
    if (stagesMount) {
      stagesMount.innerHTML = `<div class="block-head"><div><div class="eyebrow"><span class="dot"></span><span>STAGE CHECKPOINTS</span></div><h2 id="rm-stages">每阶段带走什么</h2><p>用“能独立完成什么”检验阶段学习，而不是用阅读进度安慰自己。</p></div></div><div class="roadmap-stages">${STAGES.map(st => {
        const chs = CHAPTERS.filter(c => c.stage === st.id); const done = chs.filter(c => isDone('chapter', c.id)).length; const pct = chs.length ? Math.round(done / chs.length * 100) : 0;
        return `<div class="rm-stage" style="--sc:${esc(st.color)}"><div class="rs-top"><span class="rs-code">${esc(st.code)}</span><strong>${esc(st.name)}</strong></div><p>${esc(st.outcome)}</p><div class="rs-bar"><span style="width:${pct}%"></span></div><div class="rs-count">${done}/${chs.length} 章完成</div></div>`;
      }).join('')}</div>`;
    }
    // route anchors from home: #/roadmap#route-... is handled in renderRoute by hash suffix; no-op here.
  }

  /* ------------------------------------------------------------------ */
  /*  REFERENCE PAGE                                                    */
  /* ------------------------------------------------------------------ */
  function referenceHTML(page) {
    return `<div class="page-layout">
      ${pageHeaderHTML(page, 'FIELD REFERENCE', '工程速查与术语')}
      <div class="page-prose prose-body" id="page-body">${page.html}</div>
      <div id="glossary-mount"></div>
    </div>`;
  }
  function hydrateReference() {
    const mount = document.getElementById('glossary-mount');
    const terms = DATA.glossary || [];
    if (!mount) return;
    if (!terms.length) { mount.innerHTML = ''; return; }
    mount.innerHTML = `<section class="glossary-wrap" id="glossary" aria-labelledby="glossary-title">
      <div class="glossary-head"><div><div class="section-eyebrow"><span>GLOSSARY</span><span class="rule"></span><span>术语表</span></div><h2 id="glossary-title">术语不是背出来的，是放在路径里理解的。</h2><p>${terms.length} 个高频术语，按中文、英文或缩写检索；每条都链接回相关章节。</p></div></div>
      <div class="glossary-tools"><input class="glossary-search" id="glossary-search" type="search" placeholder="筛选术语，例如：GIC、DMA、probe、虚拟内存…" aria-label="筛选术语" autocomplete="off"><span class="glossary-count" id="glossary-count">${terms.length} / ${terms.length} 条</span></div>
      <div class="glossary-grid" id="glossary-grid"></div>
    </section>`;
    const grid = document.getElementById('glossary-grid');
    const input = document.getElementById('glossary-search');
    const count = document.getElementById('glossary-count');
    const draw = () => {
      const q = (input.value || '').trim().toLowerCase();
      const list = terms.filter(t => !q || [t.term, t.en, t.definition, ...(t.aliases || [])].join(' ').toLowerCase().includes(q));
      grid.innerHTML = list.length ? list.map(t => `<dl class="glossary-item"><dt><strong>${esc(t.term)}</strong>${t.en ? `<span>${esc(t.en)}</span>` : ''}</dt><dd>${esc(t.definition)}</dd>${(t.chapterIds || []).length ? `<div class="g-links">${t.chapterIds.map(id => { const c = CHAPTER_MAP.get(id); return c ? `<a href="#/chapter/${c.id}">${pad2(c.order)} ${esc(c.shortTitle || c.title)}</a>` : ''; }).join('')}</div>` : ''}</dl>`).join('') : `<div class="glossary-empty">没有匹配的术语。试试更短的关键词，或直接去 <a href="#/chapter/01-map">第 01 章</a> 从地图读起。</div>`;
      count.textContent = `${list.length} / ${terms.length} 条`;
    };
    input.addEventListener('input', draw);
    draw();
  }

  /* ------------------------------------------------------------------ */
  /*  LABS INDEX                                                        */
  /* ------------------------------------------------------------------ */
  function labsIndexHTML() {
    const done = store.completedLabs.length;
    const cards = LABS.map(lab => {
      const isDoneLab = isDone('lab', lab.id);
      return `<a class="lab-card${isDoneLab ? ' is-done' : ''}" href="#/lab/${lab.id}">
        <div class="lc-top"><span class="lc-no">LAB ${pad2(lab.order)}</span><span class="lc-time">${lab.minutes} MIN</span><span class="lc-done">${icon('check')}</span></div>
        <h3>${esc(lab.title)}</h3><p class="lc-sub">${esc(lab.subtitle)}</p>
        <div class="lc-outcome">${esc(lab.outcome)}</div>
        <div class="lc-foot">${(lab.tags || []).map(t => `<span>#${esc(t)}</span>`).join('')}<span class="go">${isDoneLab ? '回顾实验' : '开始实验'} <span class="arrow">→</span></span></div>
      </a>`;
    }).join('');
    return `<div class="page-layout">
      <header class="page-header"><div class="eyebrow"><span class="dot"></span><span>LABORATORY</span><span class="sep">/</span><span>${LABS.length} EXPERIMENTS</span></div><h1>把“看过”变成“做过”。</h1><p>从 QEMU 实验台开始，依次验证模块生命周期、字符设备、设备树、追踪与 KUnit。每个实验都给出可复现的步骤、观察点和验收标准。</p></header>
      <div class="labs-intro">
        <p>实验不依赖某一块特定开发板：一条主线是用 <strong>QEMU + Buildroot</strong> 搭起可重复的 AArch64 环境，然后逐步替换里面的驱动与测试程序。真实板卡上的外设实验，会把“控制台/电源/总线”的差异单独标出——那些部分必须回到你的原理图与数据手册。</p>
        <div class="labs-note"><strong>实验进度：</strong>${done} / ${LABS.length} 已完成。<br>每完成一个实验，实验页里的“标记实验完成”会保存到本机；章节里的【动手验证】会把你带到对应实验。<br><span style="color:var(--faint)">先在 <a href="#/lab/${LABS[0] ? LABS[0].id : 'lab-01-qemu'}">LAB 01</a> 把环境跑通，后续实验复用它。</span></div>
      </div>
      <div class="lab-grid">${cards}</div>
      <div class="doc-end-cta" style="margin-top:28px"><div class="end-copy"><strong>实验记录，比“跑通了”更有价值。</strong><span>每次实验请至少留下：版本/配置、完整命令、观察到的输出、一个与预期不符的地方。</span></div><a class="btn btn-ghost" href="#/chapter/25-debug-trace">回到调试与追踪 ${icon('arrow')}</a></div>
    </div>`;
  }

  /* ------------------------------------------------------------------ */
  /*  SOURCES PAGE                                                      */
  /* ------------------------------------------------------------------ */
  const SOURCE_KIND_ORDER = ['official-doc', 'source-code', 'specification', 'standard', 'project-doc', 'training', 'article', 'manual'];
  function sourceVerifyLabel(s) {
    if (s.verification && s.verification.ok) return `<span class="sc-verify"><span class="status-dot"></span>已核验 · ${esc(s.verification.checkedAt || DATA.meta.verifiedAt)}</span>`;
    if (s.verification && s.verification.ok === false) return `<span class="sc-verify fail">核验异常${s.verification.httpStatus ? ` · ${s.verification.httpStatus}` : ''}</span>`;
    return '<span class="sc-verify pending">待核验</span>';
  }
  function sourceCardHTML(s, focusId) {
    return `<article class="source-card${focusId === s.id ? ' is-focus' : ''}" data-source-id="${esc(s.id)}" id="source-${esc(s.id)}">
      <div class="sc-top"><code class="source-id">${esc(s.id)}</code><span class="tier-badge t${s.tier}">${s.tier === 1 ? '原始依据' : '权威解读'}</span>${sourceVerifyLabel(s)}</div>
      <h3><a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.title)}</a></h3>
      <div class="sc-pub">${esc(s.publisher)} · ${esc(kindCn(s.kind))}</div>
      <p class="sc-scope">${esc(s.scope)}</p>
      <div class="sc-foot"><span class="sc-url" title="${esc(s.url)}">${esc(s.url.replace(/^https?:\/\//, ''))}</span><a class="sc-open" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">打开原文 ↗</a></div>
    </article>`;
  }
  function sourcesHTML(focusId) {
    const verified = SOURCES.filter(s => s.verification && s.verification.ok).length;
    const tier1 = SOURCES.filter(s => s.tier === 1).length;
    const viaMirror = SOURCES.filter(s => s.verification && s.verification.via).length;
    const focused = focusId && SOURCE_MAP.get(focusId) ? SOURCE_MAP.get(focusId) : null;
    return `<div class="sources-layout">
      <header class="sources-head"><div class="eyebrow"><span class="dot"></span><span>EVIDENCE LIBRARY</span><span class="sep">/</span><span>${SOURCES.length} SOURCES</span></div><h1>来源库与核验记录</h1><p>这里不是“参考资料列表”，而是整本手册的证据账本：每条来源都写明它支撑什么、属于哪一级依据、发布方是谁，以及最近一次自动核验的结果。正文上标编号可跳转到此。</p>
        <div class="source-ledger-strip"><span><span class="status-dot"></span>最近核验 <strong>${esc(DATA.verification && DATA.verification.checkedAt || DATA.meta.verifiedAt)}</strong></span><span>可访问 <strong>${verified}/${SOURCES.length}</strong></span><span>原始依据 <strong>${tier1}</strong></span><span>权威解读 <strong>${SOURCES.length - tier1}</strong></span></div>
      </header>
      <div class="source-method">
        <div class="source-method-card"><strong>原始依据 · Tier 1</strong><span>内核官方文档、Linux v6.18 源码、Arm/IEEE 规范、项目官方手册。用于支撑机制、API 与版本结论。</span></div>
        <div class="source-method-card"><strong>权威解读 · Tier 2</strong><span>Bootlin 培训、LWN 深度文章、man 页与维护活跃的工具文档。用于解释、串联与工程经验，不替代规范。</span></div>
        <div class="source-method-card"><strong>链接核验</strong><span>自动请求每条 URL，记录 HTTP 状态与时间；被反爬拦截、重定向或失效的链接会单独处理，不伪装成“已验证”。${viaMirror ? `本次有 ${viaMirror} 条 GitHub 来源因主站网络限制，经同仓库 raw/API 核验，并在报告的 note 中逐条标注。` : ''}</span></div>
      </div>
      ${focused ? `<div class="source-focus-banner" id="source-focus-banner"><span>已定位到正文引用来源 <code>${esc(focused.id)}</code>：${esc(focused.title)}</span><button type="button" data-clear-source-focus>查看全部来源</button></div>` : ''}
      <div class="source-controls">
        <div class="source-search-wrap">${icon('search')}<input class="source-search" id="source-search" type="search" placeholder="搜索标题、ID、说明或发布方…" aria-label="搜索来源" autocomplete="off"></div>
        <div class="filter-chips" id="source-filters" role="group" aria-label="按来源类型筛选"></div>
      </div>
      <div class="source-count-row"><span id="source-result-count"></span><span>点击来源标题可在新标签页打开原文</span></div>
      <div id="sources-list"></div>
      <div class="doc-sources-foot" style="margin-top:26px">核验说明：链接可访问不等于内容永远正确。规范、内核 API 与硬件行为会版本演进；涉及具体板卡/芯片时，请以目标 BSP 的固定源码版本与数据手册为准。来源的适用范围写在每条 scope 中。</div>
    </div>`;
  }
  function hydrateSources(focusId) {
    const list = document.getElementById('sources-list');
    const filters = document.getElementById('source-filters');
    const search = document.getElementById('source-search');
    const count = document.getElementById('source-result-count');
    if (!list || !filters) return;
    let filter = 'all';
    let query = '';
    const counts = { all: SOURCES.length };
    for (const k of SOURCE_KIND_ORDER) counts[k] = SOURCES.filter(s => s.kind === k).length;
    const filterDefs = [['all', '全部'], ...SOURCE_KIND_ORDER.filter(k => counts[k]).map(k => [k, kindCn(k)])];
    filters.innerHTML = filterDefs.map(([k, label]) => `<button class="filter-chip${k === 'all' ? ' is-active' : ''}" type="button" data-source-filter="${k}" aria-pressed="${k === 'all'}">${esc(label)}<em>${counts[k]}</em></button>`).join('');
    // hydrate function name conflict: local renderer
    const draw = () => {
      const q = query.trim().toLowerCase();
      const terms = q.split(/\s+/).filter(Boolean);
      const matched = SOURCES.filter(s => {
        if (filter !== 'all' && s.kind !== filter) return false;
        if (!terms.length) return true;
        const hay = `${s.id} ${s.title} ${s.publisher} ${s.scope} ${s.url} ${s.kind}`.toLowerCase();
        return terms.every(t => hay.includes(t));
      }).sort((a, b) => (a.tier - b.tier) || a.title.localeCompare(b.title, 'en'));
      count.textContent = `显示 ${matched.length} / ${SOURCES.length} 条 · ${filter === 'all' ? '全部类型' : kindCn(filter)}${q ? ` · 搜索“${query.trim()}”` : ''}`;
      if (!matched.length) {
        list.innerHTML = `<div class="source-empty">没有匹配的来源。试试更短的词，或清空筛选查看全部 ${SOURCES.length} 条。</div>`;
        return;
      }
      const groups = [];
      for (const k of SOURCE_KIND_ORDER) {
        const items = matched.filter(s => s.kind === k);
        if (items.length) groups.push({ k, items });
      }
      const known = new Set(SOURCE_KIND_ORDER);
      const other = matched.filter(s => !known.has(s.kind));
      if (other.length) groups.push({ k: 'other', items: other });
      list.innerHTML = groups.map(g => `<section class="source-group"><div class="source-group-head"><h2>${esc(g.k === 'other' ? '其他' : kindCn(g.k))}</h2><span>${g.items.length} 条</span><span class="rule"></span></div><div class="source-list-grid">${g.items.map(s => sourceCardHTML(s, focusId)).join('')}</div></section>`).join('');
    };
    filters.addEventListener('click', e => {
      const btn = e.target.closest('[data-source-filter]');
      if (!btn) return;
      filter = btn.dataset.sourceFilter;
      filters.querySelectorAll('[data-source-filter]').forEach(b => { const on = b === btn; b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
      draw();
    });
    search.addEventListener('input', () => { query = search.value || ''; draw(); });
    draw();
    if (focusId) {
      const target = document.getElementById(`source-${focusId}`);
      if (target) setTimeout(() => target.scrollIntoView({ block: 'center', behavior: REDUCED ? 'auto' : 'smooth' }), 140);
    }
  }

  /* ------------------------------------------------------------------ */
  /*  CHAPTER / LAB / PAGE views                                        */
  /* ------------------------------------------------------------------ */
  function quizHTML(ch) {
    const quiz = QUIZZES[ch.id];
    const head = `<div class="quiz-head"><div><div class="section-eyebrow"><span>SELF CHECK</span><span class="rule"></span><span>读完再检验</span></div><h2 id="quiz-title">本章自测</h2><p>选一个你认为最准确的答案，再核对解释。答错不是问题，能说清为什么错才是收获。</p></div><div class="quiz-score" data-quiz-score>${quiz ? `${quiz.questions.length} 题 · 尚未核对` : '待补充'}</div></div>`;
    if (!quiz || !quiz.questions || !quiz.questions.length) return `<section class="quiz-section" aria-labelledby="quiz-title">${head}<div class="quiz-empty">本章自测题正在编写。可以先回到正文的“本章速记”，尝试不看页面画出关键路径。</div></section>`;
    const items = quiz.questions.map((q, i) => {
      const opts = q.options.map((o, j) => {
        const text = String(o).replace(/^[A-DＡ-Ｄ][.、:：)）]\s*/, '');
        return `<label class="quiz-option"><input type="radio" name="quiz-${esc(ch.id)}-${i}" value="${j}"><span class="opt-key">${'ABCD'[j]}</span><span class="opt-text">${esc(text)}</span></label>`;
      }).join('');
      return `<fieldset class="quiz-item" data-quiz-index="${i}" data-checked="0">
        <legend><span class="quiz-num">Q${i + 1}</span><span>${esc(q.q)}</span></legend>
        <div class="quiz-options">${opts}</div>
        <div class="quiz-actions"><button class="quiz-check" type="button" data-quiz-check>核对答案</button></div>
        <div class="quiz-feedback" hidden aria-live="polite"></div>
      </fieldset>`;
    }).join('');
    return `<section class="quiz-section" id="quiz" data-quiz-id="${esc(ch.id)}" aria-labelledby="quiz-title">${head}<div class="quiz-items">${items}</div><div class="quiz-actions" style="margin-top:12px"><button class="quiz-reset" type="button" data-quiz-reset hidden>重做本章自测</button></div></section>`;
  }
  function chapterViewHTML(ch) {
    const stage = stageOf(ch);
    const idx = CHAPTERS.findIndex(c => c.id === ch.id);
    const prev = CHAPTERS[idx - 1] || null;
    const next = CHAPTERS[idx + 1] || null;
    const done = isDone('chapter', ch.id);
    const pager = `<nav class="pager" aria-label="章节翻页">${prev ? `<a class="prev" href="#/chapter/${prev.id}"><span class="p-label">← 上一章</span><span class="p-title">${esc(prev.title)}</span><span class="p-meta">${pad2(prev.order)} · ${esc(prev.shortTitle || '')}</span></a>` : `<span class="p-placeholder" aria-hidden="true"></span>`}${next ? `<a class="next" href="#/chapter/${next.id}"><span class="p-label">下一章 →</span><span class="p-title">${esc(next.title)}</span><span class="p-meta">${pad2(next.order)} · ${esc(next.shortTitle || '')}</span></a>` : `<a class="next" href="#/roadmap"><span class="p-label">主线完成 →</span><span class="p-title">回看学习路线，选下一步方向</span><span class="p-meta">ROADMAP</span></a>`}</nav>`;
    const objectives = (ch.objectives || []).map(o => `<li>${esc(o)}</li>`).join('');
    return `<div class="reading-layout">
      <article class="article" id="article">
        ${breadcrumbHTML([{ label: '总览', href: '#/' }, { label: '章节', href: '#/roadmap' }, { label: `第 ${pad2(ch.order)} 章 · ${stage.name}` }])}
        <header class="doc-header">
          <div class="doc-kicker"><span class="stage-chip" style="--sc:${esc(stage.color)}">${esc(stage.code)} · ${esc(stage.name)}</span><span class="chapter-no">CHAPTER ${pad2(ch.order)} / ${pad2(CHAPTERS.length)}</span></div>
          <h1>${titleWithBreak(ch.title)}</h1>
          <p class="doc-subtitle">${esc(ch.subtitle)}</p>
          <p class="doc-lead">${esc(ch.lead || '')}</p>
          ${chapterMetaHTML(ch)}
          <div class="doc-actions">${completeButtonHTML('chapter', ch.id)}<button class="btn btn-quiet" type="button" data-share-link>${icon('link')}<span>复制链接</span></button><button class="btn btn-quiet" type="button" data-print-page>${icon('printer')}<span>打印本章</span></button></div>
        </header>
        <div id="mobile-toc-slot"></div>
        <section class="objectives-card" aria-labelledby="objectives-title"><div class="objectives-head"><span class="o-label" id="objectives-title">读完本章，你应该能</span><span class="o-count">${String((ch.objectives || []).length).padStart(2, '0')} OBJECTIVES</span></div><ol>${objectives}</ol></section>
        <div class="prose-body" id="doc-body">${ch.html}</div>
        ${quizHTML(ch)}
        ${ch.sourcesHtml || ''}
        <div class="doc-end-cta"><div class="end-copy"><strong>${done ? '这一章已经学完。' : '读完不算完，能讲清才算。'}</strong><span>${done ? '可以继续下一章，或回到自测检查有没有漏掉边界。' : '合上页面：用自己的话解释本章的核心路径，再标记完成。'}</span></div>${completeButtonHTML('chapter', ch.id)}</div>
        ${pager}
      </article>
      <aside class="toc-rail" aria-label="本页目录"><div class="toc-inner" id="toc-rail-inner"></div></aside>
    </div>`;
  }
  function labViewHTML(lab) {
    const idx = LABS.findIndex(l => l.id === lab.id);
    const prev = LABS[idx - 1] || null;
    const next = LABS[idx + 1] || null;
    const pager = `<nav class="pager" aria-label="实验翻页">${prev ? `<a class="prev" href="#/lab/${prev.id}"><span class="p-label">← 上一个实验</span><span class="p-title">${esc(prev.title)}</span><span class="p-meta">LAB ${pad2(prev.order)}</span></a>` : `<a class="prev" href="#/labs"><span class="p-label">← 实验手册</span><span class="p-title">查看全部实验</span><span class="p-meta">LABS</span></a>`}${next ? `<a class="next" href="#/lab/${next.id}"><span class="p-label">下一个实验 →</span><span class="p-title">${esc(next.title)}</span><span class="p-meta">LAB ${pad2(next.order)}</span></a>` : `<a class="next" href="#/labs"><span class="p-label">实验完成 →</span><span class="p-title">回到实验手册</span><span class="p-meta">LABS</span></a>`}</nav>`;
    const prereq = (lab.prereqs || []).map(id => { const c = CHAPTER_MAP.get(id); return c ? `<a class="pre-link" href="#/chapter/${c.id}">${pad2(c.order)}</a>` : ''; }).join('');
    return `<div class="reading-layout">
      <article class="article lab-header" id="article">
        ${breadcrumbHTML([{ label: '总览', href: '#/' }, { label: '实验手册', href: '#/labs' }, { label: `LAB ${pad2(lab.order)}` }])}
        <header class="doc-header">
          <div class="doc-kicker"><span class="stage-chip">LAB ${pad2(lab.order)} · 动手实验</span><span class="chapter-no">${LABS.length} LABS · ${lab.minutes} MIN</span></div>
          <h1>${esc(lab.title)}</h1>
          <p class="doc-subtitle">${esc(lab.subtitle)}</p>
          <div class="doc-meta"><span class="meta-item">${difficultyDots(lab.difficulty)}<span>难度 ${lab.difficulty}/3</span></span><span class="sep">·</span><span class="meta-item">${icon('clock')}<span>约 ${lab.minutes} 分钟</span></span><span class="sep">·</span><span class="meta-item"><span>前置</span>${prereq || '<span>无</span>'}</span><span class="sep">·</span><span class="meta-item"><span>建议在 LAB 01 环境上完成</span></span></div>
          ${lab.tags && lab.tags.length ? `<div class="doc-tags">${lab.tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
          <div class="doc-actions">${completeButtonHTML('lab', lab.id)}<button class="btn btn-quiet" type="button" data-share-link>${icon('link')}<span>复制链接</span></button><button class="btn btn-quiet" type="button" data-print-page>${icon('printer')}<span>打印实验</span></button></div>
        </header>
        <div id="mobile-toc-slot"></div>
        <div class="lab-outcome"><strong>做完你应该能：</strong>${esc(lab.outcome || '')}</div>
        <div class="prose-body" id="doc-body">${lab.html}</div>
        ${lab.sourcesHtml || ''}
        <div class="doc-end-cta"><div class="end-copy"><strong>做完实验，记得留下证据。</strong><span>把命令、版本、观察结果和“与预期不符的地方”存进你的实验记录；再标记完成。</span></div>${completeButtonHTML('lab', lab.id)}</div>
        ${pager}
      </article>
      <aside class="toc-rail" aria-label="本页目录"><div class="toc-inner" id="toc-rail-inner"></div></aside>
    </div>`;
  }
  function pageViewHTML(page) {
    if (page.id === 'roadmap') return roadmapHTML(page);
    if (page.id === 'reference') return referenceHTML(page);
    return `<div class="page-layout">${pageHeaderHTML(page, 'FIELD MANUAL', page.title)}<div class="page-prose prose-body" id="page-body">${page.html}</div></div>`;
  }

  /* ------------------------------------------------------------------ */
  /*  headings, TOC, scroll, progress                                   */
  /* ------------------------------------------------------------------ */
  let viewCleanup = [];
  function addViewCleanup(fn) { viewCleanup.push(fn); }
  function cleanupView() { for (const fn of viewCleanup) { try { fn(); } catch (e) {} } viewCleanup = []; }
  function slugJs(s) {
    return String(s || '').toLowerCase().replace(/<[^>]*>/g, '').replace(/[`*_~]/g, '').trim().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'section';
  }
  function headingCleanText(h) {
    const clone = h.cloneNode(true);
    clone.querySelectorAll('.heading-link').forEach(n => n.remove());
    return (clone.textContent || '').replace(/\s+/g, ' ').trim();
  }
  function decorateHeadings(container, routePath) {
    if (!container) return [];
    const used = new Set(Array.from(document.querySelectorAll('[id]')).map(el => el.id));
    const heads = Array.from(container.querySelectorAll('h2, h3')).filter(h => !h.closest('.doc-sources') && !h.closest('.quiz-section'));
    for (const h of heads) {
      let id = h.id;
      if (!id) { let base = slugJs(headingCleanText(h)); id = base; let n = 2; while (used.has(id)) id = `${base}-${n++}`; h.id = id; used.add(id); }
      if (!h.querySelector('.heading-link')) {
        const a = document.createElement('a');
        a.className = 'heading-link'; a.href = `#${routePath}?h=${encodeURIComponent(id)}`; a.setAttribute('aria-label', '本节链接'); a.title = '复制本节链接'; a.textContent = '#';
        h.appendChild(a);
      }
    }
    return heads;
  }
  function tocListHTML(heads, routePath) {
    return `<ul class="toc-list">${heads.map(h => `<li class="lvl-${h.tagName === 'H3' ? 3 : 2}"><a href="#${routePath}?h=${encodeURIComponent(h.id)}" data-anchor="${esc(h.id)}">${esc(headingCleanText(h))}</a></li>`).join('')}</ul>`;
  }
  function setupToc(routePath, opts) {
    const isReading = !!(opts && opts.reading);
    const scope = isReading ? document.getElementById('doc-body') : document.querySelector('.page-layout');
    if (!scope) return;
    const heads = decorateHeadings(scope, routePath);
    if (!heads.length) {
      if (opts && opts.reading) {
        const layout = document.querySelector('.reading-layout');
        if (layout) layout.classList.add('no-toc');
      }
      return;
    }
    const listHtml = tocListHTML(heads, routePath);
    if (isReading) {
      const rail = document.getElementById('toc-rail-inner');
      const mobile = document.getElementById('mobile-toc-slot');
      if (rail) rail.innerHTML = `<div class="toc-head">On this page</div>${listHtml}<div class="toc-tools"><button type="button" data-share-link>${icon('link')}<span>复制本页链接</span></button><button type="button" data-print-page>${icon('printer')}<span>打印本页</span></button><button type="button" data-to-top>${icon('arrowUp')}<span>回到顶部</span></button></div><div class="toc-foot">KERNEL ${esc(DATA.meta.kernelBaseline)}<br>EDITION ${esc(DATA.meta.edition)}</div>`;
      if (mobile) mobile.innerHTML = `<details class="mobile-toc"><summary>${icon('list')} 本页目录 · ${heads.length} 节</summary>${listHtml}</details>`;
    } else {
      const slot = document.getElementById('page-toc-slot');
      if (slot) slot.innerHTML = `<nav class="page-toc" aria-label="本页导航"><span class="pt-label">本页导航</span>${heads.filter(h => h.tagName === 'H2').map(h => `<a href="#${routePath}?h=${encodeURIComponent(h.id)}" data-anchor="${esc(h.id)}">${esc(headingCleanText(h))}</a>`).join('')}</nav>`;
    }
    const links = Array.from(document.querySelectorAll('.toc-list a[data-anchor], .page-toc a[data-anchor]'));
    const targets = heads.map(h => ({ id: h.id, el: h, top: 0 }));
    const measure = () => targets.forEach(t => { t.top = t.el.getBoundingClientRect().top + window.scrollY; });
    let raf = 0;
    const setActive = () => {
      const y = window.scrollY + 110;
      let active = targets[0] ? targets[0].id : null;
      for (const t of targets) if (t.top <= y) active = t.id;
      links.forEach(a => a.classList.toggle('is-active', a.dataset.anchor === active));
    };
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        updateReadingProgress(opts && opts.reading);
        if (opts && opts.active !== false) setActive();
      });
    };
    measure();
    // after fonts/layout settle, measure again
    setTimeout(() => { measure(); setActive(); updateReadingProgress(opts && opts.reading); }, 60);
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', () => { measure(); setActive(); }, { passive: true });
    addViewCleanup(() => { window.removeEventListener('scroll', onScroll); cancelAnimationFrame(raf); });
    window.__elMeasure = measure;
    window.__elSetActive = setActive;
  }
  function updateReadingProgress(enabled) {
    const fill = document.getElementById('reading-progress-fill');
    if (!fill) return;
    if (!enabled) { fill.style.width = '0%'; return; }
    const article = document.querySelector('.article, .page-layout');
    if (!article) { fill.style.width = '0%'; return; }
    const rect = article.getBoundingClientRect();
    const articleTop = rect.top + window.scrollY;
    const articleHeight = rect.height;
    const start = articleTop - 110;
    const end = start + articleHeight - window.innerHeight + 160;
    const pct = end <= start ? 1 : clamp((window.scrollY - start) / (end - start), 0, 1);
    fill.style.width = `${Math.round(pct * 1000) / 10}%`;
  }
  function scrollToAnchor(id, smooth) {
    const el = document.getElementById(id);
    if (!el) return false;
    const top = el.getBoundingClientRect().top + window.scrollY - 82;
    window.scrollTo({ top: Math.max(0, top), behavior: smooth && !REDUCED ? 'smooth' : 'instant' });
    return true;
  }

  /* ------------------------------------------------------------------ */
  /*  QUIZ interactions (delegated)                                     */
  /* ------------------------------------------------------------------ */
  function hydrateQuiz() {
    const section = document.getElementById('quiz');
    if (!section) return;
    const qid = section.dataset.quizId;
    const quiz = QUIZZES[qid];
    if (!quiz) return;
    const scoreEl = section.querySelector('[data-quiz-score]');
    const resetBtn = section.querySelector('[data-quiz-reset]');
    const updateScore = () => {
      const items = Array.from(section.querySelectorAll('.quiz-item'));
      const checked = items.filter(it => it.dataset.checked === '1');
      const right = checked.filter(it => it.dataset.right === '1');
      if (!checked.length) scoreEl.innerHTML = `${items.length} 题 · 尚未核对`;
      else scoreEl.innerHTML = `已核对 <strong>${checked.length}</strong> / ${items.length} 题 · 正确 <strong>${right.length}</strong> 题`;
      resetBtn.hidden = !checked.length;
    };
    section.addEventListener('click', e => {
      const check = e.target.closest('[data-quiz-check]');
      if (check) {
        const fieldset = check.closest('.quiz-item');
        const idx = Number(fieldset.dataset.quizIndex);
        const q = quiz.questions[idx];
        const selected = fieldset.querySelector('input[type="radio"]:checked');
        if (!selected) { toast('先选择一个答案，再核对。'); return; }
        const chosen = Number(selected.value);
        const correct = q.answer;
        fieldset.dataset.checked = '1';
        fieldset.dataset.right = chosen === correct ? '1' : '0';
        fieldset.querySelectorAll('.quiz-option').forEach((label, j) => {
          label.classList.add('is-locked');
          if (j === correct) label.classList.add('is-correct');
          if (j === chosen && chosen !== correct) label.classList.add('is-wrong');
          const input = label.querySelector('input'); if (input) input.disabled = true;
        });
        check.disabled = true;
        const fb = fieldset.querySelector('.quiz-feedback');
        fb.hidden = false;
        fb.className = `quiz-feedback ${chosen === correct ? 'is-right' : 'is-wrong'}`;
        fb.innerHTML = `<strong>${chosen === correct ? '回答正确。' : `还差一点——正确答案是 ${'ABCD'[correct]}。`}</strong> ${esc(q.explain)}`;
        updateScore();
        return;
      }
      const reset = e.target.closest('[data-quiz-reset]');
      if (reset) {
        section.querySelectorAll('.quiz-item').forEach(it => {
          delete it.dataset.checked; delete it.dataset.right;
          it.querySelectorAll('.quiz-option').forEach(l => l.classList.remove('is-locked', 'is-correct', 'is-wrong'));
          it.querySelectorAll('input[type="radio"]').forEach(input => { input.checked = false; input.disabled = false; });
          const btn = it.querySelector('[data-quiz-check]'); if (btn) btn.disabled = false;
          const fb = it.querySelector('.quiz-feedback'); if (fb) { fb.hidden = true; fb.innerHTML = ''; fb.className = 'quiz-feedback'; }
        });
        updateScore();
        section.scrollIntoView({ block: 'start', behavior: REDUCED ? 'auto' : 'smooth' });
      }
    });
    updateScore();
  }

  /* ------------------------------------------------------------------ */
  /*  search                                                            */
  /* ------------------------------------------------------------------ */
  const searchEntries = [];
  function buildSearchEntries() {
    for (const doc of [...CHAPTERS, ...LABS, ...PAGES]) {
      searchEntries.push({
        docId: doc.id, docKind: doc.kind, route: doc.route, anchor: '', heading: '',
        text: [doc.subtitle, doc.lead, doc.keyQuestion, ...(doc.objectives || []), ...(doc.tags || [])].filter(Boolean).join(' '),
        synthetic: true,
      });
    }
    for (const e of (DATA.searchIndex || [])) searchEntries.push(e);
  }
  let searchState = { open: false, query: '', results: [], selected: 0, lastFocus: null, timer: 0 };
  function docForEntry(e) {
    if (e.docKind === 'chapter') return CHAPTER_MAP.get(e.docId);
    if (e.docKind === 'lab') return LAB_MAP.get(e.docId);
    return PAGE_MAP.get(e.docId);
  }
  function searchEntryHref(e) {
    return `#${e.route}${e.anchor ? `?h=${encodeURIComponent(e.anchor)}` : ''}`;
  }
  function highlightEsc(raw, terms) {
    let out = esc(raw);
    const sorted = terms.filter(Boolean).slice().sort((a, b) => b.length - a.length);
    for (const t of sorted) {
      const et = esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!et) continue;
      try { out = out.replace(new RegExp(et, 'gi'), m => `<mark>${m}</mark>`); } catch (e) {}
    }
    return out;
  }
  function snippetFor(e, terms) {
    const doc = docForEntry(e);
    let text = e.synthetic ? [doc && doc.subtitle, doc && doc.lead].filter(Boolean).join(' ') : (e.text || doc && doc.lead || doc && doc.subtitle || '');
    if (!text) return '';
    const lower = text.toLowerCase();
    let pos = -1;
    for (const t of terms) { const p = lower.indexOf(t); if (p >= 0 && (pos < 0 || p < pos)) pos = p; }
    if (pos < 0) pos = 0;
    const start = Math.max(0, pos - 42);
    const end = Math.min(text.length, start + 150);
    let snip = text.slice(start, end).replace(/\s+/g, ' ');
    if (start > 0) snip = '…' + snip;
    if (end < text.length) snip += '…';
    return highlightEsc(snip, terms);
  }
  function runSearch(query) {
    searchState.query = query;
    const body = document.querySelector('.search-body');
    if (!body) return;
    const q = query.trim().toLowerCase();
    if (!q) {
      searchState.results = [];
      renderSearchIdle();
      return;
    }
    const terms = q.split(/\s+/).filter(Boolean).slice(0, 6);
    const raw = [];
    for (const e of searchEntries) {
      const doc = docForEntry(e);
      if (!doc) continue;
      const titleHay = `${doc.title} ${doc.shortTitle || ''} ${(doc.tags || []).join(' ')}`.toLowerCase();
      const headingHay = (e.heading || '').toLowerCase();
      const textHay = (e.text || '').toLowerCase();
      const fullHay = `${titleHay} ${headingHay} ${textHay}`;
      if (!terms.every(t => fullHay.includes(t))) continue;
      let score = 0;
      for (const t of terms) {
        if (titleHay.includes(t)) score += e.synthetic ? 130 : 38;
        if (headingHay.includes(t)) score += 90;
        if (textHay.includes(t)) score += 12 + Math.min(8, textHay.split(t).length - 2);
      }
      if (titleHay.includes(q)) score += e.synthetic ? 600 : 120;
      if (headingHay.includes(q)) score += 180;
      if (textHay.includes(q)) score += 45;
      if (e.synthetic) score += 25;
      score += Math.max(0, 12 - (doc.order || 99) * 0.12);
      raw.push({ e, score });
    }
    raw.sort((a, b) => b.score - a.score);
    const seen = new Map();
    const picked = [];
    for (const r of raw) {
      const key = `${r.e.docId}|${r.e.anchor}`;
      if (seen.has(key)) continue;
      const perDoc = seen.get(r.e.docId) || 0;
      if (perDoc >= 2) continue;
      seen.set(r.e.docId, perDoc + 1);
      seen.set(key, 1);
      picked.push(r.e);
      if (picked.length >= 24) break;
    }
    searchState.results = picked;
    searchState.selected = 0;
    renderSearchResults(terms);
  }
  function renderSearchIdle() {
    const body = document.querySelector('.search-body');
    if (!body) return;
    body.innerHTML = `<div class="search-hint"><span>不知道从哪开始？</span><span>也可以直接搜 API、章节名或症状</span></div>
      <div class="search-quick">
        <a href="#/chapter/01-map" data-search-go><strong>第 01 章 · 整机地图</strong><span>从复位向量到应用进程，先建立整机坐标</span></a>
        <a href="#/roadmap" data-search-go><strong>学习路线</strong><span>三条路线与 16 周节奏，按目标选择</span></a>
        <a href="#/labs" data-search-go><strong>实验手册</strong><span>QEMU 实验台、模块、字符设备与追踪</span></a>
        <a href="#/reference" data-search-go><strong>工程速查与术语</strong><span>启动、调试、错误码与常用命令</span></a>
      </div>
      <div class="search-hint"><span>试试搜索</span><span>点击填入</span></div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;padding:0 10px 12px"><button class="filter-chip" type="button" data-search-example="probe">probe</button><button class="filter-chip" type="button" data-search-example="DMA">DMA</button><button class="filter-chip" type="button" data-search-example="设备树">设备树</button><button class="filter-chip" type="button" data-search-example="PREEMPT_RT">PREEMPT_RT</button><button class="filter-chip" type="button" data-search-example="中断">中断</button><button class="filter-chip" type="button" data-search-example="Wi-Fi">Wi-Fi</button></div>`;
  }
  function renderSearchResults(terms) {
    const body = document.querySelector('.search-body');
    if (!body) return;
    if (!searchState.results.length) {
      body.innerHTML = `<div class="search-empty"><strong>没有找到“${esc(searchState.query.trim())}”</strong>试试更短的关键词、英文 API 名（如 <button class="filter-chip" type="button" data-search-example="platform_driver">platform_driver</button>），或换一个说法。</div>`;
      return;
    }
    body.innerHTML = `<div class="search-hint"><span>找到 ${searchState.results.length} 条相关内容</span><span>↑ ↓ 选择 · Enter 打开</span></div>` + searchState.results.map((e, i) => {
      const doc = docForEntry(e);
      if (!doc) return '';
      const kind = docKindLabel(doc);
      const title = e.synthetic || !e.heading ? doc.title : `${doc.title}`;
      const headingHtml = e.synthetic ? `<div class="sr-heading">${esc(doc.subtitle || '')}</div>` : (e.heading && e.heading !== doc.title ? `<div class="sr-heading">${highlightEsc(e.heading, terms)}</div>` : '');
      return `<a class="search-result${i === 0 ? ' is-selected' : ''}" href="${searchEntryHref(e)}" data-search-go data-search-index="${i}"><span class="sr-idx">${String(i + 1).padStart(2, '0')}</span><span class="sr-main"><span class="sr-top"><span class="sr-kind">${esc(kind)}</span><span class="sr-doc">${esc(doc.kind === 'chapter' ? `第 ${pad2(doc.order)} 章` : doc.kind === 'lab' ? `LAB ${pad2(doc.order)}` : 'PAGE')}</span></span><strong>${highlightEsc(title, terms)}</strong>${headingHtml}<span class="sr-snippet">${snippetFor(e, terms)}</span></span><span class="sr-arrow" aria-hidden="true">↗</span></a>`;
    }).join('');
  }
  function updateSearchSelection(next) {
    const list = Array.from(document.querySelectorAll('.search-result'));
    if (!list.length) return;
    searchState.selected = (next + list.length) % list.length;
    list.forEach((el, i) => { el.classList.toggle('is-selected', i === searchState.selected); if (i === searchState.selected) el.scrollIntoView({ block: 'nearest' }); });
  }
  function openSearch() {
    if (searchState.open) { const inp = document.querySelector('.search-input'); if (inp) inp.focus(); return; }
    searchState.open = true;
    searchState.lastFocus = document.activeElement;
    searchState.query = '';
    searchState.results = [];
    searchState.selected = 0;
    const root = document.getElementById('overlay-root');
    root.innerHTML = `<div class="overlay" id="search-overlay">
      <div class="modal-backdrop" data-search-close></div>
      <section class="search-modal" role="dialog" aria-modal="true" aria-label="搜索手册">
        <div class="search-bar">${icon('search')}<input class="search-input" type="search" placeholder="搜索章节、API、机制或故障现象…" aria-label="搜索手册" autocomplete="off" spellcheck="false"><button class="search-esc" type="button" data-search-close>ESC</button></div>
        <div class="search-body"></div>
        <div class="search-foot"><span><kbd>↑</kbd> <kbd>↓</kbd> 选择</span><span><kbd>Enter</kbd> 打开</span><span><kbd>Esc</kbd> 关闭</span><span style="margin-left:auto">搜索覆盖 ${CHAPTERS.length} 章 · ${LABS.length} 个实验 · 速查与路线</span></div>
      </section>
    </div>`;
    document.body.classList.add('modal-open');
    const overlay = document.getElementById('search-overlay');
    const input = overlay.querySelector('.search-input');
    renderSearchIdle();
    setTimeout(() => input.focus(), 20);
    input.addEventListener('input', () => {
      clearTimeout(searchState.timer);
      const val = input.value;
      searchState.timer = setTimeout(() => runSearch(val), 60);
    });
    overlay.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') { e.preventDefault(); updateSearchSelection(searchState.selected + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); updateSearchSelection(searchState.selected - 1); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        const list = Array.from(overlay.querySelectorAll('.search-result'));
        const sel = list[searchState.selected];
        if (sel) { window.location.hash = sel.getAttribute('href'); closeSearch(false); }
      } else if (e.key === 'Tab') {
        const focusables = Array.from(overlay.querySelectorAll('input, button, a[href]')).filter(el => el.offsetParent !== null);
        if (!focusables.length) return;
        const first = focusables[0], last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });
    overlay.addEventListener('click', e => {
      const result = e.target.closest('[data-search-go]');
      if (result) { closeSearch(false); return; }
      if (e.target.closest('[data-search-close]')) { closeSearch(true); return; }
      const example = e.target.closest('[data-search-example]');
      if (example) { input.value = example.dataset.searchExample; runSearch(input.value); input.focus(); }
    });
  }
  function closeSearch(restoreFocus) {
    if (!searchState.open) return;
    clearTimeout(searchState.timer);
    searchState.open = false;
    const root = document.getElementById('overlay-root');
    if (root) root.innerHTML = '';
    document.body.classList.remove('modal-open');
    const prev = searchState.lastFocus;
    searchState.lastFocus = null;
    if (restoreFocus !== false && prev && typeof prev.focus === 'function') { try { prev.focus({ preventScroll: true }); } catch (e) {} }
  }

  /* ------------------------------------------------------------------ */
  /*  toast + clipboard                                                 */
  /* ------------------------------------------------------------------ */
  function toast(msg) {
    const region = document.getElementById('toast-region');
    if (!region) return;
    const el = document.createElement('div');
    el.className = 'toast';
    el.innerHTML = `${icon('check')}<span></span>`;
    el.querySelector('span').textContent = msg;
    region.appendChild(el);
    while (region.children.length > 3) region.removeChild(region.firstElementChild);
    setTimeout(() => { el.classList.add('is-leaving'); setTimeout(() => el.remove(), 240); }, 2400);
  }
  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
    } catch (e) {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.top = '0';
      document.body.appendChild(ta); ta.focus(); ta.select(); ta.setSelectionRange(0, ta.value.length);
      const ok = document.execCommand('copy'); ta.remove(); return ok;
    } catch (e) { return false; }
  }

  /* ------------------------------------------------------------------ */
  /*  progress UI sync                                                  */
  /* ------------------------------------------------------------------ */
  function updateSideProgress() {
    const slot = document.getElementById('side-progress-slot');
    const total = CHAPTERS.length;
    const count = store.completedChapters.length;
    const pct = total ? Math.round(count / total * 100) : 0;
    const next = nextUnfinishedChapter();
    const resume = getResumeChapter();
    if (slot) slot.innerHTML = sideProgressHTML(count, total, pct, next, resume, next && resume ? `#/chapter/${resume.id}` : '#/roadmap');
  }
  function syncCompletion(kind, id) {
    const done = isDone(kind, id);
    const key = kind === 'chapter' ? 'completedChapters' : 'completedLabs';
    const doc = kind === 'chapter' ? CHAPTER_MAP.get(id) : LAB_MAP.get(id);
    document.querySelectorAll(`[data-complete-${kind}="${id}"]`).forEach(btn => {
      btn.classList.toggle('is-done', done);
      btn.setAttribute('aria-pressed', done ? 'true' : 'false');
      btn.innerHTML = `${icon(done ? 'check' : 'circle')}<span>${kind === 'chapter' ? (done ? '已完成' : '标记为已完成') : (done ? '实验已完成' : '标记实验完成')}</span>`;
    });
    if (kind === 'chapter') {
      document.querySelectorAll(`[data-side-chapter="${id}"]`).forEach(a => a.classList.toggle('is-done', done));
      document.querySelectorAll(`.stage-ch-link[href="#/chapter/${id}"]`).forEach(a => a.classList.toggle('is-done', done));
      updateSideProgress();
      const endCopy = document.querySelector('.doc-end-cta .end-copy');
      if (endCopy && kind === 'chapter') {
        const strong = endCopy.querySelector('strong'); const span = endCopy.querySelector('span');
        if (strong) strong.textContent = done ? '这一章已经学完。' : '读完不算完，能讲清才算。';
        if (span) span.textContent = done ? '可以继续下一章，或回到自测检查有没有漏掉边界。' : '合上页面：用自己的话解释本章的核心路径，再标记完成。';
      }
    }
    void key; void doc;
  }
  function toggleCompletion(kind, id) {
    const prop = kind === 'chapter' ? 'completedChapters' : 'completedLabs';
    const set = new Set(store[prop]);
    const wasDone = set.has(id);
    if (wasDone) set.delete(id); else set.add(id);
    store[prop] = Array.from(set);
    saveStore();
    syncCompletion(kind, id);
    if (wasDone) toast(kind === 'chapter' ? '已取消完成标记。' : '已取消实验完成标记。');
    else if (kind === 'chapter') {
      const total = CHAPTERS.length;
      toast(`已标记完成 · 全书进度 ${store.completedChapters.length}/${total} 章`);
    } else toast(`实验完成 ${store.completedLabs.length}/${LABS.length}`);
  }

  /* ------------------------------------------------------------------ */
  /*  route rendering                                                   */
  /* ------------------------------------------------------------------ */
  let hasRendered = false;
  function parseRoute() {
    const raw = location.hash.replace(/^#/, '') || '/';
    let pathPart = raw, queryPart = '';
    const qi = raw.indexOf('?');
    if (qi >= 0) { pathPart = raw.slice(0, qi); queryPart = raw.slice(qi + 1); }
    let path = pathPart.replace(/\/+$/, '') || '/';
    // Support #/roadmap#route-... style links from the home page.
    let fragment = '';
    const hi = path.indexOf('#');
    if (hi >= 0) { fragment = path.slice(hi + 1); path = path.slice(0, hi) || '/'; }
    return { path, query: new URLSearchParams(queryPart), fragment };
  }
  function setMeta(title, desc) {
    document.title = title ? `${title} · 嵌入式 Linux 全景手册` : '嵌入式 Linux 全景手册 — 从裸机到驱动架构';
    const meta = document.querySelector('meta[name="description"]');
    if (meta && desc) meta.setAttribute('content', desc);
  }
  function closeNav() { document.body.classList.remove('nav-open'); const btn = document.querySelector('[data-menu-toggle]'); if (btn) btn.setAttribute('aria-expanded', 'false'); }
  function openNav() { document.body.classList.add('nav-open'); const btn = document.querySelector('[data-menu-toggle]'); if (btn) btn.setAttribute('aria-expanded', 'true'); const first = document.querySelector('.sidebar a'); if (first) setTimeout(() => first.focus({ preventScroll: true }), 80); }
  function renderRoute() {
    cleanupView();
    if (searchState.open) closeSearch(false);
    closeNav();
    document.body.classList.remove('modal-open');
    const route = parseRoute();
    const root = document.getElementById('app');
    let content = '', crumb = '总览', title = '', desc = '', docForProgress = null;

    if (route.path === '/' || route.path === '/index.html') {
      content = homeHTML(); crumb = '全景手册'; title = ''; desc = DATA.meta.description;
      setMeta('', desc);
    } else if (route.path === '/labs') {
      content = labsIndexHTML(); crumb = '实验手册'; setMeta('实验手册', '嵌入式 Linux 动手实验：QEMU 实验台、内核模块、字符设备、设备树、追踪与 KUnit。');
    } else if (route.path === '/sources') {
      const focus = route.query.get('focus') || '';
      content = sourcesHTML(focus); crumb = '来源库'; setMeta('来源库与核验记录', '所有引用来源的登记、分级与 HTTP 核验记录。');
    } else if (route.path === '/roadmap' || route.path === '/reference') {
      const pageId = route.path === '/roadmap' ? 'roadmap' : 'reference';
      const page = PAGE_MAP.get(pageId);
      if (!page) { content = notFoundHTML(route); crumb = '未找到'; setMeta('页面未找到'); }
      else {
        content = pageViewHTML(page);
        crumb = page.shortTitle || page.title;
        setMeta(page.title, page.subtitle || '');
        docForProgress = page;
        document.title = `${page.title} · 嵌入式 Linux 全景手册`;
      }
    } else if (route.path.startsWith('/chapter/')) {
      const id = decodeURIComponent(route.path.slice('/chapter/'.length));
      const ch = CHAPTER_MAP.get(id);
      if (!ch) { content = notFoundHTML(route); crumb = '未找到'; setMeta('章节未找到'); }
      else {
        recordVisit('chapter', id);
        content = chapterViewHTML(ch); crumb = `${pad2(ch.order)} · ${ch.shortTitle || ch.title}`; setMeta(ch.title, ch.subtitle);
        docForProgress = ch;
      }
    } else if (route.path.startsWith('/lab/')) {
      const id = decodeURIComponent(route.path.slice('/lab/'.length));
      const lab = LAB_MAP.get(id);
      if (!lab) { content = notFoundHTML(route); crumb = '未找到'; setMeta('实验未找到'); }
      else {
        recordVisit('lab', id);
        content = labViewHTML(lab); crumb = `实验 ${pad2(lab.order)} · ${lab.shortTitle || lab.title}`; setMeta(lab.title, lab.subtitle);
        docForProgress = lab;
      }
    } else {
      content = notFoundHTML(route); crumb = '页面未找到'; setMeta('页面未找到');
    }

    // #/roadmap#route-xxx links: use route.fragment to scroll after hydration
    root.innerHTML = shellHTML(route, crumb, content);
    const view = root;

    // Hydrate dynamic content before building TOC.
    if (route.path === '/roadmap') hydrateRoadmap();
    if (route.path === '/reference') hydrateReference();
    if (route.path === '/sources') hydrateSources(route.query.get('focus') || '');
    hydrateQuiz();

    // Decorate + build TOC / reading progress.
    const body = document.getElementById('doc-body') || document.getElementById('page-body');
    if (docForProgress && body) {
      const isReadingView = !!document.querySelector('.reading-layout');
      if (route.path === '/roadmap' || route.path === '/reference') {
        // Add a compact page nav before the prose; setupToc fills it from the hydrated page.
        if (!document.getElementById('page-toc-slot')) {
          const nav = document.createElement('nav'); nav.id = 'page-toc-slot'; nav.className = 'page-toc-slot';
          const header = document.querySelector('.page-header');
          if (header) header.insertAdjacentElement('afterend', nav);
        }
      }
      setupToc(route.path, { reading: isReadingView, active: isReadingView });
      const heading = route.query.get('h');
      if (heading) setTimeout(() => { if (scrollToAnchor(heading, false)) { try { window.__elSetActive && window.__elSetActive(); } catch (e) {} } }, 90);
      else {
        if (route.fragment) setTimeout(() => { const el = document.getElementById(route.fragment); if (el) el.scrollIntoView({ block: 'start', behavior: REDUCED ? 'auto' : 'smooth' }); }, 160);
        else settleTop();
      }
      updateReadingProgress(isReadingView);
    } else {
      if (route.path === '/sources' && route.query.get('focus')) window.scrollTo(0, 0);
      else settleTop();
    }

    // Focus main for keyboard/screen-reader users after navigation (not first paint).
    if (hasRendered) {
      const main = document.getElementById('main');
      if (main) main.focus({ preventScroll: true });
    }
    hasRendered = true;
    window.__elRoute = route;
    window.__elReading = !!document.querySelector('.reading-layout');
  }
  function notFoundHTML(route) {
    return `<div class="notfound"><div class="nf-code">404 / LOST IN THE KERNEL</div><h1>这一页不存在。</h1><p>链接可能已变更，或者地址里有一个拼写错误。你可以搜索关键词，或回到整机地图重新出发。</p><div class="nf-actions"><a class="btn btn-primary" href="#/">回到总览 ${icon('arrow')}</a><button class="btn btn-ghost" type="button" data-open-search>${icon('search')} 搜索手册</button></div></div>`;
  }
  function settleTop(delays) {
    const go = () => { try { window.scrollTo({ top: 0, left: 0, behavior: 'instant' }); } catch (e) {} };
    go();
    requestAnimationFrame(go);
    for (const d of (delays || [110, 260])) setTimeout(go, d);
  }

  /* ------------------------------------------------------------------ */
  /*  global events                                                     */
  /* ------------------------------------------------------------------ */
  function isTypingTarget(t) {
    return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
  }
  function bindGlobal() {
    document.addEventListener('click', e => {
      const t = e.target;
      if (!(t instanceof Element)) return;

      const skip = t.closest('.skip-link');
      if (skip) {
        e.preventDefault();
        const main = document.getElementById('main');
        if (main) { main.focus({ preventScroll: true }); main.scrollIntoView({ block: 'start', behavior: 'auto' }); }
        return;
      }
      const menu = t.closest('[data-menu-toggle]');
      if (menu) { if (document.body.classList.contains('nav-open')) closeNav(); else openNav(); return; }
      if (t.closest('[data-close-nav]')) { closeNav(); return; }
      if (t.closest('[data-open-search]')) { e.preventDefault(); openSearch(); return; }
      const themeBtn = t.closest('[data-theme-toggle]');
      if (themeBtn) { toggleTheme(); return; }

      const clearFocus = t.closest('[data-clear-source-focus]');
      if (clearFocus) { location.hash = '#/sources'; return; }

      const complete = t.closest('[data-complete-chapter]');
      if (complete) { toggleCompletion('chapter', complete.dataset.completeChapter); return; }
      const completeLab = t.closest('[data-complete-lab]');
      if (completeLab) { toggleCompletion('lab', completeLab.dataset.completeLab); return; }

      const copyBtn = t.closest('[data-copy-code]');
      if (copyBtn) {
        const block = copyBtn.closest('.codeblock'); const code = block && block.querySelector('code');
        if (code) {
          copyText(code.textContent || '').then(ok => {
            if (!ok) { toast('复制失败：请手动选中代码块内容。'); return; }
            copyBtn.classList.add('is-copied'); const label = copyBtn.querySelector('span'); const old = label ? label.textContent : '';
            if (label) label.textContent = '已复制';
            setTimeout(() => { copyBtn.classList.remove('is-copied'); if (label) label.textContent = old || '复制'; }, 1600);
          });
        }
        return;
      }

      const share = t.closest('[data-share-link]');
      if (share) {
        copyText(location.href).then(ok => toast(ok ? '链接已复制到剪贴板。' : '复制失败，请手动复制地址栏链接。'));
        return;
      }
      const printBtn = t.closest('[data-print-page]');
      if (printBtn) { window.print(); return; }
      if (t.closest('[data-to-top]')) { window.scrollTo({ top: 0, behavior: REDUCED ? 'auto' : 'smooth' }); return; }

      const routeToggle = t.closest('[data-route-toggle]');
      if (routeToggle) {
        const card = routeToggle.closest('.route-choose'); if (!card) return;
        const open = card.classList.toggle('is-open'); routeToggle.setAttribute('aria-expanded', open ? 'true' : 'false'); routeToggle.textContent = open ? '收起章节' : '展开章节'; return;
      }

      const anchor = t.closest('a[data-anchor]');
      if (anchor) {
        e.preventDefault();
        const id = anchor.dataset.anchor; const route = parseRoute();
        if (scrollToAnchor(id, true)) {
          try { history.replaceState(null, '', `#${route.path}?h=${encodeURIComponent(id)}`); } catch (err) {}
          document.querySelectorAll('[data-anchor]').forEach(a => a.classList.toggle('is-active', a.dataset.anchor === id));
          const details = anchor.closest('details'); if (details) details.open = false;
        }
        return;
      }
      const hlink = t.closest('.heading-link');
      if (hlink) {
        e.preventDefault();
        const route = parseRoute();
        const url = `${location.href.split('#')[0]}${hlink.getAttribute('href')}`;
        copyText(url).then(ok => toast(ok ? '已复制本节链接。' : '复制失败，请手动复制地址栏链接。'));
        try { history.replaceState(null, '', hlink.getAttribute('href')); } catch (err) {}
        return;
      }
      const layer = t.closest('[data-stack-layer]');
      if (layer) {
        const item = STACK_LAYERS.find(l => l.id === layer.dataset.stackLayer); if (!item) return;
        document.querySelectorAll('[data-stack-layer]').forEach(b => { const on = b === layer; b.classList.toggle('is-active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
        const detail = document.getElementById('board-detail'); if (detail) detail.innerHTML = boardDetailHTML(item);
        return;
      }
      const searchGo = t.closest('[data-search-go]');
      if (searchGo) { closeSearch(false); return; }
    });

    document.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); if (searchState.open) { const inp = document.querySelector('.search-input'); if (inp) inp.focus(); } else openSearch(); return; }
      if (e.key === '/' && !isTypingTarget(e.target) && !e.ctrlKey && !e.metaKey && !e.altKey && !searchState.open) { e.preventDefault(); openSearch(); return; }
      if (e.key === 'Escape') {
        if (searchState.open) { e.preventDefault(); closeSearch(true); return; }
        if (document.body.classList.contains('nav-open')) { e.preventDefault(); closeNav(); const btn = document.querySelector('[data-menu-toggle]'); if (btn) btn.focus(); return; }
      }
    });

    window.addEventListener('hashchange', () => {
      if (searchState.open) closeSearch(false);
      renderRoute();
    });
  }
  function toggleTheme() {
    const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', next === 'dark' ? '#0e1411' : '#f3efe5');
    const btn = document.querySelector('[data-theme-toggle]');
    if (btn) btn.setAttribute('aria-label', next === 'dark' ? '切换到浅色主题' : '切换到深色主题');
    toast(next === 'dark' ? '已切换到深色主题。' : '已切换到浅色主题。');
  }

  /* ------------------------------------------------------------------ */
  /*  boot                                                              */
  /* ------------------------------------------------------------------ */
  function init() {
    try { if ('scrollRestoration' in history) history.scrollRestoration = 'manual'; } catch (e) {}
    buildSearchEntries();
    document.getElementById('app').innerHTML = '';
    bindGlobal();
    renderRoute();
  }
  init();
})();
