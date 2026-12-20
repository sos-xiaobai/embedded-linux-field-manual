:::lab[本实验要练的手感]
同一次 `/tmp/test_chardev`，用三种观测手段回答三个不同问题：**dynamic debug** 回答“我的驱动执行到哪条路径、变量是什么”；**ftrace function_graph** 回答“这个调用经过了哪些函数、各花了多久”；**kprobe** 回答“不修改源码，能否在不存在的日志里看到函数入口和返回值”。三者的开销、侵入性与适用面都不同。
:::

前置：完成 LAB 03（`/dev/el_demo` 与 `/tmp/test_chardev` 可运行）。LAB 04 用定制 DTB，不需要改内核配置；本实验需要开启 `DEBUG_FS`、`FTRACE`、`FUNCTION_TRACER`、`FUNCTION_GRAPH_TRACER`、`DYNAMIC_FTRACE`、`DYNAMIC_DEBUG`、`KPROBES`、`KPROBE_EVENTS`（建议同时开 `IKCONFIG` 与 `IKCONFIG_PROC`）。在 Buildroot 目录运行 `make linux-menuconfig`，按 `/` 搜索并开启这些符号，保存后 `make linux-rebuild`、重启 QEMU。

:::warning[先明确观测边界]
这些工具会改变时序、占用 CPU 或锁住少量内存；它们不是“免费地看清一切”。先明确要验证的假设，再用最小范围的过滤器（模块、函数、事件）去观测，观察完立即关闭。接口与语法以官方文档为准{{src:kernel-dynamic-debug}}{{src:kernel-ftrace}}{{src:kernel-kprobes}}。
:::

## 第一步：把调试接口挂起来

在 QEMU 目标机中：

```bash
mkdir -p /sys/kernel/debug /sys/kernel/tracing
mount -t debugfs none /sys/kernel/debug 2>/dev/null || true
mount -t tracefs none /sys/kernel/tracing 2>/dev/null || true
ls /sys/kernel/debug/dynamic_debug/control
ls /sys/kernel/tracing/available_tracers
```

如果 `dynamic_debug/control` 不存在，先确认 `CONFIG_DYNAMIC_DEBUG=y`、debugfs 已挂载；较新的内核也可能在 `/proc/dynamic_debug/control` 提供同一接口。若 `available_tracers` 中没有 `function_graph`，回到内核配置开启对应 tracer 并重建。

## 第二步：dynamic debug —— 打开 `pr_debug`，观察读写路径

LAB 03 的 `demo_chardev.c` 已在 `read/write/ioctl` 里放了 `pr_debug()`。默认它们不会输出；现在按模块名启用：

```bash
echo 'module demo_chardev +p' > /sys/kernel/debug/dynamic_debug/control
grep demo_chardev /sys/kernel/debug/dynamic_debug/control
```

`grep` 结果中应出现带 `=p` 的 callsite（若看不到，`grep demo` 确认模块名；如果模块尚未加载，先 `insmod /tmp/demo_chardev.ko`）。然后运行测试并看日志：

```bash
/tmp/test_chardev >/tmp/test.log 2>&1
dmesg | tail -n 30
```

你应该看到类似 `demo_chardev: read 5 bytes, avail=0`、`demo_chardev: write 3 bytes, avail=3`、`demo_chardev: reset` 的行。它们直接对应测试里的第 2、6、7 步，说明读写与 poll 唤醒走的正是你预期的那条路径。

观察完关闭（或把 `+p` 改为 `-p`）：

```bash
echo 'module demo_chardev -p' > /sys/kernel/debug/dynamic_debug/control
dmesg | tail -n 5      # 应不再出现新的 demo_chardev 调试行
```

:::bridge[与裸机 `#ifdef DEBUG` 对比]
裸机常靠“重新编译时打开宏”来加日志；dynamic debug 把开关变成了运行时按 callsite 控制的位图，且关闭时几乎没有格式化开销。代价是你的代码里必须预先留下 `pr_debug()`/`dev_dbg()` 调用，并选对 `pr_fmt`。
:::

## 第三步：ftrace function_graph —— 看函数调用与耗时

切到 tracefs，先清空旧状态，只保留与 demo 有关的函数，避免被系统噪声淹没：

