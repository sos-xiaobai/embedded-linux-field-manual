“一个只占 1% CPU 的线程，为什么能让实时任务超时？”这是一个很好的面试题，也是一个真实的工程陷阱。调度器关心的从来不是“平均 CPU 占用”，而是**此刻谁就绪、谁持有别人需要的资源、谁被谁挡住**。1% 是长期平均值，而截止期由最坏情况决定：那个线程可能恰好在关键路径上持有锁、触发一次 `fsync`、或者在不可抢占的内核路径里停留了几十毫秒。

这一章把 CPU 时间当成一种资源来拆解：内核如何表示任务、何时切换、按什么规则选出下一个任务（EEVDF 与实时调度类）、如何用亲和性与 cgroup 分配约束，以及优先级反转为什么会把“低优先级”变成“无限期等待”。最后给出一套以 `/proc`、`ps`、`chrt`、`taskset` 和 cgroup v2 为中心的观测方法。

## 任务与线程：调度器眼中的对象

在 Linux 里，调度和切换的基本单位是**线程**（内核文档里常直接叫 task），不是进程。每个线程有一个 `task_struct`；`pid` 字段是内核视角的线程 ID（TID），`tgid` 是线程组 ID，也就是用户态 `getpid()` 看到的“进程号”。线程组内的线程通过 `clone()` 共享地址空间（`CLONE_VM`）、文件表（`CLONE_FILES`）、信号处理（`CLONE_SIGHAND`）等；`pthread_create()` 最终就是带这些标志的 `clone()`。因此 `ps -eLf` 或 `ps -eLo pid,tid,...` 能看到同一进程下的多个 task，而 `/proc/<pid>/task/` 为每个线程提供一个目录{{src:w4-sched-h}}。

`task_struct` 是调度器的核心对象，几个字段决定了谁先运行{{src:w4-sched-h}}：

- `__state`（v6.18 的字段名）：`TASK_RUNNING`、`TASK_INTERRUPTIBLE`、`TASK_UNINTERRUPTIBLE` 等状态；
- `prio`/`static_prio`/`normal_prio`/`rt_priority` 与 `policy`：动态优先级、nice 映射出的静态优先级、实时优先级与调度策略；
- `sched_class` 与内嵌的 `sched_entity se`（公平类）、`sched_rt_entity`（实时类）、`sched_dl_entity`（deadline 类）：同一个 task 在不同调度类下用不同的记账结构；
- `cpus_mask`/`cpus_ptr`、`on_rq`、`on_cpu`、`mm`、`active_mm`、`stack`：允许运行的 CPU、是否在运行队列、地址空间与内核栈。

与具体架构相关的最底层状态放在 `thread_info` 中：标志位、`preempt_count`、CPU 号等。arm64 选择了 `CONFIG_THREAD_INFO_IN_TASK`，`thread_info` 直接嵌在 `task_struct` 开头，不再单独占用内核栈的一页{{src:w4-sched-h}}。这是理解“`current` 指向什么”的前提：在进程上下文，`current` 是当前任务；在中断上下文，`current` 只是**被中断的那个任务**，并不是一个独立的中断线程。

公平类的 `sched_entity` 在 v6.18 里能看到 `vruntime`、`deadline`、`slice`、`vlag`/`vprot` 等字段：它们是 EEVDF 的记账与选择依据，后文会展开。要注意这些是**调度器实现细节**，不是给驱动或应用编程的 ABI；应用能依赖的是 nice、调度策略、亲和性与 cgroup 这些公开接口。

:::bridge[从主循环 + 中断到“可阻塞的任务”]
裸机程序通常是一个超级循环加中断：主循环靠标志位轮询，中断里设置标志，不允许阻塞。Linux 把“等待”变成任务状态：等不到资源就睡眠、让出 CPU，条件满足时由等待队列唤醒。于是同样的外设事件，在裸机里是“中断置位、主循环轮询”，在 Linux 里是“中断唤醒等待队列、任务被调度器重新放上 CPU”。写驱动时，你把阻塞与唤醒的接口做对，调度器就替你完成了“谁来运行”的决策。
:::

:::warning[中断上下文不是任务]
在中断处理函数或软中断里调用会睡眠的函数（`mutex_lock`、`wait_event`、`kmalloc(GFP_KERNEL)` 等）会触发 “BUG: scheduling while atomic” 一类错误。原因很直接：中断上下文没有自己的 `task_struct`，不能进入调度器等待。需要延迟工作时用 workqueue、threaded IRQ 或 tasklet 等机制，把工作交给可调度的上下文{{src:kernel-scheduler}}。
:::

