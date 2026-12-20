# 验证记录与边界

- **手册版本：** 2026.12 版（`DATA.meta.edition = 2026.12`）
- **内容与来源核验基准日：** 2026-12-20（Asia/Shanghai）
- **内核基线：** Linux 6.18 LTS；实验与源码核对使用 **Linux 6.18.7**（Buildroot 2026.11 的 `qemu_aarch64_virt_defconfig` 目标版本）
- **验证环境：** Windows 11 + WSL2 Ubuntu 22.04（x86_64）；Chrome 158.0.8127.108（headless）；QEMU 6.2.0；`aarch64-linux-gnu-gcc` 11.4.0；BusyBox 1.38.0；`kunit_tool`（内核自带，UML 模式）

> 原则：**验证过的写清楚、没验证的也写清楚。** 下文所有“通过”均可由仓库内命令/日志复核；未覆盖项列在最后。

---

## 1. 构建与内容结构

最终执行：

```bash
npm run verify-sources
npm run build:strict
npm run audit
npm test
```

结果：**`build:strict` 通过；`audit` 通过；`npm test` 12/12 + 120/120 通过。**

- 章节：**30 / 30**；阶段：6；实验：**6 / 6**；页面：2（学习路线、工程速查）；术语：51；16 周节奏；症状索引 10 条。
- 正文章节汉字数（构建口径）：**159,355**，单章范围 **3,542–7,073**；每章均 ≥ 2,800 汉字（build 口径）。
- 代码/命令块：**211**；自测题：**120**（每章 4 道）；引用来源：**399** 条中正文引用 **383** 条。
- 结构审计要求：每章含 `bridge`、`warning`、`insight`、`takeaway` 提示框，≥2 个代码块，≥4 个不同的被引来源，≥3 道四选一自测，且自测 `answer` 合法、答案分布**每章一道 A/B/C/D**（总计 30/30/30/30）。
- 最终严格构建日志：[verification/build-strict.log](verification/build-strict.log)。源码级结构审计由 [tools/audit-content.mjs](tools/audit-content.mjs) 执行。

### 自测题的一次重要修复

初稿自测存在两个问题：正确项字母/索引与选项文本的对应不稳定，且答案分布严重偏向 B（13/71/21/15）。处理方式：

1. 通过 [tools/rebalance-quizzes.mjs](tools/rebalance-quizzes.mjs) 以**确定性置换**把每章 4 题的正确答案安排到 A/B/C/D 各一次；同时置换选项与解析中的选项字母，保护 `TF-A`、`TYP_A/TYP_B`、`TYPE_A/TYPE_B`、`°C`、`A/B` 等非选项记号。
2. 审计脚本检查：正确选项文本在置换后仍与解析一致、解析可逆、`正确项是 X` 与新答案一致、技术记号数量不变、没有选项重复。干跑后应用（80 题位置变化），随后去除选项文本里旧的字母前缀。
3. 浏览器端逐题验证：`tests/quiz-e2e.mjs` 打开全部 30 章、对 120 题逐题点击**正确答案所在选项**并断言反馈为“回答正确”，**120/120 通过**，控制台 0 错误。
4. 独立审校在重排后逐题复核，发现并已修正 `16 Q4` 中 `TYP_A/TYP_C → TYP_A/TYP_B` 的保护词遗漏（见 §2）。

---

## 2. 独立技术审校与处置

独立审校（[verification/technical-review.md](verification/technical-review.md)）对照本地 Linux 6.18.7 源码/文档审阅了 30 章与 120 道自测，并抽查来源、代码/命令与跨章一致性。结论：整体质量高，未发现大面积事实错误；提出 **3 项严重、4 项重要、2 项可选**。全部已在最终版本中处理：