```bash
cd /sys/kernel/tracing
echo 0 > tracing_on
echo nop > current_tracer
echo > trace
cat available_filter_functions | grep -E 'demo_(read|write|poll|ioctl)'

echo function_graph > current_tracer
echo 'demo_read demo_write' > set_ftrace_filter
echo 1 > tracing_on
/tmp/test_chardev >/dev/null
echo 0 > tracing_on
cat trace | head -n 80
```

你会看到以 `demo_read()` 为根、内部调用（如 `mutex_lock`、`copy_to_user`、`wake_up_interruptible`）为子节点的树状输出，并带微秒级耗时标记。**不要**把整段 trace 当性能结论：单次采样会受缓存、调度与打印开销影响；它首先用于确认调用关系与异常长的分支。

观察完恢复：

```bash
echo nop > current_tracer
echo > set_ftrace_filter
echo > trace
```

若 `available_filter_functions` 中找不到 `demo_read`：确认你加载的是本实验编译的模块（`lsmod`），并检查是否被编译器内联；可通过模块 `Makefile` 改用较低优化或换一个确实被取地址的函数观察。不要把 `set_ftrace_filter` 写不进去当成“ftrace 坏了”。

## 第四步：kprobe —— 不存在的日志也能观测

假设你怀疑某个版本的 `demo_read` 在空缓冲时是否真的进入函数，而源码里又没加日志。用 kprobe 在符号入口与返回处挂动态事件：

```bash
cd /sys/kernel/tracing
echo > trace
echo > kprobe_events
echo 'p:el_demo_read demo_read' >> kprobe_events
echo 'r:el_demo_ret demo_read $retval' >> kprobe_events
cat events/kprobes/el_demo_read/format

echo 1 > events/kprobes/enable
echo 1 > tracing_on
/tmp/test_chardev >/dev/null
echo 0 > tracing_on
echo 0 > events/kprobes/enable
cat trace | tail -n 30
```

trace 中应出现 `el_demo_read: (demo_read+0x...)` 与 `el_demo_ret: (… <- demo_read) arg1=...` 类型的事件（该字段默认叫 `arg1`，其值来自 `$retval`）。对空缓冲的非阻塞读，你会看到形如 `arg1=0xfffffffffffffff5` 的值——它是 `-EAGAIN`（`-11`）按无符号 64 位打印的结果，不要误读成一个巨大的正数；对成功读，它对应读取字节数（如 `arg1=0x5`）。必要时用 `cat events/kprobes/el_demo_ret/format` 看字段类型，或显式给 fetch 参数命名。

清理：

```bash
echo 0 > tracing_on
echo > kprobe_events
echo > trace
```

kprobe 是“最后手段式”的观测：它能看没有日志的函数，但依赖符号、受优化影响、在部分内核配置/安全策略下不可用，并会显著扰动时序。能用 tracepoint 或已有日志解决的，优先用更稳定的接口。事件追踪的通用语法见内核文档{{src:kernel-events}}；kprobe 的限制见 kprobe 文档{{src:kernel-kprobes}}。

## 把三种证据串起来

| 问题 | 首选工具 | 你要得到的证据 |
| --- | --- | --- |
| 我的驱动是否走了某条分支？变量值对吗？ | dynamic debug | callsite 的 `=p` 状态 + 带变量的日志 |
| 阻塞读到底经过了哪些内部调用？哪段意外地久？ | ftrace / function_graph | 函数树与耗时，对比正常与异常 |
| 没加日志的函数，入口/返回值是什么？ | kprobe / kretprobe | 动态事件与字段 |
| 内核是否在某个事件后唤醒了我？ | tracepoint | 稳定事件与时间线 |

## 验收清单

- [ ] 能按模块启用/关闭 dynamic debug，并指出一条日志对应的测试步骤。
- [ ] 能从 function_graph 输出辨认出 `demo_read` 的子调用，并关闭 tracer。
- [ ] 能创建 `p:`/`r:` kprobe 事件、读取 trace、清理事件。
- [ ] 能说出三种工具各自改变了什么开销、在什么情况下会误导你。
- [ ] 记录下你在 QEMU 中实际看到的 2–3 条关键 trace 行（而非抄示例）。

:::takeaway[实验 05 带走什么]
调试不是“多打印”，而是**用最小扰动获得可证伪的证据**。当你能根据一个假设选择 dynamic debug、ftrace 或 kprobe，并在完成后把现场清理干净，你就具备了第 25 章所说的可观测性素养。
:::
