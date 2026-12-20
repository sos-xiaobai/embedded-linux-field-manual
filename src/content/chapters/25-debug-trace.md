“probe 慢了 200 ms。”这是 bring-up 现场最常见、也最容易误导人的一句话。它可能指单次 `probe()` 的墙钟时间，也可能指启动多了 200 ms、probe 被 `-EPROBE_DEFER` 重试了若干次，或者只是打开了调试打印后串口输出太慢。把这句话变成可证伪的假设，再选择侵入性最低的工具去测，才是调试的开始。

本章不提供任何“实测 200 ms”的结论。我们把这个说法当作待核验的线索，用“如果观察到 X，就支持假设 Y；否则下一步看 Z”的方式，把追踪工具串成一条证据链。

## 先建立坐标：从最低侵入性开始

裸机上调试，我们习惯在关键位置翻转 GPIO、打 `printf`，或者接上调试器单步。Linux 把这些手段都保留了，但多了三个约束：**内核态与用户态分离、并发与中断、以及观测本身会改变时序**。因此工具不是越“强”越好，而是要先问：我要证伪的假设是什么？这个观测点会引入多大扰动？

:::diagram[从“它慢”到“证据”的观测阶梯]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>日志与状态</strong><span>printk / dev_dbg / sysfs / procfs</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>低扰动追踪</strong><span>dynamic debug → ftrace / tracepoints</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>定量采样</strong><span>perf / bpftrace / kprobe</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>停下现场</strong><span>kgdb / QEMU / oops / pstore</span></div>
</div>
:::

这四级不是必须逐级走完的流程，而是一个**按侵入性排序的候选集**。能靠 dynamic debug 定位的，不必上 `function_graph`；能用 `function_graph` 看清调用链的，不必先接 gdb。反过来，系统已经 panic，第一优先级是保存现场（pstore），而不是在串口上刷更多日志。

| 工具 | 回答什么问题 | 主要代价 | 典型时机 |
| --- | --- | --- | --- |
| `printk` / `dev_dbg` | 走到了哪个分支、返回值是什么 | 串口输出慢，可能改变时序 | 低频错误路径、首次定位 |
| dynamic debug | 不重编译打开某个文件/函数的 `pr_debug()` | callsite 增多时有开销 | 生产内核上定位打印点 |
| ftrace `function_graph` | 调用链、每个函数的耗时与嵌套 | 函数级插桩，开销可观 | 怀疑某条内核路径、需要看时序 |
| tracepoint / event | 子系统事件、调度切换、中断进入 | 取决于事件频率，缓冲会覆盖 | 看“谁在什么时候被调度/中断” |
| kprobe / kretprobe | 任意可探测函数的参数、返回值、时延 | 探针触发开销，符号/内联限制 | 不想改代码、要看具体参数 |
| perf | CPU 周期、缓存、分支、热点栈 | 采样偏斜、符号与权限要求 | CPU-bound 或统计热点 |
| bpftrace / eBPF | 按条件聚合、直方图、跨事件关联 | 需要权限、校验器约束、维护脚本 | 需要现场统计分布而非单次 trace |
| gdb / kgdb | 停在指令/源码级检查内存与寄存器 | 停止世界，完全改变时序 | 逻辑错误、竞态难复现、QEMU 开发 |
| oops / pstore | 崩溃现场、调用栈、上次启动日志 | 事后才有信息，可能丢数据 | 已经崩溃、看门狗复位之后 |

## 日志：级别、时间戳与 dynamic debug

`printk` 不是简单的 `printf`。每条消息先进入环形缓冲区，再由 console 按级别过滤后输出到串口或日志服务。消息级别从 `KERN_EMERG`（0）到 `KERN_DEBUG`（7）；`pr_info()`、`dev_info()` 是信息级，`pr_debug()`、`dev_dbg()` 是调试级。`dev_*` 系列会自动带上设备名，驱动里优先用它，因为多实例时能直接看出是哪一路设备{{src:kernel-dynamic-debug}}。

