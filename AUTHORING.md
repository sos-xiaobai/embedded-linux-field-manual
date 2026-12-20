# 内容写作规范（给章节作者）

> 项目：**嵌入式 Linux 全景手册**（工作区根目录，静态站）。
> 读者：计算机专业出身、有 STM32 裸机经验、正在或准备从事嵌入式 Linux 驱动开发的工程师。
> 基线：**Linux 6.18 LTS**（2025-11-30 发布；官方 LTS 列表见 `kernel-releases`）。资料检索/核验基准日：**2026-12-20**（Asia/Shanghai）。
> 你只负责分配给自己的**章节 Markdown、章节自测题 JSON、必要时自己的来源补充 JSON**。不要改 UI、构建脚本、课程表、`sources.base.json`、实验/页面、其他人的文件。

## 1. 交付物

每位作者只写以下三类文件（以任务分配为准）：

1. `src/content/chapters/<chapter-id>.md` —— 章节正文（纯 Markdown，无 front matter，无 H1）。
2. `src/data/quizzes/<chapter-id>.json` —— 3–4 道自测题（结构见 §5）。
3. 需要新增来源时：`src/data/sources.d/<writer-name>.json` —— **一个作者一个文件**，数组，格式见 §4。已有基础来源库非常全，能复用就复用；新增要克制、准确、可访问。

禁止修改：`src/data/curriculum.json`、`src/data/sources.base.json`、`tools/**`、`src/assets/**`、`src/index.template.html`、其他作者的章节/自测/来源文件、`src/content/labs/**`、`src/content/pages/**`。发现课程表需要调整时，在最终汇报里说明，不要自行修改。

## 2. 质量目标（硬要求）

- **中文、原创、技术准确**。面向有裸机经验的工程师：先用熟悉的模型类比，再指出 Linux 的不同；不要写成 API 堆砌或百科词条。
- **篇幅**：每章正文 **不少于 2,800 个汉字**（建议 3,200–4,800；代码、表格不计入）。不要用空话凑字数；用机制、路径、取舍、失败模式、源码入口来填满。
- **可回溯**：每个关键事实、机制或版本结论都要有 `{{src:source-id}}` 依据。每章至少引用 **4 个不同来源**（建议 5–8 个），正文中的上标会自动编号，并在页尾自动生成「本章依据」。不要堆引用：把引用放在对应论断附近。
- **有例子**：每章至少 **2 个代码块**（核心驱动章 4–6 个）。优先给能说明机制的短代码/命令/源码片段/设备树片段，并逐段解释关键行、错误路径和边界。不要贴无法解释的大段代码。
- **有结构**：每章至少 1 张表 + 1 个 `:::diagram` 图 + 1 个 `:::bridge`（裸机迁移）+ 1 个 `:::warning`（易错点）+ 1 个 `:::insight`（架构洞察）+ 结尾 `:::takeaway`（本章速记）。不要机械套模板，标题要有信息量。
- **自测**：每章 3–4 题，四选一，`answer` 从 0 开始；覆盖概念辨析、代码/日志阅读、工程判断；解析要讲“为什么其他选项错”。
- **章节衔接**：正文自然引用前后章节（用 `#/chapter/<id>` 链接），结尾用 `:::takeaway` 收束，不写“延伸阅读”（来源自动生成）。不要出现 `TODO`、“待补充”、“占位”。
- **可靠优先**：宁可写“取决于版本/硬件，需要查 binding 与数据手册”，也不要编造：
  - 不编造寄存器地址、引脚号、时序数值、性能数字、型号参数、协议细节；需要具体数值时，只能引用数据手册/规范并标来源，或明确标为“示例假定值”。
  - 不把示例 `compatible = "acme,..."` 写成内核已有 binding；必须说明“教学示例，真实产品需新增 binding 并走 review”。
  - 不声称代码“已实测/已上板”，除非任务明确给你测试结果。可以说“以下为骨架，需按数据手册与目标板调整”；真正的可运行验证步骤归实验手册。
  - 版本性结论要标版本或用当前基线核对（例：EEVDF 自 6.6 起成为默认公平调度器；PREEMPT_RT 在 6.12 合入主线，但仍是可选项，不是默认抢占模型）。
  - 区分“机制事实”“设计取舍”“经验建议”。不要绝对化（“所有/一定/永远不会”）。
