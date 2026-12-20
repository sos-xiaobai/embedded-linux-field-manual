同一份内核镜像，怎样同时支持 A 板和 B 板？板上有一颗 I2C 传感器，它挂在哪个控制器、地址是多少、复位脚接在哪个 GPIO、中断用哪根线、供电来自哪个 regulator——裸机时代，这些答案通常写在外设初始化函数里；在 Linux 里，它们被搬到一份数据里，由引导程序连同内核一起交给系统。这份数据就是设备树（Device Tree，DT）。

设备树经常被误称为“配置文件”。它确实用文本描述硬件，但它不是给某个驱动读的键值表：它是固件与操作系统之间关于“硬件长什么样”的约定，内核依据它创建设备、匹配驱动、分配资源；它一旦被人和代码依赖，就必须像 ABI 一样维护{{src:dt-spec}}{{src:w1-dt-usage-model}}。本章从 DTS 语法开始，建立“节点与属性如何变成驱动手里的资源”的完整链条，再讨论 binding、匹配、pinctrl/时钟/regulator，以及 dtc 校验与 overlay 的适用边界。

## 一张图：从 DTS 到 probe 的资源链

先看全景。DTS 是文本源文件，经预处理与 `dtc` 编译成 DTB；引导程序把 DTB 交给内核；内核展开节点，按总线规则创建设备；设备与驱动通过 `compatible` 匹配后进入 `probe()`，驱动再用资源 API 取得寄存器、IRQ、时钟、GPIO 与电源。

:::diagram[一份硬件描述的旅程：从 DTS 到 probe]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>DTS + 头文件</strong><span>节点、属性、宏与标签</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>DTB</strong><span>预处理后由 dtc 编译</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>内核建 device</strong><span>展开节点，按总线填充</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>匹配</strong><span>compatible ↔ of_match_table</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>probe 取资源</strong><span>reg、IRQ、clk、gpio、regulator</span></div>
</div>
:::

设备树最常被消费的几类属性，正好对应驱动最常申请的资源。先建立这张对照表，后面读 DTS 时就知道每一行在“喂”哪个 API：

| DT 中的表达 | 依赖的 provider 侧约定 | 消费者驱动通常拿到什么 |
| --- | --- | --- |
| `reg` | 父节点的 `#address-cells`、`#size-cells` | 一段 MMIO 或总线地址/长度，映射成 `void __iomem *` 或 platform resource |
| `interrupts` 与 `interrupt-parent` | 中断控制器的 `#interrupt-cells` | 一个 Linux IRQ 号，用于申请中断 |
| `clocks` 与 `clock-names` | 时钟控制器的 `#clock-cells` | `struct clk *`，可 prepare/enable |
| `reset-gpios` 等 `*-gpios` | GPIO 控制器的 `#gpio-cells` | `struct gpio_desc *`，方向与有效电平已解码 |
| `vdd-supply` 等 `*-supply` | regulator 驱动 | `struct regulator *` 或直接使能的结果 |
| `pinctrl-0` 与 `pinctrl-names` | pinctrl 控制器及状态子节点 | 驱动核心自动应用 default 状态，或驱动手动切换 |

注意这张表的两边：左边是 DT 写法，右边是驱动 API，中间还隔着“provider 的声明”。例如 `clocks = <&clk 2>` 能否成立，取决于 `clk` 节点声明了 `#clock-cells = <1>` 并且时钟驱动已注册；`interrupts = <17 IRQ_TYPE_LEVEL_LOW>` 的 cell 数量，取决于中断控制器声明的 `#interrupt-cells`。设备树只写“引用”，provider 决定“怎么解释这个引用”。

:::bridge[从手动配置寄存器到声明资源]
裸机里，你会在初始化函数里手写引脚复用、打开时钟、配置中断、把外设地址定义成宏；顺序和所有权都由你决定。Linux 里，这些“资源由谁提供”的事实先写进设备树：外设节点引用时钟、GPIO、中断控制器与 regulator；驱动在 `probe()` 中按名字把这些资源取出来、使能、使用。你不再替所有设备安排初始化顺序，而是声明依赖，让内核在依赖就绪后调用你。代价是必须理解 provider 的 cell 约定与框架 API，收益是同一份驱动可以在不同板卡上复用。
:::

## 数据模型：节点、属性与 cell

设备树是一棵有根树。根用 `/` 表示，节点可以带标签（label）与单元地址（unit address），属性是节点里的键值对。属性值有几种基本形态：字符串（`"acme,acme-uart"`）、由 32 位 cell 组成的数组（`<0x0 0x10004000>`）、空属性（布尔真值，如 `interrupt-controller;`）、以及对其他节点的引用（`&intc`）{{src:dt-spec}}。

