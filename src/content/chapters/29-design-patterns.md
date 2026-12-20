打开任何一个子系统，你都会看到 `struct xxx_ops`：`file_operations`、`clk_ops`、`iio_info`、`net_device_ops`、`drm_driver`、`pinctrl_ops`。它们不是为了让代码“看起来像面向对象”，而是在回答同一个问题：**什么会变，什么应该稳定；把变化隔离在哪条边界后面，才能让核心代码不为每一种硬件重写一遍？**

设计模式在内核里不是 GoF 名词的集合，而是一组关于**依赖方向、所有权和执行上下文**的约定。理解这些约定比背模式名更重要：同一个 notifier，用在一对多事件广播上很合适，拿来当同步的 request-response 就会把错误处理搞得一团糟；同一张 ops 表，放在框架与驱动之间是解耦，放在本可以直调的单个实现之间就是多余的间接层。

## 先看坐标：每一种模式都在隔离一种变化

:::diagram[框架、ops 与硬件：依赖倒置后的调用关系]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>使用者/上层</strong><span>VFS、IIO、网络协议栈、应用</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>框架核心</strong><span>策略、注册表、公共生命周期</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>ops 契约</strong><span>函数指针表 + 实例指针</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>具体实现</strong><span>SoC 驱动、传输后端、芯片变体</span></div>
</div>
:::

| 机制 | 隔离的变化 | 代价 / 边界 |
| --- | --- | --- |
| ops 表 + 状态容器 | 同一框架下的不同实现/芯片/传输 | 多一层间接调用；契约必须稳定、文档要清楚 |
| bus / device / driver | 设备从哪来、如何匹配、何时 probe | 匹配失败、deferral、remove 顺序与生命周期要设计 |
| notifier 链 | 事件生产者与多个消费者的解耦 | 无统一事务语义；返回值和上下文必须约定清楚 |
| component | 多个独立设备何时“凑齐”再聚合 | 聚合驱动生命周期特殊，不能用 devm 偷懒 |
| MFD | 一颗多职能芯片拆给多个子系统驱动 | 资源/IRQ 共享与父子生命周期管理 |
| regmap / devres | 寄存器传输差异、资源释放顺序 | 不是所有访问都适合 regmap；devres 不适用于所有生命周期 |
| 状态机 + workqueue | 事件、时间、并发与执行上下文的分离 | 状态与锁的所有权必须单一，取消与释放顺序关键 |

## OO-in-C：状态容器与 ops 表

C 没有类，但内核用两个约定实现了“对象”：**状态容器**（每个实例一个结构体，probe 时分配）和 **ops 表**（一组带实例指针的函数指针）。内核驱动设计模式文档把这两条列为最基础的模式：`probe()` 必须可重入、允许多个实例，所以不能依赖全局单例；把状态放进 `struct foo`，通过参数或 `dev_set_drvdata()` 传给回调和中断处理函数{{src:kernel-design-patterns}}。

当回调只拿到“某个成员的指针”时，用 `container_of()` 反推出容器。它依据成员在结构体中的固定偏移做指针运算，因此**嵌入的必须是成员本身，不能是指针**；回调、work、timer、notifier_block 都常这样嵌入{{src:kernel-design-patterns}}。这相当于 C++ 的 `this` 指针，但没有虚表、RTTI 和继承体系：所谓“继承”，通常是把公共结构体作为第一个成员嵌入，或让框架的 `ops` 指向具体实现。LWN 关于复杂数据结构的第二篇用 `list_head` 的嵌入式设计说明了这种取舍：内核更偏好可嵌入、字段可见、可组合的数据结构与灵活原语，而不是把实现完全藏在接口后的抽象数据类型——性能、缓存布局与使用自由度有时比“封装得干净”更重要{{src:lwn-design-patterns-2}}。

对驱动来说，更常见的是**框架定义契约，驱动填表**。例如 IIO 驱动提供 `struct iio_info` 的 `read_raw` 回调，具体芯片通过 regmap 或 SPI 读寄存器；网络驱动提供 `net_device_ops` 的 `ndo_open`、`ndo_start_xmit`，协议栈负责 skb、NAPI 与队列{{src:kernel-iio}}{{src:kernel-net-kapi}}。框架调用的是统一签名，具体实现只关心自己的状态容器。