- **API 以 v6.18 为准**：不要照抄旧教材。已确认的签名（v6.18 源码）：
  - `struct platform_driver.remove` 返回 `void`；`i2c_driver.remove`、`spi_driver.remove` 也返回 `void`；`probe` 仍返回 `int`。
  - `file_operations` 的 `.read/.write` 仍在，但现代内核常用 `.read_iter/.write_iter`；`unlocked_ioctl` 返回 `long`。
  - `class_create()` 现在只接受 `name` 一个参数；不要用 `class_create(THIS_MODULE, ...)`。
  - 涉及具体 API 时，先在 `https://github.com/torvalds/linux/blob/v6.18/...` 看真实声明/用法（这是已核验的镜像），或查 `docs.kernel.org`。不确定就少写“完整可编译代码”，写清片段并标出应查的源码路径。
- **代码规范**：代码块写 `title="文件名或命令"`；C 代码尽量符合内核风格（Tab 或 8 空格可选；一致即可；错误路径 `goto`）；shell 命令不写提示符；不要伪造终端输出；若要给预期输出，标成“预期输出示例”并确保与命令一致（无法确认的不要贴输出）。
- **可读性**：段落 2–5 行；H2 每章 5–9 个；H3 少量；表格列不要太多；中文使用全角标点；技术名词首次出现给英文。
- **独立阅读**：读者不一定会先读完前置章。关键概念给一句定义/引用；但不要整章重复别章内容，交叉链接即可。

## 3. Markdown 与组件语法

正文直接写（**不要 YAML front matter**），标题由构建器从 `curriculum.json` 生成，因此正文**不要写 `#` 一级标题**，从 `##` 开始。

### 3.1 引用来源

在需要依据的句子后写 `{{src:source-id}}`。构建器按首次出现自动编号 `[1]`，并在文末列出。可以连续引用：`{{src:kernel-driver-model}}{{src:kernel-driver-binding}}`。**必须用已存在或你新增的 source id**。

- 基础来源见 `src/data/sources.base.json`。可读其中的 `scope` 判断其适合支撑什么。
- 引用源码统一用 GitHub v6.18 镜像：`https://github.com/torvalds/linux/blob/v6.18/<path>`。不要用 elixir.bootlin.com（自动抓取会被反爬拦截）、不要用随机博客/CSDN/知乎/百度百科/面试题站。
- 新来源的权威顺序：官方文档/规范/源码 > 项目官方文档 > 长期维护培训（Bootlin）或 LWN / man 页 > 其它。不要引用 SEO 农场、AI 摘要、无署名转载。
- 新增来源前先确认 URL 返回正常且标题准确（可用 web_fetch 或 `curl.exe -I` / 小脚本；不要写一个你没验证的链接）。
- 新增来源 id 用 `w<组号>-` 前缀，如 `w3-memory-barriers`，避免和基础库撞名；写进自己的 `src/data/sources.d/w<组号>-<name>.json`：
```json
[
  {"id":"w3-rcu-doc", "title":"Exact page title", "url":"https://...", "scope":"一句中文说明它支撑什么。"}
]
```
  `publisher/kind/tier` 会按域名自动推断；如需要可在条目里显式覆盖（`kind` 取 `official-doc|source-code|specification|standard|project-doc|training|article|manual`，`tier` 取 1 或 2）。

### 3.2 提示框（callout）