有两组“元属性”决定了子节点该怎么解释：`#address-cells` 和 `#size-cells`。它们不是给当前节点用的，而是给**它的子节点**用的：子节点的 `reg` 属性由“若干地址 cell + 若干大小 cell”组成{{src:dt-spec}}。例如父节点声明 1 个地址 cell、0 个大小 cell，I2C 子设备就只写一个地址：

```dts title="cell 宽度由父节点决定"
i2c0: i2c@10004000 {
	#address-cells = <1>;
	#size-cells = <0>;

	sensor@48 {
		reg = <0x48>;
	};
};
```

如果把 `#address-cells` 改成 2，`reg` 就必须写成两个 cell，否则 `dtc` 会报告格式问题，或者被 schema 校验拒绝。64 位平台常用 `<2>` 表示 64 位物理地址；但 I2C、SPI 这类“地址”只是设备地址的总线，子节点常常用 `<1>`/`<0>`。**cell 数量不是风格问题，而是 provider 与 consumer 之间的约定**。

`compatible` 是另一个核心属性。它是一个字符串列表，按“最具体到最通用”排序，例如根节点可以写 `"acme,acme-board", "acme,acme-soc"`；内核用这些字符串识别平台，驱动用它们决定是否匹配{{src:w1-dt-usage-model}}。`compatible` 的每个字符串都要在某处被文档化；DT 的 usage model 明确指出，出现在 `compatible` 里的值必须有对应的 binding 文档{{src:w1-dt-usage-model}}。这不是形式主义：没有 binding 的 `compatible` 没有属性契约，驱动无法据此安全地解析节点。

标签与 **phandle** 是设备树里“跨节点引用”的机制。给节点起一个标签（如 `clk: clock-controller@10001000`），其他节点写 `&clk`，`dtc` 会把它解析成该节点的 phandle 数值引用。phandle 让设备树可以表达“这个设备用哪个中断控制器、哪个时钟、哪个 GPIO、哪个 regulator”这类不属于树形父子关系的连接{{src:dt-spec}}。配合 provider 的 `#clock-cells`、`#gpio-cells`、`#interrupt-cells`，一个引用后面还能带若干个参数；例如 `<&gpio0 12 GPIO_ACTIVE_LOW>` 中的 `12` 与 `GPIO_ACTIVE_LOW` 就是 GPIO 控制器定义的 cell 参数。

`status` 控制节点是否启用。`status = "okay"` 或缺少 `status` 时节点被视为可用；`status = "disabled"` 的节点会在设备填充阶段被跳过。设备树规范还定义了其他状态值，但日常最常打交道的是这两个{{src:dt-spec}}{{src:w1-of-platform}}。`chosen` 与 `aliases` 则是两类特殊节点：`chosen` 用于从固件向操作系统传递启动参数与标准输出路径，`aliases` 为若干设备提供短名字；它们不是需要驱动的硬件设备。

DTS 源文件在进 `dtc` 之前会先经过预处理器，因此可以使用 `#include <dt-bindings/...>` 引入 GPIO 有效电平、IRQ 类型等常量。上一章讲过内核构建会先调用宿主编译器做预处理，再由 `dtc` 编译；单独拿 `dtc` 编译带 `#include` 的 DTS 时需要自行处理这一步{{src:w1-kbuild-dtbs}}。

## 一份完整教学 DTS：从节点到资源

下面把一块虚构的 `acme` 板子写完整：它有一个中断控制器、时钟控制器、GPIO 控制器、pinctrl、一个固定 3.3V regulator、一个 I2C 控制器（下面挂传感器）和一个 UART。**这是一份教学示例**：`acme` 不是内核中的真实厂商，`acme,acme-*` 不是已有 binding，所有地址、时钟索引、GPIO 号、中断号以及引脚名都是假定的；真实产品必须按数据手册编写，并为新的 `compatible` 提交 binding 与评审。示例中真实存在的通用 binding 只有 `simple-bus`、`regulator-fixed` 以及 `dt-bindings` 头文件里的宏。

