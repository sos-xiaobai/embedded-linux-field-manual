## 从一根 IRQ 线说起

在 STM32 的裸机工程里，外设中断通常意味着一条清晰的直线：启动文件里放好向量表，使能 NVIC 中某个 `IRQn`，然后在 `EXTI_IRQHandler` 里读状态、清标志、干活。IRQ 号在编译期固定，谁处理哪个中断一目了然。

Linux 把这条直线拆成了几段。设备树里写的是中断控制器本地编号（hwirq）和触发类型；内核为它动态分配一个全局 IRQ 号（virq）；GIC 只负责把 CPU 送进异常入口；generic IRQ 层再根据 `struct irq_desc` 找到挂在这根线上的一个或多个 `irqaction`。驱动最后看到的往往只是 `request_threaded_irq()` 或它的 `devm_*` 版本，以及两个必须回答的问题：我的 handler 在什么上下文运行？它能不能睡眠？{{src:kernel-genericirq}}

本章沿着一次真实中断的旅程回答三件事：AArch64 与 GIC 在硬件层做了什么；hwirq 如何变成驱动拿到的 virq；硬中断、线程化 handler、softirq/tasklet、workqueue 之间怎样分工。后半章给出一个现代 platform 外设中断骨架，以及“中断没来、反复触发、风暴、原子上下文睡眠”这几类问题的排查入口。设备树节点的写法可以回看[第 4 章 设备树](#/chapter/04-devicetree)，驱动如何被 probe 见[第 7 章 设备模型](#/chapter/07-device-model)。

## 一张图：一次外设中断的四层接力

:::diagram[一次外设中断的四层接力]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>外设 / GPIO</strong><span>按自身条件拉高或拉低中断线；边沿还是电平由硬件与设备树共同决定</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>GIC 与异常入口</strong><span>GIC 路由、优先级裁决并送达 CPU；CPU 进入 AArch64 的 IRQ 向量</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>irqchip 与 irqdomain</strong><span>GIC 驱动读出 hwirq，借 domain 找到 virq，交给 generic IRQ</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>流控与 irqaction</strong><span>mask/ack/eoi 之后调用 handler；必要时唤醒 IRQ 线程</span></div>
</div>
:::

这张图是逻辑分层，不是源码调用顺序。实际执行时，第 2、3 层的边界由 irqchip 驱动和 `handle_arch_irq` 钩子接起来；第 3、4 层的边界则是 `generic_handle_domain_irq()`。对驱动作者而言，真正需要理解的是：**从设备树到 `request_threaded_irq()`，没有任何一步允许你假设“这个中断号在板子上是固定的”**。

## AArch64 异常模型与 GIC：硬件先做什么

AArch64 有 EL0 到 EL3 四个异常级别。Linux 内核通常运行在 EL1，用户态运行在 EL0；IRQ 属于异步异常。CPU 响应 IRQ 时，会把返回地址保存到 `ELR_EL1`、把当时的处理器状态保存到 `SPSR_EL1`，从 `VBAR_EL1` 指向的向量表选择入口，并屏蔽后续 IRQ，直到软件重新打开。向量表按“异常来源”和“异常类型”分组，IRQ 只是其中一类；同步异常、FIQ、SError 各有自己的入口。Linux 的低层入口在保存现场后，经 `handle_arch_irq` 这个架构钩子跳到具体的中断控制器驱动。{{src:arm-exception}}

GIC（Generic Interrupt Controller）把中断的“路由”和“送达”分给几个逻辑部件。Distributor 面向全局，负责中断使能、优先级和目标 CPU；GICv3 之后，每个 CPU 还有自己的 Redistributor，管理该 CPU 的 SGI/PPI 及本地状态；CPU interface 则负责应答、优先级屏蔽和 EOI（End Of Interrupt）；需要处理大量消息中断（LPI/MSI）时还会用到 ITS。GICv2 的 CPU interface 通过 MMIO 访问，GICv3 改用系统寄存器访问 CPU interface。这里不需要记住任何寄存器偏移，只要理解：**GIC 看到的是一个控制器本地的硬件中断号，它不知道 Linux 的 `struct irq_desc` 是什么。**{{src:arm-gic}}

以 Linux v6.18 的 GICv3 驱动为例，它在 `drivers/irqchip/irq-gic-v3.c` 中用 `IRQCHIP_DECLARE(gic_v3, "arm,gic-v3", gic_of_init)` 匹配设备树；初始化时建立 irqdomain、调用 `set_handle_irq(gic_handle_irq)` 挂接架构入口；真正来中断时，`gic_handle_irq()` 读取出 hwirq，再调用 `generic_handle_domain_irq(gic_data.domain, irqnr)` 交给通用层。{{src:w3-gic-v3}} 这段代码把本章的两个关键词连了起来：GIC 驱动就是 irqchip+irqdomain 这一层，而 generic IRQ 才是调用驱动 handler 的那一层。

## irqdomain：hwirq 是控制器的方言，virq 是内核的通用语

irqdomain 解决的是“编号翻译”问题。控制器自己的中断号叫 hwirq，只在那个控制器内部有意义；Linux 的 IRQ 号（virq）是内核范围内使用的 `unsigned int`，`request_irq()`、`/proc/interrupts`、`free_irq()` 用的都是它。irqdomain 维护 hwirq 到 virq 的双向映射，同时通过 `irq_domain_ops.xlate` 把设备树里的中断描述符（`interrupts` 的各 cell）翻译成 hwirq 和触发类型。{{src:kernel-irq-domain}}

设备树里的 `interrupts` 并非内核直接可用的 IRQ 号，它的含义由父中断控制器的 `#interrupt-cells` 决定；`interrupt-parent` 或 `interrupts-extended` 指明父控制器。驱动在 probe 中通过 `platform_get_irq()`、`platform_get_irq_byname()` 或 `of_irq_get()` 拿到映射后的 virq，并把它当作不透明整数使用。跨平台代码不能写 `hwirq + 某个偏移`，因为映射可能是按需分配的。{{src:kernel-devicetree}}

映射的实现有几种：linear 用固定大小的表，适合 hwirq 数量有限的控制器；tree 用基数树，能容纳稀疏或很大的 hwirq，GICv3 驱动创建的就是 tree domain；legacy 面向已有固定 IRQ 区间的老平台，已不推荐新代码使用；hierarchical 则让 GPIO 控制器、ITS 这类“级联控制器”把上游中断当作父 domain。创建映射用 `irq_create_mapping()` 或 `irq_domain_alloc_irqs()`，查询用 `irq_find_mapping()`/`irq_resolve_mapping()`；在中断入口里，控制器驱动直接调用 `generic_handle_domain_irq(domain, hwirq)`，由它完成“查 virq 并分发”。注意这些查找要在 RCU 读侧临界区可用的上下文中进行。{{src:kernel-irq-domain}}

| 名字 | 归属 | 含义 | 驱动是否直接接触 |
| --- | --- | --- | --- |
| hwirq | 中断控制器 | 控制器本地硬件号，如 GIC 的中断 ID | 通常不直接接触 |
| virq | Linux IRQ 核心 | 内核全局 IRQ 号，`request_irq()` 的参数 | 是，来自 `platform_get_irq()` 等 |
| `irq_desc` | generic IRQ | 每个 virq 一个描述符，含流控、状态与 action 链 | 否，由核心维护 |
| `irq_data` | generic IRQ / irqchip | 绑定 virq、hwirq、`irq_chip` 与 domain 信息 | 否；irqchip 驱动会用到 |
| `irqaction` | 注册者 | 一次 `request_*irq()` 产生的 handler、`dev_id`、flags | 间接：通过参数和回调接触 |

## generic IRQ：irq_desc、流控与 irqaction

generic IRQ 把中断处理拆成三层：驱动看到的请求 API，决定“何时 mask、ack、eoi”的流控 handler，以及真正操作控制器寄存器的 `irq_chip`。每个 virq 对应一个 `irq_desc`；`irq_data` 把 hwirq 和 chip 绑在一起；`irq_desc` 上的 flow handler（例如 `handle_level_irq`、`handle_edge_irq`、`handle_fasteoi_irq`）由中断控制器驱动选择，而不是由外设驱动选择。电平触发通常要在处理期间屏蔽，边沿触发要应答并在重触发时重新处理，fasteoi 类型则强调处理完后再发 EOI。对驱动编写者来说，这部分代码通常不用改，但排障时必须知道：**“中断被 mask 了还是没 ack”属于流控与 irqchip 的职责，不能只盯着自己的 ISR。**{{src:kernel-genericirq}}

`request_threaded_irq()` 在 `kernel/irq/manage.c` 里创建 `irqaction`、把它挂到对应的 `irq_desc` 上，并启用中断线。handler 的返回值为 `IRQ_HANDLED`（已处理）、`IRQ_NONE`（不是我的设备产生的中断）或 `IRQ_WAKE_THREAD`（唤醒线程化 handler）。在共享线上，返回 `IRQ_NONE` 是正常礼貌：别的设备的中断会依次经过你的 handler，你必须通过读自己的状态寄存器来判断“是不是我”，否则会吞掉别人的中断，或者让内核误以为没有人处理。{{src:w3-irq-manage}}

几个常用 `IRQF_*` 标志值得单独说清：

| 标志 | 解决的问题 | 使用要点 |
| --- | --- | --- |
| `IRQF_SHARED` | 允许多个设备共用一条 IRQ 线 | 所有共享者都要设置；触发类型与 `IRQF_ONESHOT` 必须一致；`dev_id` 必须非空且唯一；主 handler 必须判断是否自己的中断 |
| `IRQF_ONESHOT` | 线程化 handler 执行期间保持中断线屏蔽 | 电平触发与共享线尤其需要；`handler=NULL` 时若无此标志，内核通常直接拒绝请求 |
| `IRQF_NO_THREAD` | 禁止 PREEMPT_RT 强制线程化 | 计时器等核心中断使用；普通外设不要随意设置 |
| `IRQF_PERCPU` | 每 CPU 中断 | 用于 SGIs 等特殊中断，配套 `request_percpu_irq()`，普通外设不适用 |
| `IRQF_NO_AUTOEN` | 请求时不自动使能 | 需要软硬件就绪后再显式 `enable_irq()`；共享中断不宜使用 |
| `IRQF_TRIGGER_*` | 指定触发方式 | 设备树能描述触发类型时通常由 DT 提供；只在无固件描述或确需覆盖时使用 |

v6.18 中有一个容易忽略的小细节：`request_irq()` 会在内部给 flags 补上 `IRQF_COND_ONESHOT`，这样普通请求可以和一个已经以 `IRQF_ONESHOT` 注册的共享者共存；而直接调用 `request_threaded_irq()` 时，是否设置 `IRQF_ONESHOT` 必须由你自己想清楚。共享中断的标志不一致时，`__setup_irq()` 会打印 `Flags mismatch` 并返回 `-EBUSY`。{{src:w3-irq-header}}{{src:w3-irq-manage}}

## 上半部、线程化与下半部：把工作放到正确的上下文

裸机里 ISR 里可以写很多东西，只要不把中断关太久。Linux 的硬中断上下文更严格：它不是一个可被调度器切换出去的线程，不能睡眠，也不能等待。把慢活留在硬中断里，常见后果是报告 `BUG: sleeping function called from invalid context`、`scheduling while atomic`，或者把系统的中断延迟拖到不可接受。于是有了下面几种执行体。

| 执行体 | 运行上下文 | 能睡眠吗 | 典型用途与边界 |
| --- | --- | --- | --- |
| 硬中断 handler（primary） | 硬中断上下文，本 CPU 的中断被屏蔽 | 不能 | 读状态、清中断、应答设备、`IRQ_WAKE_THREAD`；应尽量短 |
| 线程化 handler（`thread_fn`） | 内核线程，进程上下文 | 能 | 走 I2C/SPI、拿 mutex、搬运数据、做稍重的处理 |
| softirq / tasklet | 软中断上下文（中断退出路径或 `ksoftirqd`） | 不能 | 网络收发等高性能、可延后且有固定类别的工作；tasklet API 在 v6.18 已标注弃用，新代码优先线程化中断 |
| workqueue（kworker） | 进程上下文 | 能 | 聚合、重试、与具体中断线程解耦的延迟工作；不保证低延迟 |

线程化中断是外设驱动最常用的折中。`request_threaded_irq(irq, handler, thread_fn, flags, name, dev)` 中，`handler` 仍在硬中断上下文执行，负责确认设备、清中断并返回 `IRQ_WAKE_THREAD`；随后内核唤醒该中断对应的线程执行 `thread_fn`，线程可以睡眠。若把 `handler` 传 `NULL`，内核会安装默认主处理函数，它只做一件事：返回 `IRQ_WAKE_THREAD`。此时如果既没有清中断源、又没设置 `IRQF_ONESHOT`，电平中断会被反复触发——所以 v6.18 的 `__setup_irq()` 会对“handler 为 NULL 且未设置 ONESHOT”的请求打印 `Threaded irq requested with handler=NULL and !ONESHOT` 并返回 `-EINVAL`（除非 irqchip 声明了 `IRQCHIP_ONESHOT_SAFE`）。{{src:w3-irq-manage}}

线程化 handler 的线程名形如 `irq/<virq>-<name>`，本质上是内核线程，因此可以调用 `mutex_lock()`、`msleep()`、`i2c_transfer()` 等可能睡眠的接口。但“线程上下文”不等于“可以随便拖”：它仍占用调度资源，也应避免无界循环；需要回归硬中断语义的临界区，仍要按[第 9 章 并发与同步](#/chapter/09-concurrency) 的规则加锁。`IRQF_ONESHOT` 的作用是让中断线在线程完成前保持屏蔽：这既避免电平中断重入，也让共享线上的其他设备在你处理期间不会收到重复通知。它延长了屏蔽时间，这是用延迟换正确性。

softirq 与 tasklet 属于“下半部”的旧体系：softirq 类型由内核子系统静态定义（网络、定时器、RCU、tasklet 等），运行在软中断上下文，仍然不能睡眠；tasklet 保证同一个 tasklet 不会并发执行，但也不能睡眠。`include/linux/interrupt.h` 在 v6.18 中已经明确写上 tasklet API 已弃用、建议改用线程化中断。{{src:w3-irq-header}} workqueue 则把工作交给 kworker：`INIT_WORK()` 初始化，`schedule_work()`/`queue_work()` 排队，`cancel_work_sync()` 等待取消。它运行在进程上下文，可以睡眠；代价是要经过调度器，延迟不固定，不适合必须在中断返回前完成的动作。workqueue 的并发管理、有序队列与内存回收标志见[第 9 章](#/chapter/09-concurrency) 和[第 11 章](#/chapter/11-time-pm)。{{src:kernel-workqueue}}

:::insight[为什么把流控、映射和 handler 拆成三层]
外设驱动不应该知道 GIC 的 EOI 寄存器怎么访问，也不应该假设 hwirq 与 virq 的算术关系。拆开以后，同一个外设驱动可以挂在 GIC、GPIO 控制器或级联的中断控制器下面；共享中断、电平/边沿差异由流控层处理；SoC 差异留在 irqchip 驱动。代价是调用链更深、排障时要同时看设备树、`/proc/interrupts`、irqchip 和 generic IRQ 的状态。
:::

## 一个现代 platform + 外设中断的骨架

下面的设备树与代码都是教学示例：`acme,event-ctrl` 不是内核既有 binding，寄存器偏移、位定义、触发方式都必须按实际数据手册与板卡原理图修改；真实产品需要新增 binding 并通过 review。示例假设根节点 `#address-cells = <2>`、`#size-cells = <2>`，地址与 GPIO 编号仅为占位；真实 DTS 中使用 `IRQ_TYPE_EDGE_FALLING` 时需包含 `dt-bindings/interrupt-controller/irq.h`。

```dts title="板级 DTS 片段（教学示例，非真实 binding）"
/* 触发方式与父控制器必须和原理图一致；GPIO 控制器自身也要支持中断 */
event_ctrl: event-ctrl@10012000 {
	compatible = "acme,event-ctrl";
	reg = <0x0 0x10012000 0x0 0x100>;
	interrupt-parent = <&gpio0>;
	interrupts = <12 IRQ_TYPE_EDGE_FALLING>;
	interrupt-names = "alert";
};
```

```c title="drivers/misc/es_event.c（骨架节选，硬件相关处为假设）"
#include <linux/interrupt.h>
#include <linux/io.h>
#include <linux/mutex.h>
#include <linux/platform_device.h>

#define ES_REG_STATUS	0x00
#define ES_REG_CTRL	0x04
#define ES_STATUS_EVENT	BIT(0)
#define ES_CTRL_IRQ_EN	BIT(0)

struct es_dev {
	struct device *dev;
	void __iomem *base;
	struct mutex lock;	/* 保护 sample 与后续的慢速访问 */
	int sample;
};

static irqreturn_t es_irq_thread(int irq, void *data)
{
	struct es_dev *priv = data;
	u32 status;

	/* 线程上下文：可以睡眠；如果设备挂在 I2C/SPI 上，可在这里做传输 */
	mutex_lock(&priv->lock);
	status = readl(priv->base + ES_REG_STATUS);	/* 假设：读操作清事件 */
	priv->sample = status & ES_STATUS_EVENT;	/* 省略真实的数据搬运 */
	mutex_unlock(&priv->lock);

	return IRQ_HANDLED;
}

static int es_probe(struct platform_device *pdev)
{
	struct es_dev *priv;
	int ret, irq;

	priv = devm_kzalloc(&pdev->dev, sizeof(*priv), GFP_KERNEL);
	if (!priv)
		return -ENOMEM;
	priv->dev = &pdev->dev;
	mutex_init(&priv->lock);
	platform_set_drvdata(pdev, priv);

	priv->base = devm_platform_ioremap_resource(pdev, 0);
	if (IS_ERR(priv->base))
		return dev_err_probe(&pdev->dev, PTR_ERR(priv->base), "ioremap failed\n");

	irq = platform_get_irq_byname(pdev, "alert");
	if (irq < 0)
		return irq;	/* 缺少中断描述时 probe 失败，而不是悄悄轮询 */

	/* 先初始化硬件、清掉旧状态，再请求中断：注册成功后 handler 随时可能运行 */
	mutex_lock(&priv->lock);
	writel(0, priv->base + ES_REG_CTRL);
	writel(~0U, priv->base + ES_REG_STATUS);	/* 假设：W1C 状态寄存器 */
	writel(ES_CTRL_IRQ_EN, priv->base + ES_REG_CTRL);
	mutex_unlock(&priv->lock);

	/* handler=NULL 时默认主处理只返回 IRQ_WAKE_THREAD，必须配 IRQF_ONESHOT */
	ret = devm_request_threaded_irq(&pdev->dev, irq, NULL, es_irq_thread,
					IRQF_ONESHOT, dev_name(&pdev->dev), priv);
	if (ret)
		return dev_err_probe(&pdev->dev, ret, "request IRQ failed\n");

	return 0;
}
```

这段骨架有几个刻意的顺序安排。第一，`devm_platform_ioremap_resource()` 与 `platform_get_irq_byname()` 都放在最前面，资源拿不到就返回错误，交给 `dev_err_probe()` 统一处理 `-EPROBE_DEFER` 等情况。第二，硬件寄存器在请求中断之前就初始化并清掉旧事件；否则一旦中断线使能，handler 可能看到一个未初始化的设备。第三，`devm_request_threaded_irq()` 放在最后：devres 按注册的逆序释放，最后注册的中断会最先被释放，从而避免“中断还挂着，它依赖的内存或寄存器映射已经被释放”的 use-after-free。第四，`handler=NULL` 与 `IRQF_ONESHOT` 总是成对出现；若你希望主处理里显式确认设备，就传自己的 primary handler 并返回 `IRQ_WAKE_THREAD`。

若这条线是共享的，主处理必须判断“是不是我的中断”。下面是一种常见写法；`dev_id` 使用每个设备自己的 `priv`，既用于共享线上的识别，也用于 `free_irq()` 匹配。

```c title="共享 IRQ 的主处理与注册方式"
static irqreturn_t es_irq_primary(int irq, void *data)
{
	struct es_dev *priv = data;

	if (!(readl(priv->base + ES_REG_STATUS) & ES_STATUS_EVENT))
		return IRQ_NONE;	/* 共享线上别家的中断，不能吞 */

	/* 确认是自己的中断；清状态与读数据交给线程，ONESHOT 保持线屏蔽 */
	return IRQ_WAKE_THREAD;
}

/* 所有共享者都要带 IRQF_SHARED；触发类型与 ONESHOT 必须一致，否则 -EBUSY */
ret = devm_request_threaded_irq(dev, irq, es_irq_primary, es_irq_thread,
				IRQF_SHARED | IRQF_ONESHOT,
				dev_name(dev), priv);
```

如果事件需要聚合、重试，或者工作周期远长于中断线程应有的响应时间，可以再退一步交给 workqueue。注意它不是“更快的下半部”，只是把执行体换成可睡眠的 kworker：

```c title="把延迟处理交给 workqueue（与中断线程并存）"
static void es_deferred_work(struct work_struct *work)
{
	struct es_dev *priv = container_of(work, struct es_dev, work);

	/* 进程上下文：可以睡眠、走总线、拿 mutex；不保证紧跟中断发生 */
	es_process_samples(priv);
}

/* probe：INIT_WORK(&priv->work, es_deferred_work);
 * 中断线程或主处理里：schedule_work(&priv->work);
 * remove：cancel_work_sync(&priv->work); 等正在执行的工作结束，再释放它访问的资源
 */
```

观察与调试可以先从这几个入口开始，示例中的 virq 需按实际替换：

```bash title="观察中断是否到达与分布"
# 第一列是 virq；看计数是否增长、落在哪些 CPU 上
cat /proc/interrupts

# 查看/设置亲和性（root；smp_affinity_list 的 CPU 编号从 0 开始，示例为 CPU 1）
cat /proc/irq/42/smp_affinity_list
echo 1 > /proc/irq/42/smp_affinity_list

# 若内核开启 CONFIG_GENERIC_IRQ_DEBUGFS，可查看 virq 的描述符状态
cat /sys/kernel/debug/irq/irqs/42
```

`/proc/interrupts` 的计数增长而你的处理逻辑没有按预期执行，说明至少中断已经到达 CPU，问题更像在流控、handler 判断或线程调度；计数始终为 0，则应先查设备树、引脚复用、设备是否真的产生中断、时钟与电源是否就绪。亲和性方面，`/proc/irq/<virq>/smp_affinity_list` 是最终生效的位图，驱动里的 `irq_set_affinity_hint()` 只是给用户态一个建议，不是强制约束。{{src:kernel-irq-affinity}}

## 排障：中断不来、反复触发与中断风暴

把现象按“来没来、来了停不停、在哪儿执行”分三类，比盲改 handler 有效。

**第一类：计数不涨，中断没来。** 先确认设备树：`interrupt-parent` 是否指向真正会收到该引脚的控制器，`interrupts` 的 cell 数量与 `#interrupt-cells` 是否匹配，`interrupt-names` 与 `platform_get_irq_byname()` 的字符串是否一致。再确认硬件路径：pinmux 是否把引脚接到外设功能、GPIO 控制器是否配置为输入并允许中断、触发极性是否与硬件一致。然后确认设备是否具备产生中断的条件：时钟有没有打开、电源域有没有上电、设备内部的中断使能位是否写了（可看[第 11 章 时间与电源](#/chapter/11-time-pm)）。如果 `platform_get_irq()`/`platform_get_irq_byname()` 返回负值，用 `dev_err_probe()` 把 `-EPROBE_DEFER` 与真正的配置错误区分开；不要把“拿不到中断”静默降级成轮询。{{src:kernel-devicetree}}

**第二类：计数在涨，但 handler 没按预期运行。** 如果用了 `IRQF_NO_AUTOEN`，是否忘了在初始化完成后 `enable_irq()`？如果返回 `-EBUSY`，多半是共享线上的触发类型或 `IRQF_ONESHOT` 与其他共享者不一致，日志里会有 `Flags mismatch`。如果 handler 一直返回 `IRQ_NONE`，内核会把它当作虚假中断统计，累计到阈值后可能禁用该 IRQ 并打印告警——通常意味着共享线上没有正确检查自己的设备状态，或者触发方式根本不对。查看 `/proc/interrupts` 的各 CPU 计数、`/sys/kernel/debug/irq/irqs/<virq>`（若启用），再核对状态寄存器，通常能判断是“中断不是我的”还是“我的 handler 被绕过了”。

**第三类：中断风暴，计数飞涨。** 最常见的原因是电平中断源没有清掉，或者清掉了但触发方式配成了边沿（反之亦然）。对 `handler=NULL` 的线程化中断，若缺少 `IRQF_ONESHOT`，默认主处理既不请中断源也不保持屏蔽，会反复唤醒线程；内核直接拒绝这种请求，正是为了避免这个局面。检查顺序是：在硬中断中读状态、清除中断源（注意 W1C 语义）并返回正确结果；需要等线程处理完再开线的，用 `IRQF_ONESHOT`；共享线确认 `IRQ_NONE` 分支；主处理里不要在未确认来源时返回 `IRQ_HANDLED`。若驱动需要临时压住中断，用 `disable_irq_nosync()` 往往比在中断线程里调用 `disable_irq()` 安全：后者会等待该 IRQ 上正在执行的 handler 完成，而从自己的 handler 里调用它可能死锁。{{src:w3-irq-manage}}

**第四类：日志里出现“睡眠”告警。** 典型信息包括 `BUG: sleeping function called from invalid context`、`scheduling while atomic`、`in_atomic(): 1`，或者 lockdep 的 `sleeping function called from invalid context`。这几乎总是说明硬中断、softirq 或持自旋锁的路径里调用了可能睡眠的函数：`msleep()`、`mutex_lock()`、`kmalloc(GFP_KERNEL)`、`copy_to_user()`、同步 I2C/SPI 传输等。修复不是把 `might_sleep` 关掉，而是把这段工作移到线程化 handler、workqueue 或其他进程上下文；如果它必须和硬中断共享数据，按下一章的方法选锁与临界区。{{src:kernel-hacking-locking}}

中断负载不均也值得单独观测。多个 CPU 时，中断默认会按亲和性分发，但某些平台或驱动会把中断固定到 CPU 0；手工依赖 CPU 0 的实时线程可能被中断打断。用 `/proc/interrupts` 对照各 CPU 列，再看 `/proc/irq/<virq>/smp_affinity_list` 是否被平台初始化或用户态改过；调整时同时考虑缓存局部性与隔离 CPU 的布置。{{src:kernel-irq-affinity}}

## 设计取舍与裸机迁移

:::bridge[从 NVIC 到 GIC]
裸机里，中断号、优先级、向量入口和清除标志都是“你写下的静态事实”。Linux 里，中断号来自设备树与 irqdomain 的动态映射，入口由 irqchip 与 generic IRQ 接管；你写的 ISR 只是 `irqaction` 里的一个回调。不变的是“必须确认来源、必须清中断”；变的是上下文规则：硬中断不能睡眠，共享线要和别人共存，慢活要交给线程化 handler 或 workqueue。用 `/proc/interrupts` 和 `/sys/kernel/debug/irq/` 做观测，是裸机调试器之外必须补上的习惯。
:::

选型可以归结为几句话。中断源频率高、处理轻、不能睡眠，用硬中断或 softirq 路线（网络栈有自己的 NAPI 机制，见[第 22 章 网络设备](#/chapter/22-networking)）；设备控制、状态读取、可能走慢速总线，用线程化中断；需要聚合、重试或与中断解耦，用 workqueue（必要时加延迟工作或 hrtimer，见[第 11 章](#/chapter/11-time-pm)）；极端噪声或无法可靠产生中断的设备，轮询反而是合理方案，不必为了“用中断”而用中断。共享中断是省线的工程手段，只有在所有共享者都能可靠识别自己的中断、并接受屏蔽语义时才值得使用；否则应为设备保留独立中断线。

:::warning[handler 返回 IRQ_HANDLED，不等于中断已经清掉]
`IRQ_HANDLED` 只是告诉内核“这次中断我处理过了”；设备侧的中断源是否清除、是否需要 mask 到线程结束，仍由你的代码和 `IRQF_ONESHOT` 决定。最常见的现场是：handler 里只读了数据没清状态，电平线一直拉着，内核反复进入同一个 handler，`/proc/interrupts` 飞涨。另一个常见错误是共享线用 `dev_id = &pdev->dev` 或 `NULL`：前者无法区分设备与释放匹配，后者根本不能用于共享注册。最后，`handler=NULL` 时不要省掉 `IRQF_ONESHOT`；内核的 `-EINVAL` 不是“可选提示”，而是在阻止一个确定会坏掉的组合。
:::

:::takeaway[本章速记]
- 一次中断 = 设备/GPIO → GIC 与 AArch64 异常入口 → irqchip/irqdomain（hwirq → virq）→ generic IRQ 流控 → `irqaction`。
- 驱动只应把 virq 当作不透明句柄，从设备树用 `platform_get_irq*()` 获取，绝不硬编码或做 hwirq 算术。
- 硬中断只做确认、清中断、唤醒线程；`handler=NULL` 必须配 `IRQF_ONESHOT`；能睡眠的活在 `thread_fn` 或 workqueue 里做。
- 共享中断：所有共享者 `IRQF_SHARED`、触发方式与 ONESHOT 一致、`dev_id` 唯一、主处理会返回 `IRQ_NONE`。
- 排查顺序：先看 `/proc/interrupts` 计数和亲和性，再看 DT/pinmux/时钟电源，最后查流控与 handler 的清除逻辑。
- 下一章把这些执行上下文（进程、硬中断、线程、softirq、workqueue）放进同一张并发表，回答“谁可能同时碰这份数据、该用什么锁”。
:::