`/proc/sys/kernel/printk` 的四个整数依次是控制台日志级别、默认消息级别、最低控制台级别和默认控制台级别；具体值以目标机 `cat /proc/sys/kernel/printk` 为准。`dmesg` 读的是环形缓冲区，所以即使串口没打印，日志也可能还在；`dmesg -w` 可持续跟踪，`journalctl -k -b` 在 systemd 系统上按启动查看内核日志。要特别注意：**把控制台日志级别调高，会让大量 `printk` 同步写串口，200 ms 的“慢”有可能正是观测手段造成的**。启动参数 `loglevel=`、`ignore_loglevel` 和 `initcall_debug` 的行为可在内核参数文档中核对{{src:w1-kernel-params}}。

`pr_debug()` 和 `dev_dbg()` 在未定义 `DEBUG` 时默认被编译掉；开启 `CONFIG_DYNAMIC_DEBUG` 后，它们会留下 callsite 目录，可在运行时按文件、函数、行号、模块或格式串开关。旧内核里常见路径是 `/sys/kernel/debug/dynamic_debug/control`；较新的文档还列出 `/proc/dynamic_debug/control`。以目标内核实际存在者为准，挂载 debugfs 后两者可能同时可见{{src:kernel-dynamic-debug}}。

```bash title="dynamic debug：按模块/函数开关，并检查状态"
# 先确认接口位置（不同版本/BSP 可能是 debugfs 或 procfs）
ls /sys/kernel/debug/dynamic_debug/control

# 只打开 demo_sensor 模块里 demo_probe 的 dev_dbg；+p 表示启用，+pt 额外带线程 ID
echo 'module demo_sensor func demo_probe +p' > /sys/kernel/debug/dynamic_debug/control

# 按源文件通配打开；随后只查看已启用的 callsite
echo 'file drivers/iio/*demo* +p' > /sys/kernel/debug/dynamic_debug/control
grep '=p' /sys/kernel/debug/dynamic_debug/control | head

# 用完立刻关掉；不要把调试开关留在量产镜像里
echo 'module demo_sensor -p' > /sys/kernel/debug/dynamic_debug/control
```

这里的 `+`、`-`、`=` 是标志操作；`p` 使能 callsite，`_` 表示不加任何标志。v6.18 的装饰标志只有 `t`（线程 ID 或 `<intr>`）、`m`（模块名）、`f`（函数名）、`s`（源文件名）、`l`（行号），会按这个顺序加到消息前缀——**没有 `d` 或“调用栈”装饰**；需要调用栈时用 ftrace 的 `stacktrace` 触发器或 tracepoint/kprobe 的栈选项。启动早期还没有用户态，可以用内核参数 `dyndbg="file drivers/iio/*demo* +p"`，或在模块参数里写 `demo_sensor.dyndbg="func demo_probe +p"`；模块加载后也可以用 `modprobe demo_sensor dyndbg=+p` 一类的参数覆盖{{src:kernel-dynamic-debug}}。给高频率路径加大量 `pr_debug` 会把“观测”变成“制造问题”，错误路径和状态迁移才是它的主战场。

## ftrace：把调用链和时序摊开

ftrace 的控制与输出都在 tracefs。内核开启任意 ftrace 选项后，通常会自动创建 `/sys/kernel/tracing`；没有自动挂载时可以 `mount -t tracefs nodev /sys/kernel/tracing`。4.1 之前的老路径 `/sys/kernel/debug/tracing` 仍作为兼容入口存在{{src:kernel-ftrace}}。下面的命令可以直接抄到目标机：

```bash title="/sys/kernel/tracing：只追踪 demo_probe 的 function_graph"
cd /sys/kernel/tracing
echo 0 > tracing_on
echo nop > current_tracer
echo > trace
echo function_graph > current_tracer
echo demo_probe > set_graph_function
echo 1 > tracing_on

# 这里做一次会让驱动重新 probe 的操作，例如 rmmod + insmod，或 sysfs unbind + bind
# ...

echo 0 > tracing_on
cat trace
```