```dts title="acme-board.dts（完整教学示例；acme 非真实 binding）"
/dts-v1/;

#include <dt-bindings/gpio/gpio.h>
#include <dt-bindings/interrupt-controller/irq.h>

/ {
	compatible = "acme,acme-board", "acme,acme-soc";
	#address-cells = <2>;
	#size-cells = <2>;

	aliases {
		serial0 = &serial0;
	};

	chosen {
		stdout-path = "serial0:115200n8";
	};

	memory@80000000 {
		device_type = "memory";
		reg = <0x0 0x80000000 0x0 0x20000000>;
	};

	intc: interrupt-controller@10000000 {
		compatible = "acme,acme-intc";
		#interrupt-cells = <2>;
		interrupt-controller;
		reg = <0x0 0x10000000 0x0 0x1000>;
	};

	clk: clock-controller@10001000 {
		compatible = "acme,acme-clk";
		#clock-cells = <1>;
		reg = <0x0 0x10001000 0x0 0x1000>;
	};

	gpio0: gpio@10002000 {
		compatible = "acme,acme-gpio";
		gpio-controller;
		#gpio-cells = <2>;
		reg = <0x0 0x10002000 0x0 0x1000>;
	};

	reg_3v3: regulator-3v3 {
		compatible = "regulator-fixed";
		regulator-name = "vcc3v3";
		regulator-min-microvolt = <3300000>;
		regulator-max-microvolt = <3300000>;
		regulator-always-on;
	};

	soc {
		compatible = "simple-bus";
		#address-cells = <2>;
		#size-cells = <2>;
		ranges;
		interrupt-parent = <&intc>;

		pinctrl: pinctrl@10003000 {
			compatible = "acme,acme-pinctrl";
			reg = <0x0 0x10003000 0x0 0x1000>;

			uart0_pins: uart0-pins {
				pins = "PA0", "PA1";
				function = "uart0";
			};

			i2c0_pins: i2c0-pins {
				pins = "PB0", "PB1";
				function = "i2c0";
				bias-pull-up;
			};
		};

		i2c0: i2c@10004000 {
			compatible = "acme,acme-i2c";
			reg = <0x0 0x10004000 0x0 0x1000>;
			interrupts = <23 IRQ_TYPE_LEVEL_HIGH>;
			clocks = <&clk 2>;
			clock-names = "pclk";
			pinctrl-names = "default";
			pinctrl-0 = <&i2c0_pins>;
			#address-cells = <1>;
			#size-cells = <0>;
			status = "okay";

			sensor@48 {
				compatible = "acme,acme-sensor";
				reg = <0x48>;
				vdd-supply = <&reg_3v3>;
				reset-gpios = <&gpio0 12 GPIO_ACTIVE_LOW>;
				interrupts = <17 IRQ_TYPE_EDGE_FALLING>;
			};
		};

		serial0: serial@10005000 {
			compatible = "acme,acme-uart";
			reg = <0x0 0x10005000 0x0 0x100>;
			interrupts = <24 IRQ_TYPE_LEVEL_HIGH>;
			clocks = <&clk 4>, <&clk 5>;
			clock-names = "baud", "apb";
			pinctrl-names = "default";
			pinctrl-0 = <&uart0_pins>;
			status = "okay";
		};
	};
};
```

逐块看这份 DTS 在表达什么：

- 根节点声明了 `#address-cells = <2>`、`#size-cells = <2>`，所以顶层 `reg` 与 `ranges` 都按 2 个地址 cell、2 个大小 cell 解释。`memory@80000000` 的 `reg = <0x0 0x80000000 0x0 0x20000000>` 表示地址 `0x80000000`、大小 `0x20000000`；这是示例值，不是任何真实板卡的内存布局。
- `aliases` 把 `serial0` 指向 UART 节点，`chosen` 的 `stdout-path` 才能用 `serial0:115200n8` 这种“别名 + 选项”的写法。若没有 alias，只能写完整路径。
- 五个 provider 各自声明了“消费者该怎么引用我”：`intc` 的 `#interrupt-cells = <2>`，`clk` 的 `#clock-cells = <1>`，`gpio0` 的 `#gpio-cells = <2>`，`pinctrl` 提供状态子节点，`reg_3v3` 是一个 regulator。`interrupt-controller;`、`gpio-controller;` 这类空属性是能力声明，不能省略。
- `soc` 是 `simple-bus`，有空的 `ranges;`，表示子节点地址与父总线地址一一对应；`interrupt-parent = <&intc>` 写在 `soc` 上，会被所有后代节点继承。因此 `i2c0`、`serial0` 与 `sensor` 的 `interrupts` 都交给 `intc` 解析。
- `i2c0` 的 `interrupts = <23 IRQ_TYPE_LEVEL_HIGH>` 是给 `intc` 的两个 cell；`clocks = <&clk 2>` 是“phandle + 1 个参数”；`pinctrl-0 = <&i2c0_pins>` 引用一个 pinctrl 状态；`#address-cells = <1>`、`#size-cells = <0>` 让它的子节点 `sensor@48` 能写 `reg = <0x48>`。
- `sensor@48` 的 `vdd-supply` 由一个真实存在的 `regulator-fixed` 节点提供；`reset-gpios = <&gpio0 12 GPIO_ACTIVE_LOW>` 在引用 GPIO 时带上 flags，驱动程序拿到的“有效/无效”语义会按低有效翻转；它的 `interrupts` 只有两个 cell，且没有写 `interrupt-parent`，因为从 `soc` 继承。
- `serial0` 有两个时钟，因此 `clocks` 与 `clock-names` 一一对应：索引 0 是 `"baud"`，索引 1 是 `"apb"`。顺序错位时，驱动按名字取到的时钟就不是你以为的那一个。
- `pinctrl` 子节点里的 `pins`、`function`、`bias-pull-up` 是 **acme 教学 pinctrl 的示意写法**；真实 pinctrl binding 的子节点属性由厂商定义（常见形式包括自定义 pin 配置数组），不能照搬。`reset-gpios` 的 12 号脚、中断号 17/23/24、时钟索引 2/4/5 同样是假定值。

