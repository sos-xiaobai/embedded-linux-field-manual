# 《嵌入式 Linux 全景手册》独立技术审校报告

> **Lead 注：** 本报告提出的 3 项严重、4 项重要与 2 项可选问题已全部处理；逐项处置见 [VERIFICATION.md §2](../VERIFICATION.md#2-独立技术审校与处置)。以下保留独立审校原文，未改动其判断与措辞。

- 审校人：reviewer（独立于各章作者；只写本报告，未改正文/自测/来源/课程表/UI）
- 审校日期：2026-12-20（Asia/Shanghai）
- 基线：Linux 6.18 LTS；对照源码为本地 `/opt/el-lab/linux-6.18.7`（`Makefile` 为 6.18.7）
- 范围：`src/content/chapters/*.md`（30 章）、`src/data/quizzes/*.json`（30 份 / 120 题）、`src/data/sources.base.json` 与 `src/data/sources.d/*.json` 中与抽查章节相关的来源元数据

## 摘要

审校时 30 章与 30 份自测均已到齐（14-vm、15-vfs、16-block-storage 在审校过程中最后写入，已补审；本报告不把“暂缺”列为问题）。结论：整体技术质量高，高风险 API 与版本结论绝大多数与 v6.18.7 源码一致，未发现大面积事实错误。但仍有 **3 项必须修**、**4 项应修** 和 **2 项可选改进**：

1. **必须修（严重）**：第 19 章仍使用已在 v6.18 被改名/删除的 `iio_device_claim_direct_mode()` / `iio_device_release_direct_mode()`，示例按原文无法编译；第 16 章 blk-mq 骨架在 `queue_rq()` 失败路径同时 `blk_mq_end_request()` 又返回 `BLK_STS_IOERR`，会触发块层二次完成（double completion）；第 27 章对 6.18 RT throttling 的描述是 6.18 之前的旧行为，且与第 13 章正确表述直接矛盾。
2. **应修**：第 14 章把 `.mmap_prepare` 说成“v6.18 新增”（实为 6.17 引入），来源 scope 也重复了该说法；第 25 章多写了一个不存在的 dynamic debug 标志 `d`（并把它说成调用栈装饰）；自测 `16 Q4` 重排后把 `TYP_A/TYP_B` 改成了 `TYP_A/TYP_C`；第 18 章 regmap 配置片段与完整驱动骨架的寄存器定义不一致，按骨架拼接会让温度寄存器（0x01）落在 `volatile_reg` 覆盖之外。
3. **可选**：`08 Q3`、`13 Q4` 的解析用选项字母指代选项，但题干同时把 A/B/C 用作“设备 A / 任务 A、B、C”的名字，重排后更易误读；`18 demo_ts_remove()` 有一个未使用的局部变量（纯编译告警级）。

自测题全部 120 题已逐题读过，并在 lead 重排选项后重新全量核对：四选一结构、答案越界、选项重复、解析中“正确项是 X”与 `answer` 的一致性均通过；答案分布已平衡为 A/B/C/D = 30/30/30/30。重排映射总体正确，只发现 `16 Q4` 的 `TYP_A/TYP_C` 一处后遗症（见重要-3），未发现“答案指向错误选项”的题目。

## 严重（必须修）

### S1. 第 19 章仍使用 v6.18 已不存在的 IIO 直接模式 API，示例无法编译

- **位置**：`src/content/chapters/19-input-iio.md:175`（`iio_device_claim_direct_mode(indio_dev)`）、`:181`（`iio_device_release_direct_mode(indio_dev)`）、`:228`、`:388`（表格）。
- **问题**：代码按“返回 int 的 `iio_device_claim_direct_mode()` / 返回 void 的 `iio_device_release_direct_mode()`”书写。v6.18 已没有这两个函数；直接用文中代码会得到隐式声明/链接错误，并且 `if (ret) return ret;` 的语义也不再适用。
- **证据**：本地 v6.18.7 的 `include/linux/iio/iio.h:664-691` 只有 `bool __iio_device_claim_direct()`、`static inline bool iio_device_claim_direct()`、`iio_device_release_direct()`，以及 `iio_device_claim_buffer_mode()` / `iio_device_release_buffer_mode()`；在整个 6.18.7 树中 `grep "iio_device_claim_direct_mode"` 为 0 命中。重命名来自 commit [`5d1dff5b45b7`](https://github.com/torvalds/linux/commit/5d1dff5b45b7e81206ada46ae996f58129a68a7c)（2025-03-31，作者提交 2025-04-22，提交信息明确写 “rename those functions to ensure they are not used in new drivers”），早于 6.18 基线。同一章第 295 行已经正确地提醒了 thermal 旧 API 改名，说明作者知道要按 6.18 核对；此处是遗漏。
- **建议修法**：
  ```c
  case IIO_CHAN_INFO_RAW:
          if (!iio_device_claim_direct(indio_dev))
                  return -EBUSY;        /* 缓冲/trigger 正在使用 */
          mutex_lock(&ts->lock);
          ret = demo_read_temp_raw(ts, val);
          mutex_unlock(&ts->lock);
          iio_device_release_direct(indio_dev);
          return ret ? ret : IIO_VAL_INT;
  ```
  正文 228 行改为“直接读路径先 `iio_device_claim_direct()`（bool），失败返回 `-EBUSY`”；388 行表格中的旧函数名一并替换。若需要在缓冲模式下独占访问，再提 `iio_device_claim_buffer_mode()`/`iio_device_release_buffer_mode()`。

### S2. 第 16 章 blk-mq 骨架在错误路径 “先 end 再返回错误”，会造成 request 二次完成

- **位置**：`src/content/chapters/16-block-storage.md:72-75`（`queue_rq` 失败分支）；另见 54 行“完成后驱动调用 `blk_mq_end_request()`”的正确叙述，与之形成对照。
- **问题**：
  ```c
  if (demo_start_hardware(rq)) {
          blk_mq_end_request(rq, BLK_STS_IOERR);
          return BLK_STS_IOERR;
  }
  ```
  `queue_rq()` 返回非 `BLK_STS_OK` 且非 `BLK_STS_RESOURCE`/`BLK_STS_DEV_RESOURCE` 时，blk-mq **自己**会对该 request 调用 `blk_mq_end_request(rq, ret)`。这里驱动先 end 一次、块层再 end 一次，是典型的二次完成（double completion），可能导致 request 被重复释放、tag 重复归还或 UAF。照抄这个“最小骨架”的读者会在第一条错误路径上踩坑。
- **证据**：v6.18.7 `block/blk-mq.c`：`blk_mq_dispatch_rq_list()` 的 `default:` 分支（约 2142 行）、`blk_mq_try_issue_directly()`（约 2775 行）、`blk_mq_issue_direct()`（约 2824 行）都会在 `queue_rq()` 返回普通错误后调用 `blk_mq_end_request(rq, ret)`；`blk_mq_end_request()`（1159-1164 行）不是幂等函数。内核树内驱动的惯例是“要自己完成就 `blk_mq_end_request()` 后返回 `BLK_STS_OK`；要让块层收尾就只返回错误码”（如 `virtio_blk` 的错误码、`null_blk` 的 `BLK_STS_OK`）。
- **建议修法**：二选一，不要同时做：
  ```c
  if (demo_start_hardware(rq))
          return BLK_STS_IOERR;   /* 未接管，交给 blk-mq 结束 request */
  ```
  或在确认要自行完成时：
  ```c
  if (demo_start_hardware(rq)) {
          blk_mq_end_request(rq, BLK_STS_IOERR);
          return BLK_STS_OK;
  }
  ```
  建议在代码注释里明确“两层不能各 end 一次”。

### S3. 第 27 章 RT throttling 仍按 6.18 之前的旧行为描述，并与第 13 章矛盾

- **位置**：`src/content/chapters/27-realtime.md:155`（正文段）、`:186`（速记“RT throttling 不是可以随手关掉的保险丝”未作限定）；`src/data/quizzes/27-realtime.json` Q4 解析亦以默认 950000/1000000 暗示 5% 限流默认生效。第 13 章 `13-scheduler.md:97-102` 的表述是正确的。
- **问题**：27:155 无条件地说 “`sched_rt_period_us`（默认 1 秒）与 `sched_rt_runtime_us`（默认 950000，即 95%）限制 RT 调度类……超过后 RT 任务会被 throttling”。这在 v6.18 上只对 `CONFIG_RT_GROUP_SCHED=y` 成立。默认（未开 RT_GROUP_SCHED）的 6.18 内核不对 FIFO/RR 做这层默认限流；它被 6.12 的提交移除，RT 带宽保护改由 DL fair server 承担。本章全章未出现 `CONFIG_RT_GROUP_SCHED` 或 `fair_server`（`grep` 为 0 命中），读者会得到“写一下 sysctl 或设 -1 就能/就会限住 RT 死循环”的错误结论，这对实时/安全攸关的章节是实质错误。
- **证据**：v6.18.7 `kernel/sched/rt.c:974-1005`：`update_curr_rt()` 的整个超限统计与 `sched_rt_runtime_exceeded(rt_rq)` 调用包在 `#ifdef CONFIG_RT_GROUP_SCHED ... #endif` 内；`sched_rt_runtime_exceeded()` 定义于 863 行。commit [`5f6bd380c7bd`](https://github.com/torvalds/linux/commit/5f6bd380c7bdbe10f7b4e8ddcceed60ce0714c6d) “sched/rt: Remove default bandwidth control” 明确写：“Now that fair_server exists, we no longer need RT bandwidth control unless RT_GROUP_SCHED. Enable fair_server with parameters equivalent to RT throttling.”；6.18 `kernel/sched/debug.c` 中确有 `fair_server/runtime|period` 调试入口。第 13 章 97-102 行、`13 Q2` 已正确呈现这一点。`kernel-sched-rt` 指向的 `sched-rt-group.rst` 是“Real-Time group scheduling”文档，本身也以 group 为前提，单引它不足以支撑 27 章的无条件说法。
- **建议修法**：把 27:155 改写成与第 13 章同口径，例如：“默认值为 950000/1000000；但在 6.18 中，经典 FIFO/RR 限流只在 `CONFIG_RT_GROUP_SCHED` 下存在，未开该配置时 6.12 起由 DL fair server（`/sys/kernel/debug/sched/fair_server/cpuX/{runtime,period}`）承担；`sched_rt_runtime_us=-1` 只会取消仍在生效的带宽限制，未开 RT_GROUP_SCHED 时本来就无限流，失控 RT 线程同样会饿死内核”。27:186 的速记与 `27 Q4` 解析（“默认 runtime/period 是 950000/1000000（95%）”）补上同一限定。修完可用 `grep -n 'RT_GROUP_SCHED\|fair_server' src/content/chapters/27-realtime.md` 自检。

## 重要（应修）

### M1. 第 14 章把 `.mmap_prepare` 归为“v6.18 新增”；实际是 6.17 引入，来源 scope 也带着同一错误

- **位置**：`src/content/chapters/14-vm.md:115`（“或 v6.18 新增的 `.mmap_prepare(struct vm_area_desc *)`”）、`:229`（“v6.18 的 `file_operations` 还新增了 `.mmap_prepare(...)`”）；`src/data/sources.d/w4-system.json:132` 的 `w4-fs-h` scope 写“含 6.18 新增的 mmap_prepare”。
- **问题**：版本归属错误。`mmap_prepare` 是 6.17 的合并窗口引入的；6.18 中它存在且推荐，ext4 也早已转换，但不是“6.18 新增”。“ext4 在 6.18 已改用 `ext4_file_mmap_prepare()`”这一句本身为真（6.18 `fs/ext4/file.c:807,972` 确有 `ext4_file_mmap_prepare` 与 `.mmap_prepare`），但“6.18 新增”会让读者按错误的版本边界查资料。
- **证据**：commit [`c84bf6dd2b83`](https://github.com/torvalds/linux/commit/c84bf6dd2b836b49bb2662668ff1692350d28236) “mm: introduce new .mmap_prepare() file callback”（2025-05-09 提交）；vfs-6.17-rc1 合并 [`7031769e102b`](https://github.com/torvalds/linux/commit/7031769e102b768b3fa0c4c726faf532cb31e973)（2025-07-28）的 pull 信写明 “Last cycle we introduce f_op->mmap_prepare() in c84bf6dd2b83 … This is preferred … ext4: transition from deprecated .mmap hook to .mmap_prepare”。v6.18.7 `include/linux/fs.h:2311` 的声明只能说明它“存在于 6.18”，不能说明“6.18 新增”。
- **建议修法**：改为“6.17 引入、在 6.18 中继续推进的 `.mmap_prepare()`”或“自 6.17 起新增的 …”；229 行改为“6.17 起 `file_operations` 提供 `.mmap_prepare()`，6.18 继续推荐使用”，并同步把 `w4-system.json:132` 的 scope 改成“file、file_operations（含 6.17 引入的 mmap_prepare）与 VFS 对象定义”。

### M2. 第 25 章把不存在的 dynamic debug 标志 `d` 写成“调用栈装饰”

- **位置**：`src/content/chapters/25-debug-trace.md:58`：“`f`、`l`、`m`、`t`、`s`、`d` 会在消息前附加函数、行号、模块、线程、文件、调用栈等装饰”。
- **问题**：v6.18 的 dynamic debug 标志只有 `p`（使能）与 `_`（清空），装饰标志只有 `t`（线程 ID）、`m`（模块）、`f`（函数）、`s`（源文件）、`l`（行号）；没有 `d`，也没有“调用栈”装饰。写 `+d` 会得到 “unknown flag” 类错误，且“调用栈”不是 dynamic debug 能附加的装饰。同句列的 `f/l/m/t/s` 都对，只是多了一个 `d` 并配错功能。
- **证据**：v6.18.7 `lib/dynamic_debug.c:92-98` 的 flag 表只有 `p, m, f, s, l, t, _`（`_DPRINTK_FLAGS_INCL_*` 共 MODNAME/FUNCNAME/LINENO/TID/SOURCENAME 五个）；`Documentation/admin-guide/dynamic-debug-howto.rst:220-228` 的 flags 列表同样只有 `p, _, t, m, f, s, l`，并明确“Decorator flags add to the message-prefix, in order: t, m, f, s, l”。
- **建议修法**：删除 `d` 和“调用栈”，改为“`f`、`l`、`m`、`t`、`s` 会在消息前附加函数、行号、模块、线程、源文件等装饰”。若想给出调用栈，可另述“可配合 ftrace 的 stacktrace trigger / `dump_stack()` 等其它手段”，不要挂在 dyndbg 标志上。

### M3. 自测 `16 Q4` 解析出现 `TYP_A/TYP_C`（应为 `TYP_A/TYP_B`）——选项重排的遗漏

- **位置**：`src/data/quizzes/16-block-storage.json:46`（Q4 的 `explain`）：“`life_time`（两个字节：TYP_A/TYP_C）”。本章正文 `16-block-storage.md:106` 写的是 `TYP_A`、`TYP_B`。
- **问题**：eMMC EXT_CSD 的 `DEVICE_LIFE_TIME_EST_TYP_A` / `TYP_B` 是两个寿命估算字段，并不存在 `TYP_C`。这是 lead 重排选项时把 B→C 的字母映射误施加到技术术语上的结果：重排脚本的 `PROTECT` 只保护了 `TYPE_A/TYPE_B`，没有保护 `TYP_A/TYP_B`，`(?<![A-Za-z0-9])[A-D](?![A-Za-z0-9])` 把 `TYP_B` 的 `B` 当成了选项字母（原 Q4 解析为 `TYP_A/TYP_B`，答案由 B 改 C 后变成 `TYP_A/TYP_C`）。
- **证据**：v6.18.7 `drivers/mmc/core/mmc.c:805-808`：`MMC_DEV_ATTR(life_time, "0x%02x 0x%02x\n", card->ext_csd.device_life_time_est_typ_a, card->ext_csd.device_life_time_est_typ_b)`；正文与内核字段都是 TYP_A/TYP_B。
- **建议修法**：把解析中的 `TYP_A/TYP_C` 改回 `TYP_A/TYP_B`。若还会再次运行 `tools/rebalance-quizzes.mjs`，请把 `TYP_A`、`TYP_B` 加入 `PROTECT`，并重跑一次“解析中非选项字母上下文”审计（本次除这一处外没有发现其它被误改的非选项 A–D 字母）。

### M4. 第 18 章 regmap 配置片段与完整驱动骨架的寄存器映射不一致，按骨架会重现“缓存陈旧”

- **位置**：`src/content/chapters/18-i2c-spi-regmap.md:114-133`（第一段 regmap 配置）与 `:178-203`、`:240`（完整 `demo_ts` 骨架）；`demo_ts_remove()` 在 `:263-270`（另一个小问题，见建议 A2）。
- **问题**：第一段配置定义 `DEMO_REG_TEMP 0x05`，`demo_volatile_reg()` 只把 `0x02`、`0x0c`、`0x05..0x06` 标为易失，并给出 `max_register=0x2f` 的 `demo_regmap_config`。第二段“完整骨架”又定义了 `DEMO_REG_TEMP 0x01`（另有 `DEMO_REG_CONFIG 0x03`），且 `demo_ts_probe()` 直接引用 `demo_regmap_config` 却没有在本段给出定义。把两段合并即产生 `DEMO_REG_TEMP` 宏重定义；更实质的是 `demo_read_temp_milli()` 读 0x01，而上一段 `volatile_reg` 不覆盖 0x01，于是温度寄存器会走 regmap 缓存、读到旧值——正好就是本章 143/308 行教读者避免的错误模式。读者会困惑“到底该按哪个寄存器表”。
- **证据**：18:116 与 18:180 的 `DEMO_REG_TEMP` 分别为 0x05 与 0x01；18:122-123 的易失范围只到 0x05-0x06；18:240 使用未在本段定义的 `demo_regmap_config`。v6.18 的 `_regmap_read()` 确实只在 `volatile_reg` 为真时绕过缓存（正文 143 行自己的描述）。
- **建议修法**：让第二段自包含且自洽：在 `demo_ts.c` 骨架内重新给出完整的 `demo_regmap_config`（或把第一段配置改成与骨架相同的 0x00/0x01/0x03 映射，并把 `volatile_reg` 改为覆盖 `DEMO_REG_TEMP` 及状态寄存器），统一 `DEMO_REG_*` 取值；如果两段本就是独立示例，就在文字中明确“两段寄存器编号各自独立、不可直接拼接”，并补上骨架所依赖的配置。修后可用“两段拼接 + 核对 volatile 覆盖”的方式复验。

## 建议（可选）

### A1. `08 Q3` / `13 Q4` 的选项字母与题干中的“设备 A / 任务 A、B、C”撞名，重排后更易误读

- **位置**：`src/data/quizzes/08-interrupts.json:27`（题干设备 A/B）、`:35`（解析：“正确项是 A。……B 错在共享中断不会自动拆分；C 错在……；D 错在……”）；`src/data/quizzes/13-scheduler.json:38`（题干任务 A、C、B）、`:46`（解析：“正确项是 D。……A 错在……；C 错在……；B 错在……”）。
- **问题**：解析里的 A–D 是选项字母，题干里的 A/B/C 是设备/任务名，二者同形不同义。重排后尤其容易误读：08 Q3 的正确答案是 A，但解析紧接着说“B 错在共享中断不会自动拆分”，读者可能以为在说“设备 B 错”。文字本身自洽，但可读性差，也不利于“为什么其他选项错”的教学效果。
- **建议修法**：把解析里的指代统一写成“选项 B 错在……”；或在重排时把题干实体改名为“设备甲/乙”“任务 X/Y/Z”（选项文本里也要同步改）。不改也可接受，属于可读性建议，不是事实错误。

### A2. `demo_ts_remove()` 有未使用的局部变量

- **位置**：`src/content/chapters/18-i2c-spi-regmap.md:263-270`。
- **问题**：`struct demo_ts *ts = i2c_get_clientdata(client);` 之后没有使用 `ts`（只用了 `client`）。在常见内核构建 `-Wunused-variable` 下会产生告警；本段还是“完整骨架”的一部分，读者会照抄。
- **建议修法**：删掉该行与 `ts` 变量，或把 `dev_dbg(&client->dev, "remove %s: %s\n", dev_name(&client->dev), ...)` 用上它。属告警级，不影响正确性。

## 已核对且未发现问题的重点（抽样，供复核）

以下均为对 v6.18.7 本地源码/文档的核对结果，不逐条引用行号（行号在正文对应的 `{{src:...}}` 来源里可查）：

- **API/签名与版本结论**：`platform_driver.probe` 为 `int`、`.remove` 为 `void` 且无 `remove_new`（`include/linux/platform_device.h:236-253`）；`class_create(const char *)` 且返回 `ERR_PTR`；`hrtimer_setup()` 存在而 `hrtimer_init()` 已不在 `include/linux/hrtimer.h`；`IRQF_COND_ONESHOT` 由 `request_irq()` 追加、共享中断 flags 检查与 `handler=NULL` 需要 `IRQF_ONESHOT`（`kernel/irq/manage.c`）；`i2c_algorithm.xfer` 新名与 `master_xfer` deprecated；`spi_transfer.delay/cs_change_delay` 为 `struct spi_delay`；`vb2_queue.min_queued_buffers`（`min_buffers_needed` 已不再使用）；`v4l2_subdev_s_stream_helper`、`enable_streams/disable_streams` 成对检查；`v4l2_async_nf_add_fwnode_remote`；`usb_kill_anchored_urbs()` 等待完成、URB 在回调前已 unanchor（`drivers/usb/core/hcd.c:1649`）；`pm_runtime_put_autosuspend()` 在 6.18 内部会 `pm_runtime_mark_last_busy()`；`pm_runtime_get_sync()` 失败仍增计数、`pm_runtime_resume_and_get()` 不会；`dev_err_probe()` 对 `-ENOMEM` 静默、`-EPROBE_DEFER` 只打 debug；deferred probe 默认超时 10 s；`NAPI_POLL_WEIGHT=64`、`napi_complete_done`/返回 `budget-1` 的规则；`kfree_skb()` 不可在硬中断/关中断上下文调用（`include/linux/netdevice.h:4140-4157`）；`unlocked_ioctl`、`copy_to_user` 返回值、`compat_ptr_ioctl`；`iio_device_claim_direct` 新名（见 S1）。
- **版本与机制**：EEVDF 6.6 起成为 fair 默认、eligible/lag、virtual deadline 与 v6.18 `vlag`/`vprot`/`RUN_TO_PARITY`/`PREEMPT_SHORT`、`sysctl_sched_base_slice=700000`（`kernel/sched/fair.c` 与 `sched-eevdf.rst`）；`PREEMPT_RT` 6.12 合入但 6.18 仍依赖 `EXPERT && ARCH_SUPPORTS_RT && !COMPILE_TEST`、默认 choice 仍是 `PREEMPT_NONE`、`preempt=` 只能选 none/voluntary/full/lazy；`5f6bd380c7bd` 提交信息与日期；`cgroup v2 cpu.max` 只作用于 fair 类（`cgroup-v2.rst:1207`）；`sched_rt_runtime_us` 仍参与 DL 准入（`kernel/sched/deadline.c:518-521`）——所以第 13 章第 100 行的说法成立；`mmap_prepare` 的确存在于 6.18（版本归属见 M1）；`fsync`/`errseq`/`REQ_PREFLUSH|FUA`；`MAXSYMLINKS=40`；`/proc/sys/fs/dentry-state` 字段；ext4 默认 `data=ordered/commit=5/barrier=1`；UBI `WL_THRESHOLD=4096`、`BEB_LIMIT=20`；`/sys/block/<dev>/stat` 共 17 个字段；MTD sysfs 的 `ecc_strength/corrected_bits/ecc_failures/bad_blocks`；MMC `pre_eol_info`/`life_time` 原始值（`TYP_A/TYP_B`）；`/proc/dynamic_debug/control` 路径与 `+p/-p` 语法。
- **代码示例编译**：把第 5 章 `hello.c`、第 6 章 `demo_rb.c`（含其 UAPI 头）、第 7 章 `demo_platform.c` 原样抽出，用 `make -C /opt/el-lab/linux-6.18.7 M=... ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu- modules` 针对 v6.18.7 构建，三个模块均成功生成 `.ko`（仅编译，未加载/未上板）。第 19 章 IIO 片段因 S1 的旧 API 不能通过编译（其余部分未逐行编译）；第 16 章 blk-mq 片段为伪代码级骨架，问题见 S2。
- **自测**：120 题的 `options` 长度/重复、`answer` 范围、解析首句“正确项是 X”与 `answer` 的一致性全量通过；重排后对全部 120 题的选项文本—解析字母参照做了脚本扫描（含 39 处非典型上下文）并人工复核；仅 `16 Q4` 的 `TYP_A/TYP_C` 一处受损。答案分布为 30/30/30/30。
- **来源**：抽查了约 20 条关键来源的 URL/scope 与正文主张的对应（如 `w4-sched-rt-src`、`w4-rt-throttle-commit`、`w3-hrtimer-h`、`w3-irq-header`、`w3-irq-manage`、`w4-fs-h`、`w4-fs-ext4-file`、`kernel-iio`、`w5-iio-abi`、`w7-kconfig-preempt`、`w4-blk-mq-doc`、`w4-ubi-kconfig`、`w4-mmc-core-src` 等）。除 M1 中 `w4-fs-h` scope 的“6.18 新增”外，未发现明显张冠李戴。`w4-rt-throttle-commit` 的 `git.kernel.org` 页面在 lead 的自动检查中被 bot challenge 拦下，不是内容错误；用 GitHub 镜像核对 commit 内容无误。

## 审校边界与未能覆盖的内容

- **未改任何作者文件**：本报告是唯一写入；未改正文、自测、来源、课程表、UI、实验或构建脚本。
- **覆盖方式**：对 30 章做了程序化扫描（提取代码块调用标识符 488 个、行内标识符 759 个，逐个对照 v6.18.7 源码树；488 个中未命中的绝大多数是 `demo_*`/`es_*` 教学符号、用户态 `pthread_*` 与配置/工具名，唯一真正“应是内核 API 但已不存在”的即 S1 的 IIO 旧名）；重点精读/对照源码的章节为 02、03（部分）、04（部分）、06、07、08、09、10、11、12（部分）、13、14、15、16、17、18、19、20（部分）、21（部分）、22、23（部分）、24（部分）、25、26（部分）、27、29（部分）、30（部分）；其余章节以代码块、关键论断、自测题与引用抽查为主。
- **未运行/未验证**：未在 QEMU 或真实板卡上加载任何模块、运行任何命令或复现中断/DMA/PM 行为；只做了 3 个模块的交叉编译和源码级核对。实验手册 `src/content/labs/`、`lab-code/`、`roadmap.json`、glossary、UI 行为不在本次技术审校范围。未逐条核验 399 个来源的 URL/内容，也未逐句核对所有 `{{src:...}}` 的“引用是否恰好支撑该句”（只做了关键来源抽查与 scope 审阅）；未核验 vendor 数据手册类数字（时序、引脚、性能、寿命阈值、OSADL 数据）——这类内容仍应以数据手册与实测为准。U-Boot/SWUpdate/RAUC/iw/wpa_supplicant 等外部工具行为只按文档与常识抽查，未做实测（`CONFIG_FIT_REQUIRE_CONFIG_SIGS` 在当前 U-Boot “latest” 文档中确有说明，符合 2026-12 的资料基准，但需注意它是 2026 年新补丁系列，旧 U-Boot 版本可能没有）。
- **置信度**：S1–S3、M1–M4 均可由给出的源码/提交/本地文件直接复核，置信度高；自测 120 题的判定置信度中高（语义题依赖人工判断，已全量阅读）；“未发现问题”的部分只代表本次抽样范围内未发现，不能保证没有遗漏。建议交付前对 S1、S2、S3、M3 做一次定点修改与重跑构建校验。