`function_graph` 的每一行给出函数名、缩进层级、耗时和调用者，适合回答“probe 里到底哪一段慢”。`set_graph_function` 只追踪指定函数及其子调用；`set_ftrace_filter` 则按函数名过滤，`max_graph_depth` 限制展开深度。注意两点：第一，`function_graph` 记录的是**墙钟差值**，函数执行期间被抢占、被中断打断的时间也会算进去，所以看到“某函数耗时 200 ms”并不能直接推出它自己在忙 200 ms；第二，函数级插桩本身有开销，精确的最坏延迟测量应换用[第 27 章](#/chapter/27-realtime)的 timerlat 或 `irqsoff` 类 tracer{{src:kernel-ftrace}}。

如果怀疑的是“谁关了中断/抢占”，可看 ftrace 的延迟 tracer，例如 `irqsoff`、`preemptoff`、`preemptirqsoff`、`wakeup_rt`；它们以最大延迟为线索保存现场，适合先定位问题窗口，再切回 `function_graph` 看细节。跨 CPU 对齐时间时，可检查 `trace_clock`（`local` 快但未必跨 CPU 同步，`global` 更适合同步观察）{{src:kernel-ftrace}}。

tracepoint 是内核预先埋好的静态事件，开销比函数追踪低，字段也更稳定。事件目录在 `/sys/kernel/tracing/events/`，可用 `available_events` 查名字；`set_event` 一次写多个事件，用 `>>` 追加，否则会先清空原有事件{{src:kernel-events}}。以调度切换为例：

```bash title="tracepoint + filter：只看与 demo-app 相关的调度切换"
cd /sys/kernel/tracing
echo 0 > tracing_on
echo > trace
echo > set_event
echo 'sched:sched_switch' >> set_event
echo 'prev_comm == "demo-app" || next_comm == "demo-app"' > events/sched/sched_switch/filter
echo 1 > tracing_on

# trace_pipe 是消费者，读到就消耗；10 秒后自动结束
timeout 10 cat trace_pipe

echo 0 > tracing_on
echo > set_event
echo 0 > events/sched/sched_switch/filter
```

事件目录里的 `format` 列出字段，`filter` 做条件过滤，`trigger` 可以挂 `snapshot`、`stacktrace`、`traceoff`、`hist` 等动作。和 `function_graph` 相比，tracepoint 不告诉你“某个函数里每行花多久”，但能给出带时间戳的语义事件，例如调度、中断、I2C 传输；两者经常配合使用：先用事件找到时间窗口，再用 `set_graph_function` 或 kprobe 看窗口里的细节{{src:kernel-events}}。

## kprobe、perf 与 eBPF：把参数和分布抓出来

**kprobe event** 把动态探针做成了 tracefs 事件，不需要改内核源码。它支持函数入口的 `p:` 和返回点的 `r:`，可用 `$arg1`、`$arg2` 等取函数参数，用 `$retval` 取返回值；用 `$argN` 可以避开不同架构寄存器命名差异（x86 的 `%di` 与 arm64 的 `%x0`）。下面假设教学驱动里有一个未被内联的 `demo_probe(struct device *dev)`：

```bash title="kprobe_events：记录 probe 的调用次数与返回值"
cd /sys/kernel/tracing
echo 'p:demo_probe demo_probe dev=$arg1' > kprobe_events
echo 'r:demo_probe_ret demo_probe ret=$retval' >> kprobe_events
echo 1 > events/kprobes/demo_probe/enable
echo 1 > events/kprobes/demo_probe_ret/enable
echo 1 > tracing_on

# 触发一次 probe 后读取快照；trace 是静态快照，trace_pipe 是流式消费者
cat trace | tail -20

echo 0 > tracing_on
echo '-:demo_probe' >> kprobe_events
echo '-:demo_probe_ret' >> kprobe_events
```

它需要 `CONFIG_KPROBES` 与 `CONFIG_KPROBE_EVENTS`；被内联的函数、位于 kprobes 黑名单（如 `NOKPROBE_SYMBOL()` 标记）的关键路径以及部分中断入口无法探测，写错探针时 `kprobe_events` 会返回错误，而不是静默成功{{src:kernel-kprobes}}{{src:kernel-kprobetrace}}。kprobe 的开销集中在探针陷入与取参，适合低频率的 probe、错误路径和状态迁移；给高频数据面挂 kprobe 会显著改变系统。

**perf** 走的是另一条路：从硬件 PMU、软件事件或 tracepoint 采样。`perf stat` 做计数，`perf record` 做采样，`perf report` / `perf annotate` 看热点，`perf top` 实时看事件；底层是 `perf_event_open()` 系统调用，受 `perf_event_paranoid` 与权限影响{{src:perf-wiki}}{{src:man7-perf-event-open}}。例如：

```bash title="perf：先计数，再采样热点栈"
perf stat -e task-clock,cycles,instructions,cache-misses -- ./demo-app
perf record -F 99 -g -e cycles -- ./demo-app
perf report --stdio --sort=dso,symbol
```

perf 对“CPU 忙在哪里”很有效，但对“probe 在等 I2C 或等电源”这类睡眠型延迟并不直接，因为此时 CPU 可能根本没在跑该任务。采样还有 skid、缓冲丢失和符号匹配问题，报告中请同时看 `lost` 事件与调用图完整性，不要只看排第一的百分比。

**eBPF / bpftrace** 则把“探针 + 过滤 + 聚合”放进内核里执行，适合统计分布而不是逐条打印。下面的脚本用入口/返回探针估算 `demo_probe` 的耗时分布：

```bash title="bpftrace：probe 耗时直方图（教学示例）"
bpftrace -e '
kprobe:demo_probe { @start[tid] = nsecs; }
kretprobe:demo_probe /@start[tid]/ {
    @ns = hist(nsecs - @start[tid]);
    delete(@start[tid]);
}'
```

eBPF 的安全边界由校验器（verifier）保证：它检查控制流、指针类型、栈访问、循环是否有界和辅助函数调用，程序不能随意读写内核内存；BPF 程序和数据也占用内核资源{{src:kernel-bpf-verifier}}{{src:kernel-bpf}}。加载探针需要相应权限（通常是 root，或 `CAP_BPF` + `CAP_PERFMON`），而 `kernel.unprivileged_bpf_disabled` 控制非特权 BPF；CO-RE 依赖 BTF 类型信息，`bpftrace` 与 libbpf 的用法可查各自文档{{src:kernel-btf}}{{src:kernel-libbpf}}{{src:bpftrace-docs}}。把 BPF 当“万能观测器”是危险的：它只看到已经发生的事件，校验器限制和探针可挂载点决定了适用范围；在生产系统，未经审计的 BPF 程序和调试接口本身就是攻击面。

## perf 之外：oops、pstore 与 lockup

oops 是内核在无法安全继续时打印的现场记录。读它时先看四个位置：**触发的异常类型和错误码**（如 page fault、invalid opcode）、**`RIP` 与调用栈**（哪个函数、偏移多少）、**`Code:` 与寄存器**（尤其 `CR2` 等地址），以及 **`Modules linked in` / taint 标志**（是否加载了树外模块、是否已污染）{{src:kernel-gdb}}。真正定位行号需要与崩溃内核**完全匹配的 `vmlinux` 和模块**（同一源码、配置、编译器和编译选项）：

```bash title="oops 符号化：先保留原始日志，再解码"
# 原始 dmesg / 串口日志完整保存
cat /var/log/oops.log | ./scripts/decode_stacktrace.sh vmlinux

# 已知函数与偏移时，也可以直接反解到源码行；支持内联链
./scripts/faddr2line vmlinux demo_probe+0x1c/0x80
```

`decode_stacktrace.sh` 会读取日志中的地址并调用 `addr2line`，`faddr2line` 直接接受 `函数+偏移/大小` 的形式并展开内联调用{{src:kernel-gdb}}。两者都依赖未裁掉调试信息的 `vmlinux`。开启 KASLR 后，地址每次启动都会变化，直接用 `addr2line` 对绝对地址会错位；可在复现时加 `nokaslr`，或使用 `函数+偏移` 形式、配合 `/proc/kallsyms` 校对{{src:w1-kernel-params}}。如果 `CONFIG_KALLSYMS` 或 `CONFIG_DEBUG_INFO` 被裁掉，只能看到裸地址和十六进制栈，定位成本会高很多。

崩溃后还想拿到日志，就需要 pstore 这样的持久化后端。**ramoops** 把 oops/panic 记录写进一块预留的持久 RAM，重启后再从 pstore 文件系统读出；它要求这段内存不被内核分配、不被 bootloader 覆盖，并在复位后仍能保留内容{{src:kernel-ramoops}}。下面是一个设备树形态（地址与大小来自文档示例，实际必须按板子内存图预留）：

```dts title="reserved-memory 中的 ramoops（示例，地址需按板子调整）"
reserved-memory {
	#address-cells = <2>;
	#size-cells = <2>;
	ranges;

	ramoops@8f000000 {
		compatible = "ramoops";
		reg = <0 0x8f000000 0 0x100000>;
		record-size = <0x4000>;
		console-size = <0x4000>;
		pmsg-size = <0x2000>;
	};
};
```

对应的内核配置至少需要 `CONFIG_PSTORE` 与 `CONFIG_PSTORE_RAM`；希望把内核控制台日志也留下时加 `CONFIG_PSTORE_CONSOLE`，需要用户态消息时加 `CONFIG_PSTORE_PMSG`。重启后通常执行 `mount -t pstore pstore /sys/fs/pstore`，再读 `dmesg-ramoops-0`、`console-ramoops-0` 一类文件（文件名随前端与后端而定），确认后可以 `rm` 掉记录。RAM 在后端只保留到下一次复位或电源周期，且掉电重启通常不会保留 DRAM 内容——**必须用可控崩溃验证它真的能工作**，例如在一次可牺牲的启动里触发 panic（`echo c > /proc/sysrq-trigger`，需启用 Magic SysRq）{{src:w7-sysrq}}{{src:kernel-ramoops}}。块设备后端 pstore/blk 也可用于落盘，但 panic 路径上的 I/O 能力与可靠性更依赖硬件和驱动，不能想当然{{src:kernel-pstore-blk}}。

软件 lockup 检测器处理的是“系统还在转，但某个 CPU 不干正事”的情况。软锁死通常是 CPU 在内核态长时间循环、不给其他任务调度机会；硬锁死是中断被长时间关闭以至于定时器心跳收不到。文档说明检测阈值由 `watchdog_thresh`（默认 10 秒）控制，软锁死报告默认只打印调用栈而不自动重启，可通过 `softlockup_panic`、`hardlockup_panic`、`panic_on_warn` 或编译期选项改为 panic{{src:kernel-lockup-watchdogs}}。这些检测器本身在中断上下文周期性运行，对实时系统是**额外的延迟源**；它们和硬件看门狗解决的不是同一个问题，[第 26 章](#/chapter/26-security-reliability)会继续讨论。

## kgdb 与 QEMU：什么时候值得停下世界

gdb 是源码级调试的最后手段，适合“知道大概在哪，但需要看变量和内存布局”的问题。QEMU 用户态实验里最方便：给 QEMU 加 `-s` 打开 gdbstub（默认 TCP 1234），加 `-S` 让 CPU 在第一条指令前停住；内核要以 `CONFIG_DEBUG_INFO`、`CONFIG_GDB_SCRIPTS` 编译，并按需关闭 KASLR。主机侧执行 `make scripts_gdb` 生成脚本后，用同一份 `vmlinux` 连接{{src:kernel-gdb}}：

```bash title="QEMU gdbstub：连接、加载符号、下断点"
# 主机侧：QEMU 加 -s -S 启动；内核命令行可加 nokaslr 以便地址对齐
# 另一个终端：
gdb vmlinux
# 以下为 gdb 命令（不是 shell 命令）：
target remote :1234
lx-symbols
b demo_probe
continue
```

`lx-symbols` 会加载模块符号，`lx-dmesg` 等辅助命令来自内核自带的 gdb 脚本。若 gdb 拒绝自动加载 `vmlinux-gdb.py`，需要按文档把构建目录加入 `add-auto-load-safe-path`；若没有运行中的 gdbstub，也可以串口 kgdb：内核配置 `CONFIG_KGDB`、`CONFIG_KGDB_SERIAL_CONSOLE`，启动参数 `kgdboc=ttyS0,115200`，必要时 `kgdbwait` 让内核在启动早期等待调试器；运行中可用 `echo g > /proc/sysrq-trigger` 进入调试器{{src:kernel-kgdb}}。kgdb 文档的示例为了设置断点会关闭 `CONFIG_STRICT_KERNEL_RWX` 一类保护，这类配置绝不应出现在量产镜像。

调试器会冻结 CPU、改变抢占和中断时序，因此它不适合测量延迟，也不适合抓“只有高负载下才出现”的竞态；但它能读清结构体、链表、寄存器和栈。QEMU + kgdb 的组合尤其适合在没有 JTAG 的开发机上反复重启、验证驱动 probe 的早期失败路径。

## 把 200 ms 拆开：一次可复现的排查编排

回到开头的报告。先把“200 ms”定义清楚：是 `probe` 从进入到返回的墙钟时间，还是启动到设备可用的时间，还是 `initcall_debug` 报告的某个 initcall 时间？不同定义对应不同的观测点。一个稳妥的顺序是：

1. **固化变量**：记录内核版本/commit、`.config`、设备树、模块参数、启动介质和复现步骤；确认日志完整（串口或 pstore）。比较时只改一个变量。
2. **看宏观时间**：用 `initcall_debug` 和启动日志的时间戳，确认慢在哪个阶段；若日志里 `probe` 出现多次，先怀疑 `-EPROBE_DEFER` 或重试，而不是单次执行慢{{src:w1-kernel-params}}。
3. **给 `probe` 加少量 dynamic debug**：只在进入、关键阶段和退出处打开 `dev_dbg`；先确认“慢是否稳定复现”，再决定是否值得上 ftrace。打印本身会改变时序，能在关闭打印后复现才说明它不只是观测产物。
4. **用 `function_graph` 限定到 `demo_probe`**：找最慢的叶子调用。若时间落在 `msleep`、`usleep_range`、电源/时钟/总线等待上，方向就很清楚；若 `demo_probe` 自身耗时很长却没有子调用，可能是循环或计算，也可能是被抢占/中断打断，需换 `irqsoff` 或 timerlat 验证。
5. **用 kprobe 或 bpftrace 做次数与分布**：统计入口/返回的次数、返回值、耗时直方图，区分“每次都慢”与“偶发长尾”。先确认 kprobe 探针确实命中（读 `trace` 或 bpftrace 计数），否则“没有输出”可能只是探针没挂上。
6. **只在需要时用 perf**：若 CPU 在 probe 中真的忙（而不是睡），perf 采样能指出热点；若 CPU 在等外设，perf 的 CPU 采样可能什么都没有，此时应看 tracepoint、设备日志和总线波形。
7. **需要看现场时再上调试器**：只有前面步骤把范围缩到某个函数/变量，gdb 或 kgdb 才划算；不要用调试器来测延迟。

下面这张表把常见观察和下一步动作对应起来。表中的“预期”是假设，不是本文实测结论：

| 观察到的证据 | 支持的假设 | 下一步 |
| --- | --- | --- |
| 启动日志里同一设备 `probe` 出现多次，返回 `-EPROBE_DEFER` | 依赖资源未就绪，启动被推迟 | 查依赖驱动/clock/regulator；看 deferred probe 列表；不是“单次慢” |
| `function_graph` 中 `demo_probe` 下有一笔很长的 `i2c_transfer` 或 `i2c_transfer` 重试 | 总线超时/重试或从设备未应答 | 打开 I2C tracepoint、查总线频率/上拉/地址/供电；看返回错误码 |
| `function_graph` 显示 `msleep`/`usleep_range` 占了大部分，且没有真实硬件等待理由 | 驱动在 probe 同步等待 | 改为异步探测或延后工作，避免阻塞启动 |
| `demo_probe` 返回很快，但日志时间戳显示总时间很长 | 慢在打印、调度或其他任务 | 关日志/降控制台级别复测；看 `irqsoff`/调度 trace；检查 console |
| `demo_probe` 的耗时长，但函数内部没有长叶子，`irqsoff` 却有长区间 | 被抢占或中断处理拖住 | 看中断线程、关闭/放行中断、查其它驱动；进入[第 27 章](#/chapter/27-realtime)延迟分析 |
| `perf` 热点集中在拷贝/计算函数 | CPU-bound 的驱动逻辑 | 采样调用栈、评估数据量/算法/拷贝次数 |
| 只有偶尔一次长尾，直方图均值正常 | 竞态、热插拔或电源状态切换 | 拉长测试、按阈值触发 trace、检查 suspend/resume 与锁竞争 |

如果测出来确实是驱动在 `probe` 里同步等待了 200 ms，这通常不是“调优”问题，而是**架构问题**：启动路径应尽快把设备注册出来，把需要外设就绪的初始化和采样移到工作队列或用户态之后；如果硬件上电/固件加载真的必须等待，就用异步 probe（如 `-EPROBE_DEFER` 配合依赖）把等待移出启动关键路径。[第 30 章](#/chapter/30-bringup-product)会把这种“先让系统活下来”的取舍放到整机 bring-up 中讨论。

## 观测的代价：别让工具改变答案

| 手段 | 对时序的主要影响 | 能否留在生产镜像 |
| --- | --- | --- |
| 串口 `printk` / dynamic debug 大量输出 | 同步慢速控制台、调度抖动；可能改变竞态窗口 | 仅建议保留错误日志；调试开关必须关闭 |
| `function_graph` / 函数追踪 | 每个函数插桩，缓冲占用；会拉长执行路径 | 不建议常开；可保留 `CONFIG_FTRACE` 但不启用 tracer |
| tracepoint | 开销取决于事件频率；事件缓冲会被覆盖 | 低频故障诊断可按需开，生产须有预算 |
| perf 采样 | 与采样频率、调用栈深度相关；可能丢样本 | 只读权限受控，按需开启 |
| kprobe / eBPF | 探针陷入、map 更新、校验器与内存占用 | 必须审计；不要给不可信程序加载权限 |
| gdb / kgdb | 停止 CPU，完全不可用于延迟测量 | 量产镜像应禁用调试器与宽松的内存写保护 |
| pstore/ramoops | 事后读取，不改变正常运行路径 | 适合保留，用于崩溃取证 |

实时的经验法则同样适用于调试：**先测量，再改变；改了之后重新测量**。同一份 trace 里要同时记录时间基准（`trace_clock` 或 `dmesg` 时间戳）、CPU、PID、内核版本与配置；跨 CPU 比较时优先用可同步的时钟，把 `local` 时钟下的微秒差当成精确跨核时间会得出错误结论{{src:kernel-ftrace}}。

:::warning[“函数耗时 200 ms”不等于“函数执行了 200 ms”]
`function_graph` 的 duration 是入口与返回之间的墙钟差。任务在这期间被抢占、CPU 被中断占用、或 console 打印卡住，都会贡献到这段差值。看到长耗时先问：同一时间窗内是否有 `irqsoff`/`preemptoff`、调度切换、或大量 printk？如果 `demo_probe` 没有长叶子却被记了 200 ms，更可能是“被打断”而不是“在干活”。另一个常见误区是把 `dmesg` 的时间戳当作高精度测量——控制台输出本身可能把 5 ms 变成 50 ms。
:::

:::bridge[从裸机 printf / 调试器到分层观测]
裸机上你可以在任意位置翻转 GPIO、用 SWO 或断点，因为系统只有你一个任务；在 Linux 中，`printk` 可能被 console 的速率拖慢，断点会冻结整个调度器，`printf` 还会被日志级别过滤。裸机常见的“单步 + 看寄存器”仍然有效，但它属于证据链靠后的一环：先用日志、tracepoint 和直方图缩小范围，再决定是否用 gdb 看内存。这种“先用低侵入手段证伪，再升级到高侵入手段”的顺序，也是从 MCU 思维迁移到系统思维的关键一步。
:::

:::insight[观测的三角：覆盖面、侵入性、可持续性]
没有一种工具能同时做到“看到所有函数、零开销、还能长期开着”。ftrace 覆盖广但会改时序，perf 开销可控但采样会漏，eBPF 灵活但需要权限和校验器，kgdb 看得最深但会停住世界。真正的工程能力不是记住命令，而是把“我现在要证伪哪个假设”映射到最便宜的那个观测点，并且在报告里写清楚这个观测点**不能**证明什么。
:::

:::lab[实验 5：让内核开口说话]
在 [实验 5：追踪实验](#/lab/lab-05-tracing) 里，你会给模块加 dynamic debug、用 `function_graph` 看 probe 的调用链，并用 `perf` 做一次采样。把实验中的原始 trace 保存下来，尝试区分“函数自己耗时”与“被调度/中断打断”的时间。
:::

:::takeaway[本章速记]
- 先把“200 ms”定义成可证伪的命题，再选工具；不要用观测手段制造问题。
- `pr_debug`/`dev_dbg` 用 dynamic debug 开关；打印级别与控制台输出是延迟的一部分。
- `function_graph` 看调用链，tracepoint 看事件，kprobe/bpftrace 看参数与分布，perf 看 CPU 热点，gdb 看现场。
- oops 要用匹配的 `vmlinux` 与 `debug info` 解码；pstore/ramoops 让崩溃现场跨重启存活，lockup 检测器只负责“报告/触发 panic”。
- 任何观测都有代价；把开关、影响和不能证明的边界写进记录。下一章进入[可靠性与安全](#/chapter/26-security-reliability)：不仅要“看见”，还要让设备在异常、掉电和攻击面前站得住。
:::