## binding：内核与固件之间的 ABI

**binding** 是对“某个 `compatible` 的节点应该长什么样”的完整契约：必选属性、可选属性、每个属性的类型与取值约束、子节点结构、phandle 的顺序与含义，以及示例。它在内核源码树里通常以 YAML/JSON Schema 形式放在 `Documentation/devicetree/bindings/` 下；具体设备的 binding 要先查这里，而不是从某个驱动代码里猜{{src:kernel-dt-bindings}}。

为什么说 binding 是 ABI？因为 DTB 与内核可以分别升级：固件里的旧 DTB 可能被新内核读取，新 DTB 也可能交给较旧的内核。内核文档对 DT ABI 的表述是：稳定的 binding 意味着新内核不会在旧设备树上出错，但 binding 并非永远冻结；可以在不破坏兼容性的前提下新增属性，并在属性缺失时保持旧行为；若确实需要不兼容的修改，就必须同时更改 `compatible`，让驱动同时支持新旧字符串{{src:w1-dt-abi}}。DT 的 ABI 影响范围还不止 Linux：其他读取设备树的开源项目也会依赖它{{src:kernel-dt-writing-bindings}}。

这带来几条具体的编写纪律{{src:kernel-dt-writing-bindings}}：

- `compatible` 要具体，不要用通配符或“设备家族名”代替具体型号；需要兼容旧设备时给出从具体到通用的 fallback 列表。
- 不要只为了“让某个驱动能实例化”而造节点；不要为了绕过 `compatible` 而添加本可由硬件推导的属性。
- `clocks`、`interrupts`、`resets` 等多个 phandle 的条目要有确定顺序；有多个条目时同时提供 `clock-names` 等名字，并保持约束一致。
- 不要把节点名当作稳定 ABI；需要跨节点引用时使用 phandle 或 `compatible`，节点名只在 binding 明确文档化时才可作为接口。
- binding 描述的是硬件能力，不是 Linux 驱动的策略；不要写“给 Linux 用”“本驱动需要”这类表述。

一个教学 binding 的骨架如下。它没有进入内核树，`maintainers`、`$id` 与文件名都只是示例；真正的提交需要遵循内核的 binding 评审流程并绑定真实维护者。`dt-schema` 工具链会把这类 YAML 转成校验规则：

```yaml title="acme,acme-sensor.yaml（教学 binding 骨架，非内核在册 binding）"
# SPDX-License-Identifier: (GPL-2.0-only OR BSD-2-Clause)
%YAML 1.2
---
$id: http://devicetree.org/schemas/iio/acme,acme-sensor.yaml#
$schema: http://devicetree.org/meta-schemas/core.yaml#

title: ACME teaching sensor

maintainers:
  - ACME Platform Team <platform@acme.example>

description: |
  Teaching example only. This is not an in-tree devicetree binding.

properties:
  compatible:
    const: acme,acme-sensor
  reg:
    maxItems: 1
  interrupts:
    maxItems: 1
  vdd-supply: true
  reset-gpios:
    maxItems: 1

required:
  - compatible
  - reg
  - vdd-supply

additionalProperties: false
```

校验工具链来自 `dt-schema` 项目{{src:dt-schema}}。它提供 `dt-doc-validate`、`dt-mk-schema`、`dt-validate` 等工具，用来校验 schema 本身与 DTS 实例是否符合 binding；内核 Kbuild 把常用入口包装成目标{{src:w1-dt-writing-schema}}：

- `make dt_binding_check`：用 meta-schema 校验 binding 文档本身。
- `make dtbs_check`：用编译出的 DTB 对照 binding 做校验；有错误的 schema 会被跳过，所以通常先跑 `dt_binding_check`。
- `DT_SCHEMA_FILES=...`：只跑指定 schema 文件或模式，适合改一个 binding 时加速迭代。

要让这些检查覆盖自定义的 `acme` binding，需要把 YAML 放进内核的 binding 目录、把 DTS 放进 `arch/arm64/boot/dts/` 并在 `Makefile` 中登记；示例中未展示这部分集成。真正的产品还要考虑跨版本兼容：新增一个可选属性时，驱动必须在属性缺失时按旧行为工作；删改既有属性的语义则只能通过新的 `compatible` 来区分{{src:w1-dt-abi}}。

