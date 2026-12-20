一个能读出数据的驱动，和一个能进量产的驱动，差距常常不在寄存器配置，而在“什么时候允许访问硬件”。裸机里，延时是 `HAL_Delay()` 或空循环，低功耗是 `__WFI()`，时钟是打开 RCC 寄存器的一个位；到了 Linux，时间被拆成 clocksource、clockevent、tick、jiffies、ktime 和 hrtimer，电源被拆成 CCF 时钟、regulator、runtime PM 与系统 suspend 四层。它们共同回答一个问题：**硬件现在能不能用？下一次什么时候用？用完之后什么时候可以关？**

本章先建立时间坐标，再给出延时 API 的选型表、hrtimer 示例、时钟与电源的上电顺序，最后落到一个带 runtime PM 的 probe/remove 骨架。读过[第 8 章 中断](#/chapter/08-interrupts) 与[第 9 章 并发](#/chapter/09-concurrency) 的读者会看到：定时器回调、IRQ 线程和 workqueue 都是异步的硬件访问来源，而 runtime PM 的引用计数就是给它们兜底的“这段时间别关电”的契约。{{src:kernel-timekeeping}}{{src:kernel-runtime-pm}}

## 先建立时间坐标：clocksource、clockevent、tick 与 ktime

:::diagram[时间子系统：谁提供时间，谁负责叫醒]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>clocksource</strong><span>稳定、单调的硬件计数器；回答“现在几点”</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>timekeeping</strong><span>维护单调时间、墙上时间、boottime 与 jiffies</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>clockevent + tick</strong><span>编程下一次到期中断；无事件时可进入 tickless</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>timer wheel / hrtimer</strong><span>到期回调：超时处理、定时任务、驱动轮询</span></div>
</div>
:::

`clocksource` 是内核的时间基准：它提供一个单调递增的硬件计数器，timekeeping 读取它来构成系统时间；`clockevent` 是“闹钟”，负责在时间线的某个点触发中断；`sched_clock()` 面向调度与时间戳；`tick` 则把时钟事件转换成调度器的节拍，无事件时内核可以进入 tickless 空闲。`clocksource` 不产生中断，`clockevent` 不负责墙上时间，两者职责不同。`/sys/devices/system/clocksource/clocksource0/current_clocksource` 与 `available_clocksource` 可以看当前选中的时间源。{{src:kernel-timekeeping}}

内核里常用的时间表示有两套。`jiffies` 是自启动以来的 tick 数，粒度是 `1/HZ` 秒，适合传统超时与 `schedule_timeout()`；它会在 32 位或 64 位边界回绕，所以比较时必须用 `time_after()`/`time_before()` 一类宏，不能直接写 `a < b`。`ktime_t` 是纳秒单位的 64 位时间，主要用于 hrtimer、时间戳和精确间隔。`ktime_get()` 返回单调时间（不受 settimeofday 影响，但系统 suspend 期间不计入），`ktime_get_real()` 返回墙上时间（会被 NTP 调整或用户改时间），`ktime_get_boottime()` 则把 suspend 时间也算进去；`ktime_get_coarse_*` 系列开销更低、精度更粗，适合日志时间戳等不敏感场景。{{src:kernel-timekeeping}}

选时间源的经验是：**算超时、算间隔、比较先后，用单调时钟；记录日历时间才用 real；需要跨 suspend 的时间差用 boottime。** 不要用 `jiffies` 去算毫秒级以下的间隔，也不要用 real time 做超时判断；否则一次校时或 NTP 跳变就可能让超时永远不到或立刻到期。`jiffies` 与 `HZ` 的关系、`msecs_to_jiffies()` 等换算在驱动里仍会见到，但新的精确计时需求更倾向于 `ktime_t` 与 hrtimer。{{src:kernel-timekeeping}}

## 延时 API 选型：先问能不能睡

延时函数分成两条路线：`*delay()` 忙等，`*sleep()` 让出 CPU。选哪一个首先取决于上下文能否睡眠，其次才是精度和时长。内核文档给出的总原则是：原子上下文只能用忙等；可睡眠上下文优先 `*sleep()`；精度不够再选 `usleep_range()`；不确定时 `fsleep()` 会自动选；等待某个条件而非单纯耗时间，应该用 `wait_event_*` 或 `readl_poll_timeout()`。{{src:kernel-delay-sleep}}

| API | 上下文 | 行为与精度 | 典型场景与提醒 |
| --- | --- | --- | --- |
| `udelay()` / `ndelay()` | 任意上下文（忙等） | 微秒/纳秒级忙等；结果依赖校准与 CPU 频率，可能提前返回 | 只用于极短延迟（约 10 微秒以内）；不要在硬中断里忙等很久 |
| `mdelay(n)` | 任意上下文（忙等） | 毫秒级忙等；长延迟会拆成 `udelay(1000)` 循环 | 仅限原子上下文且确实必须的短延迟；自旋等待会拖垮系统延迟 |
| `usleep_range(min, max)` | 仅可睡眠上下文 | 基于 hrtimer 的睡眠；给一个区间便于内核合并唤醒、降低功耗 | 约 10 微秒以上且需要一定精度时；不要在硬中断里调用 |
| `msleep(ms)` | 仅可睡眠上下文 | 基于 timer wheel，粒度受 `HZ` 影响；默认不可中断 | 较长、精度要求不高的等待；需要被信号打断时用可中断等待接口 |
| `fsleep(usec)` | 依时长自动选择 | 约 ≤10 微秒用 `udelay()`，中等时长用 `usleep_range()`，更长用 `msleep()` | 拿不准选哪个时的默认答案；但它只是延时，不等待条件 |
| `wait_event_*_timeout()` / `schedule_timeout()` | 仅可睡眠上下文 | 等待事件并设置超时，事件到来可提前唤醒 | 等待硬件完成、队列有数据等；比“先 msleep 再轮询”正确 |
| `readl_poll_timeout()` / `_atomic` 版 | 前者可睡眠，后者原子上下文 | 轮询寄存器直到条件成立或超时 | 状态寄存器轮询优先用它们；睡眠版不能在硬中断里使用 |
| `hrtimer` / `delayed_work` | 回调分别在硬/软中断或 kworker | 异步定时；hrtimer 高精度，delayed_work 可睡眠 | 精确周期事件用 hrtimer；延迟做慢活用 delayed_work（取消用 `cancel_delayed_work_sync()`） |

两个最常见的错误都和安全边界有关。其一是在硬中断、softirq 或持有自旋锁的路径里调用 `msleep()`、`usleep_range()`、`fsleep()` 或任何可能睡眠的函数：调度器不能在原子上下文切换，轻则触发 `BUG: sleeping function called from invalid context`，重则系统卡死。其二是为了“等某个状态”而写 `udelay(1000)` 或 `mdelay(100)` 的大循环：即使上下文允许睡眠，这也白白占着 CPU，应该改用 `readl_poll_timeout()` 或 `wait_event_timeout()`。反过来，在硬中断里确实必须等待极短的硬件建立时间时，`udelay()` 是合理的；不要因为“忙等不好”就把原子上下文的正确性让掉。

`usleep_range()` 的区间不是随便写的：区间应覆盖你能接受的最小/最大延迟，过窄会让内核无法合并唤醒；`msleep()` 的粒度通常是 `HZ` 的整数倍，短于一个 tick 的请求可能“睡过头”。`fsleep()` 的组合策略正是为了省去这些判断，但它不会把“等待条件”变成事件驱动，等待硬件完成仍应使用 `wait_event_*` 或 `readl_poll_timeout()`。{{src:kernel-delay-sleep}}

:::warning[硬中断里没有“睡一会儿再查”]
`msleep()`、`usleep_range()`、`fsleep()` 都依赖调度器唤醒，硬中断、softirq、tasklet 或持自旋锁的上下文不能睡眠。若中断里必须等一个很短的时间，只能用 `udelay()`/`ndelay()` 等忙等；若等待可能超过几十微秒，正确做法是把工作交给线程化中断或 workqueue，在进程上下文里等。`hrtimer` 回调默认也在硬中断上下文，同样不能调用睡眠函数。
:::

## hrtimer：高分辨率定时与回调上下文

传统的 timer wheel 面向“大概率会被提前取消的超时”，用哈希桶和 jiffies 粒度，开销低、精度粗；hrtimer 则用红黑树按到期时间排序，支持纳秒级时间，适合多媒体、采样、协议定时等需要精确到期的场景。两者不是替代关系：超时处理仍常用 timer wheel/delayed_work，精确定时用 hrtimer。{{src:kernel-hrtimers}}

v6.18 中 hrtimer 的初始化用 `hrtimer_setup()`，而不是旧教程里的 `hrtimer_init()`（当前 `include/linux/hrtimer.h` 已不提供后者）。典型流程是：在 probe 中 `hrtimer_setup(&timer, fn, CLOCK_MONOTONIC, HRTIMER_MODE_REL)`；开始时 `hrtimer_start(&timer, ms_to_ktime(period), HRTIMER_MODE_REL)`；回调里返回 `HRTIMER_RESTART` 并用 `hrtimer_forward_now()` 重排下一次，或返回 `HRTIMER_NORESTART` 结束；停止时 `hrtimer_cancel()` 会等待正在运行的回调结束。{{src:w3-hrtimer-h}}

```c title="hrtimer 周期采样：回调只做最小工作，慢活交给 workqueue"
#include <linux/hrtimer.h>
#include <linux/pm_runtime.h>
#include <linux/workqueue.h>

struct es_poll {
	struct device *dev;
	struct hrtimer timer;
	struct work_struct sample_work;
	unsigned int period_ms;
	bool enabled;
};

static enum hrtimer_restart es_poll_fn(struct hrtimer *timer)
{
	struct es_poll *p = container_of(timer, struct es_poll, timer);

	if (!READ_ONCE(p->enabled))
		return HRTIMER_NORESTART;

	/* hrtimer 回调默认在硬中断上下文：不能睡眠；慢活排给 workqueue */
	schedule_work(&p->sample_work);
	hrtimer_forward_now(timer, ms_to_ktime(p->period_ms));
	return HRTIMER_RESTART;
}

static int es_poll_start(struct es_poll *p)
{
	int ret;

	/* 轮询期间设备必须保持 active：引用覆盖“定时器可能再访问硬件”的整段时间 */
	ret = pm_runtime_resume_and_get(p->dev);
	if (ret)
		return ret;

	WRITE_ONCE(p->enabled, true);
	hrtimer_start(&p->timer, ms_to_ktime(p->period_ms), HRTIMER_MODE_REL);
	return 0;
}

static void es_poll_stop(struct es_poll *p)
{
	WRITE_ONCE(p->enabled, false);
	hrtimer_cancel(&p->timer);		/* 等当前回调结束，之后不会再排队新工作 */
	cancel_work_sync(&p->sample_work);	/* 再等已排队的工作结束 */
	pm_runtime_put_autosuspend(p->dev);	/* 与 start 里的 get 配对 */
}

/* probe：hrtimer_setup(&p->timer, es_poll_fn, CLOCK_MONOTONIC, HRTIMER_MODE_REL);
 *        INIT_WORK(&p->sample_work, es_sample_work);
 * remove：先 es_poll_stop()，再释放 p 访问的任何资源；start/stop 必须配对。
 */
```

这里有几个上下文与生命周期要点。`hrtimer` 默认回调运行在硬中断上下文，只有使用 `HRTIMER_MODE_SOFT` 等软中断模式才落到软中断，两者都不能睡眠；所以回调里只排 work，不直接做 I2C 传输或 `mutex_lock()`。`hrtimer_cancel()` 会等正在执行的回调返回，但它不等你回调里排出的 work——顺序必须是先取消定时器、再 `cancel_work_sync()`，否则可能刚取消完定时器，之前的工作又访问了已经关电的设备。`hrtimer_start()` 一定在 `hrtimer_setup()` 之后；`enabled` 标志用 `WRITE_ONCE()`/`READ_ONCE()` 与唤醒路径配对，避免“已经停掉却还重启一次”的竞态。

## 时钟与电源：CCF、regulator 与上电顺序

设备树的 `clocks`/`clock-names` 与 `vdd-supply` 是 Consumer 视角的两类电源资源。下面的片段仍是教学示例：`acme,event-ctrl` 是虚构 compatible，时钟与 regulator 的 phandle、编号必须按实际板卡填写。

```dts title="设备树片段：时钟、电源与中断（教学示例）"
event_ctrl: event-ctrl@10012000 {
	compatible = "acme,event-ctrl";
	reg = <0x0 0x10012000 0x0 0x100>;
	interrupt-parent = <&gpio0>;
	interrupts = <12 IRQ_TYPE_EDGE_FALLING>;
	clocks = <&clkctrl 12>;
	clock-names = "core";
	vdd-supply = <&vdd_3v3>;
};
```

CCF（Common Clock Framework）把时钟分成 provider 与 consumer：provider 注册时钟树与 `clk_ops`，consumer 用 `devm_clk_get(dev, "core")` 按 `clock-names` 取时钟句柄，用 `devm_clk_get_enabled()` 取“获取并使能”的托管版本，或者用 `devm_clk_get_optional()` 表达可选时钟。`clk_prepare()` 可能睡眠，`clk_enable()` 可以在原子上下文调用；因此一般顺序是 `clk_prepare_enable()`，关闭时用 `clk_disable_unprepare()`。`clk_enable()`/`clk_disable()` 必须配对，`clk_get_rate()`/`clk_set_rate()`/`clk_round_rate()` 用于查询与设置频率；如果时钟还没准备好，`devm_clk_get()` 可能返回 `-EPROBE_DEFER`，交给 `dev_err_probe()` 即可。{{src:kernel-clk}}{{src:w3-clk-h}}

Regulator 的使能同样是引用计数的：`regulator_enable()` 与 `regulator_disable()` 必须配对；由于多个消费者可能共享同一路电源，或机器约束不允许关闭，调用 `regulator_disable()` 不保证硬件真的断电，消费者必须假设“它可能一直开着”。`devm_regulator_get(dev, "vdd")` 按 `vdd-supply` 取句柄；`devm_regulator_get_optional()` 用于可为空的电源；`devm_regulator_get_enable()` 适合“整个设备生命周期都保持使能”的简单场景，而需要 runtime PM 按需开关的电源应在 probe 中手动 `regulator_enable()`，在 suspend/remove 中 `regulator_disable()`。需要动态电压时，`regulator_set_voltage()` 接收一个范围，`regulator_get_voltage()` 返回当前值；电压/电流约束通常来自 regulator 的板级约束与设备树，而不是驱动单方面决定。{{src:kernel-regulator}}{{src:w3-reg-consumer-h}}

上电顺序通常遵循“先电源、后时钟、再复位/寄存器”的原则，掉电时严格反过来。若设备有独立复位线，一般也在时钟稳定后释放（deassert）、在关时钟前断言（assert）；具体以数据手册的 power-up/power-down sequence 为准。典型顺序是：

1. 使能 regulator，等待电压稳定（按手册要求，必要时用 `usleep_range()`）。
2. `clk_prepare_enable()`；若设备要求多个时钟，按手册顺序全部打开。
3. 释放 reset（若使用 reset controller），然后写设备寄存器、清中断状态。
4. 注册中断、启动数据路径（如 DMA）。
5. 关闭时：停止数据路径与中断 → 写入低功耗/复位配置 → 断言 reset → `clk_disable_unprepare()` → `regulator_disable()`。

把 `devm_clk_get_enabled()` 与 `devm_regulator_get_enable()` 用于永久保持的资源很方便，但它们不适合“runtime suspend 时要关电”的驱动：devres 的自动关闭会和你 suspend 回调里的手动关闭冲突，造成引用计数不平衡。需要按需电源管理的设备应使用 `devm_clk_get()`/`devm_regulator_get()` 取得引用，再由驱动统一负责 prepare/enable 与 disable/unprepare 的配对。

## runtime PM：引用计数、autosuspend 与失败路径

系统唤醒时，所有设备都上电；但很多外设只在被打开时工作几毫秒。runtime PM 允许设备在系统仍处于工作状态时单独进入低功耗：每个设备有一个 usage counter、一个 active 子设备计数和一个 `active`/`suspended` 状态；当引用计数归零且没有活跃子设备时，PM 核心可以调用 `runtime_idle`、`runtime_suspend` 把设备挂起。默认情况下这些回调在进程上下文、可睡眠，只有显式调用 `pm_runtime_irq_safe()` 才会改成原子上下文，而那时驱动自己的回调也必须不睡眠。{{src:kernel-runtime-pm}}

初始化顺序是常见踩坑点：设备注册时 runtime PM 默认是**禁用**的，状态默认是 `suspended`，而且默认状态未必反映真实硬件。如果 probe 结束时硬件已经上电（我们的骨架就是这样），应先 `pm_runtime_set_active(dev)`，再 `pm_runtime_enable(dev)`，顺序不能反；否则 PM 核心可能在启用瞬间就尝试挂起一台实际开着的设备。驱动核心在 probe 返回后会安排一次异步 idle 检查，使用 autosuspend 的驱动最好在返回前 `pm_runtime_mark_last_busy(dev)`，让自动挂起的计时从 probe 末尾开始。{{src:kernel-runtime-pm}}

I/O 路径的标准写法是“用时拿引用、用完放引用”：

```c title="I/O 路径的 runtime PM 模板：失败不遗留引用"
static int es_read_status(struct es_dev *priv, u32 *status)
{
	int ret;

	/* 先恢复并拿引用；失败时 usage counter 不会被增加，不需要 put */
	ret = pm_runtime_resume_and_get(priv->dev);
	if (ret)
		return ret;

	/* 若这一步失败，仍然必须把刚才拿到的引用还回去 */
	ret = es_wait_ready(priv);
	if (ret) {
		pm_runtime_put_autosuspend(priv->dev);
		return ret;
	}

	*status = readl(priv->base + ES_REG_STATUS);
	pm_runtime_put_autosuspend(priv->dev);	/* 会自动标记 last_busy 并按需安排 autosuspend */
	return 0;
}
```

`pm_runtime_resume_and_get()` 只有在恢复成功时才增加引用计数，失败时调用者不需要清理，因此推荐用它。`pm_runtime_get_sync()` 的历史语义是：即使返回错误，usage counter 也已经增加（若你不检查返回值，后果更糟），此时必须额外 `pm_runtime_put_noidle()`；这就是为什么新代码更倾向于 `pm_runtime_resume_and_get()`。任何在 get 之后发生的失败路径——等待超时、信号打断、拷贝失败、配置错误——都要记得 put，统一跳到一个 `err_put` 标签通常比分散写更可靠。{{src:w3-pm-runtime-h}}

Autosuspend 的配置是：`pm_runtime_set_autosuspend_delay(dev, ms)` 设置延迟，`pm_runtime_use_autosuspend(dev)` 允许使用，然后用 `pm_runtime_put_autosuspend(dev)` 或 `pm_runtime_put_sync_autosuspend(dev)` 放下引用。`pm_runtime_put_autosuspend()` 内部会更新 last_busy 时间；如果延迟设为 0，或者调用的是 `pm_runtime_put_sync()`，设备可能在放下引用后立刻进入挂起。`pm_runtime_put_noidle()` 只减计数、不触发 idle，适合清理失败路径上的引用；`pm_runtime_get_noresume()` 则常在 probe/register 阶段临时保住引用，再用 `pm_runtime_put_noidle()` 释放。`devm_pm_runtime_enable()` 可以把 `pm_runtime_enable()` 以及 autosuspend 配置的清理交给 devres，但既然用了它，就不要再在 remove 里手动调用一次 `pm_runtime_disable()`，否则会出现 “Unbalanced pm_runtime_enable” 的告警。{{src:w3-pm-runtime-h}}{{src:kernel-runtime-pm}}

最后是引用计数的真正目的：**覆盖所有异步访问硬件的执行体**。hrtimer 回调、workqueue 工作、IRQ 线程如果会在稍后访问寄存器，就必须有引用覆盖它们；前一节的 `es_poll_start()`/`es_poll_stop()` 就是在整个轮询生命周期上持有引用。否则会出现这样的竞态：调用者 put 之后 autosuspend 触发并把时钟关掉，而已经排队的 hrtimer/工作项随后运行，访问了未上电的寄存器。异步回调内部临时 get/put 也可以，但要注意“排队前 get、回调里 put”或“回调里 get、结束 put”都可能漏掉队列等待期；最简单且可审查的做法是让一个明确的生命周期（例如 capture 会话、打开的文件）持有引用，直到所有异步来源都停止。

:::warning[pm_runtime_get_sync() 失败也会留下引用]
`pm_runtime_get_sync()` 在恢复失败时 usage counter 仍然是增加的，直接返回错误就会永远多一个引用，设备从此不会再 autosuspend；若后面再有人 put，又可能过早断电。优先使用 `pm_runtime_resume_and_get()`；若必须用 `get_sync()`，失败分支要 `pm_runtime_put_noidle()`。同样，`pm_runtime_enable()`/`pm_runtime_disable()` 必须成对，使用 `devm_pm_runtime_enable()` 时不要在 remove 重复 disable。
:::

## 系统 suspend/resume：阶段、顺序与失败回滚

系统 suspend（如 `echo mem > /sys/power/state` 触发的 suspend-to-RAM）与 runtime PM 不是同一回事：前者把整个系统（CPU、外设、部分时钟域）送入低功耗，后者只在系统清醒时管理单个设备。系统 suspend 会依次经过 `prepare` → `suspend` → `suspend_late` → `suspend_noirq` 四个阶段；resume 反向经过 `resume_noirq` → `resume_early` → `resume` → `complete`。设备树的遍历在 suspend 时自底向上（先子设备、后父设备），resume 时自顶向下；越靠后的阶段约束越强——进入 `suspend_noirq` 前普通设备中断已被关闭（唤醒中断除外），依赖中断完成的操作只能放在更早的阶段，而 `resume_noirq` 开始前设备中断会重新启用。任何一个 suspend 回调返回错误，PM 核心都会中止休眠、把已经挂起的设备逐一恢复，所以错误处理必须真的能把设备还原到可用状态。{{src:kernel-pm-devices}}

驱动的系统睡眠回调通过 `struct dev_pm_ops` 暴露：`SYSTEM_SLEEP_PM_OPS(suspend_fn, resume_fn)` 会同时填充 `suspend`/`resume` 以及 hibernation 对应的 `freeze`/`thaw`/`poweroff`/`restore`；`RUNTIME_PM_OPS(suspend_fn, resume_fn, idle_fn)` 填充 runtime 回调。很多驱动的系统 suspend/resume 与 runtime suspend/resume 完全一致，此时 `DEFINE_RUNTIME_DEV_PM_OPS(name, runtime_suspend, runtime_resume, idle)` 最方便：它把系统睡眠的回调指向 `pm_runtime_force_suspend()`/`pm_runtime_force_resume()`，这两个函数会先禁用 runtime PM、检查设备当前是否已经 runtime-suspended，再决定是否调用 runtime 回调并同步状态；resume 时把引用计数与父子关系还原。{{src:w3-pm-h}}{{src:w3-pm-runtime-h}}

常见的系统 suspend 失败点有：设备已经处于 runtime-suspended，但 `.suspend` 回调又执行了一次关时钟/关电源，产生不平衡；或者相反，设备被 runtime-suspended 后系统 suspend 假设它仍然上电，在 `.resume` 里只做了部分恢复。使用 `DEFINE_RUNTIME_DEV_PM_OPS`/`pm_runtime_force_*` 可以让“runtime 状态”和“系统睡眠状态”对齐，前提是 runtime 回调已经完整地做完了上下电与状态保存。若设备需要系统睡眠与 runtime 睡眠做不同的事（例如系统睡眠时要配置 wakeup 源），应自己实现 `SYSTEM_SLEEP_PM_OPS`，并在里面显式处理 runtime PM 状态，避免两套回调各自为政。{{src:kernel-pm-devices}}

唤醒源也要单独配置。普通中断在系统 suspend 期间通常会被禁用；如果这个设备需要按键、RTC 或外部中断唤醒系统，要用 `device_init_wakeup(dev, true)` 声明设备可唤醒，并用 `enable_irq_wake()`/`disable_irq_wake()` 管理唤醒中断，且调用要配对。`IRQF_NO_SUSPEND` 只是让某个中断在 suspend 期间不被禁用，并不自动等于“能唤醒系统”；反过来，`enable_irq_wake()` 也不意味着设备在 suspend 期间可以正常完成数据传输。把“唤醒事件”与“数据路径”分开设计，通常比在 suspend 回调里强行保持设备上电更清晰。{{src:kernel-pm-devices}}

## 骨架：probe、runtime PM 与 remove 的完整生命线

假设设备只有一个 MMIO 区、一个 IRQ、一路 `vdd` 电源和一个 `core` 时钟；寄存器与错误的实际返回码需要按数据手册替换。下面的骨架刻意把“上电”和“下电”收进两个函数，使 probe、runtime 回调与 remove 共享同一套顺序与回滚逻辑。

```c title="上电/下电与 runtime 回调：顺序必须对称"
struct es_dev {
	struct device *dev;
	void __iomem *base;
	struct clk *clk;
	struct regulator *vdd;
	int irq;
};

/* 上电：电源 → 时钟 → 寄存器；每一步失败都回滚已经完成的步骤 */
static int es_power_on(struct es_dev *priv)
{
	int ret;

	ret = regulator_enable(priv->vdd);
	if (ret)
		return ret;

	ret = clk_prepare_enable(priv->clk);
	if (ret) {
		regulator_disable(priv->vdd);
		return ret;
	}

	ret = es_hw_init(priv);		/* 假设：配置寄存器、清状态；时钟已稳定 */
	if (ret) {
		clk_disable_unprepare(priv->clk);
		regulator_disable(priv->vdd);
	}
	return ret;
}

/* 下电：与上电严格相反；先停硬件，再关时钟，最后关电源 */
static void es_power_off(struct es_dev *priv)
{
	es_hw_quiesce(priv);		/* 停 DMA/中断源，必要时保存寄存器 */
	clk_disable_unprepare(priv->clk);
	regulator_disable(priv->vdd);
}

static int es_runtime_suspend(struct device *dev)
{
	struct es_dev *priv = dev_get_drvdata(dev);

	es_power_off(priv);
	return 0;
}

static int es_runtime_resume(struct device *dev)
{
	struct es_dev *priv = dev_get_drvdata(dev);

	/* 失败时 es_power_on() 已经自己回滚；PM 核心保持设备为 suspended */
	return es_power_on(priv);
}

/* 系统 suspend/resume 复用 runtime 回调；.pm = pm_ptr(&es_pm_ops) 由 platform_driver 引用 */
static DEFINE_RUNTIME_DEV_PM_OPS(es_pm_ops, es_runtime_suspend,
				 es_runtime_resume, NULL);
```

```c title="probe 与 remove：PM 状态、失败回滚与资源释放顺序"
static int es_probe(struct platform_device *pdev)
{
	struct es_dev *priv;
	int ret;

	priv = devm_kzalloc(&pdev->dev, sizeof(*priv), GFP_KERNEL);
	if (!priv)
		return -ENOMEM;
	priv->dev = &pdev->dev;
	platform_set_drvdata(pdev, priv);

	priv->base = devm_platform_ioremap_resource(pdev, 0);
	if (IS_ERR(priv->base))
		return dev_err_probe(&pdev->dev, PTR_ERR(priv->base), "map regs\n");

	priv->clk = devm_clk_get(&pdev->dev, "core");
	if (IS_ERR(priv->clk))
		return dev_err_probe(&pdev->dev, PTR_ERR(priv->clk), "get clk\n");

	priv->vdd = devm_regulator_get(&pdev->dev, "vdd");
	if (IS_ERR(priv->vdd))
		return dev_err_probe(&pdev->dev, PTR_ERR(priv->vdd), "get vdd\n");

	/* 先按手册顺序上电，再做依赖时钟/电源的寄存器初始化 */
	ret = es_power_on(priv);
	if (ret)
		return dev_err_probe(&pdev->dev, ret, "power on failed\n");

	priv->irq = platform_get_irq(pdev, 0);
	if (priv->irq < 0) {
		ret = priv->irq;
		goto err_power;
	}

	/* 硬件此刻是 active 的：先设置状态，再开启 runtime PM，顺序不能反 */
	pm_runtime_set_active(&pdev->dev);
	pm_runtime_enable(&pdev->dev);
	pm_runtime_set_autosuspend_delay(&pdev->dev, ES_AUTOSUSPEND_MS);
	pm_runtime_use_autosuspend(&pdev->dev);

	ret = devm_request_threaded_irq(&pdev->dev, priv->irq, es_hardirq,
					es_thread, IRQF_ONESHOT,
					dev_name(&pdev->dev), priv);
	if (ret)
		goto err_pm;

	pm_runtime_mark_last_busy(&pdev->dev);
	return 0;

err_pm:
	pm_runtime_dont_use_autosuspend(&pdev->dev);	/* 回滚 autosuspend 配置 */
	pm_runtime_disable(&pdev->dev);		/* 禁止新的状态转换并等待在途操作 */
	es_power_off(priv);
	pm_runtime_set_suspended(&pdev->dev);	/* 让软件状态与真实硬件一致 */
	return ret;

err_power:
	es_power_off(priv);
	return ret;
}

static void es_remove(struct platform_device *pdev)
{
	struct es_dev *priv = platform_get_drvdata(pdev);

	/* 先撤中断，阻止新的 I/O 请求；devm_free_irq 会等 handler 与线程结束 */
	devm_free_irq(&pdev->dev, priv->irq, priv);

	/* 禁止新的 runtime 转换；若设备仍 active，由驱动按相反顺序关电 */
	pm_runtime_disable(&pdev->dev);
	if (!pm_runtime_status_suspended(&pdev->dev))
		es_power_off(priv);
	pm_runtime_set_suspended(&pdev->dev);
}

static const struct of_device_id es_of_match[] = {
	{ .compatible = "acme,event-ctrl" },
	{ }
};
MODULE_DEVICE_TABLE(of, es_of_match);

static struct platform_driver es_driver = {
	.probe = es_probe,
	.remove = es_remove,	/* v6.18：platform_driver.remove 返回 void，不是 int */
	.driver = {
		.name = "es-event",
		.of_match_table = es_of_match,
		.pm = pm_ptr(&es_pm_ops),
	},
};
module_platform_driver(es_driver);
```

这段骨架的回滚顺序是核心。`es_power_on()` 中任何一步失败，都只回滚已经成功的步骤：`regulator_enable` 失败没有东西可回滚；`clk_prepare_enable` 失败要关 regulator；`es_hw_init` 失败要关时钟再关 regulator。`es_power_off()` 则是严格逆序，且先 `es_hw_quiesce()`，避免设备还在 DMA 或拉中断时被断电。probe 的 `err_pm` 分支先 `pm_runtime_disable()` 再关电，最后把 PM 状态标成 suspended；`err_power` 分支只回滚已经完成的 `es_power_on()`。remove 中先 `devm_free_irq()`（会同步等待 IRQ 线程结束），再 `pm_runtime_disable()`，然后根据设备是否已 runtime-suspended 决定是否要关电；`devm_kzalloc`、时钟与 regulator 的**句柄引用**由 devres 在 remove 之后释放，因此不要手工 `kfree()`/`clk_put()`/`regulator_put()`；而 `clk_prepare_enable()`/`regulator_enable()` 的配对仍由驱动负责，已经放在上电/下电函数里。{{src:kernel-runtime-pm}}

如果设备还有 hrtimer、workqueue 或 DMA 传输，remove 的顺序要再加两步：先停掉会产生新访问的异步来源（`hrtimer_cancel()`、`cancel_work_sync()`、停止 DMA 并确认无在途传输），再走上面的“撤中断 → 禁止 runtime PM → 关电”。这些异步来源若可能跨过 put 之后继续访问硬件，必须像前一节那样持有 runtime PM 引用；否则 `es_power_off()` 关掉的时钟会让后面的回调访问失效寄存器。注意 `pm_runtime_disable()` 只禁止新的 runtime 状态转换，不会替你停掉已排队的定时器或工作。

## 排障与观测

时间与电源问题往往表现为“偶发超时、probe 成功但第一次访问失败、系统睡下去起不来、设备再也不 autosuspend”。先看内核暴露的状态，再改代码：

- **时钟**：`/sys/kernel/debug/clk/clk_summary`（若启用）能看到各时钟的 rate、enable_count、prepare_count。enable_count 不平衡通常意味着多 enable 或少 disable；`clk_get_rate()` 返回 0 或与期望不符，先查设备树 `assigned-clock-rates` 与 provider 是否就绪。probe 返回 `-EPROBE_DEFER` 不一定是错误，可能是时钟/regulator provider 尚未注册。
- **电源**：`/sys/kernel/debug/regulator/regulator_summary` 列出各 regulator 的消费者与使能状态。`vdd-supply` 名字写错、regulator 被其他消费者共享、约束不允许关闭，都会让“以为关了其实没关”或“以为开着其实被关了”出现；必要时读 `regulator_get_voltage()` 与硬件手册对照。
- **runtime PM**：`/sys/bus/platform/devices/<device>/power/runtime_status` 显示 `active`/`suspended`；`runtime_usage`（需 `CONFIG_PM_ADVANCED_DEBUG`）是当前引用计数；`autosuspend_delay_ms` 是延迟；把 `control` 写成 `on` 可临时禁止 runtime suspend（调试完写回 `auto`）。如果 `runtime_usage` 一直大于 0，查每个 `pm_runtime_resume_and_get()` 的失败分支与异步来源是否漏了 put。
- **系统 suspend**：`dmesg` 中会显示 suspend entry/exit、哪个驱动回调返回错误；开启 `CONFIG_PM_DEBUG` 后可用 `/sys/power/pm_test` 先测试到 `devices` 阶段（`echo devices > /sys/power/pm_test`，再 `echo mem > /sys/power/state`），这样只走设备 suspend/resume 而不真正进入低功耗。测试完记得把 `pm_test` 写回 `none`。不要在正在服务的生产设备上直接做 suspend 测试。

```bash title="时间与电源观测入口（路径随设备名与内核配置变化）"
# 时钟源（timekeeping 使用当前选中的 clocksource）
cat /sys/devices/system/clocksource/clocksource0/current_clocksource

# 设备 runtime PM 状态（把 10012000.event-ctrl 换成实际设备名）
cat /sys/bus/platform/devices/10012000.event-ctrl/power/runtime_status
cat /sys/bus/platform/devices/10012000.event-ctrl/power/runtime_usage  # 需 CONFIG_PM_ADVANCED_DEBUG
cat /sys/bus/platform/devices/10012000.event-ctrl/power/autosuspend_delay_ms

# 临时禁止该设备 runtime suspend，调试完写回 auto
echo on > /sys/bus/platform/devices/10012000.event-ctrl/power/control

# 时钟与 regulator 汇总（需要对应 debugfs 配置）
cat /sys/kernel/debug/clk/clk_summary
cat /sys/kernel/debug/regulator/regulator_summary

# 系统 suspend 的设备阶段测试（CONFIG_PM_DEBUG；测完写回 none）
echo devices > /sys/power/pm_test
echo mem > /sys/power/state
```

另外几类信号值得留意：`probe` 里 `devm_clk_get()`/`devm_regulator_get()` 返回 `-EPROBE_DEFER` 时，用 `dev_err_probe()` 保留原因，不要吞掉错误；`Unbalanced pm_runtime_enable!`、`clk_disable_unprepare` 的 unbalanced 警告、`regulator_disable` 的引用计数告警，都指向 enable/disable 或 get/put 不配对；hrtimer 取消后仍有 work 访问硬件，多半是 `cancel_work_sync()` 的顺序或引用覆盖没做好；系统 suspend 后设备不工作，先确认 `.resume` 是否真的把时钟、电源、寄存器状态都恢复了，以及设备是否曾经被 runtime-suspended 而被系统 suspend 跳过。{{src:kernel-runtime-pm}}

## 设计取舍与裸机迁移

时间与电源管理的共同点是“把资源生命周期显式化”。延时 API 的选择是在“占着 CPU 忙等”与“让出 CPU、承担调度延迟”之间取舍；hrtimer 是用红黑树与中断换取精度；runtime PM 是用引用计数与异步回调换取按需断电；系统 suspend 则用多阶段、可失败的流程换取整机低功耗与唤醒能力。没有一种机制能同时给出最低延迟、最低功耗和最简单的代码，关键是让每个异步来源都有明确的所有者，让每个资源的获取与释放都有对称的路径。

对驱动作者来说，最实用的三条规则是：**第一，先确定上下文，再决定能不能睡；第二，定时器、工作队列、IRQ 线程只要可能访问硬件，就必须有 runtime PM 引用覆盖；第三，上电与下电顺序严格对称，失败时只回滚已完成的步骤。** 把这三条落实到 probe/remove 与每个 I/O 入口，很多“偶发不稳定”会变成可审查、可复现的问题。{{src:kernel-runtime-pm}}

:::bridge[从裸机延时与低功耗到 Linux 的时间电源模型]
裸机里，你要么空转等寄存器，要么进 `WFI()`，时钟与电源由 RCC 寄存器直接开关；系统没有别的任务会和你抢 CPU，也没有别的设备与你共享电源轨。Linux 把这些动作拆给了不同层：时间交给 clocksource/clockevent 与 hrtimer/jiffies，时钟交给 CCF 的引用计数，电源交给 regulator，按需断电交给 runtime PM，整机睡眠交给系统 suspend 的阶段机制。你仍然要读数据手册的时序要求，但“什么时候可以睡、什么时候可以关电、谁来唤醒”要按这些层的契约来表达，而不是自己写一个延时循环。
:::

:::insight[为什么 runtime PM 用引用计数而不是一个“开着/关着”的标志]
因为硬件访问不是单一调用者的串行行为：用户态 ioctl、IRQ 线程、hrtimer 回调、workqueue 都可能在不同时间点访问同一设备。一个布尔标志无法回答“现在还有谁在用”；引用计数把“每个使用者”的声明累加起来，只有归零才允许挂起。代价是每个 get 都必须有 put，每个异步来源都必须有明确的所有者——这既是容易写错的地方，也是驱动能否稳定进入低功耗的关键。
:::

:::takeaway[本章速记]
- clocksource 提供时间，clockevent 负责下一次到期中断；tick 把二者接给调度器。算间隔与超时用 `ktime_get()`/单调时钟，墙上时间才用 `ktime_get_real()`；`jiffies` 比较用 `time_after()`。
- 延时先看上下文：硬中断只能忙等（极短）；可睡眠上下文用 `msleep()`/`usleep_range()`，不确定用 `fsleep()`；等待条件用 `wait_event_*_timeout()` 或 `readl_poll_timeout()`。
- v6.18 的 hrtimer 用 `hrtimer_setup()` 初始化；默认回调在硬中断上下文不能睡眠，慢活交给 workqueue；`hrtimer_cancel()` 之后还要 `cancel_work_sync()`。
- 时钟与电源：先 regulator 后时钟，上电顺序与下电严格相反；`clk_prepare_enable()` 与 `clk_disable_unprepare()` 配对，`regulator_enable()` 与 `regulator_disable()` 配对，失败逐级回滚。
- runtime PM 用引用计数覆盖所有异步访问；`pm_runtime_resume_and_get()` 失败不增计数，`pm_runtime_get_sync()` 失败仍计数；probe 中先 `pm_runtime_set_active()` 再 `pm_runtime_enable()`，用 autosuspend 时在返回前 `pm_runtime_mark_last_busy()`。
- 系统 suspend 阶段为 prepare → suspend → suspend_late → suspend_noirq，resume 反向；`DEFINE_RUNTIME_DEV_PM_OPS` 可复用 runtime 回调，`pm_runtime_force_suspend/resume` 负责对齐状态；失败要能恢复已挂起的设备。
- 下一章把视角从内核内部转到用户态边界：系统调用、ioctl、mmap、epoll 与 sysfs，看看驱动如何把这些能力安全地暴露给应用。
:::