```c title="状态容器 + ops 表 + container_of（教学骨架）"
struct demo_sensor;

struct demo_sensor_ops {
	int (*read_raw)(struct demo_sensor *s, u32 *raw);
	int (*set_mode)(struct demo_sensor *s, enum demo_mode mode);
};

struct demo_sensor {
	struct device *dev;
	struct regmap *regmap;
	const struct demo_sensor_ops *ops;
	const struct demo_chip_info *chip;
	struct mutex lock;		/* 保护 state 与寄存器访问 */
	enum demo_state state;
	struct iio_dev *indio_dev;
	struct delayed_work sample_work;	/* 也承载“延迟采样”的定时 */
	struct notifier_block event_nb;		/* 嵌入的事件回调节点 */
};

static void demo_sample_work(struct work_struct *work)
{
	/* delayed_work 嵌入在 demo_sensor 里，回调只收到 &s->sample_work.work */
	struct demo_sensor *s = container_of(work, struct demo_sensor,
					     sample_work.work);
	u32 raw;
	int ret;

	mutex_lock(&s->lock);
	if (s->state != DEMO_RUNNING) {
		mutex_unlock(&s->lock);
		return;
	}
	ret = s->ops->read_raw(s, &raw);
	mutex_unlock(&s->lock);
	if (ret)
		dev_warn_ratelimited(s->dev, "read failed: %d\n", ret);
}

static const struct demo_sensor_ops demo_chip_a_ops = {
	.read_raw = demo_chip_a_read_raw,
	.set_mode = demo_chip_a_set_mode,
};
```

`const struct demo_sensor_ops` 通常由芯片变体在 probe 时选定，实例状态放在 `struct demo_sensor` 中；不要把 ops 表本身当成可变状态，也不要让回调从全局变量找当前设备。`ops` 表隔离的是“同一框架下的实现差异”，比如芯片变体、传输后端、平台特有的电源操作；如果只有一个实现、且没有外部框架要求，额外造一层 ops 只是增加阅读成本。

## 分层：框架不是 midlayer

LWN 的“midlayer mistake”讨论了一个常见陷阱：在顶层和底层之间放一个**所有实现都必须经过**的中间层，本意是复用公共逻辑、统一下层接口，结果往往是把不同硬件的差异硬塞进同一套假设，导致中间层越来越臃肿、驱动为了绕过它而写各种特殊分支{{src:lwn-design-patterns-3}}。midlayer 的问题不在于“分层”，而在于**层把所有实现都绑死了**：底层失去直接表达自身能力的自由，顶层又被中间层抽象泄露所困。

框架（framework）与 midlayer 的区别在于：框架通常提供**可选加入的公共设施与统一生命周期**，具体实现通过 ops 填入机制；策略和机制分离，框架不替硬件做它做不到的假设。`file_operations` 与 VFS 的关系就是典型：VFS 管路径、权限、页缓存与文件生命周期，文件系统实现 `read_iter/write_iter`、`mmap` 等；`pinctrl` 核心管理 pin 的使用者、映射表与状态，SoC 驱动实现 `pinmux_ops`/`pinctrl_ops` 完成具体复用；`clk` 框架管理时钟树、父子关系与 enable 计数，provider 实现 `clk_ops` 的 rates/prepare/enable；`drm` 核心与 KMS 管理模式设置与原子提交，驱动实现显示管线与 connector/bridge 操作；网络核心管理 skb、NAPI 与 qdisc，驱动实现 `net_device_ops` 与 DMA 环{{src:kernel-pinctrl}}{{src:kernel-clk}}{{src:kernel-drm-internals}}{{src:kernel-networking}}。

`bus`、`device`、`driver` 是另一种依赖方向上的分层：设备描述“有哪些资源”，驱动描述“怎么操作”，bus 负责匹配与生命周期，核心在合适的时机调用 `probe()`。`platform`、`i2c`、`spi` 等 bus 把设备树/ACPI/枚举结果变成 device，驱动只需声明自己支持什么；这样同一个驱动可以服务多个实例，支持延迟 probe、热插拔与统一的电源管理，而不必在 `init` 里扫描全板{{src:kernel-driver-model}}。这也是为什么驱动里出现“全局单例 + 启动时硬编码设备地址”通常是一个需要重构的信号。