## 从 compatible 到 probe：匹配过程

DTB 进入内核后，`of_platform_default_populate_init()` 会在启动的 `arch_initcall_sync` 阶段扫描设备树，为可用节点创建 platform device。它会跳过 `status = "disabled"` 的节点，并只沿默认总线（如 `simple-bus`、`simple-mfd`、`isa`、`arm,amba-bus`）继续向下展开{{src:w1-of-platform}}。这解释了两个常见现象：节点放在 `soc` 的 `simple-bus` 下才会被自动填充；把 `status` 从 `okay` 改成 `disabled`，设备就不会出现。I2C、SPI 等总线上的子节点则由对应总线核心在父控制器探测后创建 client，匹配方式仍是 `compatible` 与 `of_match_table`。

设备与驱动都注册到总线后，platform 总线的 `platform_match()` 按固定顺序尝试匹配{{src:w1-platform-match}}：先看 `driver_override`；然后做 OF 风格的 `of_driver_match_device()`（即比较 `compatible` 与驱动的 `of_match_table`）；再尝试 ACPI 匹配；然后看 `id_table`；最后回退到设备名与驱动名的字符串比较。对设备树设备来说，最常用、也最应该命中的就是 OF 匹配。下面的驱动骨架展示了这个环节：

```c title="acme_uart.c：platform 驱动如何被 compatible 匹配"
#include <linux/clk.h>
#include <linux/interrupt.h>
#include <linux/module.h>
#include <linux/of.h>
#include <linux/platform_device.h>

static const struct of_device_id acme_uart_of_match[] = {
	{ .compatible = "acme,acme-uart" },
	{ }
};
MODULE_DEVICE_TABLE(of, acme_uart_of_match);

static int acme_uart_probe(struct platform_device *pdev)
{
	struct device *dev = &pdev->dev;
	struct clk *baud_clk, *apb_clk;
	void __iomem *base;
	int irq;

	base = devm_platform_ioremap_resource(pdev, 0);
	if (IS_ERR(base))
		return PTR_ERR(base);

	irq = platform_get_irq(pdev, 0);
	if (irq < 0)
		return irq;

	baud_clk = devm_clk_get_enabled(dev, "baud");
	if (IS_ERR(baud_clk))
		return PTR_ERR(baud_clk);

	apb_clk = devm_clk_get_enabled(dev, "apb");
	if (IS_ERR(apb_clk))
		return PTR_ERR(apb_clk);

	/* 省略：按数据手册初始化 UART 寄存器、申请中断并注册端口 */
	dev_info(dev, "acme-uart mapped at %pR, irq %d\n", &pdev->resource[0], irq);
	return 0;
}

static struct platform_driver acme_uart_driver = {
	.probe = acme_uart_probe,
	.driver = {
		.name = "acme-uart",
		.of_match_table = acme_uart_of_match,
	},
};
module_platform_driver(acme_uart_driver);

MODULE_LICENSE("GPL");
MODULE_DESCRIPTION("ACME teaching UART platform driver");
```

这段代码里，`of_match_table` 中的 `"acme,acme-uart"` 必须与 DTS 的 `compatible` 完全一致；`.name = "acme-uart"` 只是最后的名称兜底，不能替代 OF 匹配。`probe()` 里的 `devm_platform_ioremap_resource(pdev, 0)` 取第 0 个 `reg` 资源并映射成虚拟地址；`platform_get_irq(pdev, 0)` 取第 0 个中断并映射为 Linux IRQ 号；`devm_clk_get_enabled(dev, "baud")` 按 `clock-names` 取时钟并使能。它们都使用 `devm_*` 版本，因此失败返回与资源释放由驱动核心兜底；真实驱动还要处理 `-EPROBE_DEFER`、注册中断与字符设备、以及卸载路径，这些分别在第 5、6、7、8 章展开{{src:kernel-platform}}。

还要注意 `of_match_table` 与 `compatible` 是一一对应的“互选”：节点存在、驱动没编进内核，就不会 probe；驱动在、节点 `compatible` 拼错或 `status` 关闭，也不会 probe；设备匹配成功但 `probe()` 返回 `-EPROBE_DEFER`，驱动核心会稍后重试。匹配失败不一定是错误——一个节点没有驱动，设备模型通常只是安静地留着这个设备。排障时，要区分“设备没建出来”“驱动没注册”“匹配不上”和“probe 里失败”这四种情况。

## pinctrl、clock、regulator：资源是相互依赖的

一个设备要工作，往往不止“寄存器地址对”。引脚必须先复用成正确的功能并配置电气属性，时钟必须先稳定并使能，电源必须先上电，复位要释放。设备树把这些依赖表达为对不同 provider 的引用，驱动则通过对应的内核框架获取资源。