| 编号 | 问题 | 处置 |
| --- | --- | --- |
| S1 | 第 19 章仍用已不存在的 `iio_device_claim_direct_mode()/release_direct_mode()` | 改为 6.18 的 `iio_device_claim_direct()`（bool，失败 `-EBUSY`）与 `iio_device_release_direct()`；正文与排障表同步更新 |
| S2 | 第 16 章 blk-mq 示例在 `queue_rq` 失败时既 `blk_mq_end_request()` 又返回 `BLK_STS_IOERR`，会二次完成 | 改为只返回 `BLK_STS_IOERR`，由块层完成 request；加注释说明原因（与 v6.18 `block/blk-mq.c` 的 `default: blk_mq_end_request(rq, ret)` 分支一致） |
| S3 | 第 27 章把 6.18 的 RT 限流写成旧行为，且与第 13 章矛盾 | 改为：`sched_rt_runtime_us` 仍存在，但默认 FIFO/RR 限流仅在 `CONFIG_RT_GROUP_SCHED` 下；6.12 提交 `5f6bd380c7bd` 移除未开启该配置时的默认带宽控制，改由 DL fair server 承担；补充来源；同步修正 `27 Q4`、提示框与速记 |
| M1 | 第 14 章把 `.mmap_prepare` 说成“v6.18 新增” | 改为“6.17 引入、v6.18 可用”；`w4-fs-h` 来源 scope 同步更新 |
| M2 | 第 25 章写了不存在的 dynamic debug `d`/调用栈装饰 | 改为 v6.18 实际标志 `p/_ + t m f s l`，并指出调用栈应使用 ftrace `stacktrace` 或 trace 事件 |
| M3 | 16 Q4 重排保护词漏了 `TYP_A/TYP_B`，出现 `TYP_C` | 修正为 `TYP_A/TYP_B`，并把两个词加入保护列表 |
| M4 | 第 18 章两段示例的 `DEMO_REG_TEMP` 不一致（0x05 vs 0x01），按骨架拼接会读旧缓存并宏重定义 | 统一寄存器表为 `DEMO_REG_TEMP=0x01`、`DEMO_REG_CONFIG=0x03`，明确两字节 0x01–0x02 在 `volatile_reg` 内，说明两段共享 `demo_regmap_config`、合并时只保留一份定义；移除未使用局部变量 |
| 可选 | 08 Q3、13 Q4 的选项字母与题干“设备 A/任务 A、B、C”撞名 | 已分别改为“设备甲/乙”与“任务 H/M/L”；选项字母仅用于选项引用 |
| 可选 | 18 章 `demo_ts_remove()` 未使用变量 | 已移除 |

> 审校原文保留未改，供对照；本表记录最终处置。审校未覆盖：真实硬件、labs/lab-code、399 条来源逐条核对（由 lead 另行核验，见 §3–§5），故不构成对全部内容的独立保证。

审校还确认：第 5/6/7 章三个完整模块示例（原样抽取）在 v6.18.7（arm64）交叉编译生成 `.ko` 成功（未加载）；这与 lab-code 的实测互为补充。

---

## 3. 来源核验

完整报告：[verification/sources-report.json](verification/sources-report.json)（逐条状态、时间、最终 URL、备注）；简表：[verification/sources-report-summary.txt](verification/sources-report-summary.txt)。网页「来源库」实时展示同一份报告。

- 登记来源：**399** 条（基础库 211 + 各作者补充 188），全部为 https；构建检查**无重复 URL 警告**。
- HTTP 核验：**399 / 399 可访问，0 失败**（`checkedAt: 2026-12-20`）。
- 分级：原始依据（Tier 1）**348** 条；权威解读（Tier 2）**51** 条（Bootlin、LWN、man 页与维护活跃的工具文档等）。
- 方法：HTTP GET、跟随重定向、30 s 超时、浏览器 UA；对 429/5xx/网络错误指数退避重试；LWN 串行且间隔抓取；HTML 检测反爬/404 页；PDF 只校验状态。
- **GitHub 说明（重要）：** 本次验证网络在后期无法连接 `github.com` 主站，但 `raw.githubusercontent.com` 与 `api.github.com` 正常。于是对 **110** 条 GitHub 来源改用同仓库的 raw 内容或 GitHub API 核验（`blob/ref/path` → raw；`commit`/`tree`/repo → API），并在报告每条记录的 `note`/`via` 中明确标注；其余 **289** 条为原始 URL 直接访问。GitHub 链接保留为指向人可读页面，但**本次核验并非直接对 `github.com` 页面本身发起**——这是透明的验证边界。
- 过程中的修正：
  - `elf-gabi` 原链接被反爬拦截 → 改为 SCO 归档的 System V gABI 文档。
  - `ieee-80211` 原标准页对自动核验返回 403 → 改为 IEEE 802.11 官方工作组页（页面列出 802.11-2024 等标准）。
  - `w6-hostapd-conf` 上游 `git.w1.fi` 被 Anubis 拒绝访问 → 改为 hostap 源码社区镜像（含 `wpa_key_mgmt=SAE`、`ieee80211w=2` 等原字段），来源说明明确标注为镜像。
  - `w4-rt-throttle-commit` 原 git.kernel.org 链接被反爬 → 改为 GitHub commit 镜像。
