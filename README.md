# 嵌入式 Linux 全景手册

> 从裸机到系统，把嵌入式 Linux 真正学通。  
> **6 个阶段 · 30 章 · 6 个递进实验 · 51 个术语 · 399 条可回溯来源**（来源与统计以页面实时显示为准）

一套为**有 STM32 裸机经验、计算机背景、正在或准备从事嵌入式 Linux 驱动开发**的工程师准备的中文学习手册。它是一个**完全离线的静态网站**：不需要服务器、不加载任何外部脚本/字体/CDN，双击 `index.html` 即可阅读；也可用本地静态服务器预览。

**在线访问（GitHub Pages）：** <https://sos-xiaobai.github.io/embedded-linux-field-manual/>  
**GitHub 仓库：** <https://github.com/sos-xiaobai/embedded-linux-field-manual>

---

## 立即开始

1. **在线访问：** 打开 <https://sos-xiaobai.github.io/embedded-linux-field-manual/>（GitHub Pages，HTTPS）。
2. **离线打开：** 双击 [index.html](index.html)（Chrome / Edge / Firefox / Safari 现代版本）。
3. 或本地预览：

   ```bash
   npm run serve
   # http://127.0.0.1:4173/
   ```

   如果端口被占用，可设置 `PORT` 环境变量，如 `PORT=8080 npm run serve`。