## 一次切换：从唤醒到 context_switch

任务切换有两条常见入口。其一是**主动让出**：任务在 `mutex_lock()`、`wait_event_interruptible()`、`schedule_timeout()` 等路径上发现要等待，直接调用 `schedule()`。其二是**被抢占**：唤醒函数（如 `wake_up_process()`）或周期性 tick 把新任务入队，调用调度类的 `check_preempt_curr()` 判断是否该抢占当前任务，若该抢则置位 `TIF_NEED_RESCHED`；内核在可抢占点、系统调用返回用户态或中断返回时检查该标志，进入 `__schedule()`。

`__schedule()` 的核心步骤是：关抢占、选下一个任务（`pick_next_task()`，按调度类优先级依次询问）、做上下文切换、恢复抢占{{src:w4-sched-core-src}}。`context_switch()` 做两件事：

1. **切换地址空间**：若前后任务的 `mm` 不同，调用 `switch_mm()` 切换页表基址并处理 TLB/ASID；内核线程没有自己的 `mm`，会借用前一个任务的 `active_mm`，这就是源码注释里的 lazy TLB 路径；
2. **切换寄存器与栈**：`switch_to()` 是架构相关代码，保存被调用者保存寄存器、栈指针，切换到新任务的 `thread_struct` 与内核栈；随后 `finish_task_switch()` 完成上一任务的善后。

一次切换的直接成本是寄存器和栈，间接成本是 cache/TLB 冷掉之后重新预热。对实时性敏感的系统，减少无谓的切换（例如用批量处理代替“一字节一次唤醒”）往往比调优先级更有效。切换次数可以在 `/proc/<pid>/status` 的 `voluntary_ctxt_switches` 与 `nonvoluntary_ctxt_switches` 中观察：前者是主动睡眠让出，后者是被抢占，二者比例能帮你判断任务是在等资源还是被更高优先级任务挤掉。

:::diagram[从事件到一次上下文切换]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>事件到达</strong><span>中断/定时器/另一 CPU 的唤醒；等待条件满足</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>入队与抢占判断</strong><span>enqueue 到调度类；check_preempt_curr 置 TIF_NEED_RESCHED</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>__schedule</strong><span>可抢占点或返回用户态时进入；关抢占</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>pick_next_task</strong><span>stop → dl → rt → fair → ext → idle</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>context_switch</strong><span>switch_mm + switch_to；恢复新任务</span></div>
</div>
:::