- 未由本脚本判断的事项：页面内容是否在核验后变更、内容是否被正确引用（引用抽查 + 独立审校）、以及某个来源是否覆盖其支持的每个细节。

---

## 4. 实验代码与运行验证

所有实测都在 **QEMU `virt`（cortex-a53，512 MB，1 vCPU）+ Linux 6.18.7 + BusyBox 1.38.0 initramfs** 中完成；内核 `.config` 基于 Buildroot 2026.11 `board/qemu/aarch64-virt/linux.config`，并开启实验所需的 `DEBUG_FS`、`FTRACE/function_graph`、`DYNAMIC_DEBUG`、`KPROBES/KPROBE_EVENTS`、`IKCONFIG_PROC` 等。日志原文见 `verification/qemu-*.log` 与 `verification/kunit-*.log`。

### 4.1 编译与模块

| 对象 | 结果 |
| --- | --- |
| `lab-code/hello/hello.c`（`aarch64-linux-gnu-gcc -O2 -Wall -Wextra -static`） | 生成 AArch64 静态 ELF；无编译告警 |
| `lab-code/module/hello_mod.c` | 对 `KDIR=/opt/el-lab/linux-6.18.7`、`ARCH=arm64` 交叉编译成 `hello_mod.ko`（约 8 KB） |
| `lab-code/chardev/demo_chardev.c` + `test_chardev.c` | 模块与静态用户程序均成功编译；`test_chardev` 约 642 KB |
| `lab-code/platform/el_demo_platform.c` | 修正缺少 `<linux/mod_devicetable.h>` 后成功编译（约 10 KB） |
| `lab-code/kunit/demo_kunit.c` + patch | 干净 6.18.7 树打补丁后由 `kunit_tool` 构建 UML 成功 |

### 4.2 LAB 02 + LAB 03：生命周期、错误路径、字符设备

日志：[verification/qemu-module-chardev.log](verification/qemu-module-chardev.log)（`QEMU_EXIT=0`）

- `uname -a` → `Linux (none) 6.18.7 #1 SMP ... aarch64 GNU/Linux`。
- `hello` 运行输出 `hello from Linux 6.18.7 (aarch64)`。
- `insmod hello_mod.ko who=embedded count=2`：三条 `hello_mod:` 日志；`lsmod` 列出；`/sys/module/hello_mod/parameters/who` 读出 `embedded`；`rmmod` 打印 goodbye 且模块消失。
- `insmod ... fail_init=1`：返回 `EIO`、`insmod exit=1`、日志出现模拟失败、`lsmod` 无残留。
- `insmod demo_chardev.ko` → `/dev/el_demo` 为 `crw-rw-rw-`（10,259），`miscdevice.mode=0666`。
- `/tests/test_chardev`：**10 项 PASS，`ALL CHECKS PASSED`，`TEST_EXIT=0`**——覆盖 GET_SIZE、write/read、跨回绕大块读写、非阻塞 EAGAIN（读/写）、poll(POLLIN)、fork 阻塞读唤醒、精确消费；`rmmod` 后注销。

### 4.3 LAB 04：定制 DTB + platform driver + property + sysfs

日志：[verification/qemu-dtb-platform.log](verification/qemu-dtb-platform.log)（`QEMU_EXIT=0`）。实测采用**导出 QEMU DTB → 反编译 → `inject-demo-node.py` 插入节点 → 重编译 → `-dtb` 启动**，而非 configfs overlay（后者不是 6.18 的稳定路径；实验页面已按验证过的方案重写）。