| 子系统 | 框架负责（策略/公共设施） | 驱动实现（机制） |
| --- | --- | --- |
| VFS / 文件系统 | 路径解析、权限、页缓存、文件描述符 | 文件操作、地址空间操作、目录与 inode |
| pinctrl | pin 的所有者、映射表、复用状态机 | SoC 的 `pinmux_ops`/`pinctrl_ops` 与寄存器序列 |
| clk | 时钟树、父子关系、enable 计数、notifier | 具体 PLL/分频器/门控与 `clk_ops` |
| IIO | 字符设备、通道模型、缓冲区、触发器 | `iio_info` 的读写、量程/采样率与数据格式 |
| DRM/KMS | 模式对象、原子提交、热点与连接器生命周期 | `drm_driver`、CRTC/encoder/bridge 帮助函数 |
| netdev | skb、NAPI、队列、协议栈接口 | `net_device_ops`、DMA 描述符、MAC/PHY 交互 |

“机制与策略分离”还意味着：**板级差异尽量放设备树或配置，而不是写死进驱动**。pin 复用哪个功能、用哪个时钟、几路电源、传感器装在哪个总线，是板级策略；驱动只实现“如何操作这个 IP”。当发现驱动里出现大量 `if (of_machine_is_compatible(...))` 或针对具体板子的 `#ifdef`，往往说明策略被放错了层，应回到[第 4 章](#/chapter/04-devicetree)与[第 7 章](#/chapter/07-device-model)讨论的设备树绑定与设备模型。

## notifier：一对多广播，语义比接口更难

notifier 链是内核里的事件广播机制：一个事件源维护 `notifier_block` 链表，事件发生时依次调用已注册的回调。`include/linux/notifier.h` 区分四类链：atomic（回调在中断/原子上下文，不能睡眠）、blocking（进程上下文，允许睡眠）、raw（注册/调用/保护都由调用者负责）、SRCU（阻塞型变体，适合调用频繁但注销很少的场景）{{src:w7-notifier-header}}。注册/注销与调用必须在正确的上下文中进行；不能在回调里注销自己所在的链。

每个 `notifier_block` 有 `priority`：数值大的先调用；回调返回 `NOTIFY_DONE` 或 `NOTIFY_OK` 时继续，返回带 `NOTIFY_STOP_MASK` 的值（如 `NOTIFY_BAD`、`NOTIFY_STOP`）时停止后续回调。**链本身不是事务**：某个回调返回失败，并不会自动撤销前面已经执行的回调；需要回滚语义时要使用调用者自己的 `*_call_chain_robust()` 或重新设计成可回滚的操作{{src:w7-notifier-header}}。返回值最终由调用方解释，`notifier_to_errno()` 只在调用方约定好转换规则时才有意义。

```c title="blocking notifier：广播一次 suspend 事件（教学片段）"
static BLOCKING_NOTIFIER_HEAD(demo_events);

static int demo_sensor_event(struct notifier_block *nb, unsigned long action,
			     void *data)
{
	struct demo_sensor *s = container_of(nb, struct demo_sensor, event_nb);

	if (action == DEMO_EVENT_SUSPEND)
		return s->state == DEMO_RUNNING ? NOTIFY_BAD : NOTIFY_DONE;
	return NOTIFY_DONE;
}

/* probe 中： */
s->event_nb.notifier_call = demo_sensor_event;
ret = blocking_notifier_chain_register(&demo_events, &s->event_nb);
if (ret)
	return ret;

/* 事件源：blocking 链的回调可以睡眠，但不能在原子上下文调用 */
ret = blocking_notifier_call_chain(&demo_events, DEMO_EVENT_SUSPEND, NULL);
if (ret & NOTIFY_STOP_MASK) {
	/* 调用者决定如何回滚或报告；链不会替你做 */
}
```

notifier 适合“发生了某事，关心的人各自反应”的广播，例如 reboot、netdev、PM 事件；不适合需要明确返回值、需要聚合多个结果、或调用顺序与失败回滚攸关的同步请求。若你发现消费者需要给生产者返回一个“结果”，且生产者要据此决定下一步，通常该用直接 ops 调用、component 聚合或一个专门的请求接口，而不是把 notifier 的返回值当 RPC。

## component 与 MFD：聚合与拆分

**component helper** 解决“多个独立设备必须凑齐再一起工作”的问题。典型场景是一个逻辑设备（例如显示子系统）由 SoC 上分散的扫描输出、混合、转码与输出接口组成：每个组件驱动在自己的 probe 里 `component_add()`；聚合驱动先通过 `component_match_add()` 建立它需要的匹配列表，再用 `component_master_add_with_match()` 注册；当所有组件都绑定后，框架调用 master 的 `bind`，在回调里 `component_bind_all()` 完成组件绑定{{src:kernel-component}}{{src:w7-component-core}}。它只解决“绑定时机”，不解决 suspend/resume 顺序等运行时依赖（那属于 device links 的范畴）；聚合驱动的生命周期也不与某个底层 `struct device` 对齐，因此 **不能在 master 的 bind 回调里依赖 devm 自动释放**，必须在 unbind 里显式释放{{src:kernel-component}}。

**MFD（Multi-Function Device）** 处理的是另一种拆分：一颗芯片同时提供多个互不相同的功能，例如 PMIC 同时包含 regulator、RTC、GPIO、pinctrl、电源键与充电器。MFD 父驱动知道如何访问这颗芯片（通常通过 regmap 与共享 IRQ chip），然后为每个子功能创建 platform device，子设备再绑定各自的子系统驱动；cell 可以携带名字、`of_compatible`、资源与 platform data{{src:w7-mfd-core}}。真实例子是 RK8xx 系列 PMIC：`rk8xx-core.c` 中的 cell 表把 `rk808-clkout`、`rk808-regulator`、`rk805-pinctrl`、`rk808-rtc`、`rk805-pwrkey`、`rk817-charger` 等注册为独立子设备，交给 clock、regulator、pinctrl、RTC、input、power supply 等子系统{{src:w7-rk8xx-core}}。

```c title="MFD cell 表（参照 RK8xx 的结构，教学示例）"
static const struct mfd_cell demo_pmic_cells[] = {
	{ .name = "demo-regulator", .of_compatible = "acme,demo-regulator" },
	{ .name = "demo-rtc",       .of_compatible = "acme,demo-rtc" },
	{ .name = "demo-pinctrl",   .of_compatible = "acme,demo-pinctrl" },
	{ .name = "demo-pwrkey",    .of_compatible = "acme,demo-pwrkey" },
};

/* 父 MFD 驱动在 probe 末尾创建子设备；失败时 devm 负责回滚 */
ret = devm_mfd_add_devices(dev, PLATFORM_DEVID_NONE, demo_pmic_cells,
			   ARRAY_SIZE(demo_pmic_cells), NULL, 0, NULL);
if (ret)
	return dev_err_probe(dev, ret, "failed to add MFD cells\n");
```

选择哪种“聚散”方式，要看设备关系：多个**独立**设备需要共同组成一个逻辑设备 → component；一颗芯片内部有多个**可独立绑定子系统驱动**的功能 → MFD；只是父子关系、共享资源的普通外设 → 直接用 platform device、`devm_*` 与 device link，不必为了模式而模式。把单功能传感器硬拆 MFD，只会多出 platform device、异步 probe 顺序与资源转发成本。

## 状态机、workqueue 与资源所有权

当驱动有“空闲 → 单次采样 → 连续采样 → 挂起/错误”这类模式时，用显式状态机把事件与状态迁移收拢起来，比散落的 `if (running) ... else if (suspended) ...` 更可靠。状态机的核心不是枚举本身，而是三条纪律：**状态只在一处修改**、**每次迁移在锁保护下校验**、**非法事件有明确处理**。中断上下文只做“确认事件 + 排队工作”，耗时读取、睡眠与锁竞争放到 workqueue；`INIT_WORK`/`queue_work`、`INIT_DELAYED_WORK`/`schedule_delayed_work` 适合这种延迟处理，`WQ_MEM_RECLAIM`、`WQ_UNBOUND`、`WQ_HIGHPRI`、`WQ_FREEZABLE` 等标志会影响回收、并发与电源管理行为{{src:kernel-workqueue}}。

```c title="状态机 + delayed work：取消与释放顺序要成对（教学骨架）"
enum demo_state { DEMO_IDLE, DEMO_SAMPLING, DEMO_RUNNING, DEMO_SUSPENDED };

static void demo_sample_work(struct work_struct *work)
{
	struct demo_sensor *s = container_of(work, struct demo_sensor,
					     sample_work.work);

	mutex_lock(&s->lock);
	if (s->state != DEMO_RUNNING) {
		mutex_unlock(&s->lock);
		return;
	}
	/* 采样与上报；不要在持锁时调用可能睡眠很久的回调 */
	demo_sensor_sample(s);
	schedule_delayed_work(&s->sample_work,
			      msecs_to_jiffies(s->interval_ms));
	mutex_unlock(&s->lock);
}

/* remove/suspend 路径：先阻止新工作，再等旧工作结束，最后才释放资源 */
static void demo_sensor_stop(struct demo_sensor *s)
{
	mutex_lock(&s->lock);
	s->state = DEMO_SUSPENDED;
	mutex_unlock(&s->lock);
	cancel_delayed_work_sync(&s->sample_work);
}
```

**资源所有权** 是驱动错误处理的主线。设备资源来自时钟、regulator、GPIO、IRQ、DMA、IIO 设备、workqueue、notifier 注册等；谁获取、谁释放、在 remove 的哪一步释放，必须在设计时写清。LWN 设计模式第一篇把引用计数放在首位：引用计数管理的不只是内存，而是对象生命周期与所有权契约；回调、异步 work、定时器与文件描述符都可能各持一份引用，最后一个 `put` 才能释放{{src:lwn-design-patterns-1}}。`devm_*` 可以把释放绑定到 `struct device` 的卸载，适合 probe 生命周期与设备一致的资源；`devm_add_action_or_reset()` 可托管自定义清理；但组件聚合、全局注册、跨设备引用、需要显式顺序的资源仍要手写 `goto` 反向回滚或 action{{src:kernel-devres}}。典型错误是：异步 work 或 IRQ 仍可能访问已释放的 `struct demo_sensor`；注册了 notifier 却在 remove 时忘记注销；先释放 DMA 缓冲再停 DMA；或者在错误路径里只释放了后半段资源。做法是让每个 `goto err_*` 标签对应逆序回滚，并确保 `remove` 与错误路径共享同一套清理函数。

| 资源 | 谁拥有 | 释放时机 / 常见坑 |
| --- | --- | --- |
| clock / regulator / GPIO | probe 获取，实例持有 | `devm_*` 通常可用；顺序与 `EPROBE_DEFER` 要处理 |
| IRQ | 绑定设备 | 先 `free_irq` 或 devm 释放；确保 handler 不再排队新工作 |
| workqueue / delayed work | 实例或设备 | `cancel_*_sync()` 后再释放实例；防止重新排队 |
| DMA buffer | 设备 | 停止硬件/DMA 后再释放；注意 cache 一致性 |
| notifier / component 注册 | 实例与全局/聚合框架 | remove 时注销；聚合 master 的生命周期不能用 devm 包办 |
| IIO 设备 / 字符设备 | 设备 | `devm_iio_device_alloc()`/`iio_device_alloc()` 与注册函数的配对；注销期间处理并发 open |

`dev_err_probe()` 是处理 `-EPROBE_DEFER` 的推荐方式之一：它把 deferral 原因记录到设备日志，同时返回原错误码，便于 bring-up 时看到“到底在等谁”；它不能替代依赖设计，只是让 deferral 更可观测。`ERR_PTR`/`IS_ERR`/`PTR_ERR` 是内核返回指针型错误的约定：指针 API 用错误指针，而不是把错误码塞进 `NULL` 或全局 errno。

## 重构实战：多模式传感器驱动

设想一个教学设备 `demo-sensor`：同一颗传感器既可能接在 I2C 上，也可能接在 SPI 上；有两种工作模式（单次采样/连续采样）；有三代芯片变体（换算系数不同）；中断线可选。重构前的典型写法是“一个大而全的驱动”：

- 在 `demo_probe()` 里用 `#ifdef CONFIG_DEMO_I2C` / `#ifdef CONFIG_DEMO_SPI` 分支，甚至同时注册两种总线驱动，用全局 `static struct demo_sensor *g_sensor` 保存实例；
- 读寄存器直接调用 `i2c_smbus_read_word_data()` 或 `spi_write_then_read()`，换算、状态与模式判断混在 `read()` 里；
- 用 `ioctl()` 改模式，连续采样靠 `read()` 触发定时器或忙等；probe 中同步等待传感器第一次转换完成；
- 资源释放散落在错误路径与 `remove()` 里，测试必须上板才有意义。

重构的目标不是“多写几个文件”，而是把四条变化轴分开：**传输（I2C/SPI）**、**芯片变体（换算与寄存器布局）**、**运行模式（状态机）**、**用户接口（IIO/字符设备）**。一种可行的结构是：

:::diagram[重构前与重构后：变化轴被隔离在边界之后]
<div class="compare-grid">
  <div class="compare-card"><span class="tag">重构前</span><strong>一个 demo_sensor.c</strong><br>probe 里 #ifdef 总线；read 里混着换算、状态、总线访问；全局单例；错误清理散落；测试依赖真实 I2C/SPI 设备。</div>
  <div class="compare-card"><span class="tag">重构后</span><strong>core + i2c/spi 适配 + 变体表</strong><br>core 只依赖 <code>regmap</code> 与 <code>demo_chip_info</code>，负责状态机/采样/IIO；i2c/spi 驱动只创建 <code>regmap</code> 并调用公共 probe；纯换算与状态迁移可用 KUnit 覆盖。</div>
</div>
:::

```c title="demo_sensor_i2c.c：传输适配只做一件事（教学示例）"
static const struct regmap_config demo_regmap_config = {
	.reg_bits = 8,
	.val_bits = 16,
	.max_register = 0x3f,
};

static int demo_i2c_probe(struct i2c_client *client)
{
	struct regmap *regmap;

	regmap = devm_regmap_init_i2c(client, &demo_regmap_config);
	if (IS_ERR(regmap))
		return dev_err_probe(&client->dev, PTR_ERR(regmap),
				     "failed to init regmap\n");

	/* i2c_client 的 irq 可为 0；core 根据有无 IRQ 选择中断或轮询路径 */
	return demo_sensor_probe_common(&client->dev, regmap, client->irq);
}

static const struct of_device_id demo_i2c_of_match[] = {
	{ .compatible = "acme,demo-sensor-i2c" },
	{ }
};
MODULE_DEVICE_TABLE(of, demo_i2c_of_match);

static struct i2c_driver demo_i2c_driver = {
	.driver = {
		.name = "demo-sensor-i2c",
		.of_match_table = demo_i2c_of_match,
	},
	.probe = demo_i2c_probe,
};
module_i2c_driver(demo_i2c_driver);
```

对应的 SPI 驱动几乎相同，只是 `devm_regmap_init_spi()` 与 `spi_driver`；两边的 `compatible` 是**教学示例**，真实产品要新增 binding 并走 review。公共 core 接收“设备 + regmap + irq”，不关心总线类型（regmap 的注册与配置接口见 v6.18 头文件）{{src:regmap-header}}；它根据 `demo_chip_info` 选择换算与寄存器布局，根据状态机决定采样方式，通过 IIO 暴露通道，通过 workqueue 调度采样。这样：

- 新增一种总线，只增加一个很薄的适配文件；
- 新增芯片变体，只增加 `demo_chip_info` 数据（以及必要的特殊 ops），不复制整条状态机；
- 换算、模式迁移、错误返回可以在 KUnit 中无硬件测试（测试分层见[第 28 章](#/chapter/28-testing)）；总线时序与中断仍交给 HIL；
- 如果这颗芯片还提供 GPIO/regulator 等独立功能，再考虑用 MFD 拆分；如果它的显示管线需要与面板/桥片聚合，再使用 component；如果只是单功能传感器，MFD 与 component 都是过度设计。

:::bridge[从裸机驱动到内核架构]
裸机上我们常把一个外设的所有寄存器操作、状态判断和缓冲处理写在同一个 C 文件里，因为没有多个客户端、没有热插拔、也不需要给别的子系统复用。Linux 驱动要面对多实例、异步 probe、并发访问、电源管理与用户态 ABI，这些需求迫使我们把“状态”“传输”“机制”“策略”分开。状态容器对应“每个实例的上下文”，ops 表对应“可替换的硬件实现”，bus/device/driver 对应“设备从哪里来、何时绑定”，notifier/component/MFD 对应“多个参与者如何协作”。这些不是额外负担，而是把裸机上靠“全局只有一个设备”省掉的边界补回来。
:::

## 设计取舍：什么时候不要用模式

模式是为**已经出现或明确预期的变化**买保险，保费是额外的间接层、更多的文件和更复杂的生命周期。判断标准可以很具体：

- **只有一个实现，且没有外部框架要求**：直接函数调用就好；不要为了“以后可能换芯片”预造 ops 表，等第二个实现出现再抽象。
- **能用一个总线抽象就不要造两套**：regmap 已经覆盖大部分 I2C/SPI/MMIO 寄存器访问；只有在访问序列、时序或批量传输差异明显时，才在 regmap 之上增加自己的 ops{{src:regmap-header}}。
- **notifier 不是万能解耦器**：如果只有一个消费者，或需要同步返回值/回滚，直接调用或 component 更清晰；把 notifier 当消息总线会失去类型检查与错误处理。
- **MFD 不是“拆文件工具”**：只有子功能确实由不同子系统驱动、需要独立 probe/电源管理时才拆；否则共享一个驱动更简单。
- **component 不是通用依赖注入**：它解决“全部就绪再绑定”，不负责运行时 suspend/resume 顺序；简单父子依赖用 device link 或 parent 指针即可。
- **devm 不是“自动正确”**：它只把释放绑定到设备生命周期；异步引用、全局注册、聚合驱动、手动顺序仍然要你负责。
- **状态机不是枚举越多越好**：只建模真实存在且处理方式不同的状态；把临时标志塞进状态机会让迁移图难以验证。

:::warning[模式用错时的典型症状]
notifier 回调里睡眠（atomic 链）或返回一个调用方根本没检查的值；用 notifier 做请求-响应，失败后不知道谁该回滚；component master 的 bind 用 devm 分配资源，unbind 时没人释放；MFD 子设备直接访问父设备的寄存器/IRQ 而没有共享 regmap/IRQ 域，导致并发与 suspend 顺序失控；work 没有 `cancel_delayed_work_sync()` 就释放实例，remove 后 work 继续访问已释放内存；ops 回调在错误的锁上下文里调用 `sleep` 操作。这些问题的根因通常不是“没用某个模式”，而是执行上下文与所有权没有写清楚。
:::

:::insight[好架构让变化落在局部]
模式的价值不在于画出一张漂亮的层次图，而在于当需求变化时，改动能落在多小的范围里：换一颗 PMIC 要改几个文件？换总线要不要动状态机？加一个采样模式会不会碰字符设备 ABI？如果每次变化都要同时改用户接口、传输、寄存器与电源代码，说明边界没有找对。反过来，如果一层抽象只让调用多绕一圈、却没有隔离任何真实变化，它就该被删掉。
:::

:::takeaway[本章速记]
- 状态容器保证多实例可重入；ops 表把实现差异放在框架契约之后；`container_of` 让嵌入的回调找回实例。
- 框架不是 midlayer：框架管策略与公共生命周期，驱动实现机制；板级差异放设备树/配置，别写进公共层。
- notifier 是一对多广播：注意四类链的上下文、priority 与 `NOTIFY_STOP_MASK`，它不是同步 RPC，也不会自动回滚。
- component 聚合“全部就绪”，MFD 拆分“一颗芯片的多项功能”；它们都有生命周期边界，不是通用解耦工具。
- 状态、工作队列与资源释放必须围绕同一所有权设计：先停新工作、等旧工作结束，再释放资源；模式只在隔离真实变化时使用。
- 把这些取舍放回整机工程现场，见[第 30 章](#/chapter/30-bringup-product)的 bring-up 与交付清单。
:::