**pinctrl** 负责引脚复用（pinmux）与引脚配置（pinconf）。消费者节点用 `pinctrl-names` 给状态命名（常见的是 `"default"`、`"sleep"`），用 `pinctrl-0`、`pinctrl-1` 等引用状态子节点。只提供 `default` 状态时，驱动核心会在 probe 之前自动应用它，驱动无需自己调用 pinctrl API；如果需要 `sleep`/`idle` 状态切换，驱动要在运行时显式切换或冻结状态{{src:kernel-pinctrl}}。引脚没复用是“probe 成功但无信号”的经典原因：驱动不会报错，因为寄存器访问本身没有失败，只是控制器收不到外部波形。

**clock** 由 Common Clock Framework（CCF）统一管理。provider 节点声明 `#clock-cells`，消费者用 `clocks` 与 `clock-names` 引用；CCF 用引用计数管理 prepare/enable，驱动通常用 `devm_clk_get_enabled()` 在 probe 中获取并使能，设备卸载时自动关闭{{src:kernel-clk}}。`clocks` 与 `clock-names` 的顺序必须严格对应；名字写错时 `devm_clk_get_enabled(dev, "baud")` 会返回 `-ENOENT`，而如果 provider 还没探测完，则可能是 `-EPROBE_DEFER`。

**regulator** 管理电源轨。消费者写 `vdd-supply = <&reg_3v3>` 这样的 `*-supply` 引用，用 `devm_regulator_get()` 取得句柄，再 `regulator_enable()`；也有 `devm_regulator_get_enable()` 这种一步到位的辅助函数；固定电源常用 `regulator-fixed` binding，并可用 `regulator-always-on` 表示无需显式关闭{{src:kernel-regulator}}。电压/电流范围与约束由 regulator provider 定义，消费者不应在驱动里硬编码一个与电源轨冲突的值。

**GPIO** 则以 `*-gpios` 属性出现，例如 `reset-gpios`。消费者调用 `devm_gpiod_get_optional(dev, "reset", GPIOD_OUT_HIGH)` 之类的接口，`con_id` 就是属性前缀去掉 `-gpios`；`GPIO_ACTIVE_LOW` 等 flags 已编码在 DT 中，驱动拿到的是逻辑值，不需要自己判断低有效{{src:kernel-gpio-consumer}}。`devm_gpiod_get_optional()` 适合“复位脚可有可无”的设计，拿不到时返回 `NULL` 而不是错误。

这些资源之间存在探测顺序：consumer 可能比 provider 先 probe。遇到 provider 尚未就绪，驱动应返回 `-EPROBE_DEFER`，由驱动核心延后重试；用 `dev_err_probe()` 记录错误还能让 deferred probe 的日志更干净。把所有资源都当成“随时可取”来写，是新手 probe 代码最常见的失败方式之一{{src:kernel-driver-model}}。

## dtc、校验与 overlay：把错误挡在上板之前

在源码树里，`make ARCH=arm64 dtbs` 会先对 DTS 做 C 预处理（`#include` 与宏在这一步展开），再调用 `dtc` 生成 DTB；当某个 DTB 被用作 overlay 的基底时，内核构建会为它加上 `-@` 以保留符号信息{{src:w1-kbuild-dtbs}}。单独使用 `dtc` 时，输入/输出格式由 `-I`/`-O` 指定，`-o` 指定输出文件；它还能把 DTB 反编译回 DTS，便于检查“最终进入内核的树”到底是什么样{{src:w1-dtc-man}}。常用命令如下：

```bash title="编译、反编译与校验 DTB"
make ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu- dtbs
make dt_binding_check DT_SCHEMA_FILES=acme,acme-sensor.yaml
make ARCH=arm64 dtbs_check DT_SCHEMA_FILES=acme,acme-sensor.yaml
dtc -I dtb -O dts -o board.decompiled.dts board.dtb
```

`dtc` 能发现语法错误、括号不匹配、重复的 unit address、`reg` 格式与父节点 cell 不匹配、未定义的引用等结构问题；但它不了解你的业务 binding，也不校验“这个属性是否允许出现”。`dtbs_check`（背后是 `dt-validate`）用 binding schema 做语义校验，`dt_binding_check` 则先确保 schema 自身合法{{src:w1-dt-writing-schema}}。两者结合，才能把大部分“编译能过、上板才发现”的问题挡在开发机上。`dtc` 默认还会报告一些风格警告，内核构建关闭了其中一部分噪声；做 binding 校验时不要用 `-f` 强行忽略错误。

