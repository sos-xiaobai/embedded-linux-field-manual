在裸机上写控制环，我们算的是“从定时器中断到控制输出”的最坏周期：中断向量、抢占优先级、ISR 执行时间都是确定的。换到 Linux 后，这条路径要经过中断控制器、内核的 IRQ 处理、调度器、可能还有锁竞争和缺页。**实时 Linux 的目标不是把平均延迟做得更低，而是让最坏情况可测量、可约束、可验收。**

“实时”这个词常被误解为“更快”。实际上，一个平均 10 微秒、偶尔抖动到 5 毫秒的系统，对 1 毫秒周期的控制环是不可用的；而一个平均 100 微秒、最坏稳定在 300 微秒以内的系统，反而可能满足要求。理解这个区别，才能把力气花在延迟来源上，而不是盲目调高优先级。

## 实时是“有界延迟”，不是“绝对快”

对一个周期任务来说，事件发生到响应之间有几段时间：硬件与中断控制器把中断送到 CPU、内核进入并处理中断、唤醒等待的线程、调度器选中它、完成上下文切换、线程真正执行。端到端延迟是这些段之和，抖动是它们随负载、温度和状态变化的程度。实时系统关心的是**是否有确定的最坏上界，以及这个上界是否小于 deadline**；吞吐量、平均延迟和 CPU 利用率都要为它让路。

硬实时（错过 deadline 会导致安全或功能失效）与软实时（错过会降低体验但可恢复）的验收标准不同。社区主线 Linux 并不对某个具体应用承诺硬实时保证；PREEMPT_RT 让内核大部分路径可抢占、最坏延迟更可控，但最终能否满足 deadline，取决于 SoC、固件、驱动、内核配置、负载与应用代码。**“我们跑的是 RT 内核”不是验收证据，“在这台设备、这个负载、这个配置下，最坏延迟的测量结果与测试条件”才是。**

| 指标 | 含义 | 常见误区 |
| --- | --- | --- |
| 平均延迟 | 多次唤醒的平均耗时 | 平均值好看不代表尾部安全 |
| 最大延迟 | 观测窗口内的最大样本 | 有限样本的 max 不是数学证明的上界 |
| 抖动 | 延迟分布的变化幅度 | 抖动小也可能是“整体都慢” |
| 尾部概率 | 超过阈值的比例（如 P99.9） | 只看 P50 会漏掉控制环最怕的尖峰 |
| 吞吐/CPU 利用率 | 单位时间完成的工作 | 为了吞吐牺牲抢占性，可能放大延迟 |

## PREEMPT_RT：6.12 合入主线，但仍是可选项

Realtime preemption 的补丁集经过长期维护，在 6.12 合入主线；LWN 的 6.12 发布记录将其列为该版本的重要特性{{src:lwn-preempt-rt}}。主线文档对 PREEMPT_RT 的机制、与普通内核的差异及配置项给出了系统说明{{src:kernel-realtime-preempt}}。但“合入主线”不等于“默认启用”，更不等于“所有配置都变成实时”。在 6.18 的 `kernel/Kconfig.preempt` 中，`CONFIG_PREEMPT_RT` 仍是一个独立的可选配置，依赖 `EXPERT`、`ARCH_SUPPORTS_RT` 且排除 `COMPILE_TEST`；抢占模型 choice 的默认值仍是 `PREEMPT_NONE`{{src:w7-kconfig-preempt}}。`preempt=` 启动参数只能在 `PREEMPT_DYNAMIC` 下选择 none/voluntary/full/lazy，不能把普通内核在启动时变成 PREEMPT_RT{{src:w1-kernel-params}}。要跑 RT，必须显式编译 `CONFIG_PREEMPT_RT=y` 的内核。

