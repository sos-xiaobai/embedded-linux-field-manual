## 从寄存器位到 descriptor：这一章到底在解决什么

裸机点灯只需要两步：把 GPIO 方向寄存器对应位设成输出，再改数据寄存器。到了 Linux，同样的事被拆成几个必须同时成立的条件：引脚复用（pinmux）选对了功能，电气属性（pinconf）没有把电平拉反或驱动不足，GPIO 控制器已经注册进 gpiolib，消费者用正确的方式申请到了这根线，中断路径也接上了。任何一环缺失，现象都可能是“寄存器写了却没反应”，或者“灯亮了但中断没来”。

设备树里写 `led-gpios = <&gpio0 12 GPIO_ACTIVE_HIGH>;` 时，驱动拿到的既不是“GPIO0 的第 12 号引脚”这个数字，也不是寄存器地址，而是一个带所有权、方向和极性语义的 `struct gpio_desc *`。本章沿着“设备树描述到消费者 API，再到控制器驱动”这条线，把 pinmux/pinconf、descriptor、`gpio_chip`/irqchip 与 gpio-sim 串起来。设备树语法不熟的读者可以先看[第 4 章 设备树](#/chapter/04-devicetree)，设备模型与 probe 的顺序见[第 7 章 设备模型](#/chapter/07-device-model)。

## 一个引脚的四层身份

同一个物理 pad，在 Linux 里要回答四个不同的问题。把它们混为一谈，是 GPIO 排障最常见的起点：

| 层 | 回答的问题 | 主要由谁负责 | 驱动通常看到什么 |
| --- | --- | --- | --- |
| pinmux | 这个 pad 接到哪个内部外设（I2C、UART、GPIO……） | SoC pinctrl 驱动 + 设备树 pinctrl state | `pinctrl-0`、`pinctrl-names` |
| pinconf | 偏置、驱动强度、压摆率、开漏等电气属性 | 同上，通常是同一个 state 节点 | 引脚配置节点（SoC 特定格式） |
| GPIO 功能 | 谁拥有这根线，当前是输入还是输出，逻辑值是多少 | gpiolib + `gpio_chip` | `gpio_desc`、`gpiod_*()` |
| 中断 | 引脚电平如何被采样、映射成哪个 virq | `gpio_irq_chip` / `irq_domain` + generic IRQ | `gpiod_to_irq()` 返回的 IRQ 号 |

:::diagram[一个 GPIO 请求穿过的四层]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>设备树与 pinctrl state</strong><span>`pinctrl-0` 决定 pinmux；同一节点里的 pinconf 决定偏置与驱动</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>gpiolib 申请</strong><span>按 `button-gpios` 查表，占用 `gpio_desc`，检查冲突</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>gpio_chip</strong><span>控制器回调设置方向、读写电平；`can_sleep` 决定能否在原子上下文调用</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>gpio_irq_chip</strong><span>偏移映射为 hwirq，再经 irq_domain 变成 virq，交给消费者请求</span></div>
</div>
:::

需要强调：pinctrl 和 GPIO 不是“二选一”的两种引脚类型。pinctrl 管的是“这个 pad 此刻连到哪个功能、用什么电气参数”，GPIO 子系统管的是“当这个功能是 GPIO 时，谁拥有它、怎么读写”。很多 SoC 上，一根用作 GPIO 的脚默认就复用为 GPIO；另一些 SoC 必须把 pinmux 显式设到 GPIO 功能。gpiolib 提供了 `gpio-ranges` 与 `gpiochip_generic_request()` 这条桥：消费者申请 GPIO 时，gpiolib 可以顺带请求 pinctrl 把引脚切到 GPIO 功能。{{src:kernel-pinctrl}}{{src:kernel-gpio-driver}}

:::bridge[从裸机“直接改寄存器”到 Linux 的“先有所有权”]
裸机里你同时扮演 pinmux、电气配置、方向控制和中断配置四个角色，因为只有你的程序在操作这颗芯片。Linux 里这四个角色分属不同驱动，还可能被多个消费者并发使用；所以第一步不是算寄存器偏移，而是让框架知道你“要用哪根线、怎么用”，并检查是否和别人冲突。`gpiod_get()` 成功，本质上是一次受控的所有权申请；失败时的 `-EBUSY` 往往比寄存器写错更值得先查。
:::

## pinctrl：先把引脚交给正确的外设

pinmux 的粒度通常是“function + group”：厂商 pinctrl 驱动把一组引脚注册成若干可选的复用功能，设备树里通过一个 state 节点引用这些 group。pinconf 则是在同一个 state 里给引脚或引脚组加电气参数，比如内部上拉、下拉、驱动强度、压摆率、开漏。两类配置都由 SoC pinctrl 驱动翻译成寄存器；设备树里 state 节点的具体属性名与取值是厂商 binding 决定的，不是所有平台通用的。{{src:kernel-pinctrl}}{{src:kernel-dt-bindings}}

设备树消费者通常这样声明状态：

```dts title="板级 DTS 片段（pinctrl 状态与消费者，教学示例）"
#include <dt-bindings/gpio/gpio.h>

/* i2c1_pins_default / i2c1_pins_sleep 的具体内容由 SoC pinctrl 驱动定义，
 * 下面只在消费者侧引用；真实产品需按该 SoC 的 binding 与原理图填写。 */
&i2c1 {
	pinctrl-names = "default", "sleep";
	pinctrl-0 = <&i2c1_pins_default>;
	pinctrl-1 = <&i2c1_pins_sleep>;
	clock-frequency = <100000>;
	status = "okay";
};

demo_btn: button-demo {
	compatible = "acme,demo-button";	/* 教学示例，非内核在册 binding */
	button-gpios = <&gpio0 12 GPIO_ACTIVE_LOW>;
	led-gpios = <&gpio0 13 GPIO_ACTIVE_HIGH>;
	status = "okay";
};
```

`pinctrl-names` 不是“给驱动看的字符串”这么简单。设备核心在 probe 前会调用 `pinctrl_bind_pins()` 绑定这些标准状态：有 `default` 就先选中 `default` 再执行 probe；同时有 `init` 和 `default` 时，先在 probe 前选 `init`、probe 后再切到 `default`；`sleep` 与 `idle` 则留给 runtime PM 或系统休眠，用 `pinctrl_pm_select_sleep_state()` 等辅助函数切换。也就是说，大多数设备驱动根本不需要写 `devm_pinctrl_get()` 来应用默认引脚配置，只需要在设备树里把状态挂对。{{src:kernel-pinctrl}}

需要运行期在两组引脚之间切换（例如双工位复用同一个外设）时，才应显式拿 handle：`devm_pinctrl_get()` 取得 `struct pinctrl *`，`pinctrl_lookup_state()` 找到状态，`pinctrl_select_state()` 切换。这些操作只能在可睡眠的进程上下文做，因为切换可能涉及 i2c 扩展器或需要等待的控制器。`sleep` 状态也不该由普通业务路径随意切；它通常和 runtime PM 的 suspend/resume 回调成对出现。

排障时，`/sys/kernel/debug/pinctrl/` 是最直接的观测点：`pinctrl-devices` 列出支持 pinmux/pinconf 的控制器，`pinctrl-handles` 列出已经生效的 handle，`pinmux-pins` 则显示每个引脚当前的复用 owner。一个常见现象是驱动申请 GPIO 返回 `-EBUSY` 或 `-EINVAL`，而寄存器逻辑完全正确：真正的原因是另一外设的 pinctrl state 仍占着同一组引脚，或者 `gpio-ranges` 没有把 GPIO 偏移映射到 pinctrl 的 pin。{{src:kernel-pinctrl}}

:::warning[“能点灯”不等于“引脚归属正确”]
如果只在驱动里直接写 GPIO 寄存器、或者绕过 `gpiod_*` 用裸的 `gpio_request()`，很容易在“当前看起来能工作”的情况下掩盖冲突：pinmux 仍被别的外设占着，或两个驱动同时驱动同一根线。务必让 pinctrl（板级状态）与 gpiolib（申请与所有权）都参与进来，并保留 `gpioinfo`、`pinmux-pins` 这两个观测入口。
:::

## 从全局编号到 descriptor：消费者 API 的迁移

老教材和大量旧 BSP 代码使用整数 GPIO API：`gpio_request()`、`gpio_direction_input()`、`gpio_set_value()`、`gpio_free()`。它把 GPIO 编号当作一个全局整数，依赖板级代码（board file、platform data）提前登记编号与引脚的对应关系，且无法自然表达“低有效”、无法与设备资源生命周期绑定，也缺少统一的冲突诊断。新驱动不应再使用 legacy 接口；即使维护旧驱动，也应把它当作迁移来源而不是模板。{{src:kernel-gpio-consumer}}{{src:kernel-gpio}}

descriptor API 把“申请”和“使用”分开：`devm_gpiod_get()` 按设备树里的连接名找到线，返回 `struct gpio_desc *`，之后所有读写都作用在这个 descriptor 上。连接名 `con_id` 映射到设备树属性 `<con_id>-gpios`；如果 `con_id` 为空，则匹配 `gpios`。可选资源用 `devm_gpiod_get_optional()`：属性缺失返回 `NULL`，其他错误返回 `ERR_PTR`，所以调用方必须同时处理“没有这根线”和“取线失败”两种结果，不能只写 `IS_ERR()` 判断。{{src:kernel-gpio-consumer}}

| 你以为要传的 | descriptor API 的做法 | 带来的语义 |
| --- | --- | --- |
| 全局 GPIO 编号 | `devm_gpiod_get(dev, "button", GPIOD_IN)` | 编号由 gpiolib 解析，对象绑定到设备生命周期 |
| 裸写 `GPIO_ACTIVE_LOW` 的取反 | 设备树 `GPIO_ACTIVE_LOW` + `gpiod_get_value()` | 返回逻辑值，低有效由框架折算 |
| `gpio_request()`/`gpio_free()` | `devm_gpiod_get()` / 自动释放；`gpiod_get` + `gpiod_put` | 失败路径更短，所有权明确 |
| 直接操作输出 | `GPIOD_OUT_LOW` / `GPIOD_OUT_HIGH` 加 `gpiod_set_value*()` | 申请即设定初始方向与电平，避免毛刺 |
| 自己管 IRQ 号 | `gpiod_to_irq(desc)` | 由控制器决定能否映射，返回 virq 或负错误码 |

方向用 `enum gpiod_flags` 一次性描述：`GPIOD_IN`、`GPIOD_OUT_LOW`、`GPIOD_OUT_HIGH`、`GPIOD_ASIS`，以及开漏变体。新代码里“申请后再单独改方向”往往不是必要的；初始电平在申请时就确定，能避免先输出默认电平再改方向造成的短暂毛刺。对低有效引脚的开关操作，应通过 `gpiod_set_value()` 传逻辑值；只有确实要观察物理电平时才使用 `gpiod_get_raw_value()` 与 `gpiod_set_raw_value()`。{{src:kernel-gpio-consumer}}

## 上下文决定 API：睡眠 GPIO、去抖与中断

descriptor API 分为两组：`gpiod_get_value()`/`gpiod_set_value()` 以及 `*_cansleep` 变体。区别不在功能，而在“能不能睡”。接在 I2C/SPI GPIO 扩展器上的引脚，每次读写都要发总线消息并等待，显然不能在硬中断里执行；这类控制器把 `can_sleep` 设为真，消费者必须用 `gpiod_get_value_cansleep()`、`gpiod_set_value_cansleep()`，并且只在进程上下文或线程化中断里调用。gpiolib 在非 cansleep 路径上会对 `can_sleep` 的控制器触发 `WARN_ON`，所以“能编译、偶尔能跑”不代表上下文正确。{{src:kernel-gpio-consumer}}{{src:kernel-gpio}}

`gpiod_to_irq()` 把已申请的 GPIO 映射为 virq，失败返回负错误码；它本身不允许睡眠，也不保证任何 GPIO 都能产生中断。调用前应先把线设成输入（`GPIOD_IN`），并且只能在 `gpiod_to_irq()` 的结果上调用 `request_*irq()`，不要把 GPIO 编号或控制器 hwirq 直接当 IRQ 号。触发类型来自硬件侧：`GPIO_ACTIVE_LOW` 只是逻辑值的折算，并不会把下降沿自动改成上升沿；设备树里写 `interrupts` 或驱动传 `IRQF_TRIGGER_FALLING` 时，要按原理图上的真实边沿和控制器能力来。{{src:kernel-gpio-consumer}}

去抖（debounce）不是 gpiolib 的统一特性。驱动可以先调用 `gpiod_set_debounce()` 请求控制器做硬件去抖，但并非所有控制器都实现；失败时通常需要回退到软件定时器或延迟工作。内核的 `gpio-keys` 驱动就是这种两层策略：先尝试 `gpiod_set_debounce()`，返回错误才使用定时器，并且根据 `gpiod_cansleep()` 选择 hrtimer 或普通 timer。{{src:w5-gpio-keys}} 下面这个消费者骨架把可选 LED、输入按键、线程化中断与可睡眠访问放在了一起：

```c title="drivers/misc/demo_button.c（消费者骨架，硬件相关处为假定）"
// SPDX-License-Identifier: GPL-2.0
#include <linux/gpio/consumer.h>
#include <linux/interrupt.h>
#include <linux/module.h>
#include <linux/mod_devicetable.h>
#include <linux/platform_device.h>

struct demo_btn {
	struct gpio_desc *led;
	struct gpio_desc *button;
	int irq;
};

static irqreturn_t demo_btn_thread(int irq, void *data)
{
	struct demo_btn *btn = data;
	int pressed = gpiod_get_value_cansleep(btn->button);

	/* GPIO_ACTIVE_LOW 已折算：1 表示“有效/按下” */
	if (btn->led)
		gpiod_set_value_cansleep(btn->led, pressed);
	return IRQ_HANDLED;
}

static int demo_btn_probe(struct platform_device *pdev)
{
	struct device *dev = &pdev->dev;
	struct demo_btn *btn;
	int ret;

	btn = devm_kzalloc(dev, sizeof(*btn), GFP_KERNEL);
	if (!btn)
		return -ENOMEM;

	/* 可选 LED：DTS 没有 led-gpios 时返回 NULL，不是错误 */
	btn->led = devm_gpiod_get_optional(dev, "led", GPIOD_OUT_LOW);
	if (IS_ERR(btn->led))
		return dev_err_probe(dev, PTR_ERR(btn->led), "get led gpio\n");

	btn->button = devm_gpiod_get(dev, "button", GPIOD_IN);
	if (IS_ERR(btn->button))
		return dev_err_probe(dev, PTR_ERR(btn->button), "get button gpio\n");

	/* 控制器支持硬件去抖就交给它；失败时生产代码应回退到定时器 */
	ret = gpiod_set_debounce(btn->button, 20000);	/* 20 ms，教学值 */
	if (ret)
		dev_info(dev, "hardware debounce unavailable: %d\n", ret);

	btn->irq = gpiod_to_irq(btn->button);
	if (btn->irq < 0)
		return btn->irq;

	ret = devm_request_threaded_irq(dev, btn->irq, NULL, demo_btn_thread,
					IRQF_TRIGGER_FALLING | IRQF_ONESHOT,
					dev_name(dev), btn);
	if (ret)
		return dev_err_probe(dev, ret, "request button irq\n");

	platform_set_drvdata(pdev, btn);
	return 0;
}

static void demo_btn_remove(struct platform_device *pdev)
{
	/* devm 资源随解绑释放；v6.18 的 platform_driver.remove 返回 void */
}

static const struct of_device_id demo_btn_of_match[] = {
	{ .compatible = "acme,demo-button" },	/* 教学示例 */
	{ }
};
MODULE_DEVICE_TABLE(of, demo_btn_of_match);

static struct platform_driver demo_btn_driver = {
	.probe = demo_btn_probe,
	.remove = demo_btn_remove,
	.driver = {
		.name = "demo-button",
		.of_match_table = demo_btn_of_match,
	},
};
module_platform_driver(demo_btn_driver);
MODULE_LICENSE("GPL");
```

这段代码有三处值得对照自己的驱动检查：其一，`devm_gpiod_get_optional()` 的 `NULL` 与 `ERR_PTR` 分开处理；其二，线程化 handler 中统一用 `*_cansleep` 访问，因为按键可能接在会睡眠的 GPIO 扩展器上，也避免在非线程上下文睡眠；其三，`IRQF_TRIGGER_FALLING` 描述的是物理下降沿，与 `GPIO_ACTIVE_LOW` 的逻辑语义不是一回事，示例假定按键按下时把引脚拉低。真正产品更推荐直接使用 `gpio-keys`，把按键映射交给设备树，而非为新按键重写一个 input 驱动（见[第 19 章](#/chapter/19-input-iio)）。

## 控制器驱动：把寄存器包装成 gpio_chip

消费者看到的是 descriptor，提供者要实现的是 `struct gpio_chip`。它需要填写控制器元数据：`label`、`parent`、`owner`、`ngpio`，并把 `base` 设为 `-1` 让 gpiolib 动态分配起始编号；然后实现回调：`direction_input()`、`direction_output()`、`get()`、`set()`，可选 `get_multiple()`/`set_multiple()`（一次读写一组位，适合数据总线）、`set_config()`（偏置、开漏等）与 `request()`/`free()`。控制器通过 `devm_gpiochip_add_data()` 挂进 gpiolib，私有数据用 `gpiochip_get_data()` 取回。{{src:kernel-gpio-driver}}

```c title="drivers/gpio/demo-gpio.c（控制器核心回调，寄存器值为教学假定）"
#include <linux/gpio/driver.h>
#include <linux/io.h>
#include <linux/mod_devicetable.h>
#include <linux/platform_device.h>

#define DEMO_GPIO_NR	32
/* 偏移与位定义仅为示例，必须替换为数据手册中的真实值 */
#define DEMO_REG_DIR	0x00
#define DEMO_REG_OUT	0x04
#define DEMO_REG_IN	0x08

struct demo_gpio {
	struct gpio_chip gc;
	void __iomem *base;
};

static int demo_gpio_get(struct gpio_chip *gc, unsigned int off)
{
	struct demo_gpio *d = gpiochip_get_data(gc);

	return !!(readl(d->base + DEMO_REG_IN) & BIT(off));
}

static int demo_gpio_set(struct gpio_chip *gc, unsigned int off, int val)
{
	struct demo_gpio *d = gpiochip_get_data(gc);
	u32 v = readl(d->base + DEMO_REG_OUT);

	v = val ? (v | BIT(off)) : (v & ~BIT(off));
	writel(v, d->base + DEMO_REG_OUT);
	return 0;
}

static int demo_gpio_direction_input(struct gpio_chip *gc, unsigned int off)
{
	struct demo_gpio *d = gpiochip_get_data(gc);

	writel(readl(d->base + DEMO_REG_DIR) & ~BIT(off), d->base + DEMO_REG_DIR);
	return 0;
}

static int demo_gpio_direction_output(struct gpio_chip *gc, unsigned int off, int val)
{
	struct demo_gpio *d = gpiochip_get_data(gc);

	demo_gpio_set(gc, off, val);	/* 先定输出值再使能输出，具体顺序看硬件 */
	writel(readl(d->base + DEMO_REG_DIR) | BIT(off), d->base + DEMO_REG_DIR);
	return 0;
}

static int demo_gpio_probe(struct platform_device *pdev)
{
	struct device *dev = &pdev->dev;
	struct demo_gpio *d;

	d = devm_kzalloc(dev, sizeof(*d), GFP_KERNEL);
	if (!d)
		return -ENOMEM;
	d->base = devm_platform_ioremap_resource(pdev, 0);
	if (IS_ERR(d->base))
		return PTR_ERR(d->base);

	d->gc.label = dev_name(dev);
	d->gc.parent = dev;
	d->gc.owner = THIS_MODULE;
	d->gc.base = -1;	/* 由 gpiolib 动态分配 base */
	d->gc.ngpio = DEMO_GPIO_NR;
	d->gc.can_sleep = false;	/* MMIO 控制器可在原子上下文访问 */
	d->gc.get = demo_gpio_get;
	d->gc.set = demo_gpio_set;
	d->gc.direction_input = demo_gpio_direction_input;
	d->gc.direction_output = demo_gpio_direction_output;
	d->gc.request = gpiochip_generic_request;	/* 让 pinctrl 参与申请 */
	d->gc.free = gpiochip_generic_free;

	return devm_gpiochip_add_data(dev, &d->gc, d);
}
```

控制器还能上报中断。此时关键结构不是 `gpio_chip` 的某个独立字段，而是嵌在里面的 `struct gpio_irq_chip irq`。gpiolib 的 IRQ 辅助层会在 `devm_gpiochip_add_data()` 时基于这块 `gpio_irq_chip` 建立 irq_domain，把 GPIO 偏移（hwirq）映射为 virq；`gpiod_to_irq()` 只是沿这条映射取号。控制器驱动要提供 `irq_chip` 的 mask/unmask/set_type 等回调，告诉辅助层级联到哪个父中断，并在父中断处理函数里读取自己的挂起状态、逐个调用 `generic_handle_domain_irq()`。{{src:kernel-gpio-driver}}{{src:kernel-irq-domain}}

```c title="gpio_irq_chip 接线骨架（省略 mask/unmask/set_type 的实现）"
/* 与文档一致：irq_chip 建议声明为 const，并带 IRQCHIP_IMMUTABLE 与资源辅助回调 */
static const struct irq_chip demo_gpio_irq_chip = {
	.name		= "demo-gpio",
	.irq_mask	= demo_irq_mask,	/* 写硬件屏蔽位 + gpiochip_disable_irq() */
	.irq_unmask	= demo_irq_unmask,	/* gpiochip_enable_irq() + 写硬件使能位 */
	.irq_set_type	= demo_irq_set_type,	/* 配置边沿/电平，按硬件能力返回 */
	.flags		= IRQCHIP_IMMUTABLE,
	GPIOCHIP_IRQ_RESOURCE_HELPERS,
};

/* 在 devm_gpiochip_add_data() 之前调用；父中断来自设备树 interrupts */
static int demo_gpio_irq_setup(struct platform_device *pdev, struct demo_gpio *d)
{
	struct gpio_irq_chip *girq = &d->gc.irq;
	int parent_irq = platform_get_irq(pdev, 0);

	if (parent_irq < 0)
		return parent_irq;	/* 没有中断能力的控制器可以跳过本段 */

	gpio_irq_chip_set_chip(girq, &demo_gpio_irq_chip);
	girq->parent_handler = demo_gpio_parent_irq;	/* 读挂起位并分发 */
	girq->num_parents = 1;
	girq->parents = devm_kcalloc(&pdev->dev, 1, sizeof(*girq->parents),
				     GFP_KERNEL);
	if (!girq->parents)
		return -ENOMEM;
	girq->parents[0] = parent_irq;
	girq->default_type = IRQ_TYPE_NONE;
	girq->handler = handle_bad_irq;
	return 0;
}
```

这段接线里最容易被忽略的是边界：原子上下文里的 `irq_chip` 回调不能睡眠；若控制器挂在 I2C/SPI 上，就需要线程化中断与 `can_sleep = true` 的配合，由 gpiolib 的嵌套线程化路径处理。另一个边界是 `gpiod_to_irq()` 返回的 virq 属于该 irq_domain 的映射，消费者只应把它交给 `request_*irq()`，不要拿 hwirq 做算术。{{src:kernel-gpio-driver}}{{src:kernel-irq-domain}}

## 无硬件验证：gpio-sim 的用法与边界

没有板子时，gpio-sim 可以提供真实的 `gpio_chip`、`gpiod` 生命周期与 irq_sim 中断域，适合验证方向、电平、去抖与中断语义。它通过 configfs 创建：先建一个设备目录，再建 bank 并设置 `num_lines`，可选建 `line<offset>` 设置名称，最后写 `live=1` 才真正实例化；`live=0` 会销毁。{{src:kernel-gpio-sim}}

```bash title="用 configfs 创建 gpio-sim 并模拟按键电平"
modprobe gpio-sim
# 若系统尚未挂载：mount -t configfs none /sys/kernel/config

mkdir /sys/kernel/config/gpio-sim/gpio-sim.0
mkdir /sys/kernel/config/gpio-sim/gpio-sim.0/bank0
echo 8 > /sys/kernel/config/gpio-sim/gpio-sim.0/bank0/num_lines
mkdir /sys/kernel/config/gpio-sim/gpio-sim.0/bank0/line0
echo "sim-button" > /sys/kernel/config/gpio-sim/gpio-sim.0/bank0/line0/name
echo 1 > /sys/kernel/config/gpio-sim/gpio-sim.0/live

gpioinfo | grep -i -A9 sim		# 找到实际 gpiochipN 与 line0
SIM=$(find /sys/devices/platform/gpio-sim.0 -type d -name sim_gpio0 | head -n1)
echo pull-up > "$SIM/pull"		# 输入线被上拉，value 读为 1
cat "$SIM/value"
echo pull-down > "$SIM/pull"		# 产生下降沿；已申请中断的消费者会收到
```

这里的 `pull` 是可写属性：写 `pull-up`/`pull-down` 会改变仿真输入线的值，并按已配置的触发类型置起 pending 中断；`value` 在 v6.18 中是只读的，写入会返回 `-EPERM`，不要把它当 gpioset 用。另外，gpio-sim 在 v6.18 中设置 `can_sleep = true`：消费者若用非 cansleep 的 `gpiod_get_value()` 访问它，gpiolib 会发出 `WARN_ON`。这反而是个很好的练习：把上面的消费者驱动接到 gpio-sim 的线，用线程化中断与 cansleep 访问验证通过；再故意改成非 cansleep，观察内核告警。{{src:w5-gpio-sim-src}}{{src:kernel-gpio-sim}}

:::lab[无硬件实验建议]
把 `demo_button` 的 `button-gpios` 换成一个 DT overlay 或测试平台设备，指向 gpio-sim 的 line0；在另一个终端循环写 `pull-down`/`pull-up`，用 `evtest` 或 `dmesg` 观察中断线程打印。再写 `live=0` 验证 consumer 是否在移除时正确释放（`gpioinfo` 中不再显示 used）。注意：gpio-sim 不验证 pinmux 与真实电气，涉及这两者的问题仍需上板确认。
:::

## 排障视角：现象、假设与观测点

GPIO 问题的现象常常一样：“没反应”。不要从改寄存器开始，先把观测点按层排好：

| 现象 | 优先怀疑 | 观测点与判据 |
| --- | --- | --- |
| `devm_gpiod_get()` 返回 `-EBUSY` | 线已被占用、被 hog、或 pinmux 归属冲突 | `gpioinfo` 的 `used by`；`/sys/kernel/debug/gpio`；`pinctrl` 下 `pinmux-pins` |
| `probe` 反复 `-EPROBE_DEFER` | GPIO 控制器尚未注册，或 consumer 的 DT 节点先被 probe | `dmesg` 中的 deferral 栈；确认 controller 的 `compatible` 已匹配、驱动已加载 |
| 读到的电平与万用表相反 | active-low 标记与接线不一致，或误用 raw 接口 | `gpioinfo` 的 `active-low` 标记；比较 `gpiod_get_value()` 与 `gpiod_get_raw_value()` |
| 内核报 `sleeping function called from invalid context` 或 gpiolib WARN | 对 `can_sleep` 控制器使用了非 cansleep 接口 | 调用上下文是否硬中断；`gpiod_cansleep()`；改用 cansleep 并把慢访问移到线程化 handler |
| 中断计数为 0 | 引脚没有中断能力，触发类型不对，或父中断未接入 | `gpiod_to_irq()` 返回值；`/proc/interrupts`；`irq_chip` 的 mask/unmask 与父中断号 |

还有一个容易误判的点：`gpiod_to_irq()` 成功不代表 request 一定成功，也不代表会来中断；控制器可能在 probe 时才发现缺父中断或引脚不支持中断。此时错误码应原样向上传递（`dev_err_probe()` 会记录 deferral），不要把它吞成“可选功能”。

## 设计取舍：把板级描述留在板级

pinctrl state 的价值在于“把板级连线与电气选择从驱动里拿出来”。同一个 I2C 控制器驱动可以跑在多块板子上，差异只存在于 `pinctrl-0` 指向的 state 与引脚配置里；驱动本身不必知道某个引脚是 Pin 12 还是 Pin 37。只有在 runtime 真的需要在多个复用方案之间切换时，才把 pinctrl handle 写进驱动。{{src:kernel-pinctrl}}

descriptor API 与 devm 的组合，则把“资源所有权”与“设备生命周期”绑定：取 line 失败就返回错误，解绑时自动释放，不需要在每个错误分支里手写 goto 的收尾序列。legacy 整数 API 仍然存在于旧代码里，但它不是新驱动的合理选择；如果维护旧代码，迁移时优先改成 `devm_gpiod_get*()`，并补上 active-low 与 optional 的正确语义。{{src:kernel-gpio-consumer}}

在控制器侧，优先使用 gpiolib 的 `gpio_irq_chip` 辅助框架而不是自己拼 irq_domain；把 `can_sleep` 与中断处理方式（链式/线程化）如实标清楚；如果引脚需要 pinctrl 协作，接上 `gpiochip_generic_request/free`。`gpio-sim` 是很好的回归测试工具，但它模拟不了 pinmux、电气与真实时序——这三类问题永远要回到数据手册与板卡。{{src:kernel-gpio-driver}}{{src:kernel-gpio-sim}}

:::insight[为什么是 descriptor 而不是编号]
裸机的引脚号是硬件地址的一部分，稳定且唯一；Linux 的 GPIO 编号却是动态资源，且不同控制器可能重叠、可能热插拔。descriptor 把“哪根线”变成对象身份，把“能不能用”变成所有权检查，把“低有效/开漏”变成属性。代价是驱动多了一层指针与生命周期管理，换来的却是可移植性、可诊断性和跨控制器的一致性——这正是设备模型想为所有子系统提供的东西。{{src:kernel-gpio}}
:::

:::takeaway[本章速记]
- pinmux 选功能、pinconf 管电气、gpiolib 管所有权与方向、irqchip 管中断映射；四层都成立，GPIO 才真正可用。
- `pinctrl-names` 的 `default` 由设备核心在 probe 前自动应用；`sleep`/`idle` 交给 PM，运行时切换才用 `pinctrl_select_state()`。
- 新代码用 `devm_gpiod_get()`/`devm_gpiod_get_optional()` 与 `GPIOD_*` 标志；active-low 由 gpiolib 折算，中断触发仍按物理边沿描述。
- 可能睡眠的 GPIO 必须用 `*_cansleep`；`gpiod_to_irq()` 不睡眠，返回 virq；去抖优先交给控制器，不支持时软件回退。
- 控制器用 `gpio_chip` 注册，用 `gpio_irq_chip` 接 irq_domain；没有硬件时用 gpio-sim 验证所有权、电平与中断语义。

下一章把同一套“控制器驱动—设备驱动”的分工放到 I2C、SPI 与 regmap 上：这一次，描述符换成了 `i2c_client`/`spi_device`，寄存器访问还会再多一层缓存与总线抽象。
:::