被抢占的能力取决于内核的抢占模型。`PREEMPT_NONE` 只在内核主动让出或返回用户态时切换，吞吐好但最坏延迟大；`PREEMPT_VOLUNTARY` 在显式抢占点切换；`PREEMPT_FULL` 允许内核态被中断/唤醒抢占（极短的锁/中断临界区除外）；`PREEMPT_DYNAMIC` 允许在启动时选择前几种模型{{src:lwn-preempt-models}}。`PREEMPT_RT` 在 6.12 合入主线，但仍是**可选项**、不是默认抢占模型：它把自旋锁改造为可睡眠的 rtmutex、把中断线程化，以换取更可预测的最坏延迟{{src:lwn-preempt-rt}}{{src:kernel-realtime-preempt}}。本章讨论调度策略；需要严格延迟保证时，还要把抢占模型、`PREEMPT_RT` 与中断线程化一起评估（见[第 27 章 实时 Linux](#/chapter/27-realtime)）。

## 调度类与 EEVDF：公平、权重与虚拟截止时间

调度器不是一张“优先级表”，而是若干**调度类**（`sched_class`）组成的链表。`pick_next_task()` 从最高优先级的类开始问，谁有可运行任务就由谁出人{{src:w4-sched-core-src}}。v6.18 从高到低的顺序是 stop → deadline（DL）→ real-time（RT）→ fair → ext（sched_ext，若启用）→ idle；`stop` 类只用于迁移、停机等内部工作，`idle` 类保证 CPU 永远有一个可运行任务。各类对应的用户可见策略与主要行为如下：

| 调度类 | 用户态策略 | 优先级 | 行为与典型用途 |
| --- | --- | --- | --- |
| stop | 不可见 | 最高 | 内核内部停机/迁移线程；普通任务碰不到 |
| deadline（DL） | `SCHED_DEADLINE` | 按 runtime/deadline/period 准入 | 有明确截止期的周期性任务；有带宽准入控制 |
| real-time（RT） | `SCHED_FIFO`、`SCHED_RR` | `1–99`，数字越大越高 | 立即抢占 fair 类；FIFO 一直运行到阻塞/让出，RR 在同优先级间轮转 |
| fair | `SCHED_NORMAL`/`OTHER`、`BATCH`、`IDLE` | nice `-20..19` | EEVDF 公平调度；绝大多数普通任务在这里 |
| ext | `SCHED_EXT`（可选） | 由 BPF 调度器决定 | 用 BPF 编写实验性或专用调度策略；需内核支持 |
| idle | `SCHED_IDLE` 属于 fair 的 idle 策略 | 最低 | 只在几乎没有其他可运行任务时运行 |

`SCHED_NORMAL`、`SCHED_BATCH`、`SCHED_IDLE` 都属于 fair 类，但优先级语义不同：`SCHED_BATCH` 不参与唤醒抢占、适合 CPU 密集批处理；`SCHED_IDLE` 只在系统空闲时运行。`SCHED_FIFO` 与 `SCHED_RR` 在 RT 类内部按 1–99 的实时优先级比较，**任何**可运行的 RT 任务都会排在 fair 类之前。

### EEVDF：让“公平”加上“及时”

自 Linux 6.6 起，EEVDF（Earliest Eligible Virtual Deadline First）取代 CFS 成为 fair 类的默认调度算法{{src:kernel-eevdf}}{{src:lwn-eevdf}}。它沿用“虚拟运行时间”的思想：每个任务按权重把实际运行时间折算成 `vruntime`，权重越高（nice 越小），相同的实际时间涨得越慢。权重表 `sched_prio_to_weight[]` 是固定的，nice 每降 1 级权重约乘 1.25（`kernel/sched/core.c` 的注释说明这是为了得到约 10% 的相对效果）{{src:w4-sched-core-src}}：

| nice | -20 | -10 | 0 | 10 | 19 |
| --- | --- | --- | --- | --- | --- |
| 权重 | 88761 | 9548 | 1024 | 110 | 15 |

在负载竞争中，同样跑满 CPU 的两个任务，其长期 CPU 份额大致按权重比分配；但 nice 只是相对份额，不是延迟或带宽保证，空闲时任何 nice 的任务都能跑满 CPU。

EEVDF 在 vruntime 之上增加了两个概念{{src:kernel-eevdf}}{{src:w4-sched-fair-src}}：

- **lag（落后量）**：`lag_i = w_i × (V − v_i)`，其中 `V` 是运行队列的加权平均虚拟时间（`avg_vruntime()`）。`lag ≥ 0` 表示任务得到的服务少于应得份额（欠它 CPU），该任务是 **eligible**（有资格被选）；`lag < 0` 表示已经多拿。
- **virtual deadline（虚拟截止时间）**：任务被选中时，根据自己请求的切片 `slice` 计算 `deadline = vruntime + slice / weight` 对应的虚拟时间；调度器只在 eligible 的任务里选 **virtual deadline 最早**的那个。

这套规则带来的直觉是：`vruntime` 保证长期公平，`deadline` 让“请求短切片、对延迟敏感”的任务排到前面；而“必须 eligible”又防止一个长期睡眠、积攒了大量 lag 的任务一醒来就凭一个极早的 deadline 长期霸占 CPU。v6.18 的 `kernel/sched/fair.c` 中还能看到 `vlag`（离队时保存的虚拟 lag，重新入队时按 `PLACE_LAG` 规则恢复、并做 clamp）、`slice` 默认取 `sysctl_sched_base_slice`（默认 700000 ns，按 CPU 数做对数缩放）、以及 `vprot`、`RUN_TO_PARITY`、`PREEMPT_SHORT` 等用于“切片保护/短切片抢占”的实现细节{{src:w4-sched-fair-src}}。这些内部策略会随版本演进，应用应使用公开接口（nice、`sched_setattr()` 的切片请求、cgroup 权重）而不是依赖某个字段的数值。

唤醒抢占同样按 EEVDF 的规则判断：新唤醒任务若 eligible 且 virtual deadline 比当前任务更早，就设置 `TIF_NEED_RESCHED`，让当前任务在抢占点让位——这就是“IO 等待后醒来的交互任务能及时响应”的机制来源。对驱动作者的含义是：**别在中断上下文里做重活，也别让一个高优先级唤醒被延迟太久**；唤醒之后由调度器决定谁运行，你能控制的是唤醒时机、等待队列与任务优先级。

:::insight[CFS 到 EEVDF：从“谁跑得最少”到“谁该跑且最急”]
CFS 基本只按最小 `vruntime` 选任务，适合“大家都要 CPU”的吞吐场景，但很难表达“我只需要很短的一小段、请先给我”的延迟需求。EEVDF 把“应得份额（eligible/lag）”和“截止期（virtual deadline）”分开：前者管长期公平，后者管短请求的响应速度。代价是调度器必须维护更复杂的增广红黑树、lag 的放置与衰减规则，以及更细的抢占判断——这也是 6.6 之后 fair 类仍在持续调整（如 6.18 的 `vprot`/`RUN_TO_PARITY`）的原因。
:::

## 实时调度：优先级不是万能钥匙

RT 类有 1–99 的实时优先级（数值越大越高）。`SCHED_FIFO` 任务一旦可运行，会一直占用 CPU，直到它阻塞、主动 `sched_yield()`，或被更高优先级的 RT 任务抢占；`SCHED_RR` 在相同优先级的 RT 任务间按时间片轮转（时间片由 `sched_rr_timeslice_ms` 控制）。设置策略和优先级用 `chrt`：`chrt -f 80 ./control` 以 FIFO、优先级 80 启动程序；`chrt -r 10 ./worker` 用 RR；`chrt -p <pid>` 查看当前策略与优先级{{src:man7-chrt}}。直接调用 `sched_setscheduler()` 也等价，但通常需要 `CAP_SYS_NICE`，或由 `RLIMIT_RTPRIO` 放开限制；权限不足会返回 `EPERM`。

需要特别小心的是 **RT throttling 在 6.18 的行为已经和旧教材不同**。`/proc/sys/kernel/sched_rt_period_us` 与 `sched_rt_runtime_us` 的默认值仍是 1000000（1 秒）与 950000（0.95 秒），即给 RT 任务留出约 5% 给非 RT 任务{{src:kernel-sched-rt}}{{src:w4-sched-rt-src}}。但 6.18 的 `kernel/sched/rt.c` 中，对 FIFO/RR 的运行时超限检查位于 `CONFIG_RT_GROUP_SCHED` 的条件编译之内；6.12 的提交 `5f6bd380c7bd`（“sched/rt: Remove default bandwidth control”）已经移除了未开启该配置时的默认 RT 带宽控制，把 RT 带宽保护改由 deadline 类的 fair server 承担，参数位于 `/sys/kernel/debug/sched/fair_server/cpuX/{runtime,period}`{{src:w4-rt-throttle-commit}}{{src:w4-sched-rt-src}}。换言之：

- 内核开了 `CONFIG_RT_GROUP_SCHED`：`sched_rt_runtime_us`/`sched_rt_period_us` 仍约束 RT 组的总带宽，超限会触发 “sched: RT throttling activated”；设为 `-1` 表示不限制，风险很高；
- 内核没开 `CONFIG_RT_GROUP_SCHED`：旧的“到 0.95 秒就把 RT 任务掐掉”的默认机制不存在，`sched_rt_runtime_us` 主要影响 DL 的准入计算；真正限制 RT 带宽的是 fair server 的 debugfs 参数。

所以，不要默认“写一个 `sched_rt_runtime_us` 就能防住死循环的 FIFO 线程”。上线前先确认目标内核的配置（`zcat /proc/config.gz | grep RT_GROUP_SCHED` 或查 BSP 的 `.config`）、`/proc/sys/kernel/sched_rt_runtime_us` 的当前值以及 `/sys/kernel/debug/sched/fair_server/` 是否存在；更根本的做法是**让 RT 线程按设计阻塞**：等事件、处理固定工作量、交还 CPU，而不是忙等。RT 任务还应避免长时间持锁、避免在临界区里睡眠或做内存分配，并考虑用 watchdog 监控其周期。

:::warning[把 SCHED_FIFO 当“加速开关”]
给一个 CPU 密集线程设 `SCHED_FIFO 99`，它不会“跑得更快”，只会**永远占住 CPU**，把包括日志、看门狗、内核工作线程在内的所有 fair 任务饿死。在未配置 RT 带宽控制的内核上，这个状态可能持续到系统被看门狗复位。实时优先级的正确用途是“让有严格截止期、且会阻塞等待事件的任务优先运行”，不是提升吞吐。
:::

下面是一个用户态线程的典型设置：设 FIFO 优先级、绑定 CPU，并用 `mlockall()` 尽量避免运行时的缺页延迟（需要相应权限，失败不应忽略）。示例只展示设置顺序，实际产品还需设置线程栈、信号、watchdog 与回退策略：

```c title="用户态：实时线程的策略、亲和性与锁页（示意）"
#define _GNU_SOURCE
#include <sched.h>
#include <sys/mman.h>
#include <stdio.h>
#include <unistd.h>

static int setup_rt_thread(int cpu, int prio)
{
	struct sched_param sp = { .sched_priority = prio };
	cpu_set_t set;

	CPU_ZERO(&set);
	CPU_SET(cpu, &set);
	if (sched_setaffinity(0, sizeof(set), &set)) {
		perror("sched_setaffinity");
		return -1;
	}
	if (sched_setscheduler(0, SCHED_FIFO, &sp)) {
		perror("sched_setscheduler");	/* 常见原因：无 CAP_SYS_NICE / RLIMIT_RTPRIO */
		return -1;
	}
	if (mlockall(MCL_CURRENT | MCL_FUTURE))
		perror("mlockall");		/* 非致命：但缺页会带来看不见的延迟 */
	return 0;
}
```

## 亲和性、迁移与隔离：把任务放到正确的核上

`taskset` 用来查看和设置 CPU 亲和性：`taskset -pc 0,1 <pid>` 把进程限制在 CPU 0 和 1 上（`-p` 表示按 PID 操作，`-c` 表示用 CPU 列表）；`taskset -c 2 ./app` 直接以亲和性启动新程序；`taskset -p <pid>` 查看当前掩码{{src:man7-taskset}}。底层接口是 `sched_setaffinity()`/`sched_getaffinity()`，内核用 `cpus_mask` 表示允许集合，`cpus_ptr` 指向当前生效的约束。

亲和性只是“允许集合”，不是“独占保留”。它不阻止其他任务（包括内核线程、中断、workqueue）跑在这些 CPU 上，也不阻止调度器在负载均衡时把别的任务迁过来。要让一个核真正“安静”，通常要组合：

- 启动参数 `isolcpus=`（把 CPU 从普通调度域隔离）、`nohz_full=`、`rcu_nocbs=` 等，并配合 `cpuset`（v2 的 `cpuset.cpus`）把普通任务排除出去；
- 中断亲和性：`/proc/irq/<n>/smp_affinity`（或 `smp_affinity_list`）把设备中断指到其他核；中断很忙时，即使任务绑了核，也会被中断和 softirq 打断；
- 只把真正需要确定性的线程放进隔离核，housekeeping、日志、文件系统、网络协议栈留在其他核。把核全部隔离会让系统没有 CPU 处理回收与后台工作，反而更糟。

`ps -o psr -p <pid>` 或 `ps -eLo ...,psr,...` 里的 `PSR` 是任务“上次运行的 CPU”，适合做粗筛；“为什么我的线程又跑到 CPU 3 了”要靠 `/proc/<pid>/status` 的 `Cpus_allowed_list`、`taskset -pc <pid>` 与 trace 一起判断。`chrt -p` 能确认策略与优先级是否真的设上；在 cgroup 或容器里，还要检查 `cpuset.cpus` 是否进一步限制了可用 CPU。

## cgroup v2：权重、配额与 CPU 压力

cgroup v2 用统一的层次结构管理资源。控制器要先在父 cgroup 的 `cgroup.controllers` 中出现，并在 `cgroup.subtree_control` 中启用，子 cgroup 才会有对应的接口文件；这与 v1 按控制器分别挂载的模型不同{{src:kernel-cgroup-v2}}{{src:man7-cgroups}}。与 CPU 相关的文件主要是：

| 文件 | 默认 / 格式 | 含义与常见误区 |
| --- | --- | --- |
| `cpu.weight` | `100`，范围 `1–10000` | 同层兄弟之间的相对权重；只有发生竞争时才体现差异，空闲时拿不到“保留份额” |
| `cpu.weight.nice` | `0`，范围 `-20..19` | 用 nice 值近似设置权重，粒度更粗 |
| `cpu.max` | `max 100000` | 每个周期最多用 `$MAX/$PERIOD` 微秒的 CPU；`max` 表示不限；只约束 fair 类任务 |
| `cpu.max.burst` | `0` | 允许在限额之外积累并突发使用的额度，默认关闭 |
| `cpu.stat` | 只读 | `usage_usec`、`nr_periods`、`nr_throttled`、`throttled_usec` 等，用来判断是否被限流 |
| `cpu.pressure` | 只读/可配 | PSI 的 CPU 压力指标，反映任务因等待 CPU 而停顿的时间 |

两张“边界”必须记清。第一，`cpu.weight` 是相对份额而不是绝对值：两个兄弟 cgroup 权重 100 与 200，竞争时大致是 1:2，若只有一个在忙，它可以跑满不受限。第二，`cpu.max` 是**周期性配额**：配额耗尽后该组要等到下一个周期才能再运行，因此它可能制造周期性的延迟尖峰；`cpu.stat` 里的 `nr_throttled` 与 `throttled_usec` 是判断是否过紧的直接证据。把 `cpu.max` 设得刚好等于平均需求，通常会把偶发峰值变成限流。

更重要的是：**cgroup v2 的 CPU 控制器只作用于 fair 类任务**（以及实现 `cgroup_set_weight` 的 BPF 调度器）。`SCHED_FIFO`/`SCHED_RR`/`SCHED_DEADLINE` 任务不受 `cpu.max`/`cpu.weight` 约束；若内核启用了 `CONFIG_RT_GROUP_SCHED`，启用 cpu 控制器还要求所有 RT 进程都在根 cgroup，否则会失败{{src:kernel-cgroup-v2}}。所以“给这个服务限了 20% CPU，为什么它还会把系统拖慢”的答案可能是：它里面有 RT 线程，或者它把负载转嫁给了别的 cgroup 里的任务。

```bash title="cgroup v2：给采集进程 20% 配额（示意，需 root 与 cgroup v2）"
# 先确认挂载点、可用控制器与已有层次
cat /proc/self/cgroup
cat /sys/fs/cgroup/cgroup.controllers
mkdir -p /sys/fs/cgroup/sensor
echo "+cpu" > /sys/fs/cgroup/cgroup.subtree_control   # 若尚未下放 cpu 控制器
echo "20000 100000" > /sys/fs/cgroup/sensor/cpu.max    # 20ms / 100ms
echo "200" > /sys/fs/cgroup/sensor/cpu.weight          # 相对权重
echo $$ > /sys/fs/cgroup/sensor/cgroup.procs
cat /sys/fs/cgroup/sensor/cpu.stat
```

这段命令直接把当前 shell 放进新 cgroup，适合在实验台上验证；systemd 主机上层次通常由 systemd 管理，生产环境更常用 slice/scope 或系统管理工具来落这些参数。运行一段时间后重点看 `cpu.stat` 里的 `nr_throttled`/`throttled_usec`：如果它们持续增长，同时业务对延迟敏感，就要调大配额或改用“限制并发 + 权重”的方式，而不是继续压 `cpu.max`。

## 优先级反转：为什么“1% CPU”也能致命

经典的优先级反转场景是：高优先级任务 A 需要低优先级任务 C 持有的锁；C 还没运行完，中等优先级任务 B 抢占 C；B 不依赖这把锁，却一直占着 CPU；于是 A 等 C 释放锁的时间被 B 无限拉长。这就是“无界优先级反转”{{src:kernel-rt-mutex}}。注意这里的问题不是 C 占了多少 CPU，而是**A 的等待时间被一个无关的 B 放大**。

优先级继承（Priority Inheritance，PI）的做法是：当 A 因等待 C 持有的锁而阻塞时，让 C 临时继承 A 的优先级；B 就无法抢占 C，C 能尽快释放锁，锁一释放 C 恢复原优先级{{src:kernel-rt-mutex}}。PI 可以沿锁链传播（A 等 C、C 等 D），形成 PI 链。它解决“无界”问题，但**不会把临界区变短**：C 持锁执行 50 ms，A 仍然要等 50 ms。

Linux 里的 PI 支持需要分清对象：

- **`rt_mutex`**：内核实现的带优先级继承的互斥锁，RT 类任务和 futex PI 都使用它；`kernel/locking/rtmutex.c` 与内核锁文档描述了 waiter 树、top waiter 和 PI 链{{src:kernel-rt-mutex}}。
- **普通 `mutex`**：在未开启 `CONFIG_PREEMPT_RT` 的主线内核里，`struct mutex` 是普通的睡眠锁，**不做优先级继承**；只有在 `CONFIG_PREEMPT_RT` 下，`mutex` 才被替换为基于 `rtmutex` 的实现{{src:w4-mutex-h}}。因此“我用的是 mutex，所以有 PI”在普通内核上不成立。
- **自旋锁与不可抢占区**：spinlock 的持有者不会被 PI；非 RT 内核里持 spinlock 或 `preempt_disable()` 的区域本身就不可抢占，低优先级任务只要进入这样的区域，高优先级任务同样要等它出来。短临界区是设计前提，把长操作放进 spinlock 是实时性的大忌。
- **用户态 PI**：通过 futex 的 `FUTEX_LOCK_PI`/`FUTEX_LOCK_PI2` 实现{{src:w4-man7-futex}}；pthread 互斥锁需要显式设置 `PTHREAD_PRIO_INHERIT` 协议才会走 PI futex。默认的普通 mutex 没有 PI。

```c title="用户态：启用优先级继承的 pthread 互斥锁"
#include <pthread.h>

pthread_mutex_t lock;
pthread_mutexattr_t attr;

pthread_mutexattr_init(&attr);
if (pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT) != 0) {
	/* 内核或 C 库不支持 PI futex 时要显式失败，而不是静默退化 */
}
pthread_mutex_init(&lock, &attr);
pthread_mutexattr_destroy(&attr);
```

回到开头的问题：那个“只占 1% CPU”的线程可能正处在以下任一位置，任何一种都会让 RT 任务错过截止期：

| 场景 | 为什么 1% 也能拖垮 RT | 应对 |
| --- | --- | --- |
| 它持有 RT 任务需要的非 PI 锁 | 中优先级任务抢占它，RT 被无关任务放大等待 | 让共享锁走 rtmutex / PREEMPT_RT；用户态用 PI mutex；减少跨优先级共享锁 |
| 它在内核里做慢操作（`fsync`、NAND 擦除、内存回收、缺页） | RT 等的是数据或 I/O，优先级无法让硬件更快 | 把慢操作移出关键路径；预分配/锁页；用独立工作线程与缓冲 |
| 它和 RT 共享一个 CPU，且有中断/软中断 | RT 无法抢占硬件中断与不可抢占区 | 中断亲和性、隔离核、线程化中断（PREEMPT_RT） |
| RT 自己被限流或被更高优先级任务抢占 | 不是反转，是设计/配置问题 | 检查 fair server / RT_GROUP_SCHED、cgroup（不约束 RT）与真实优先级 |
| 它只是“平均 1%”，但单次持锁/临界区很长 | 平均值掩盖了最坏情况 | 看 `ps`/`sched` 的切换、ftrace 的唤醒与阻塞点、`cyclictest` 的尾部延迟 |

优先级继承只是工具箱里的一件工具。真正的实时性来自：尽量短的临界区、跨优先级少共享、可预测的阻塞点、正确的抢占模型与隔离，以及对最坏情况的测量。

:::insight[“1% CPU”是平均值，调度看的是关键路径]
一个任务的 CPU 占用是时间平均；一个实时任务的截止期取决于从事件到完成的**最坏路径**。任何一次长临界区、一次内存回收、一次 I/O 等待、一次被中优先级任务插队，都会出现在尾部延迟里。评估实时性时，应问“它最坏会阻塞别人多久”，而不是“它平时占多少 CPU”。
:::

## 观测与排障：看状态，而不是猜

调度问题最怕“看起来一切正常”：平均 CPU 很低，但尾部延迟很高。下面这些命令在开发板（有 procps/util-linux 的 rootfs）上最常用；BusyBox 环境请先 `ps --help`、`chrt --help` 确认可用选项：

```bash title="调度观测与设置的最小命令集"
# 线程级：PID/TID、上次运行的 CPU、RT 优先级、nice、状态、CPU 占用
ps -eLo pid,tid,psr,rtprio,ni,stat,pcpu,comm | grep -E 'PID|control|logger'
# 简版 taskset/chrt：需 util-linux；权限不足会报错
taskset -pc 0-3 $$
chrt -p $$
chrt -f -p 80 <pid>
# 公平类任务的调度统计与自愿/非自愿切换
grep -E 'nr_switches|se\.vruntime|se\.slice' /proc/<pid>/sched
grep -E 'voluntary|nonvoluntary' /proc/<pid>/status
# 实时限流与调试入口（需挂载 debugfs 且内核提供）
cat /proc/sys/kernel/sched_rt_runtime_us /proc/sys/kernel/sched_rt_period_us
ls /sys/kernel/debug/sched/ 2>/dev/null
```

`/proc/<pid>/sched` 输出 `nr_switches`、`nr_voluntary_switches`、`nr_involuntary_switches`、`se.exec_start`、`se.vruntime`、`se.sum_exec_runtime`，公平类任务还会显示 `se.slice` 等字段；`/sys/kernel/debug/sched/debug` 则是全局的调度状态快照，`base_slice_ns`、`fair_server/cpuX/runtime|period` 等调参入口也在同一目录树中{{src:w4-sched-debug-src}}。这些是诊断工具，不是生产 ABI：不同内核版本、不同配置下字段会变，脚本里用 `grep` 取所需字段时要注意兼容性。

排障建议按“证据层次”依次收紧：

| 现象 | 先查什么 | 再看什么 |
| --- | --- | --- |
| RT 任务偶尔超时 | 它是否被限流（`sched_rt_runtime_us`、`fair_server`）？是否被更高优先级 RT 抢占？ | `/proc/<pid>/sched` 的 `nr_involuntary_switches`、`se.exec_start`；ftrace 的 `sched_switch`/`sched_wakeup` 时间线 |
| 任务在等锁 | 它持有的锁是否有 PI？临界区多长？ | `/proc/<pid>/wchan`、`/proc/<pid>/stack`（需权限与栈回溯支持）；锁的调用点用 `perf`/ftrace 采样 |
| CPU 用量不高但延迟抖动 | 是否被 cgroup `cpu.max` 限流？是否被中断/软中断打断？ | `cpu.stat` 的 `nr_throttled`/`throttled_usec`；`/proc/interrupts` 增量；`vmstat 1` 的 `r`/`b` 列 |
| 线程“乱跑” | 亲和性是否被 cgroup cpuset 进一步收窄？ | `taskset -pc <pid>`、`/proc/<pid>/status` 的 `Cpus_allowed_list`；`PSR` 只看上次 CPU |
| 系统整体卡顿但 CPU 不满 | 是否大量任务处于 D 状态（I/O 等）？是否内存回收/存储慢？ | `vmstat 1` 的 `b`、`wa`；`ps -eo stat,wchan,comm` 看 D 状态任务；`/proc/pressure/*` |

最后要强调：**不要用 nice 或 cgroup 权重去“模拟”实时优先级，也不要用实时优先级去“提升”吞吐**。nice/cgroup 是 fair 类内部的份额与配额工具；RT/DL 是带截止期语义的调度类；`PREEMPT_RT` 改变的是内核可抢占性与锁语义，不是调度策略。三者解决不同问题，混用时要逐项确认。

:::takeaway[本章速记]
- 调度单位是线程（`task_struct`）；`pid` 是 TID、`tgid` 是进程号；`thread_info` 在 arm64 上嵌入 `task_struct`。
- 切换来自主动睡眠或被抢占（`TIF_NEED_RESCHED`）；`__schedule()` 按 stop → dl → rt → fair → ext → idle 选任务，`context_switch()` 切换地址空间与寄存器。
- EEVDF 自 6.6 成为 fair 类默认：`vruntime` 管公平，`lag`/eligible 管应得份额，virtual deadline 管短请求的及时性；nice 每级约 1.25 倍权重。
- RT（FIFO/RR，1–99）永远压过 fair；6.18 中经典 RT throttling 只在 `CONFIG_RT_GROUP_SCHED` 下存在，否则带宽保护由 fair server 承担——不要假设写 `sched_rt_runtime_us` 就能防住死循环。
- `cpu.weight`/`cpu.max` 只作用于 fair 类；cgroup v2 不管 RT/DL 的带宽，`cpu.max` 过紧会制造周期性延迟。
- 优先级反转靠 PI 缓解而非消除；主线普通 mutex 无 PI（PREEMPT_RT 例外），用户态要显式用 `PTHREAD_PRIO_INHERIT`；最坏阻塞时间才是实时性的核心指标。

下一章进入进程的地址空间：一条 `malloc(1GB)` 为什么几乎立刻返回，物理内存又是在什么时候才真正出现的？
:::