```markdown
:::bridge[从 NVIC 到 GIC]
这里写从裸机经验迁移的类比与差异。
:::

:::warning[常见误区：中断里调用 msleep]
说明为什么错、会发生什么、正确做法。
:::

:::insight[为什么这么设计]
设计动机与代价。
:::

:::lab[实验 2]
可以顺手做的验证，或链接到 `[实验 2](#/lab/lab-02-module)`。
:::
```

支持类型：`note`（说明）、`tip`（实践提示）、`warning`（易错点）、`danger`（高风险）、`bridge`（从裸机迁移）、`insight`（架构洞察）、`lab`（动手验证）、`takeaway`（本章速记）。方括号里是可选标题；不写就用默认标签。`bridge`、`warning`、`insight`、`takeaway` 每章至少各 1 个。

### 3.3 图（diagram）与可复用 HTML

```markdown
:::diagram[从设备树节点到 probe 的匹配链]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>DT 节点</strong><span>compatible + reg + interrupts</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>platform device</strong><span>解析资源，加入 bus</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>driver.match</strong><span>of_driver_match_device</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>really_probe</strong><span>调用 probe()</span></div>
</div>
:::
```

构建器会生成 `<figure>` 和图号，内容支持 Markdown 与上述 HTML。推荐只用这些类：`.flow`（横向流程，窄屏自动换行）、`.flow-node`、`.flow-arrow`、`.flow-step`、`.flow-stack`（纵向流程）、`.compare-grid` + `.compare-card`（两栏对照；`<span class="tag">裸机</span>` 小标签）。不要写内联 `style`、不要引用外部图片、不要写 `<script>`。一个图 3–5 个节点最佳。不要为了图而图：它应该表达调用链、所有权、层次或状态。

普通 Markdown 表格、列表、加粗、行内代码都可用。表格会被包裹为可横向滚动。

### 3.4 代码块

````markdown
```c title="drivers/misc/demo_chardev.c"
#include <linux/fs.h>
// ...
```
````

`title` 可选（显示文件名/命令）；语言标签：`c`、`cpp`、`dts`、`bash`、`kconfig`、`makefile`、`yaml`、`json`、`python`、`diff`、`text`。不要把 shell 提示符 `$ ` 写进命令块；不要编造 `dmesg` 输出。片段与完整程序均可；若为片段，在正文说明省略了哪些部分。

### 3.5 站内链接

- 章节：`[第 7 章 设备模型](#/chapter/07-device-model)`
- 实验：`[实验 2：第一个模块](#/lab/lab-02-module)`
- 速查：`[工程速查](#/reference)`，学习路线：`[学习路线](#/roadmap)`
- 来源库：`[来源库](#/sources)`（通常不用手工写，`{{src:}}` 会自动生成）
- 不要写 `#some-heading` 形式的页内锚点（SPA 路由会把它当页面）；页内目录由页面自动生成。

## 4. 可用的基础来源（按章节建议）

> 先复用这些；不够再新增。一个引用可以支撑多个论点，但不要拿一级总入口去“证明”具体细节——尽量引到具体页面/源码。

- **01 整机地图**：`linux-kernel-docs`, `bootlin-kernel-slides`, `bootlin-embedded-slides`, `kernel-releases`, `arm-arm`, `arm64-booting`, `kernel-driver-model`, `kernel-vfs`, `kernel-scheduler`
- **02 启动链**：`arm64-booting`, `tf-a-docs`, `uboot-docs`, `uboot-bootstd`, `uboot-fit`, `kernel-initrd`, `systemd-man`, `arm-exception`, `arm-arm`, `kernel-devicetree`, `tf-a-docs`
- **03 工具链与构建**：`buildroot-manual`, `yocto-docs`, `gcc-manual`, `binutils-ld`, `elf-gabi`, `aapcs64`, `bootlin-embedded-slides`, `kernel-kbuild`
- **04 设备树**：`dt-spec`, `kernel-devicetree`, `kernel-dt-bindings`, `kernel-dt-writing-bindings`, `dt-schema`, `kernel-platform`, `kernel-clk`, `kernel-regulator`, `kernel-pinctrl`
- **05 内核源码与模块**：`kernel-kbuild`, `kernel-modules`, `kernel-kconfig`, `kernel-coding-style`, `kernel-license-rules`, `bootlin-kernel-slides`, `ldd3`, `kernel-dynamic-debug`
- **06 字符设备**：`kernel-vfs`, `kernel-ioctl`, `man7-ioctl`, `man7-mmap`, `man7-epoll`, `bootlin-kernel-slides`, `ldd3`, `kernel-devres`
- **07 设备模型**：`kernel-driver-model`, `kernel-driver-binding`, `kernel-driver-device`, `kernel-driver-bus`, `kernel-driver-driver`, `kernel-platform`, `kernel-devres`, `kernel-design-patterns`, `kernel-devicetree`, `kernel-dt-bindings`
- **08 中断**：`arm-gic`, `arm-exception`, `kernel-genericirq`, `kernel-irq-concepts`, `kernel-irq-domain`, `kernel-irq-affinity`, `kernel-workqueue`, `kernel-devicetree`
- **09 并发与同步**：`kernel-locking`, `kernel-locktypes`, `kernel-lockdep`, `kernel-hacking-locking`, `kernel-rt-mutex`, `lwn-rcu`, `kernel-workqueue`, `kernel-kcsan`
- **10 内存与 DMA**：`kernel-dma-api`, `kernel-dma-howto`, `kernel-mm-concepts`, `kernel-device-io`, `kernel-mm-slab`, `kernel-mm-vmalloc`, `kernel-mm-page-cache`, `kernel-mm-reclaim`, `kernel-device-io`
- **11 时间、时钟与电源**：`kernel-timekeeping`, `kernel-timers`, `kernel-hrtimers`, `kernel-delay-sleep`, `kernel-runtime-pm`, `kernel-pm-devices`, `kernel-suspend-flows`, `kernel-opp`, `kernel-clk`, `kernel-regulator`
- **12 内核接口**：`man7-syscall`, `man7-ioctl`, `man7-mmap`, `man7-epoll`, `man7-eventfd`, `man7-netlink`, `man7-signal`, `man7-io-uring`, `kernel-ioctl`, `kernel-vfs`, `kernel-sysfs`, `kernel-procfs`, `kernel-debugfs`, `kernel-configfs`, `kernel-seq-file`, `kernel-syscall-adding`
- **13 进程与调度**：`kernel-scheduler`, `kernel-eevdf`, `kernel-sched-rt`, `kernel-cgroup-v2`, `lwn-eevdf`, `lwn-preempt-models`, `man7-taskset`, `man7-chrt`, `man7-cgroups`, `kernel-sched-rt`
- **14 虚拟内存与页缓存**：`kernel-mm-concepts`, `kernel-mm-page-cache`, `kernel-mm-reclaim`, `kernel-mm-slab`, `kernel-mm-vmalloc`, `kernel-vfs`, `man7-mmap`, `kernel-dma-api`, `kernel-dma-howto`
- **15 VFS 与文件系统**：`kernel-vfs`, `kernel-ext4`, `kernel-squashfs`, `kernel-overlayfs`, `kernel-ubifs`, `kernel-fuse`, `kernel-seq-file`, `kernel-sysfs`, `kernel-procfs`, `kernel-block`
- **16 块层与存储**：`kernel-block`, `kernel-mmc`, `kernel-mtd`, `kernel-mtdnand`, `kernel-ubifs`, `kernel-ext4`, `kernel-dma-api`
- **17 GPIO 与 pinctrl**：`kernel-gpio`, `kernel-gpio-consumer`, `kernel-gpio-driver`, `kernel-gpio-sim`, `kernel-pinctrl`, `kernel-devicetree`, `kernel-dt-bindings`
- **18 I2C/SPI/regmap**：`kernel-i2c`, `kernel-spi`, `i2c-spec`, `regmap-header`, `kernel-driver-model`, `kernel-platform`, `kernel-dt-bindings`, `kernel-clk`, `kernel-pinctrl`
- **19 input/IIO/热管理**：`kernel-input`, `kernel-iio`, `kernel-hwmon`, `kernel-thermal`, `kernel-sysfs`, `kernel-i2c`, `kernel-spi`, `kernel-dt-bindings`
- **20 音频与显示**：`kernel-asoc`, `kernel-sound-dai`, `kernel-sound-codec`, `kernel-drm-kms`, `kernel-drm-internals`, `kernel-fb`, `kernel-clk`, `kernel-runtime-pm`, `kernel-device-io`
- **21 摄像头与 V4L2**：`kernel-media`, `kernel-v4l2`, `kernel-v4l2-subdev`, `kernel-v4l2-vb2`, `kernel-media-controller`, `kernel-v4l2-async`, `kernel-camera-sensor`, `kernel-vivid`, `kernel-dma-buf`, `kernel-i2c`
- **22 网络设备与网络栈**：`kernel-networking`, `kernel-net-kapi`, `kernel-napi`, `kernel-skbuff`, `kernel-phy`, `kernel-dsa`, `man7-rtnetlink`, `man7-tc`, `man7-ip`, `man7-ethtool`, `kernel-dma-api`
- **23 Wi‑Fi**：`kernel-80211-intro`, `kernel-cfg80211`, `kernel-mac80211`, `kernel-mac80211-adv`, `kernel-hwsim`, `kernel-regulatory`, `kernel-firmware`, `wpa-supplicant`, `wireless-iw`, `ieee-80211`
- **24 USB**：`kernel-usb`, `kernel-usb-writing`, `kernel-usb-urb`, `kernel-usb-gadget`, `kernel-usb-configfs`, `kernel-firmware`, `kernel-dma-api`
- **25 调试与追踪**：`kernel-ftrace`, `kernel-events`, `kernel-kprobes`, `kernel-kprobetrace`, `kernel-gdb`, `kernel-kgdb`, `kernel-dynamic-debug`, `kernel-ramoops`, `kernel-pstore-blk`, `kernel-lockup-watchdogs`, `kernel-bpf`, `kernel-bpf-verifier`, `kernel-libbpf`, `kernel-btf`, `bpftrace-docs`, `perf-wiki`, `man7-perf-event-open`, `kernel-hacking`
- **26 可靠性与安全**：`kernel-security`, `kernel-lsm`, `kernel-selinux`, `kernel-apparmor`, `kernel-self-protection`, `kernel-dm-verity`, `kernel-security-bugs`, `kernel-kasan`, `kernel-kfence`, `kernel-kcsan`, `kernel-kcov`, `rauc`, `swupdate`, `man7-namespaces`, `man7-capabilities`, `man7-seccomp`, `kernel-watchdog`
- **27 实时 Linux**：`kernel-realtime-preempt`, `kernel-sched-rt`, `kernel-rt-mutex`, `kernel-rtla`, `osadl-latency`, `cyclictest-man`, `lwn-preempt-rt`, `lwn-preempt-models`, `kernel-timers`, `kernel-hrtimers`
- **28 测试与工程化**：`kernel-kunit`, `kernel-kunit-usage`, `kernel-kselftest`, `kernel-testing-overview`, `kernel-fault-injection`, `kernel-kcov`, `kernel-kasan`, `kernel-sparse`, `kernel-coccinelle`, `kernel-checkpatch`, `ltp`, `syzkaller`, `kernel-submitting-patches`
- **29 设计模式与架构**：`kernel-design-patterns`, `kernel-component`, `kernel-driver-model`, `lwn-design-patterns-1`, `lwn-design-patterns-2`, `lwn-design-patterns-3`, `kernel-workqueue`, `kernel-ioctl`, `kernel-coding-style`, `kernel-devres`, `kernel-regmap`（见 `regmap-header`）
- **30 Bring-up 与量产**：`bootlin-embedded-slides`, `bootlin-kernel-slides`, `arm64-booting`, `uboot-docs`, `kernel-devicetree`, `kernel-platform`, `kernel-clk`, `kernel-regulator`, `kernel-runtime-pm`, `kernel-ftrace`, `kernel-kunit`, `rauc`, `swupdate`, `kernel-dm-verity`, `kernel-watchdog`

找不到具体机制文档时，可新增：官方文档具体页、GitHub v6.18 对应文件、规范页、man 页、Bootlin 幻灯片、LWN 文章。不要新增“某博客说”。

## 5. 自测题 JSON

文件：`src/data/quizzes/<chapter-id>.json`

```json
{
  "chapter": "05-kernel-module",
  "questions": [
    {
      "q": "关于内核模块的退出函数，下列说法正确的是？",
      "options": ["A. ...", "B. ...", "C. ...", "D. ..."],
      "answer": 2,
      "explain": "正确项是 C。……；A 错在……；B 错在……。"
    }
  ]
}
```

- `options` 必须恰好 4 项、互不重复；`answer` 是 **0–3** 的整数；`explain` 要解释关键判别点。
- 3–4 题；至少覆盖：概念辨析、代码/日志/设备树阅读、工程场景判断。
- 不要出靠死记数字的题；不要有歧义或有多个“最佳”的题。解析里不要引用 `{{src:}}`（自测题按纯文本渲染）。

## 6. 验证（写完每个章节就运行）

在工作区根目录：

```powershell
node tools/build.mjs --check --chapter=05-kernel-module
```

输出会显示：汉字数、代码块数、提示框/图注数、来源列表、自测题数量与构建校验结果。要求：

- 无 `✗` 错误；尽量消除 `~` 警告（尤其是未知来源、无效链接、过短）。
- 若只想快速检查，也至少运行上述命令。**不要修改构建脚本来“让检查通过”**。
- 若构建脚本报告未知 source id：要么改用基础来源，要么把新来源加入你的 `sources.d` 文件并重跑。
- 所有章节完成后，可在自己的文件范围内跑一次 `node tools/build.mjs --check`（其他组可能未完成，只关注自己章节的输出；缺章警告忽略）。

## 7. 推荐章节结构（可变通）

1. 开场：把读者放进真实问题/困惑（2–3 段），给出本章要回答的主线。
2. `## 一张图先建立坐标` —— `:::diagram` 或对比表（为什么需要这一层）。
3. 3–6 个核心小节：机制 → 调用路径/数据结构 → 代码/DT/命令 → 边界与失败模式。每个小节都要落到“证据”。
4. 1 个较完整的驱动/流程示例，逐段解释；标注省略与硬件相关部分。
5. `## 排障视角` 或 `## 边界与常见误区`：现象 → 假设 → 观测点 → 判断依据（2–4 个）。
6. `## 设计取舍` / `## 架构视角`：为什么这样做，代价是什么，什么情况下应换一种做法。
7. `:::takeaway`：3–5 条速记 + 一句连接到下一章的话。
8. 自动生成：本章依据、自测题、上一章/下一章。不要手写参考文献列表。

## 8. 语气与细节提醒

- 直接、专业、具体；避免“众所周知”“非常简单”“只需要”这类轻视难度的表述。
- 不要把“轮询、寄存器操作、裸机 while(1)”当贬义；它们只是不同约束下的合理方案。要多写“Linux 为什么改变这种约束”。
- 每提到一个 API，优先说明三件事：谁调用、在什么上下文、失败如何返回/清理。
- 涉及并发、DMA、电源、中断的章节，要明确执行上下文与锁/生命周期边界。
- 引用内核源码时写清路径（如 `drivers/base/dd.c`），并用 v6.18 链接做来源；引用函数名保持准确。
- 不要把特定开发板引脚、地址、时钟当通用值。用 `&i2c1`、`GPIO_ACTIVE_LOW`、`<&gpio0 12 GPIO_ACTIVE_LOW>` 这类通用写法，并注明 board-specific。
- 时间预算：先完成一个完整、可发布的章节，再润色；不要为了查一个非关键细节卡太久。遇到无法确认的说法，删掉或降级为“取决于实现，查对应 binding/源码”。
- 完成时在最终回复里列出：写了哪些章节、每章汉字/代码块/来源数量、是否新增来源、`--check` 结果、任何需要 lead 知道的课程表/事实问题。