- `/proc/device-tree/el-demo` 存在；`label` 为 `hello-from-dt`；`magic` 原始字节 `12 34 56 78`。
- `insmod el_demo_platform.ko` 后：`el-demo-platform el-demo: probe: label=hello-from-dt magic=0x12345678`；`/sys/bus/platform/devices/el-demo` 存在；`label` → `hello-from-dt`；`magic` → `0x12345678`。
- `rmmod` 后：出现 `remove: devres will drop sysfs attributes`；设备目录仍在（DT 节点未消失），但 driver 链接与 sysfs 属性消失；再次 `insmod` 可再次 probe。
- 初始 DTB 因内存/CPU 参数需与启动一致；实验步骤已写明。

### 4.4 LAB 05：dynamic debug / ftrace function_graph / kprobe

日志：[verification/qemu-tracing.log](verification/qemu-tracing.log)（`QEMU_EXIT=0`）

- dynamic debug：`echo "module demo_chardev +p" > /sys/kernel/debug/dynamic_debug/control` 后 `grep` 显示 3 个 callsite 为 `=p`；运行测试后 `dmesg` 出现 `write ... avail=`、`read ... avail=`、`reset` 等 18 条调试日志；关闭后不再产生。
- ftrace：`available_filter_functions` 含 `demo_poll/demo_read/demo_ioctl/demo_write`；`function_graph` + `set_ftrace_filter` 输出单次读写耗时（示例：`demo_write` 1742.128 µs / `demo_read` 31.264 µs 等，仅为本次 QEMU 观测值，不用作性能结论）。
- kprobe：`p:el_demo_read demo_read` 与 `r:el_demo_ret demo_read $retval` 创建成功；retprobe 字段实际名为 `arg1`，成功读 `arg1=0x5`，空缓冲非阻塞读 `arg1=0xfffffffffffffff5`（即 `-EAGAIN=-11` 的无符号 64 位显示）；实验页面已按真实输出修正说明。
- 说明：未验证 `perf` 与 `bpftrace` 的实际运行（QEMU rootfs 未构建这些工具）；理论部分见第 25 章与来源。

### 4.5 LAB 06：KUnit（UML）

日志：[verification/kunit-demo.log](verification/kunit-demo.log)、[verification/kunit-run-summary.log](verification/kunit-run-summary.log)

- 用 **干净的 `linux-6.18.7` 源码副本**（`kunit_tool` 拒绝有构建产物的树）应用 `demo-kunit.patch`；`kunit.py run --kunitconfig=lab-code/kunit/.kunitconfig --build_dir=.kunit-demo`。
- 输出：`el-demo-ring (2 subtests)`；固定用例 1 个 + 参数化子用例 6 个（attempt 0/1/7/8/9/17 pushes）；**`Testing complete. Ran 7 tests: passed: 7`**；无 `FAILED`。
- 首次全量 UML 构建约 86 秒；增量复跑约 3.5 秒。
- 说明：KUnit 测试以 `=y` 编入 UML；这是纯逻辑测试，不覆盖真实并发与硬件时序（正文已说明其边界）。

### 4.6 LAB 01 的验证边界（最重要的一条未完成项）

**没有在本次环境端到端完成 Buildroot 整包构建。** 原因：Buildroot 内部工具链（GCC 15.3 / glibc git 快照）与 host 包下载/编译在验证机上耗时过长，且遇到宿主以 root 构建等环境问题；为了保证有限时间用于内容、来源与代码验证，最终改用**等价的最小环境**完成 QEMU 验证：

- 同一份 Buildroot 2026.11 `qemu_aarch64_virt_defconfig` 指向的 Linux **6.18.7** + `board/qemu/aarch64-virt/linux.config`；
- 同一 QEMU `virt` 机器、串口与控制台参数；
- BusyBox **1.38.0** 静态 initramfs 代替 Buildroot rootfs；
- 同样交叉编译 `hello` 并在目标机运行。

因此：LAB 02–06 的**机制、代码与命令行为**经过实测；LAB 01 的 **Buildroot 具体命令/产物名/登录行为**来自 2026.11 官方手册、`qemu_aarch64_virt_defconfig` 与 `board/qemu/aarch64-virt/readme.txt`，**未整包跑通**。实验 01 页面与 `lab-code/README.md` 已明确标注此边界；若按你下载的 Buildroot 执行时有差异，以官方文档与该版本 defconfig 为准。