PREEMPT_RT 改了什么？核心是三件事：把大部分 `spinlock_t`/rwlock 换成可睡眠、带优先级继承的 rtmutex；强制线程化中断（除显式标记 `IRQF_NO_THREAD` 等关键路径外）；让 softirq 等执行上下文可抢占，并拆开长的不可抢占区间{{src:w7-rt-differences}}。它并没有把“所有代码都变成可抢占”：入口代码、调度器、底层中断处理、`raw_spinlock_t` 保护的临界区等仍然不可抢占{{src:w7-kconfig-preempt}}；硬件中断与固件造成的延迟也不会因为内核选项自动消失。另一方面，把自旋锁改成可睡眠锁会改变驱动对锁语义的假设：在 RT 上，`spin_lock()` 可能睡眠，持锁时不能再假设原子上下文；`raw_spinlock_t` 才是“关抢占/中断”的那一类。驱动代码要遵守锁的上下文契约，否则 RT 内核会放大原本隐藏的错误{{src:w7-rt-differences}}。

:::diagram[一次唤醒的延迟路径：每一段都可能成为最坏点]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>外设/定时器</strong><span>硬件事件、时钟分辨率</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>IRQ 入口</strong><span>中断控制器、关中断区间</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>线程化处理</strong><span>IRQ thread 优先级、工作队列</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>唤醒与调度</strong><span>rtmutex/PI、调度类、CPU 亲和性</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>用户线程运行</strong><span>缺页、cache、优先级反转</span></div>
</div>
:::

配置层面，实时文档给出的建议很具体：CPU 频率尽量固定在 performance governor 或固定频率，避免按负载变频；小心 C-state 退出延迟，必要时限制最深 idle 状态；为周期性工作负载谨慎使用 `NO_HZ`（文档甚至建议避免，以免额外的记账开销）；生产 RT 内核关闭 `CONFIG_PROVE_LOCKING` 与 `CONFIG_LOCKUP_DETECTOR`，因为它们的周期性/插桩开销本身会增加最坏延迟；`DEBUG_INFO` 不影响延迟，适合保留用于崩溃分析；`TRACING` 建议编入但不要在运行时开启{{src:w7-rt-configuration}}。一个简化片段如下：

```kconfig title="PREEMPT_RT 的起点配置（按平台裁剪）"
CONFIG_PREEMPT_RT=y
# 若平台支持 cpufreq：固定频率，避免 ondemand 带来的延迟波动
CONFIG_CPU_FREQ_DEFAULT_GOV_PERFORMANCE=y

# 生产 RT 的常见取舍：用硬件看门狗；lockdep 等调试选项按延迟预算关闭
# CONFIG_LOCKUP_DETECTOR is not set
# CONFIG_PROVE_LOCKING is not set
```