**overlay** 是另一类工具：它允许在基础设备树之上追加或修改片段，而不重新编译整个 DTS。一个 overlay 源文件同样以 `/dts-v1/;` 开头，并加上 `/plugin/;`；它用 `&label` 或 `&{/path}` 指定目标节点，在 `__overlay__` 中写要增加的内容{{src:w1-dt-overlay-notes}}。例如给前面的 `i2c0` 追加一颗光传感器：

```dts title="light-sensor.dtso：给 i2c0 追加一个节点"
/dts-v1/;
/plugin/;

&i2c0 {
	light-sensor@39 {
		compatible = "acme,acme-light";
		reg = <0x39>;
		vdd-supply = <&reg_3v3>;
		status = "okay";
	};
};
```

要让 `&i2c0` 与 `&reg_3v3` 可解析，基础 DTB 必须保留符号信息（编译时带 `-@`）；否则只能改用 `target-path` 写绝对路径{{src:w1-dt-overlay-notes}}。在主机上用 `dtc` 编译出 `.dtbo`，再用 `fdtoverlay` 合并进基础 DTB：

```bash title="把 overlay 合并进基础 DTB"
dtc -@ -I dts -O dtb -o board.dtb board.dts
dtc -@ -I dts -O dtb -o light.dtbo light-sensor.dtso
fdtoverlay -i board.dtb -o board+light.dtb light.dtbo
```

`fdtoverlay` 的输入是基础 blob 与若干 overlay，输出合并后的 blob{{src:w1-fdtoverlay-man}}。这里的前提是 `board.dts` 已按内核构建的方式预处理过（含 `#include` 的 DTS 不能直接喂给 `dtc`）；用内核 `make dtbs` 生成 DTB 时会自动完成预处理，并为作为 overlay 基底的 DTB 加上 `-@`{{src:w1-kbuild-dtbs}}。在内核中，overlay 通过 `of_overlay_fdt_apply()` 应用、通过 `of_overlay_remove()` 移除；新增且启用的设备节点会被创建成设备，被禁用或移除的节点对应设备会被注销{{src:w1-dt-overlay-notes}}。U-Boot 的 FIT 也支持把若干 overlay 打包进配置，在启动时按需应用，适合“同一核心板接不同扩展板”的场景{{src:uboot-fit}}。

overlay 的能力有明确边界。对已经探测并绑定驱动的设备，修改其属性不会自动让它重新 probe 一遍；启动早期已经被消费的信息（如 `chosen` 中的命令行、内存布局、已经启用的时钟）也不能靠运行时 overlay 补救。内核文档还提醒：overlay 节点与应用后产生的节点指针生命周期受删除操作影响，notifier 或子系统不能长期保存指向 overlay 数据的指针{{src:w1-dt-overlay-notes}}。因此，**产品主配置更适合放在基础 DTS 中；overlay 更适合扩展板、可选模组、开发阶段的增量启用**，并且要与基础 DTB 的标签和结构保持版本配套。

:::warning[改了 DTS 却“没生效”，先确认 DTB 是否真的换了]
设备树问题最常见的假象是“源码改了，板子没变”：可能是 `make dtbs` 没重新执行、DTB 没被装进启动介质、FIT 里引用的还是旧 DTB、或者 overlay 没有应用到正确的基底上。先反编译启动用的 DTB，或读取运行中的 `/proc/device-tree`，确认最终交给内核的树里到底有没有你的修改；再排查驱动与匹配。不要直接修改 `/proc/device-tree`（它通常是只读的运行时视图），也不要把反编译结果当作源码去“热修”生产线。
:::

## 排障视角：节点写了，probe 没来

设备树相关的故障可以按“树是否正确 → 设备是否创建 → 驱动是否匹配 → probe 是否成功”四层来查。下面是一张常用分诊表：

| 现象 | 先检查什么 | 可用证据 |
| --- | --- | --- |
| 设备完全没出现在 sysfs | 节点 `status`、父总线是否 `simple-bus`/`simple-mfd`、DTB 是否真的包含该节点 | 反编译 DTB；`ls /sys/bus/platform/devices`；`dtc -I fs -O dts /proc/device-tree` |
| 设备出现了但没有 probe | `compatible` 是否与驱动 `of_match_table` 一致；驱动是否编译/加载；父总线驱动是否 probe | `dmesg`；`lsmod`；`/sys/bus/platform/drivers/.../`；`modinfo` |
| probe 返回错误 | `platform_get_irq()` 是否为负；`clocks`/`clock-names` 是否匹配；provider 是否就绪 | `dev_err_probe()` 日志；`dmesg`；DT 节点反编译结果 |
| probe 成功但无中断 | `interrupt-parent` 是否继承正确；`#interrupt-cells` 与 `interrupts` 数量；pinctrl 是否复用成中断功能 | 反编译 DTB；`/proc/interrupts`；第 8、17 章的工具 |
| probe 成功但收发无数据 | pinctrl 是否应用；时钟是否使能；reset GPIO 是否释放；regulator 是否上电 | 寄存器读回；时钟/电源框架的 debugfs；示波器 |
| overlay 没生效或报错 | 基础 DTB 是否带 `-@`；目标 label 是否存在；是否在设备已 probe 后才应用 | `fdtoverlay` 输出；反编译合并后的 DTB；`dmesg` |
| `dtc` 或 `dtbs_check` 报错 | 语法、unit address、`reg` 与 cell 宽度、binding 的 required/属性约束 | 编译器报错行；`dt_binding_check` 输出；`dt-validate` |