另外未做：真实开发板启动/外设/电源测试；真实 I2C/SPI/CSI/音频/USB/Wi-Fi 硬件；KASAN/lockdep 故障注入；`perf`、`bpftrace`、`rtla`、`cyclictest` 的实机运行；PDF/打印输出的逐页目检。相关章节因此以机制、源码契约与设计取舍为主，硬件相关处均标明示例/假定值。

---

## 5. 浏览器端与交互验证

- **工具：** Playwright Core + 本机 Chrome **158.0.8127.108**（headless）。脚本：[tests/interaction.mjs](tests/interaction.mjs)、[tests/quiz-e2e.mjs](tests/quiz-e2e.mjs)、[tests/visual-final.mjs](tests/visual-final.mjs)。
- `tests/interaction.mjs`：**12 / 12 PASS，控制台 0 错误**。覆盖：
  1. 首页 hero、整机剖面、6 阶段、3 迁移卡、≥8 症状项渲染；
  2. 点击整机剖面层，详情更新且 `aria-pressed` 正确；
  3. 搜索弹层：搜索 DMA / probe、Esc 关闭、`Ctrl+K` 打开、Enter 打开结果并导航；
  4. 主题切换并写入 localStorage 后刷新仍生效；
  5. 从首页滚动后点击“学习路线”：重置滚动、3 条路线/16 周/6 阶段卡、页内导航存在；
  6. 首页路线卡跳转 `#/roadmap#route-…` 并滚动到对应路线；
  7. 章节页：正文、TOC、代码块、提示框、来源列表、自测；答题、评分、标记完成、侧栏进度更新、刷新后持久化、取消完成；
  8. TOC 链接滚动到小节并更新 `?h=` hash；
  9. 来源库筛选 chips 文案/数量正常，点击正文引用跳到来源库、banner 与目标卡高亮；
  10. 速查页：页内导航、术语搜索过滤、引用、来源；
  11. 404 路由给出返回入口；
  12. 390×844 移动端：菜单按钮可见、抽屉开合、路由后关闭、无水平溢出。
- `tests/quiz-e2e.mjs`：**120 / 120** 题点击正确选项均判为正确、得分统计正确、控制台 0 错误。
- 视觉截图（1440×1000 浅色/深色、390×844 移动端）存于 `verification/shots/final-*.png`：首页、路线、章节顶部/中段、速查、来源库、实验页、深色主题、移动端首页/章节/菜单。
- 已检查：`prefers-reduced-motion` 样式、skip link、`focus-visible`、键盘搜索/箭头选择/Esc、可点击区域、TOC 高亮、打印样式表（`@media print` 隐藏导航并展开正文）。
- **未做：** Firefox/Safari 实机测试；axe/WCAG 自动化审计；移动端真实触摸设备；屏幕阅读器；打印为 PDF 的逐页评审。CSS 使用 `:has()`、`color-mix()` 等现代特性，目标为近两年的现代浏览器。

---

## 6. 复现方式

```bash
npm install
npm run verify-sources      # 约 400 个 URL；需要网络；GitHub 主站不可达时会走 raw/API 并在报告注明
npm run build:strict        # 需要 verification/sources-report.json 中所有被引来源 ok
npm run audit
npm run serve               # http://127.0.0.1:4173/
npm test                    # Playwright + 本机 Chrome；路径在测试脚本顶部
```

实验复现：按网页 LAB 01–06。实验 02–06 的 `lab-code/`、KUnit 补丁与内核配置片段都在仓库中；`verification/` 内保留了本次 QEMU/UML 原始日志供核对。

---

## 7. 结论

- **内容：** 30 章、约 16 万汉字、211 个代码/命令示例、120 道经 UI 逐题验证的自测、399 条有分级与逐条核验记录的来源；独立审校的 7 项必须/重要发现全部修复。
- **可靠性：** 高风险 API/版本结论按 v6.18.7 源码核对；实验 02–06 的代码在 QEMU/UML 中实际运行；已知边界（LAB 01 Buildroot 整包、真实硬件、部分工具、跨浏览器）已公开，不把“来源可访问”或“示例编译”冒充“已在全部硬件上验证”。
- **继续改进：** 若要把 LAB 01 也纳入端到端自动验证，可在 CI 中缓存 Buildroot 工具链和源码包后跑 `make qemu_aarch64_virt_defconfig && make`；真实板级驱动实验应另设 HIL 实验室并固定板卡、BSP 与仪器。