3. 建议路径：先读首页的「整机剖面」与第 01 章，再从 [学习路线](index.html#/roadmap) 里选一条主线。学习进度保存在当前浏览器的 `localStorage`，不会上传。

> 打开页面无需 Node/npm；Node 仅用于重新构建、校验来源与跑浏览器测试。

---

## 它包含什么

| 模块 | 内容 |
| --- | --- |
| **6 个阶段 · 30 章** | 从整机地图、启动链、工具链、设备树，到模块/字符设备/设备模型/中断/并发/DMA/电源，再到系统接口、调度、虚拟内存、VFS、块层，以及 GPIO/I2C/SPI/input/IIO/ASoC/DRM/V4L2/网络/Wi-Fi/USB、调试、安全、实时、测试、设计模式与量产。 |
| **完整学习路线** | 3 条路线（驱动工程师主线、系统平台主线、实时/连接专项）+ 16 周建议节奏 + 每阶段验收标准；路线卡会随你的完成进度更新。 |
| **6 个动手实验** | QEMU AArch64 实验台 → 第一个模块 → 字符设备 → 设备树 + platform → dynamic debug/ftrace/kprobe → KUnit。每个实验含代码、命令、预期观察点、验收清单与排障表。 |
| **工程速查与术语** | 启动/bring-up 速查、驱动评审清单、dynamic debug/ftrace/kprobe 命令、错误码、常见观测命令、源码路径地图；51 个术语可搜索。 |
| **来源库与核验记录** | 399 条来源逐条登记：标题、发布方、适用说明、原始依据/权威解读分级、HTTP 核验状态与时间。正文引用编号与页尾依据一一对应。 |
| **120 道自测题** | 每章 4 道，在章节末尾即时核对答案与解析；交互式选择、解析反馈、重做。 |
| **首页导航** | 可点击的「整机剖面」、裸机经验迁移、按症状索引问题（probe 不进、中断不来、DMA 出错、睡死、掉盘、Wi‑Fi 连不上……）。 |

**基线：** Linux **6.18 LTS**（6.18.7 用于实验验证；来源核验基准日 **2026-12-20**）。  
**适合谁：** 有 C/数据结构基础、写过裸机；想系统补齐 Linux 驱动与系统知识，而不是背 API。  
**不适合谁：** 想找“十分钟上手某个芯片 SDK”或特定板卡的寄存器配置集——本手册强调机制、路径、边界与可迁移能力；具体硬件请以原理图、数据手册和 BSP 为准。

---

## 内容设计

- **从已知到未知。** 每章尽量先用裸机里熟悉的模型建立直觉（寄存器、NVIC、while(1)、静态内存），再指出 Linux 的不同（设备模型、GIC/irqdomain、抢占与多核、slab/DMA 所有权）。每章至少一个 `从裸机迁移` 提示框。
- **路径先于 API。** 先画调用链/所有权/上下文，再看接口签名；写代码时强调“谁调用、在什么上下文、失败如何返回、资源如何回滚”。
- **可靠优先，可回溯。** 关键结论配 `{{src:...}}` 引用；来源优先级为：内核官方文档/规范/源码 → 项目官方文档 → Bootlin/LWN/man 页；不引用博客农场与无署名内容；不编造寄存器值、性能数字或“实测结果”。
- **版本意识。** 明确区分“6.18 当前行为”与“旧教材写法”，如 `platform_driver.remove` 返回 `void`、`class_create()` 单参数、`hrtimer_setup()`、PREEMPT_RT 自 6.12 合入、EEVDF 自 6.6 成为默认公平调度器、RT throttling 的版本变化等。
- **输出驱动。** 每章有目标、图、代码/命令、易错点、排障视角、自测与依据；实验要求留下可复现记录，而不是只截图。
- **公开验证边界。** 哪些代码实际编译/运行过、哪些只是教学骨架、哪些硬件相关值必须按数据手册调整，见 [VERIFICATION.md](VERIFICATION.md)。

---

## 目录结构

```text
.
├─ index.html                 # 成品入口（构建生成；可直接双击）
├─ assets/
│  ├─ styles.css              # 设计系统：浅色/深色、响应式、打印
│  ├─ app.js                  # 路由、搜索、TOC、进度、自测、术语、来源库
│  └─ content.js              # 构建生成的内容包（含 HTML、索引、来源）
├─ src/
│  ├─ content/
│  │  ├─ chapters/            # 30 章 Markdown 正文
│  │  ├─ labs/                # 6 个实验 Markdown
│  │  └─ pages/               # 学习路线 / 工程速查
│  ├─ data/
│  │  ├─ curriculum.json      # 课程表：阶段、章节、实验、路线
│  │  ├─ sources.base.json    # 基础来源库
│  │  ├─ sources.d/           # 各作者补充来源（自动合并）
│  │  ├─ quizzes/             # 每章自测（4 题）
│  │  ├─ glossary.json        # 术语表
│  │  ├─ roadmap.json         # 16 周节奏
│  │  └─ troubleshooting.json # 症状索引
│  ├─ assets/                 # CSS/JS 源文件
│  └─ index.template.html     # 页面模板
├─ lab-code/                  # 可下载的实验代码（C、Makefile、dts、KUnit patch）
│  ├─ hello/ module/ chardev/ platform/ kunit/
│  └─ linux-lab.config        # 实验 05/06 需要的内核配置片段
├─ tools/                     # 构建、来源核验、内容审计、本地服务、复现脚本
├─ tests/                     # Playwright 交互/响应式测试
├─ verification/              # 来源核验报告、内容审计、技术审校、截图
├─ AUTHORING.md               # 内容与来源写作规范（给贡献者）
├─ VERIFICATION.md            # 构建/来源/代码/UI 验证记录与边界
└─ README.md
```

---

## 本地开发与重建

要求 Node.js 20+（本项目在 Node 24 上构建/测试）。

```bash
npm install

# 1) 核验来源（HTTP GET；写入 verification/sources-report.json）
npm run verify-sources

# 2) 正式构建（会检查所有章节/自测/来源/站内链接）
npm run build

# 3) 严格构建：30 章齐全、每章 ≥1200 汉字、≥3 来源、≥3 自测题，
#    并且所有被引用来源都通过了链接核验
npm run build:strict

# 4) 内容结构审计（字数、代码块、提示框、自测答案分布等）
npm run audit

# 5) 浏览器交互测试（需本机 Chrome；不在默认路径时设置 CHROME_PATH）
npm run test:ui

# 6) 本地预览
npm run serve
```

> `npm run verify-sources` 会并发请求约 400 个 URL，并逐条写入报告；LWN 为礼貌起见串行抓取。若某个网站暂时限流，重跑即可（脚本对 429/5xx 有退避重试）。
>
> 修改正文后：`npm run build`。新增章节自测：`src/data/quizzes/<chapter-id>.json`（3–4 题，四选一，`answer` 从 0 开始）。新增来源：放进 `src/data/sources.d/<your>.json`，结构见 `AUTHORING.md`。

---

## 实验与代码

实验以 **QEMU AArch64 `virt` + Buildroot 2026.11 / Linux 6.18.7** 为基线（LAB 01），后续实验复用同一环境。源码与脚本都在 [lab-code/](lab-code/)：

| 实验 | 关键产物 | 已验证内容（详见 VERIFICATION） |
| --- | --- | --- |
| LAB 01 | Buildroot/QEMU 环境、`hello.c` | 命令取自官方手册与 defconfig；**整包 Buildroot 构建未在编写环境端到端完成**；等价的 QEMU + 6.18.7 + BusyBox 启动/交叉编译已验证 |
| LAB 02 | `hello_mod.c`、`Makefile` | 交叉编译、`insmod`/`rmmod`、参数、`fail_init` 错误路径在 QEMU 6.18.7 中通过 |
| LAB 03 | `demo_chardev.c`、`test_chardev.c`、共享 UAPI 头 | 10 项用户态检查全部通过：回绕、阻塞/非阻塞、poll、ioctl、fork 唤醒 |
| LAB 04 | `el_demo_platform.c`、`inject-demo-node.py` | 定制 QEMU DTB、compatible 匹配、probe、device_property、sysfs、rmmod 后设备仍存在——均在 QEMU 中验证 |
| LAB 05 | 在 LAB 03 模块上做 dynamic debug / function_graph / kprobe | 三条路径均在 QEMU 6.18.7 中实际运行：callsite `=p`、`demo_read/write` 函数树、`p:`/`r:` 事件与 `-EAGAIN` 返回值 |
| LAB 06 | `demo_kunit.c`、`.kunitconfig`、`demo-kunit.patch` | 干净 6.18.7 源码 + `kunit_tool`（UML）：**7 tests passed (1 固定 + 6 参数化)** |

实验的完整步骤、预期结果与排障见网页的「实验手册」，代码见 [lab-code/README.md](lab-code/README.md)。

---

## 来源与可靠性

- **分级**：`原始依据`（Tier 1）= 内核官方文档、Linux v6.18 源码镜像、Arm/IEEE 规范、项目官方手册；`权威解读`（Tier 2）= Bootlin 培训、LWN 技术文章、man 页与长期维护的工具文档。
- **逐条核验**：[verification/sources-report.json](verification/sources-report.json) 记录每条 URL 的 HTTP 状态、最终 URL、核验日期与备注（含反爬/404 页识别）。本页及网页来源库实时显示“已核验/待核验”。
- **有边界的结论**：硬件引脚、寄存器地址、时序与性能数字必须回到数据手册/实际测量；来源说明 `scope` 写清每条资料支撑什么，不要拿总入口页“证明”具体细节。
- **独立审校**：技术审校记录见 [verification/technical-review.md](verification/technical-review.md)；构建、代码、UI 验证与未覆盖项见 [VERIFICATION.md](VERIFICATION.md)。

> 说明：链接可访问不等于内容永远正确。内核 API、文档路径与硬件行为会版本演进；本手册以 6.18 LTS 为基线，遇到差异请以你的 BSP 固定源码与数据手册为准。

---

## 许可与致谢

- 本手册的原创中文正文、站点设计与教学代码用于学习目的；C 内核模块与 KUnit 示例文件以 `SPDX-License-Identifier: GPL-2.0` 标记，以符合与内核源码/符号使用的常见约定。引用、链接的第三方文档、源码与图片归原作者所有，按其各自许可使用；本站不转载大段受版权保护内容。
- 感谢 Linux 内核社区、Bootlin、LWN、Arm、IEEE、各维护者与文档作者——没有这些公开、可核查的一手资料，这本手册不可能被写出来。
- 本手册不是 Linux 内核或任何厂商的官方文档；文中提及的商标归各自所有者。

**有问题 / 发现错误？** 先在对应章节的“本章依据”与 [来源库](index.html#/sources) 对照原始资料；如确认为手册问题，请记录章节、原文、来源与建议修法，按 `AUTHORING.md` 的规范修正并重跑 `npm run audit` 与 `npm run test:ui`。