对于“绑定错误”，要区分两类工具：`dtc` 主要看结构，`dtbs_check` 看 binding 契约；而像 `interrupts` 的 cell 数量、`clocks` 与 `clock-names` 对应关系、某个属性是否被驱动正确解析，最终还要结合驱动日志与源码。比如 `platform_get_irq()` 返回 `-EINVAL` 时，先看 provider 的 `#interrupt-cells` 与 `interrupts` 是否匹配；`devm_clk_get_enabled()` 返回 `-ENOENT` 时，先看 `clock-names` 是否少写或拼错，再确认 provider 节点是否已 probe。

:::insight[设备树描述硬件，不描述策略]
binding 的编写指南明确要求：不要在 binding 里提 Linux 或设备驱动，binding 应基于硬件本身的能力，而不是某个 OS 驱动当前支持什么{{src:kernel-dt-writing-bindings}}。这条原则决定了属性的边界：硬件有几根中断线、支持哪些时钟源、引脚能复用成哪些功能，属于设备树；“收到中断后先做什么”“是否启用 DMA”“默认用哪个采样率”，属于驱动策略或用户态配置。把策略硬塞进 DT，会让同一份硬件描述在不同产品上产生互不兼容的 binding；把硬件能力漏在驱动里硬编码，则会让同一驱动难以复用于新板。分清两者，是评审一份 DTS 时最值得问的问题。
:::

## 设计取舍：一份 DTS、多份 DTS，还是 overlay

最直接的做法是“一块板一份 DTS”，把板级差异全部写死；它在单板 bring-up 时最直观。主线的常见模式是“一份 SoC 公共 DTSI + 每块板一个 DTS 覆盖差异”，再由一个内核支持多份 DTB。这样既避免重复描述 SoC 级外设，也让板级差异保持可读{{src:dt-spec}}。代价是 DTSI 的继承顺序、`status` 覆盖与 phandle 引用需要维护，改动公共部分时要评估所有派生板。

overlay 把这种“板级差异”进一步推迟到启动时：同一份基础 DTB 搭配不同扩展板 overlay，可以覆盖更多组合。但它引入了基础 DTB 与 overlay 的版本耦合，以及“何时应用、对已 probe 设备是否生效”的时序问题{{src:w1-dt-overlay-notes}}。对量产产品，把关键板级配置放进基础 DTS，通常比依赖运行时 overlay 更容易验证与签名；overlay 更适合开发、扩展与可插拔模组。

最后一个取舍是 DT 与 ACPI。嵌入式 Arm 生态以设备树为主，服务器/PC 类平台更常使用 ACPI；两者都能描述硬件，但数据模型、绑定与启动路径不同。本节讨论的 `compatible`、binding 与 `of_platform` 匹配都属于 DT 路径；在混合系统中，驱动可能同时提供 OF 与 ACPI 匹配表，需要分别验证{{src:w1-platform-match}}。无论走哪条路，核心问题都是同一个：硬件能力以什么契约呈现给 OS，驱动又如何在不破坏兼容性的前提下消费它。

:::takeaway[本章速记]
- 设备树不是静态配置文件，而是固件与内核之间的硬件描述契约；binding 是必须维护的 ABI。
- `#address-cells`/`#size-cells` 决定子节点 `reg` 的 cell 数；`#clock-cells`、`#gpio-cells`、`#interrupt-cells` 决定引用后的参数个数。
- 节点先变成设备，再靠 `compatible` 与 `of_match_table` 匹配，最后在 `probe()` 里用资源 API 取 `reg`、IRQ、时钟、GPIO 与 regulator。
- pinctrl 的 default 状态通常由驱动核心在 probe 前应用；时钟、电源与 GPIO 都是带依赖关系的资源，未就绪时考虑 `-EPROBE_DEFER`。
- `dtc` 管结构与编译，`dt_binding_check`/`dtbs_check` 管 binding 契约；overlay 适合扩展与启用，不适合修补启动早期已消费的数据或已绑定设备。
- 下一步：[第 5 章 内核源码与模块](#/chapter/05-kernel-module) 会从 `probe()` 的另一端进入内核空间，看模块怎样编译、加载与退出。
:::