调试阶段则相反：建议在 RT 负载下开着 lockdep、`DEBUG_ATOMIC_SLEEP` 等跑足够长时间，它们能发现 RT 特有的锁上下文错误；确认后再切到生产配置重测{{src:w7-rt-configuration}}。文档把 `DEBUG_ATOMIC_SLEEP` 列为“允许”（开销可接受），是否保留要按你的延迟预算评估；`PROVE_LOCKING` 与 `LOCKUP_DETECTOR` 则被明确列为会显著增加最坏延迟，通常只在调试期开启。生产环境改用硬件看门狗兜底的原因与喂狗策略，见[第 26 章](#/chapter/26-security-reliability)。

## 延迟从哪里来：沿路径逐个排查

实时调优最怕“凭感觉改优先级”。沿着上一节的路径，延迟来源大致可以分为几类：

| 来源 | 典型机制 | 怎么观察 | 常见缓解 |
| --- | --- | --- | --- |
| 关中断/硬中断处理 | `raw_spinlock` 临界区、硬 IRQ handler、固件 | `rtla timerlat` 的 IRQ 延迟、`irqsoff` | 缩短临界区、把工作移到线程化 IRQ、修驱动 |
| IRQ 线程与调度 | 中断线程优先级、softirq、调度延迟 | timerlat 的 Thread 延迟、`sched_switch` | 调整线程优先级与 IRQ 亲和性 |
| 锁竞争/优先级反转 | 非 PI 锁、长临界区、持锁睡眠 | rtmutex、lockdep、trace、`/proc` 状态 | 使用带 PI 的锁、缩短持锁、重构共享状态 |
| 缺页与内存分配 | demand paging、slab 回收、swap | `minflt`、perf、`/proc/vmstat` | `mlockall`、预分配/预触碰、RT 循环不分配内存 |
| Cache/总线/DRAM | LLC 争用、DMA 流量、内存带宽 | perf、`rtla hwnoise`、隔离对照实验 | CPU 隔离、减少跨核共享、调整访存模式 |
| 电源管理 | C-state 退出、cpufreq 切换、时钟门控 | timerlat 的 idle 提示、cpuidle 状态 | 固定频率、限制 idle 深度、评估功耗代价 |
| 固件/虚拟化 | SMI、管理引擎、hypervisor 抢占 | `rtla hwnoise`、对照裸机/不同固件 | 固件更新、关闭不必要的运行时服务、选型 |
| 观测本身 | printk/console、ftrace、lockup 检测 | 开关前后对比 | 生产关闭 tracer、减少控制台输出、用硬件看门狗 |

`rtla timerlat` 把延迟拆成 **IRQ latency** 与 **Thread latency** 两部分：前者是定时器中断从到期到进入 IRQ handler 的延迟，后者是用户/内核线程从到期到真正运行的延迟。如果 IRQ 延迟高，优先看关中断区间与硬中断处理；如果 IRQ 延迟低而 Thread 延迟高，通常看调度、锁、抢占与线程优先级{{src:kernel-rtla}}。cyclictest 测的是用户态高精度定时器的唤醒延迟（等价于 timerlat 的 Thread 侧），把两者结合可以更快判断“是中断进不来”还是“进来了但线程没轮到”。

## 优先级继承与 rtmutex：别让低优先级拖住高优先级

经典的无界优先级反转是：低优先级任务 L 持有锁，高优先级任务 H 阻塞在这把锁上，中优先级任务 M 抢占 L 并长时间运行；于是 H 实际上被 M 拖着走。优先级继承（PI）让 L 临时继承 H 的优先级，先跑完临界区、释放锁，再恢复原优先级；最坏情况因此从“不可预测”变成“受持锁时间与继承链影响”{{src:kernel-rt-mutex}}。

`rtmutex` 是内核实现 PI 的基础结构：它维护 owner、等待者树与 top waiter，并在阻塞/唤醒路径上沿依赖链调整优先级。PREEMPT_RT 的 `spinlock_t`、`mutex` 以及部分等待结构都建立在这一机制上{{src:kernel-rt-mutex}}；但 **PI 只对实现了 PI 的锁生效**。用户态普通 `pthread_mutex_t` 默认不启用 PI，需要设置 `PTHREAD_PRIO_INHERIT` 才能走 PI futex 路径；某些资源（例如无 PI 语义的驱动内部锁、非抢占的中断处理、长时间关中断）仍会造成阻塞。即使有 PI，过长的持锁时间、复杂的继承链与锁顺序问题也不会自动消失；`rt_mutex` 不是公平锁，也不负责解决死锁，lockdep 与代码评审仍然必要{{src:kernel-rt-mutex}}。

用户态 RT 线程的起点可以选择 `SCHED_FIFO`（同优先级不轮转，先到先运行）或 `SCHED_RR`，或考虑带准入控制的 `SCHED_DEADLINE`。下面是一个设置线程属性并避免缺页的骨架（示例优先级 40，不是建议照抄的“万能值”）：

```c title="RT 线程：显式调度策略、栈与内存锁定（骨架）"
#define _GNU_SOURCE
#include <pthread.h>
#include <sched.h>
#include <stdio.h>
#include <sys/mman.h>

static void *control_loop(void *arg)
{
	/* 把所有会阻塞/分配的准备工作放在循环外，并预触碰栈与缓冲区 */
	/* ... */
	return NULL;
}

int main(void)
{
	struct sched_param sp = { .sched_priority = 40 };
	pthread_attr_t attr;
	pthread_t tid;

	/* mlockall 应在进程启动早期调用；失败要报告，而不是继续假装实时 */
	if (mlockall(MCL_CURRENT | MCL_FUTURE) != 0)
		perror("mlockall");

	pthread_attr_init(&attr);
	pthread_attr_setschedpolicy(&attr, SCHED_FIFO);
	pthread_attr_setschedparam(&attr, &sp);
	pthread_attr_setinheritsched(&attr, PTHREAD_EXPLICIT_SCHED);
	pthread_attr_setstacksize(&attr, 1 << 20);

	if (pthread_create(&tid, &attr, control_loop, NULL) != 0)
		return 1;

	pthread_join(tid, NULL);
	return 0;
}
```

优先级不是越高越好：系统的 IRQ 线程、timerlat 线程、内核工作线程与其它 RT 线程都有各自的优先级布局。示例取 40，是因为很多 RT 系统会把关键中断线程与 timerlat 线程放在更高处（`rtla timerlat` 文档明确其线程默认 `FIFO:95`）{{src:kernel-rtla}}；如果你把控制线程设到 99，它可能压住中断线程，反而让 I/O 或定时器迟到。上线前用 `ps -eLo`、`chrt -p <pid>` 查看系统里的 `RTPRIO` 与 `CLS`，做一张自己的优先级预算表，再决定顺序。

## 测量：cyclictest 与 rtla timerlat

延迟观测的工具基础（ftrace、tracepoint、perf 与 eBPF）见[第 25 章](#/chapter/25-debug-trace)。**cyclictest** 是高精度定时器唤醒延迟的经典工具：线程按设定周期用绝对定时器睡眠，记录实际唤醒相对预期的时间差，最后输出每个线程的 Min/Act/Avg/Max 与直方图。常用参数包括：`-m` 锁定内存、`-p` 首线程优先级、`-t` 线程数、`-i` 基础周期（微秒）、`-d` 线程间周期递增、`-D` 持续时间、`-h` 直方图上限（微秒）、`-a` 绑定 CPU、`-S` SMP 标准模式、`-q` 结束才打印摘要{{src:cyclictest-man}}。默认用绝对定时器，`-r` 改用相对定时器，通常不利于复现，不建议在验收测试中使用。

**rtla timerlat** 提供更细的拆解：per-CPU 的 timerlat 线程按周期设置定时器并睡眠，记录 IRQ 与 Thread 两侧的延迟，支持 `top`（汇总）与 `hist`（直方图）两种模式；可用 `-c` 指定 CPU 列表、`-d` 持续时间、`-P f:<prio>` 指定线程优先级、`-p` 周期、`-b`/`-E` 直方图分桶与条目数；`-i`/`-T` 可设置 IRQ/Thread 阈值，超过时停止并保存 trace，`-a` 是自动追踪模式{{src:kernel-rtla}}。默认收集方式优先用 BPF，若 BPF/相关 tracepoint 不可用则回退到 tracefs；不同版本参数可能有增补，先用 `--help` 核对。

```bash title="延迟测量：直方图看分布，阈值触发看现场"
# cyclictest：4 个线程、1000us 周期、30 分钟、直方图到 400us
cyclictest -m -p 80 -t 4 -i 1000 -d 0 -D 30m -h 400 -q

# rtla：只在 CPU 2-3 上测，30 分钟直方图
rtla timerlat hist -d 30m -c 2-3 -P f:80 -b 1 -E 512

# 需要抓异常现场时：Thread 延迟超过阈值就停下、保存 trace 并分析
rtla timerlat top -d 10m -c 2-3 -T 100 -t timerlat_trace.txt
```

读结果时，先看 **IRQ 与 Thread 的 max、尾部与 over 计数**，再看 avg。`over` 表示超出直方图范围，出现大量 over 说明分桶上限设小了，不能忽略。直方图适合回答“延迟分布的尾巴有多长”；`-t`/阈值触发保存的 trace 则能回答“那一次异常时谁挡了路”——rtla 的自动分析会指出阻塞线程、IRQ handler 延迟占比等线索{{src:kernel-rtla}}。

:::warning[把“最大延迟”当成保证，或把平均值当成绩]
有限次测量得到的 max 只是观测窗口内的最大样本，不能证明系统永远不会更差；它取决于负载、温度、电源状态、固件和测试时长。反过来，平均值/中位数很好看也不代表控制环安全——deadline 针对的是最坏情况。另外，cyclictest 与 timerlat 测的是**定时器唤醒路径**，不是“所有实时任务的所有延迟”；中断风暴、I2C 传输超时或用户态处理时间还要单独测量。公开的 OSADL 延迟数据可以作为方法和量级参考，但不能直接当作你板子的验收数字{{src:osadl-latency}}。
:::

测量方案至少应写清：硬件与固件版本、内核版本与 `.config`、CPU 频率/idle 策略、负载（空闲/满载/业务模拟）、测试工具版本与参数、时长、绑核与优先级、观测到的 IRQ/Thread 分布与异常样本。最坏延迟通常出现在“业务负载 + 中断 + 电源切换”的组合中，只在空载、不绑核、开着 tracing 的情况下测一次，不足以支撑实时结论。

## CPU 隔离与优先级：把噪声请出关键核

CPU 隔离的目标是让关键 RT 线程独占某些核，把中断、RCU 回调、定时器、工作队列和杂项任务尽量赶到 housekeeping 核。常用的启动参数组合是：

```text title="内核命令行：隔离 2-3 核（示例，需按平台与需求调整）"
isolcpus=2-3 nohz_full=2-3 irqaffinity=0-1
```

`isolcpus=` 默认把指定 CPU 从通用 SMP 负载均衡中隔离（`domain`），`nohz_full=` 让这些 CPU 尽可能停掉调度时钟，并按照文档把 RCU 回调卸载（效果等同于同时指定 `rcu_nocbs`）；`irqaffinity=` 设置默认 IRQ 亲和性掩码{{src:w1-kernel-params}}。它们都有明确边界：`isolcpus` 的 domain 隔离在启动后不可逆；`nohz_full` 不包含 boot CPU，且需要内核配置支持；全局工作队列默认可能仍会运行在所有 CPU 上，需要另外设置 workqueue 的 cpumask；IRQ 也可能因驱动请求或 `managed_irq` 策略落在隔离核上。**“加了 isolcpus”不等于硬件中断不会进来**，必须用 `/proc/interrupts`、`/proc/softirqs` 与 `rtla timerlat` 核对。

运行时再配合 `taskset` 与 `chrt`：`taskset -pc 2-3 <pid>` 设置 CPU 亲和性，`chrt -f -p 40 <pid>` 给已运行线程设 SCHED_FIFO 优先级，`chrt -p <pid>` 查看当前策略与优先级；也可以 `taskset -c 2-3 chrt -f 40 ./demo-app` 启动程序{{src:man7-taskset}}{{src:man7-chrt}}。中断侧可通过 `/proc/irq/<N>/smp_affinity_list` 调整可迁移 IRQ 的目标 CPU，但这不是对所有中断都有效——每 CPU 中断、亲和性被驱动固定的中断、以及定时器/IPI 需要分别看待。

还有一个容易被旧教材误导的旋钮是 RT throttling。`/proc/sys/kernel/sched_rt_period_us`（默认 1 秒）与 `sched_rt_runtime_us`（默认 950000，即 95%）这两个 sysctl 仍在，但 **6.18 中 FIFO/RR 的默认运行时限制只在启用 `CONFIG_RT_GROUP_SCHED` 时才执行**；6.12 的提交 `5f6bd380c7bd`（“sched/rt: Remove default bandwidth control”）已经移除了未开启该配置时的默认 RT 带宽控制，把 RT 带宽保护改由 deadline 类的 fair server 承担（可观察 `/sys/kernel/debug/sched/fair_server/cpuX/{runtime,period}`）。因此不要把“把 `sched_rt_runtime_us` 设为 -1”当作 6.18 的通用调优步骤；若确实启用了 RT group scheduling，再按 cgroup 与 RT group 文档配置。无论采用哪种机制，都不应让 RT 线程无限忙等——它仍可能饿死内核线程与 housekeeping，导致系统失联{{src:kernel-sched-rt}}{{src:w4-rt-throttle-commit}}{{src:w4-sched-rt-src}}。

## 调优的边界与验收

实时性是一个端到端属性。硬件层面，cache 与内存带宽竞争、总线、DRAM 刷新、固件 SMI、虚拟化抢占都可能产生内核无法消除的尾延迟；软件层面，任何驱动里的长临界区、`local_irq_disable()`、`raw_spin_lock_irqsave()`、同步等待或未预分配的缓冲区，都可能让 RT 线程迟到{{src:w7-rt-hardware}}。因此实时验收必须包括：最终产品配置（不是带 KASAN/lockdep 的调试内核）、目标硬件与散热条件、真实负载与最大负载、长时间运行、电源状态切换、以及异常恢复路径；如何把这些测试固化成 HIL 与发布门禁，见[第 28 章](#/chapter/28-testing)。

一个可审查的实时交付，通常包含：

- **延迟预算**：从事件到输出的总 deadline，拆到中断、驱动、调度、应用各段，每段有测量依据；
- **优先级表**：哪些中断线程、内核线程、用户线程在哪个优先级，为什么这样排，谁不能被谁的优先级压住；
- **隔离清单**：哪些核专用于 RT、哪些核做 housekeeping、IRQ/工作队列/RCU 的归属，如何验证；
- **测量报告**：工具与参数、时长、负载、直方图与尾部、异常样本 trace、内核配置与版本；
- **降级策略**：超时/丢帧/越界时如何安全处理，怎样避免 RT 线程忙等导致系统死锁。

:::bridge[从 MCU 中断优先级到 Linux RT 调度]
在 MCU 上，响应时间由向量表、中断优先级和 ISR 代码决定；高优先级中断可以抢占低优先级中断，规则由硬件 NVIC/GIC 直接执行。Linux 多了一层软件调度：硬件中断先进入内核，再由 IRQ 线程、softirq、workqueue 与调度类决定谁运行。PREEMPT_RT 让这一层更接近“可抢占的优先级系统”（睡眠锁、线程化中断、PI），但中断控制器、固件和硬件临界区仍保留 MCU 式的硬约束。把 MCU 的经验带过来时，**中断优先级和线程优先级要一起设计**，而不是只给线程 `chrt -f 99`。
:::

:::warning[三个常见“实时”误区]
第一，把 `PREEMPT_RT` 当成默认开启，或以为 `preempt=full` 能替代 RT 内核；第二，只测空载下的 cyclictest 平均值，忽略业务负载、中断与电源状态下的尾部；第三，为了压延迟关闭所有保护、把控制线程提到 99 并任其忙等，结果中断线程和内核线程被饿死。实时调优的每一步都应在“延迟—吞吐—可维护性”之间留下可回退的记录。
:::

:::insight[最坏延迟是系统属性，不是内核选项]
PREEMPT_RT 把“不可抢占区间”大幅缩短，rtmutex/PI 把锁竞争导致的无界反转变成可分析的问题，timerlat 又把这些变成了可测量的数字。但最坏延迟仍然由整条路径上最慢的那一段决定：可能是一个驱动里的 `raw_spin_lock_irqsave`，可能是固件 SMI，也可能是一次缺页。架构评审时应给每一段分配延迟预算，并明确谁负责验证；只盯着内核版本或线程优先级，无法得到可交付的实时性。
:::

:::takeaway[本章速记]
- 实时 = 有界的最坏延迟与可接受抖动，不是平均更快；有限测量是证据，不是数学证明。
- PREEMPT_RT 自 6.12 合入主线，但在 6.18 仍是依赖 `EXPERT`/`ARCH_SUPPORTS_RT` 的可选配置，不是默认抢占模型。
- PREEMPT_RT 把大部分 spinlock 变为可睡眠的 PI 锁、线程化中断；`raw_spinlock`、入口/调度器等关键路径仍不可抢占，硬件与固件也会贡献延迟。
- 用 cyclictest 看唤醒分布，用 rtla timerlat 分开看 IRQ 与 Thread；看 max、尾部与 over，同时记录负载与配置。
- 隔离要配合 IRQ 亲和性、工作队列与 RCU 设置；优先级要与中断线程一起做预算；先核对内核版本的 RT 带宽控制机制，不要让 RT 线程无限忙等。
:::
