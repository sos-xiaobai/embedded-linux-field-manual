裸机工程的初始化顺序往往由你写死：`main()` 里先 `clock_init()`，再 `uart_init()`，然后打开中断，任何一步失败就停在那里。Linux 里这套顺序被拆成两半：一半由设备树或固件描述“系统里有什么”，内核在启动早期把它们变成 `platform_device`、`i2c_client` 等对象；另一半由驱动声明“我能处理哪些设备”，真正的初始化推迟到设备模型匹配成功、调用 `probe()` 的那一刻。

于是驱动不再知道自己是第几个被初始化的，甚至不知道设备什么时候出现：内建驱动可能在启动早期就 probe，模块可能几分钟后才 `insmod`，设备也可能热插拔。**驱动不是在 `main()` 里执行的，它是在等待匹配。** 本章回答这个模型如何运作：设备树节点怎样变成 `platform_device`，bus 怎样把 device 与 driver 配到一起，`probe()` 在什么上下文被调用、失败与延迟探测如何处理，`devm_*` 与 `dev_err_probe` 各自解决什么问题，以及怎样从 sysfs 观察整个绑定过程。设备树本身的语法与 binding 约定见[第 4 章 设备树](#/chapter/04-devicetree)，模块的加载与卸载见[第 5 章](#/chapter/05-kernel-module)，字符设备回调见[第 6 章](#/chapter/06-char-device)。

## 从 main() 到匹配：设备模型把初始化拆成了两半

Linux 设备模型的核心目标是让“设备”和“驱动”成为可独立注册的对象：设备对象表示系统中真实存在或虚拟的硬件实例，驱动对象表示一组处理该设备的代码与身份表，总线（bus）负责判断二者是否匹配，并在匹配后调用驱动。这样，同一个驱动可以服务多个设备实例，同一个设备也可以在多个候选驱动之间选择；枚举方式（设备树、ACPI、PCI 配置空间、USB 描述符）由总线或固件负责，驱动不必知道板子长什么样。{{src:kernel-driver-model}}

这也是为什么“把初始化代码搬到 `probe()`”不是简单的代码搬家。`probe()` 可能因为依赖未就绪而返回 `-EPROBE_DEFER` 并被稍后重试；可能在任何时间被调用；必须可以在失败时完整回滚；而且同一个驱动可能同时 probe 多个设备。第 5 章的模块 `init` 只负责把驱动注册进内核，真正的设备初始化在 `probe` 里完成，两者的失败语义与生命周期并不相同。

:::bridge[从“启动时逐个初始化”到“先登记，后匹配”]
裸机时你在 `main()` 里规定外设顺序，时钟没开就先 `clock_init()`，然后初始化 UART。Linux 把“设备存在”与“驱动能处理”分开：设备树先告诉内核“这里有一个设备”，驱动稍后告诉内核“我能处理这个 compatible”，剩下的事情由 bus 完成。你失去的是对顺序的绝对控制，得到的是同一份驱动可以跨板子复用、驱动的加载时机不再绑定启动顺序、依赖可以延迟等待。
:::

## 对象图：kobject、device、bus、driver 与 class

理解设备模型，先要区分“对象的身份”“对象的组织方式”和“对象的生命周期”。`struct kobject` 是很多内核对象的公共底座：它提供名字、父对象、引用计数、类型（`ktype`）与 sysfs 目录视图。`struct device` 内嵌一个 `kobject`，因此每个设备天然对应 `/sys/devices/...` 下的一个目录；设备的引用计数、父子层级与 sysfs 生命周期都通过 kobject 管理。{{src:kernel-sysfs}}{{src:w2-linux-driver-model-device}}

`struct device` 还有几个关键链接：`parent` 指向父设备（用于层级、电源管理与 `dev_*` 命名），`bus` 指向所在总线，`driver` 指向当前绑定的驱动，`of_node` 指向对应的设备树节点（若有），`drvdata` 保存驱动私有数据。`struct device_driver` 提供驱动名、所属总线、`of_match_table`、`probe`/`remove` 回调与电源管理操作；`struct bus_type` 提供总线名、`match` 回调以及可选的 `probe`/`remove` 钩子，并维护该总线上的设备表与驱动表。`struct class` 不参与匹配，它更像给用户态看的功能分组：`/sys/class/<class>/<name>` 通常是指向真实设备目录的符号链接。{{src:w2-linux-driver-model-bus}}{{src:w2-linux-driver-model-driver}}{{src:w2-linux-device-driver-h}}

| 对象 | 关键成员/职责 | sysfs 视图 | 生命周期要点 |
| --- | --- | --- | --- |
| kobject | 名称、父节点、引用计数、ktype | 目录与属性文件的基础 | 引用归零时释放；sysfs 条目随之移除 |
| `struct device` | parent、bus、driver、of_node、drvdata | `/sys/devices/...`，以及 bus/class 下的链接 | 设备注册时加入总线；注销时解绑并释放 |
| `struct bus_type` | `match`、`probe`、`remove`、设备/驱动列表 | `/sys/bus/<bus>/` | 总线注册时创建；设备与驱动在其上匹配 |
| `struct device_driver` | name、of_match_table、probe/remove | `/sys/bus/<bus>/drivers/<drv>/` | 驱动注册时尝试绑定已有设备 |
| `struct class` | name、devnode、属性组 | `/sys/class/<class>/` | 功能分组，由子系统/驱动创建，不参与匹配 |

一个常见的误解是把 `/sys/class` 当成“驱动所在的位置”。事实上，设备在 `/sys/devices` 下只有一个真实层级位置；`/sys/bus/<bus>/devices/<dev>` 与 `/sys/class/<class>/<dev>` 通常都是指向它的符号链接，分别表达“它在哪条总线上”和“它属于哪个功能类”。`/sys/bus/<bus>/drivers/<drv>/<dev>` 则表达“这个设备当前绑定到这个驱动”。把这些链接分清楚，排查“设备有没有驱动”时就不会在错误的目录里找一个不存在的文件。{{src:kernel-sysfs}}

:::insight[bus 负责匹配，class 负责分类，二者正交]
bus 回答“这个设备由哪个驱动处理”，class 回答“这个设备对用户态属于哪类功能”。一个平台设备可以在 platform bus 上被某个驱动 probe，同时又属于 `misc`、`tty`、`input` 等 class；它从 `misc_register()` 创建出来的节点位于 `/dev`，设备对象则通过 class 链接出现在 `/sys/class/misc/`。所以同一设备有多条 sysfs 路径是正常的，它们不是重复的设备，而是不同视图。
:::

## 从设备树到 platform_device：节点何时变成设备

设备树（DT）只描述硬件，不是驱动，也不直接调用函数。把 DT 节点变成 `platform_device` 的是 `drivers/of/platform.c` 的默认枚举路径：在 `arch_initcall_sync` 级别，`of_platform_default_populate_init()` 对根节点调用 `of_platform_populate()`，并对 `simple-bus`、`simple-mfd`、`isa` 等可递归总线继续展开子节点。`of_platform_bus_create()` 要求节点有 `compatible`（严格模式下没有就跳过），而 `of_platform_device_create_pdata()` 会跳过 `status` 不可用或已经被 populate 过的节点。{{src:w2-linux-of-platform-c}}

设备对象由 `of_device_alloc()` 创建：它统计节点的 `reg` 数量，用 `of_address_to_resource()` 把地址转换成 `struct resource`，并把 `dev.of_node` 指向该节点。随后 `platform_device_add()` 把设备挂到 platform bus 上。中断通常不在这段 `reg` 转换里处理，而是在驱动需要时通过 `platform_get_irq()` 等接口按 DT 解析。对于 `i2c`、`spi` 等总线下的子节点，它们不会直接变成 platform device，而是由对应控制器驱动创建 `i2c_client`/`spi_device`；platform 只负责“直接可寻址的 SoC 设备或无更具体总线的设备”。{{src:w2-linux-of-platform-c}}{{src:kernel-platform}}

这里有两个对 bring-up 很关键的后果。第一，**节点没变成设备，驱动永远不会 probe**：`status = "disabled"`、缺少 `compatible`、节点不在被 populate 的层级里，都是常见原因。第二，**设备与时序解耦**：默认 populate 在 `arch_initcall_sync` 就把 platform device 建好，而驱动可能用 `device_initcall` 内建、也可能作为模块在启动后加载；无论哪边先出现，设备模型都会触发匹配。下一节来看这两条触发路径。{{src:w2-linux-driver-model-device}}

## 匹配与 probe：一次 probe() 的完整来路

设备模型有两条“相遇”路径：设备注册时，`device_add()` 会遍历该总线上的驱动找匹配；驱动注册时，`driver_attach()` 会遍历该总线上的设备找匹配。`drivers/base/dd.c` 把两者最终都收到 `driver_probe_device()` → `__driver_probe_device()` → `really_probe()` 这条链上。`really_probe()` 在确认设备未被占用、设备链接的供应商都已就绪后，调用总线的 `probe`（platform 总线为 `platform_probe()`），platform 总线再做 `of_clk_set_defaults()` 与 PM domain 相关准备，最后调用驱动的 `probe()`。匹配成功会建立 `device ↔ driver` 的 sysfs 链接并把设备标记为 bound。{{src:kernel-driver-binding}}{{src:w2-linux-dd-c}}{{src:w2-linux-platform-c}}

:::diagram[从设备树节点到一次 demo_probe() 调用]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>DT 节点</strong><span>compatible = "acme,demo"</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>platform_device</strong><span>of_platform_populate → 解析 reg → device_add</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>platform_match</strong><span>override → OF → ACPI → id_table → name</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>really_probe</strong><span>设备链接、pinctrl、时钟默认值等准备</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>platform_probe</strong><span>调用 demo_probe()，成功则绑定</span></div>
</div>
:::

platform 总线的匹配顺序在 v6.18 的 `platform_match()` 里写得很明确：先看设备的 `driver_override`（若设置，只按驱动名比较，完全绕过其他匹配）；再尝试 OF 的 `of_match_table`；再尝试 ACPI；再看驱动的 `platform_device_id` 表；最后退回到 `platform_device.name` 与驱动名比较。这意味着一个 `compatible` 字符串写错，可能仍有“名字恰好相同”以外的匹配途径失败；反过来，设置了 `driver_override` 后，即使 `compatible` 正确也不会按 OF 匹配。`of_device_id` 的 `compatible` 与 `data` 字段来自 `include/linux/mod_devicetable.h`；`MODULE_DEVICE_TABLE(of, ...)` 会把这些 ID 变成模块别名，供 udev/`modprobe` 在 uevent 的 `MODALIAS` 上自动加载。{{src:w2-linux-platform-c}}{{src:w2-linux-mod-devicetable-h}}{{src:w2-linux-device-driver-h}}

`probe()` 在进程上下文中运行（通常是加载驱动的进程、设备注册路径或 deferred probe 的工作线程），可以睡眠，可以分配内存、申请中断、等待时钟；同一个设备的 probe 由设备锁串行化。不要把它写成“启动时一次性初始化”的假设：它可能被调用两次（先失败、后重试），也可能在硬件尚未完全就绪时被调用；耗时操作要能接受被调度、被抢占。probe 里的失败返回值由设备核心分类处理：

- 返回 `0`：绑定成功，`driver_bound()` 建立 sysfs 链接，后续 device 的 `remove`/shutdown 等回调才会可用。
- 返回 `-EPROBE_DEFER`：不是永久失败，而是“依赖还没准备好，请稍后重试”。设备会进入 deferred probe 列表；新的驱动或设备注册、initcall 结束后以及超时机制都可能触发重试。此时 `dmesg` 通常只在 debug 级别出现 “requests probe deferral”，不会刷成错误。v6.18 在启用模块支持时默认的 deferred probe 超时为 10 秒，可用内核参数 `deferred_probe_timeout=` 调整；延迟探测的调试入口是 debugfs 的 `/sys/kernel/debug/devices_deferred`。{{src:w2-linux-dd-c}}{{src:w2-linux-core-c}}
- 返回 `-ENODEV` 或 `-ENXIO`：表示“这个驱动判断设备不存在/不适用”，核心以较低日志级别记录并放弃这次绑定；其他驱动仍可能尝试匹配。
- 返回其他负 errno（如 `-EINVAL`、`-EIO`）：匹配成立但 probe 失败，核心打印 `probe with driver ... failed with error ...`，设备不绑定。无论哪种失败，`really_probe()` 都会走到清理路径；`device_unbind_cleanup()` 调用 `devres_release_all()`，把本次 probe 期间用 `devm_*` 申请的资源全部释放。{{src:w2-linux-dd-c}}

还有两个容易忽略的细节。`platform_driver_probe()` 适用于明确不可热插拔、probe 只运行一次的旧式设备；它会把 probe 放进 `__init` 段，因此**不兼容 deferred probe**，不要在新驱动里随手使用。`platform_driver.remove` 在 v6.18 返回 `void`，没有返回值可供“失败重试”；如果拆除过程中有必须完成的操作，必须在 `remove` 内保证完成，或把需要失败处理的步骤放到 probe 阶段。{{src:w2-linux-platform-c}}{{src:w2-linux-platform-device-h}}

:::warning[不要照抄旧教材的 remove 签名]
v6.18 的 `struct platform_driver` 中，`probe` 仍是 `int (*probe)(struct platform_device *)`，`remove` 已是 `void (*remove)(struct platform_device *)`；结构里没有 `remove_new` 这个过渡字段。旧教程里的 `int (*remove)` 或 `remove_new` 都不要直接复制。与之配套的还有 `class_create(name)` 只接受一个参数（[第 6 章](#/chapter/06-char-device)）、`i2c_driver.remove` 返回 `void`（[第 18 章](#/chapter/18-i2c-spi-regmap)）。判断签名时以 `include/linux/platform_device.h` 和 `drivers/base/platform.c` 为准。{{src:w2-linux-platform-device-h}}{{src:w2-linux-platform-c}}
:::

## 现代 platform driver 骨架与对应 DT 节点

下面给出一组配对的教学示例：DT 节点描述一个假想设备，驱动通过 `compatible` 匹配它，用 `device_property_read_string()` 读取自定义属性，用 `devm_platform_ioremap_resource()` 映射寄存器，并在失败时使用 `dev_err_probe()`。**这不是内核已有的 binding，地址与属性名都是教学假定值；真实产品需要新增 binding 文档、走 dt-schema 与 review，并按数据手册修改。** 示例假定父节点 `#address-cells = <2>`、`#size-cells = <2>`；若目标板不同，`reg` 的 cell 数也要改。

```dts title="demo 的 DT 节点（教学示例）"
/ {
	demo: demo@10000000 {
		compatible = "acme,demo";
		reg = <0x0 0x10000000 0x0 0x1000>;
		acme,label = "demo0";
		status = "okay";
	};
};
```

```c title="demo_platform.c（现代 platform driver 骨架，未实际编译验证）"
// SPDX-License-Identifier: GPL-2.0-only
#define pr_fmt(fmt) KBUILD_MODNAME ": " fmt

#include <linux/device.h>
#include <linux/err.h>
#include <linux/io.h>
#include <linux/module.h>
#include <linux/of.h>
#include <linux/platform_device.h>
#include <linux/property.h>

struct demo_priv {
	void __iomem *base;
	const char *label;
};

static int demo_probe(struct platform_device *pdev)
{
	struct device *dev = &pdev->dev;
	struct demo_priv *priv;
	const char *label;
	int ret;

	priv = devm_kzalloc(dev, sizeof(*priv), GFP_KERNEL);
	if (!priv)
		return -ENOMEM;

	ret = device_property_read_string(dev, "acme,label", &label);
	if (ret)
		return dev_err_probe(dev, ret, "missing acme,label\n");
	priv->label = label;

	priv->base = devm_platform_ioremap_resource(pdev, 0);
	if (IS_ERR(priv->base))
		return dev_err_probe(dev, PTR_ERR(priv->base),
				     "failed to map registers\n");

	platform_set_drvdata(pdev, priv);

	/*
	 * 真实驱动在这里使能时钟、申请中断、复位并初始化硬件。
	 * 本骨架不访问寄存器：示例地址是虚构的，访问它没有意义。
	 */
	dev_info(dev, "probed %s\n", priv->label);
	return 0;
}

static void demo_remove(struct platform_device *pdev)
{
	struct demo_priv *priv = platform_get_drvdata(pdev);

	dev_info(&pdev->dev, "removed %s\n", priv->label);
}

static const struct of_device_id demo_of_match[] = {
	{ .compatible = "acme,demo" },
	{ }
};
MODULE_DEVICE_TABLE(of, demo_of_match);

static struct platform_driver demo_driver = {
	.probe = demo_probe,
	.remove = demo_remove,
	.driver = {
		.name = "acme-demo",
		.of_match_table = demo_of_match,
	},
};
module_platform_driver(demo_driver);

MODULE_LICENSE("GPL");
MODULE_AUTHOR("Embedded Linux Field Manual");
MODULE_DESCRIPTION("Teaching platform driver skeleton");
```

几个字段的对应关系需要说清。`demo_of_match` 里的 `compatible` 必须与 DT 节点完全一致（包括厂商前缀）；`MODULE_DEVICE_TABLE(of, ...)` 不影响当前这次手动 `insmod` 的匹配，但生成模块别名，便于 udev/`modprobe` 根据设备 uevent 的 `MODALIAS` 自动加载。`driver.name = "acme-demo"` 是驱动在 sysfs 下的名字，也是 `driver_override` 要写的内容；它与 `compatible` 是两套命名空间。`devm_kzalloc()` 分配私有数据，`devm_platform_ioremap_resource(pdev, 0)` 用 `reg` 资源申请内存区并 `ioremap`，二者失败分别返回 `NULL`/错误指针；`dev_err_probe()` 会把错误原样返回，并在非延迟场景打印带设备名的错误。`platform_set_drvdata()` 保存私有指针，`remove` 通过 `platform_get_drvdata()` 取回；在 `remove` 返回之后，devres 才会释放这些内存和映射。{{src:kernel-platform}}{{src:kernel-devres}}

对应的树外 Makefile 与第 5 章同构，只是模块名和源文件名不同：

```makefile title="Makefile（demo_platform 模块）"
ifneq ($(KERNELRELEASE),)

obj-m += demo_platform.o

else

KDIR ?= /lib/modules/$(shell uname -r)/build
PWD  := $(shell pwd)

all:
	$(MAKE) -C $(KDIR) M=$(PWD) modules

clean:
	$(MAKE) -C $(KDIR) M=$(PWD) clean

endif
```

在目标板上，把这个模块 `insmod` 或安装后用 `modprobe` 加载；若要把节点加进 DTS 或改为 overlay，需先按[第 4 章](#/chapter/04-devicetree)的方式重新编译 DT/DTB，再重启或应用 overlay。真实产品中，`compatible`、寄存器范围、时钟、中断与 reset 等属性组成 binding 契约，必须查 `Documentation/devicetree/bindings/` 与 `dt-schema` 校验，而不是靠“驱动里读得到就行”。{{src:kernel-dt-bindings}}{{src:kernel-devicetree}}

## devm_* 与 dev_err_probe：把清理和延迟交给框架

`devm_*`（managed device resource）把资源释放绑定到设备生命周期。每个 `struct device` 维护一条 devres 链表；probe 失败、驱动解绑或设备注销时，核心会调用 `devres_release_all()`，并按**获取的逆序**释放所有条目。`drivers/base/devres.c` 的 `release_nodes()` 用反向遍历完成这一点；`drivers/base/dd.c` 的 `device_unbind_cleanup()` 在 probe 失败与 remove 之后都会走到这里。因此，`devm_kzalloc()` 的内存、`devm_platform_ioremap_resource()` 的映射、`devm_request_irq()` 的中断、`devm_clk_get()` 的时钟引用，都不需要在 `remove` 里手写对应的释放。{{src:kernel-devres}}{{src:w2-linux-devres-c}}{{src:w2-linux-dd-c}}

逆序释放不是细节而是正确性保障：先映射寄存器、再申请中断时，释放阶段会先释放中断、再解除映射，中断处理函数不会访问已经取消映射的地址。许多 `devm_*` 接口还提供“带使能”的变体（如时钟、regulator 的 managed enable）；使用前应查对应头文件，确认语义与失败时的行为。反过来，devres 只负责“释放”，**不替你检查获取失败**：`devm_kzalloc()` 仍可能返回 `NULL`，`devm_platform_ioremap_resource()` 仍可能返回错误指针，失败检查一个都不能省。{{src:kernel-devres}}

还需要知道 devres 的边界。`devm_*` 依赖“已经有一个 `struct device *`”，所以它适合 `probe()` 及其后的设备生命周期，不适合模块 `init` 阶段、全局共享对象或比设备活得久的资源；`devm_*` 资源在 remove 之后释放，因此 `remove` 里可以继续使用它们，但不能在 `remove` 里再次手动 `kfree()`/`iounmap()` 同一个对象。对于 devres 没覆盖的自定义资源，可以用 `devm_add_action_or_reset()` 注册清理回调；跨设备共享的资源，则要明确谁拥有、何时释放。{{src:kernel-devres}}

`dev_err_probe()` 是 probe 路径的日志与错误传播助手，它返回传入的 `err`，因此可以写成 `return dev_err_probe(...)`。在 v6.18 的实现中，`err == -EPROBE_DEFER` 时它只以 debug 级别记录并保存 deferred probe 原因，`-ENOMEM` 时静默（避免重复刷分配失败日志），其他错误才以 `dev_err` 打印；随后把错误原样返回给核心。这样，延迟探测不会在启动日志里刷成“错误”，而 `/sys/kernel/debug/devices_deferred` 仍能看到“谁在等哪个依赖”。`dev_warn_probe()` 是更温和的同类接口，语义相同、日志级别为 warning。{{src:w2-linux-core-c}}{{src:w2-linux-dev-printk-h}}

```c title="probe 中等待时钟：dev_err_probe 的用法（示意片段）"
#include <linux/clk.h>

static int demo_get_core_clock(struct device *dev)
{
	struct clk *clk;

	clk = devm_clk_get(dev, "core");
	if (IS_ERR(clk))
		return dev_err_probe(dev, PTR_ERR(clk),
				     "core clock not ready\n");

	return 0;
}
```

若 `clk` 的供应商驱动还没 probe，`devm_clk_get()` 可能返回 `-EPROBE_DEFER`；此时应让错误原样上抛，而不是改写成 `-ENODEV`。把 `-EPROBE_DEFER` 改成 `-ENODEV` 会让核心认为设备不存在，重试永远不会发生；改成 `-EINVAL` 则会在日志里留下“probe 失败”的误导。这个片段也说明：`probe` 中拿依赖的顺序应与释放顺序相反，`devm_clk_get()` 取得引用后，时钟驱动的 remove 要等消费者释放引用才可能完成——这类设备链接关系由核心与 `device_link` 协同，[第 11 章](#/chapter/11-time-pm)会从时钟与电源角度继续展开。

## 用 sysfs 观察与驱动绑定

sysfs 是设备模型给用户态和开发者的“窗口”，但它不是匹配机制本身。一次成功的绑定，通常能从这些位置观察到：`/sys/devices/...` 下的真实设备目录；`/sys/bus/platform/devices/<device>` 指向设备的链接；`/sys/bus/platform/drivers/acme-demo/` 下指向已绑定设备的链接；设备目录里的 `driver` 符号链接；以及 `uevent`、`modalias`、`driver_override` 等属性。`/sys/bus/platform/drivers/acme-demo/` 下的 `bind` 与 `unbind` 允许手动触发绑定/解绑（需要相应权限），常用于隔离问题。{{src:kernel-sysfs}}{{src:w2-linux-platform-c}}

```bash title="用 sysfs 观察 platform 设备与驱动（<device> 为实际设备名）"
# 先加载模块并查看日志
sudo insmod ./demo_platform.ko
dmesg | tail -n 20

# 看设备与驱动两侧的目录；已绑定设备会出现在驱动目录下
ls /sys/bus/platform/devices/
ls -l /sys/bus/platform/drivers/acme-demo/

# 设备名、模态别名与当前驱动
cat /sys/bus/platform/devices/<device>/modalias
cat /sys/bus/platform/devices/<device>/uevent
readlink /sys/bus/platform/devices/<device>/driver

# 若需要重新触发匹配：先解绑，再写 driver_override，再绑定
echo <device> | sudo tee /sys/bus/platform/drivers/acme-demo/unbind
echo acme-demo | sudo tee /sys/bus/platform/devices/<device>/driver_override
echo <device> | sudo tee /sys/bus/platform/drivers/acme-demo/bind
# 清空 override，恢复 OF/ACPI/id_table/name 的常规匹配
echo "" | sudo tee /sys/bus/platform/devices/<device>/driver_override

# 看被延迟探测的设备及原因；需要 debugfs 已挂载
sudo mount -t debugfs none /sys/kernel/debug 2>/dev/null || true
cat /sys/kernel/debug/devices_deferred
```

`driver_override` 在 v6.18 的 `platform_match()` 中排在所有匹配方式之前：一旦设置，只有 `driver.name` 与它相同的驱动才可能绑定，OF/ACPI/id_table 都被跳过。它不会自动解绑当前驱动，也不会替你加载目标驱动；写入后还需要触发解绑/重新绑定（或让设备重新注册），否则设备可能仍停留在原驱动上。清空 override 用空字符串。调试“这个 compatible 到底匹配到了谁”时，先看设备的 `modalias` 与 `driver` 链接，再看驱动目录下的设备链接，通常比在日志里猜测更快。{{src:w2-linux-platform-c}}{{src:kernel-driver-binding}}

:::warning[driver_override 写的是 driver.name，不是 compatible]
把 `acme,demo` 写进 `driver_override` 通常什么也不会发生：它必须与 `platform_driver.driver.name`（本例为 `acme-demo`）一致。并且，写 `driver_override` 本身既不解绑也不加载驱动；需要配合 `unbind`/`bind` 或重新触发匹配。完成实验后请清空 override，否则后续调试会被这个“强制匹配”条件干扰。{{src:w2-linux-platform-c}}
:::

:::lab[实验 4：设备树与 platform]
可以把上面的 DT 节点放进一份定制的 QEMU DTB（或真实板级 DTS），然后观察 `/sys/bus/platform/devices/` 新出现的设备、`driver` 链接与 `/sys/kernel/debug/devices_deferred`。具体步骤见 [实验 4：让驱动被设备树发现](#/lab/lab-04-devicetree)。
:::

## probe 为什么没来：排障视角

“驱动加载了，但 `probe` 没打印”是 bring-up 阶段最常见的现象。按“设备是否存在 → 是否匹配 → 是否被延迟/失败”三层排查，比反复修改 `probe()` 更高效：

1. **确认设备对象存在。** 在 `/sys/bus/platform/devices/` 中找设备，或看 `/sys/firmware/devicetree/base`（已解析的 DT）；DT 节点 `status` 不是 `"okay"`、缺少 `compatible`、或被 `of_skipped_node_table` 跳过，都不会生成 platform device。若用 `dtc` 反编译 DTB，先核对节点确实被编译进了最终 DTB，而不是只存在于某个未包含的 dtsi/overlay。
2. **确认驱动已注册。** 看 `/sys/bus/platform/drivers/acme-demo/` 是否存在；`lsmod` 中是否有模块；`dmesg` 中是否有 `demo_platform` 的加载日志。模块加载成功不等于驱动注册成功，`platform_driver_register()` 失败也应在日志里留下线索。
3. **确认匹配条件。** 读取设备的 `modalias` 与 `driver_override`，核对 `compatible` 拼写（包括厂商前缀）、`of_match_table` 是否以 `{ }` 结尾、是否误设了 override。若走 `platform_device_id` 或旧式 `platform_device`，再看设备名与驱动名/ID 表；不要只看 `compatible` 一处。
4. **区分“没匹配”和“匹配后失败”。** 设备目录里没有 `driver` 链接、也没有 probe 日志，通常是没匹配或驱动未注册；有 `probe with driver ... failed` 日志则是 probe 返回了错误。返回 `-ENODEV`/`-ENXIO` 只以 debug 级别出现，容易被漏掉；临时把对应日志级别调高或查看 `dmesg` 的完整缓冲。
5. **确认是否在延迟探测。** 若 probe 返回 `-EPROBE_DEFER`，设备会被放入 deferred 列表；查看 `/sys/kernel/debug/devices_deferred` 与 `dmesg` 中的 “requests probe deferral”。`dev_err_probe()` 记录的原因会出现在该文件里；如果没有原因，检查是否直接 `return -EPROBE_DEFER` 而没走 helper。超时后依赖仍未就绪，设备会停留在未绑定状态，并可能打印 “deferred probe pending”。
6. **检查资源冲突。** `devm_platform_ioremap_resource()` 失败可能是 `reg` 越界、与其他设备重叠或 `request_mem_region` 冲突；`platform_get_irq()` 失败可能是中断属性未写、中断控制器/依赖驱动没就绪。此时 `dev_err_probe()` 会给出资源名或错误码，先顺着它查 DT 与 `/proc/iomem`、`/proc/interrupts`。

调试 probe 时序时，可以在内核命令行加 `initcall_debug` 看 initcall 与 probe 耗时，或使用 ftrace 的 `function_graph` 观察 `really_probe` 附近的调用链（[第 25 章](#/chapter/25-debug-trace)）。但不要把 `probe` 当成可以随意长时间阻塞的地方：它会占用设备锁，并可能拖慢启动、电源管理或其他消费者的探测。更系统的驱动组织方式与设计模式，见[第 29 章](#/chapter/29-design-patterns)。

## 设计取舍与架构视角

设备模型最重要的设计取舍，是**把“发现”与“驱动”解耦**。枚举由固件或总线完成，驱动只提供匹配表与 `probe/remove`；这让同一驱动跨板子复用，也让驱动可以在模块加载后才加入。代价是初始化顺序不再由源码顺序决定：依赖需要显式表达（`-EPROBE_DEFER`、设备链接、`devm_*` 获取顺序），开发者必须理解“什么时候会被调用”，而不能依赖“我写在前面”。{{src:kernel-driver-model}}{{src:kernel-design-patterns}}

platform 总线是这一模型最朴素的应用：它不负责枚举（由 DT/ACPI/板级代码负责），只提供匹配与 `probe/remove` 分发；`platform_driver_probe()` 的“一次性探测”是为不可热插拔的旧平台保留的优化，新驱动通常用 `module_platform_driver()` + 常规 `platform_driver_register()`。`devm_*` 把清理逻辑前移到框架，减少了 remove 与 probe 失败路径的泄漏，但并非“自动正确”：资源获取顺序决定释放顺序，跨设备共享资源仍需手工设计所有权。`dev_err_probe()` 把“错误打印”和“延迟探测”统一起来，让 probe 的返回值保持简洁。{{src:kernel-platform}}{{src:kernel-devres}}

最后，DT binding 是驱动与板级工程师之间的 ABI。一个 `compatible` 不只是字符串，它承诺了一组属性、资源与时序约束；在没有 binding 文档、没有 dt-schema 校验的情况下加自定义属性，短期能让驱动跑起来，长期会让板级 DTS 与驱动版本互相耦合。正确顺序是：先定义 binding（属性名、类型、必需/可选、示例），再写驱动与 DT，再用 `dtbs_check` 验证。第 4 章与本章的示例刻意使用 `acme,demo` 并标明是教学值，原因就在这里。{{src:kernel-dt-bindings}}{{src:kernel-devicetree}}

:::takeaway[本章速记]
- 设备模型把“设备发现”和“驱动实现”分开：device 表示实例、driver 表示代码与匹配表、bus 负责匹配、class 负责功能分组；sysfs 只是这些对象的视图。
- DT 节点在 `of_platform_populate()` 路径中变成 `platform_device`（`reg` 转为 resource、`status`/`compatible` 决定是否创建）；i2c/spi 子节点由各自总线创建。
- platform 匹配顺序：`driver_override` → OF `of_match_table` → ACPI → `platform_device_id` → 设备名；`probe()` 在进程上下文执行，成功绑定，失败清理，`-EPROBE_DEFER` 进入延迟重试。
- v6.18 中 `platform_driver.remove` 返回 `void`、`probe` 返回 `int`；`devm_*` 按获取逆序在 remove 后或 probe 失败时自动释放，`dev_err_probe()` 负责延迟原因与错误打印。
- 观察绑定看 `/sys/bus/platform/{devices,drivers}` 与设备目录的 `driver` 链接；`driver_override` 写的是 `driver.name`，且不会自动解绑或加载驱动。

下一章[第 8 章 中断](#/chapter/08-interrupts)进入中断：platform 设备从 DT 拿到中断号之后，如何用 `devm_request_irq()` 注册处理函数、如何区分硬中断与线程化中断，以及为什么“在中断里睡眠”是必须避免的设计错误。
:::
