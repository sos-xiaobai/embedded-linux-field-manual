内核不是“更大的单片机程序”。裸机项目里，你在 `main()` 里按顺序初始化时钟、串口、GPIO，然后进入一个永不返回的循环；到了 Linux，你加载一个 `.ko`，却找不到自己的 `main()`，也没有自己的栈和 `while (1)`。内核只是在某次 `insmod` 或自动加载时调用你登记的 `init` 函数，此后你的代码只会在别人调用时运行——用户发起 `read()`、中断到来、内存回收，甚至是另一个驱动引用你导出的符号。

本章就围绕这个反差展开：一个 `.ko` 如何从源码树外被编译出来，如何进入内核，在什么上下文执行，又如何安全退出。沿途把源码地图、Kconfig/Kbuild、日志与错误处理放回它们真实的位置。[第 6 章 字符设备](#/chapter/06-char-device)和[第 7 章 设备模型](#/chapter/07-device-model)都建立在这一套模块机制之上。

## 源码地图：先知道去哪里看

第一次打开 Linux 源码，最容易被 `drivers/` 下成百上千个目录淹没。有效的读法是先认“层”，再认“子系统”：通用机制在 `kernel/`、`mm/`、`fs/`，设备框架在 `drivers/base/`，具体外设驱动在 `drivers/<子系统>/`。同一类问题往往跨好几层，例如一次 `read()` 会同时经过 `fs/read_write.c`、`fs/char_dev.c` 和你的 `file_operations`。Bootlin 的内核开发讲义也是按“内核核心 → 驱动模型 → 子系统”的层次组织的，适合用来建立整体坐标。{{src:bootlin-kernel-slides}}

| 目录 | 主要职责 | 你通常在什么场景打开它 |
| --- | --- | --- |
| `init/` | 启动早期、initcall、第一个用户进程 | 想知道初始化顺序、启动参数如何生效 |
| `kernel/` | 调度、进程、时间、模块加载、锁调试 | 追模块生命周期、上下文与调度问题 |
| `mm/` | 伙伴系统、slab、vmalloc、页缓存、回收 | 排查内存分配失败、泄漏与 OOM |
| `fs/` | VFS、字符设备入口、具体文件系统 | 追 `open/read/write/ioctl` 的 VFS 路径 |
| `drivers/base/` | device、bus、driver、class、devres | 追 probe、匹配、sysfs 与设备资源释放 |
| `drivers/<子系统>/` | 具体外设与总线控制器驱动 | 找同类芯片的 in-tree 驱动作参照 |
| `include/linux/` | 内核内部 API 与数据结构声明 | 写驱动时查函数原型、字段与注释 |
| `include/uapi/` | 用户态可见的 ABI 头文件 | 定义 ioctl、sysfs 之外的稳定用户接口 |
| `arch/<arch>/` | 架构相关：启动、异常、页表、设备树 | 做 bring-up、看启动汇编与早期 MMU |
| `Documentation/`、`MAINTAINERS` | 机制说明、binding 文档、维护者 | 判断接口契约、找评审与提交对象 |

读源码时，一个可靠路径是“从用户可见的名字反推”：从一个 syscall、sysfs 路径或设备节点出发，先找到 VFS/设备模型入口，再顺着结构体里的函数指针或回调进入具体驱动。比如 `/sys/bus/platform/drivers/<drv>` 会把你带到 `drivers/base/platform.c`；`read()` 会把你带到 `fs/read_write.c` 的 `vfs_read()`。[第 6 章](#/chapter/06-char-device)与[第 7 章](#/chapter/07-device-model)会各走一遍这样的路径。源码目录本身由 Kbuild 组织，子目录的 `Kconfig` 与 `Makefile` 决定哪些文件被编译、以什么形式编译。{{src:kernel-kbuild}}

:::bridge[从“全自己写”到“改对那一层”]
裸机时，时钟、串口、DMA 都由你的工程直接控制；Linux 里，同类设备共享框架：串口控制器要接进 tty 层，GPIO 要接进 gpiolib，字符设备要接进 VFS。驱动工程师的核心工作不是重写框架，而是把自己设备的寄存器语义正确接到框架约定上。判断“这是驱动问题、框架问题，还是设备树/配置问题”，比会写寄存器更重要。
:::

## Kconfig 决定编不编，Kbuild 决定怎么编

Kconfig 是一套描述配置项的语言，不是编译器。它回答三件事：这个功能是否可见、可选哪些值、依赖谁。最常见的类型是 `tristate`，取值 `y`（编译进内核）、`m`（编译成可加载模块）、`n`（不编译）；`bool` 只有 `y/n`。`depends on` 限制一个符号只能在依赖满足时出现，`select` 则会强行把另一个符号打开。选择上，用户可见的功能开关宜用 `depends on`；`select` 容易绕过被选符号的依赖，通常留给用户不可见的库或辅助能力，并在 Kconfig 注释里说明原因。{{src:kernel-kconfig}}

`make menuconfig` 最终修改的是 `.config`；Kbuild 根据其中的 `CONFIG_*` 变量展开 Makefile。内核树内，一个功能通常由一对文件描述：`drivers/misc/Kconfig` 定义符号，`drivers/misc/Makefile` 决定编译方式。下面是一组教学示例（不是内核已有功能）：

```kconfig title="drivers/misc/Kconfig（教学示例）"
config DEMO_HELLO
	tristate "Demo hello module (teaching example)"
	depends on MODULES
	default m
	help
	  A tiny teaching module used by the embedded Linux field manual.
	  Say M to build it as a loadable module; say N to skip it.
```

```makefile title="drivers/misc/Makefile（教学示例）"
obj-$(CONFIG_DEMO_HELLO) += demo_hello.o
demo_hello-y := hello_main.o hello_sysfs.o
```

这里 `obj-$(CONFIG_DEMO_HELLO)` 在配置为 `y` 时等价于 `obj-y`（内建），为 `m` 时等价于 `obj-m`（模块），为 `n` 时该项为空。`demo_hello-y` 说明 `demo_hello.ko` 由哪几个 `.o` 链接而成；`ccflags-y`、`subdir-$(CONFIG_...)` 等写法用于追加编译选项或子目录。内建与模块除了加载时机不同，`module_init` 的处理也不同：源码里对 `#ifndef MODULE` 的定义会把 `module_init(x)` 变成 `__initcall(x)`，而模块构建时它变成 `init_module` 的别名；`module_exit` 在内建时没有实际效果，相关代码可以进入 `__exit` 段并在链接时丢弃。{{src:w2-linux-module-h}}

因此，内建驱动随内核启动按 initcall 顺序执行，模块则通常在系统起来后被 `modprobe` 或 `insmod` 加载。两者共用同一份驱动源码，但“谁先谁后”完全不同，这一点在第 7 章会转化为 deferred probe 问题。

## 树外模块：一个完整的 hello 模块

树外模块（out-of-tree module）不进入内核源码树，而是针对一棵已经配置好、最好已经完整构建过的内核树编译。Kbuild 文档明确要求：目标内核必须启用模块支持，并保留配置与头文件；`modules_prepare` 可以准备树外模块所需的信息，但不会生成 `Module.symvers`，涉及模块版本校验（`CONFIG_MODVERSIONS`）时仍需完整构建内核。{{src:kernel-modules}}

先看一个完整的最小示例。它声明了两个只读参数、打印若干行日志，并在卸载时打印告别信息。**以下是教学示例，未在本手册中实际编译或上板；请按目标内核树与工具链验证。**

```c title="hello/hello.c"
// SPDX-License-Identifier: GPL-2.0-only
#define pr_fmt(fmt) KBUILD_MODNAME ": " fmt

#include <linux/init.h>
#include <linux/module.h>
#include <linux/moduleparam.h>

static char *who = "world";
static int count = 1;

module_param(who, charp, 0444);
MODULE_PARM_DESC(who, "Who to greet (read-only after load)");
module_param(count, int, 0444);
MODULE_PARM_DESC(count, "How many times to greet (1..5)");

static int __init hello_init(void)
{
	int i;

	if (count < 1 || count > 5) {
		pr_err("count=%d is out of range (1..5)\n", count);
		return -EINVAL;
	}

	for (i = 0; i < count; i++)
		pr_info("hello, %s (%d/%d)\n", who, i + 1, count);

	pr_info("loaded; who=%s count=%d\n", who, count);
	return 0;
}

static void __exit hello_exit(void)
{
	pr_info("goodbye, %s\n", who);
}

module_init(hello_init);
module_exit(hello_exit);

MODULE_LICENSE("GPL");
MODULE_AUTHOR("Embedded Linux Field Manual");
MODULE_DESCRIPTION("A minimal teaching module with parameters and logs");
MODULE_VERSION("0.1");
```

逐段看几个关键点。开头的 `pr_fmt` 让本文件里的 `pr_*` 都带上模块名前缀；`printk.h` 里 `pr_fmt` 的默认值只是 `fmt` 本身，所以这行需要自己写（或由子系统统一重定义）。`module_param()` 把变量暴露为加载参数，同时出现在 `/sys/module/hello/parameters/`；权限 `0444` 表示加载后只读，`charp` 接收字符串指针，`int` 接收整数。`MODULE_PARM_DESC()` 是 `modinfo` 展示的说明文字。{{src:w2-linux-printk-h}}

`__init` 与 `__exit` 是段属性：前者告诉链接器这段代码只在初始化时用，模块加载完成后可回收；后者只在模块卸载路径使用，内建时会被丢弃。`hello_init` 返回 `0` 表示成功，返回负的 errno 表示加载失败，内核会释放该模块；`hello_exit` 返回 `void`，因为卸载时无法“拒绝”已经发生的清理。`module_init()` / `module_exit()` 每个模块只能各用一次，它们负责把函数登记为入口与出口。{{src:w2-linux-module-h}}

`MODULE_LICENSE("GPL")` 不是可有可无的装饰。内核文档说明，可加载模块必须带 `MODULE_LICENSE()` 标签；它不替代源码的 SPDX 许可证标识，但供模块加载器判断是否 GPL 兼容。标为 `Proprietary` 的模块会污染内核（taint），并且加载器会拒绝把这类模块链接到 `EXPORT_SYMBOL_GPL()` 导出的符号上。反过来，若你的模块要使用 GPL-only 符号，就必须声明 GPL 兼容许可证。{{src:kernel-license-rules}}

下面是对应的树外 Makefile。它利用 `KERNELRELEASE` 是否已定义来区分“命令行那次 make”和“Kbuild 读到的第二次 make”：

```makefile title="hello/Makefile"
ifneq ($(KERNELRELEASE),)

obj-m += hello.o

else

KDIR ?= /lib/modules/$(shell uname -r)/build
PWD  := $(shell pwd)

all:
	$(MAKE) -C $(KDIR) M=$(PWD) modules

clean:
	$(MAKE) -C $(KDIR) M=$(PWD) clean

endif
```

`KERNELRELEASE` 为空时，走普通 Makefile 逻辑：切到内核构建目录（`-C`），通过 `M=` 告诉 Kbuild 外部模块源码在哪，目标 `modules` 生成 `.ko`。交叉编译时，把 `KDIR` 指向目标板的 BSP 内核构建目录，并传入 `ARCH` 与 `CROSS_COMPILE`，例如 `make KDIR=/path/to/linux ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu-`；变量会随 `$(MAKE)` 传给子 make。注意目标内核树必须与运行内核的版本、配置匹配，否则常见结果是 `Invalid module format`。{{src:kernel-modules}}

构建、查看与装载的基本流程如下。这里只给命令，不伪造终端输出；`dmesg` 的实际内容取决于你的内核与日志级别：

```bash title="在 hello/ 目录内构建与验证"
make
modinfo ./hello.ko
sudo insmod ./hello.ko who=operator count=2
dmesg | tail -n 20
cat /sys/module/hello/parameters/count
lsmod | grep hello
sudo rmmod hello
```

`modinfo` 读取模块内嵌的 `.modinfo` 段，可核对 `license`、`description`、`author`、`vermagic`、参数与依赖；`insmod` 直接接收 `.ko` 路径，加载参数写成 `名字=值`；`rmmod` 按模块名卸载。若要让 `modprobe` 按别名或依赖自动加载，需要先用 `make modules_install` 安装到 `/lib/modules/$(uname -r)/updates/` 并运行 `depmod`，让 `modules.dep` 与 `modules.alias` 更新。`insmod` 不会替你解析依赖，也不会读取别名表。{{src:kernel-modules}}

:::lab[实验 2：第一个模块]
在实验台上用目标内核树交叉编译 hello 模块，分别以 `who`、`count` 参数加载，观察 `/sys/module/hello/parameters/` 与 `dmesg`；再故意让 `count` 越界，确认 `init` 返回 `-EINVAL` 时模块被完整拒绝。具体步骤见 [实验 2：第一个模块](#/lab/lab-02-module)。
:::

模块之间只能通过显式导出的符号互相调用。`EXPORT_SYMBOL()` / `EXPORT_SYMBOL_GPL()` 把符号放入内核符号表，`modpost` 在构建期检查未定义符号并写入 `Module.symvers`；使用另一个树外模块的导出时，需要在构建配置里提供 `KBUILD_EXTRA_SYMBOLS` 或把两者放在同一顶层 Kbuild 中。使用 GPL-only 符号的许可证约束见上。{{src:kernel-modules}}{{src:kernel-license-rules}}

:::warning[不要把 LDD3 的模块模板原样搬过来]
《Linux Device Drivers》第三版是理解字符设备、并发与设备模型的经典，但它描述的是 2.6 时代的内核。书中不少写法（包括设备类与驱动回调的签名）已经在后续版本演进；本手册以 Linux v6.18 源码为准。写新代码前，先对照 `include/linux/` 里的声明，而不是照抄旧书或旧博客。{{src:ldd3}}
:::

## 模块生命周期：谁在调用 init，谁在等待 exit

把前面的命令拆开看，加载与卸载是两条由内核主导的路径：

:::diagram[一个 .ko 的加载与卸载路径]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>insmod / finit_module</strong><span>读入 ELF，校验 vermagic 与签名</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>load_module</strong><span>布局、符号解析与重定位</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>do_init_module</strong><span>状态进入 COMING，调用 hello_init()</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>MODULE_STATE_LIVE</strong><span>init 返回 0；模块可被使用</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>delete_module</strong><span>引用为 0 → hello_exit() → 释放</span></div>
</div>
:::

用户态的 `finit_module`（`insmod` 通常用它）或 `init_module` 进入内核后，模块加载器先读入 ELF、检查许可与签名，再为各段分配内存、解析符号并应用重定位，最后通过 `do_init_module()` 调用模块的 init 函数。`do_init_module()` 里有三个值得记住的细节：如果 `init` 返回负数，走失败路径并释放模块；如果返回正数，内核只打印一条警告（提示应遵循 `0/-E` 约定），然后仍然把模块留在内核里；如果 `init` 为 `NULL`，则直接成功。初始化完成后，`__init` 段会被回收，模块状态转为 `MODULE_STATE_LIVE`。{{src:w2-linux-module-main-c}}

卸载路径更严格。`delete_module` 先检查模块状态是否为 `LIVE`，再检查“有 init 却没有 exit”的模块（默认不允许卸载），然后通过 `try_stop_module()` 检查引用计数：只有没有额外使用者时才允许把状态置为 `GOING` 并调用 `exit`。因此，`rmmod` 报“模块正在使用”并不是权限问题，而是某处仍持有引用。{{src:w2-linux-module-main-c}}

引用计数由 `try_module_get()` / `module_put()` 维护。模块加载时自己持有一个基准引用，只有其他引用都释放后才可卸载；`try_module_get()` 会在模块已进入卸载流程时失败，因此“先拿引用再使用”能避免代码在卸载后仍被调用。字符设备是很典型的例子：`fops_get()` 会对 `file_operations.owner` 调用 `try_module_get()`，`chrdev_open()` 与 `misc_open()` 都用它来在打开期间持有模块引用；所以只要设备还被某个进程打开，卸载模块通常就不会成功。{{src:w2-linux-fs-h}}{{src:w2-linux-char-dev-c}}{{src:w2-linux-misc-c}}

:::insight[模块不是进程，也不是“小内核”]
内核模块没有独立的地址空间与调度实体，它被链接进内核的地址空间，代码运行在**调用者**的上下文里：`insmod` 路径里是 insmod 进程；用户 `read()` 里是那个用户进程；中断处理里是中断上下文。`current` 指向的是当前正在运行的任务，而不是“模块自己”。这也解释了为什么模块里不能随便 `msleep()`：能否睡眠取决于你此刻在谁的执行上下文里，而不取决于你在哪个 `.c` 文件里。休眠、锁与上下文的规则，会在[第 8 章 中断](#/chapter/08-interrupts)与[第 9 章 并发与同步](#/chapter/09-concurrency)展开。
:::

:::bridge[从 main() + while(1) 到 init + 回调]
裸机的初始化顺序由你写在 `main()` 里，执行一次后进入主循环；Linux 模块只负责“被加载时登记能力、被调用时处理请求、被卸载时撤销登记”。`init` 可能在内核启动早期、也可能在系统启动数分钟后才运行；`exit` 不一定会运行（模块可能一直不卸载，或者内核直接关机）。因此，任何“只在退出时清理”的假设都不成立，初始化中途失败也必须能回滚。第 7 章的 probe 会把这种“可失败、可重试、可撤销”的初始化模型讲完整。
:::

:::warning[init 的三个高频错误]
第一，把 `init` 写成永远返回 0：资源申请失败也返回 0，模块看似加载成功，实际一用就空指针。第二，返回正数：内核只会警告并继续加载，不要把它当作错误处理。第三，把清理代码只放在 `exit`：若 `init` 在中途失败，`exit` 不会被调用，必须用 `goto` 标签在 `init` 内部逆序回滚。此外，`__init` 函数或 `__initdata` 在 init 之后会被释放或丢弃，不能在后续回调里继续引用。{{src:w2-linux-module-main-c}}
:::

## 日志：printk、pr_*、dev_* 与 dynamic debug

内核日志的第一原则是“按严重程度和上下文选接口”。`printk(KERN_ERR "...")` 是最底层的写法；`pr_*` 宏在它之上加了日志级别与 `pr_fmt` 前缀；`dev_*` 则进一步带上设备名与驱动名，适合已经拿到 `struct device *` 的 probe、remove 与设备回调。不要在手头已有 `dev` 时继续用裸 `pr_*`，否则同一系统里多个同类设备打出的日志无法区分。{{src:w2-linux-printk-h}}{{src:w2-linux-dev-printk-h}}

| 接口 | 适用场景 | 注意点 |
| --- | --- | --- |
| `pr_err` / `pr_warn` | 模块级、没有设备上下文，或必须让用户看到的失败 | 不要用来打印每次 I/O；过多日志会淹没现场 |
| `pr_info` | 加载/卸载、初始化完成等低频里程碑 | 默认控制台日志级别可能过滤它，用 `dmesg` 查看缓冲 |
| `pr_debug` / `dev_dbg` | 高频、按需打开的调试细节 | 取决于 `CONFIG_DYNAMIC_DEBUG` 或 `DEBUG`；见下 |
| `dev_err` / `dev_warn` / `dev_info` | probe、remove、设备状态变化 | 自动带设备身份，优先于 `pr_*` |
| `dev_err_probe` | probe 中把错误向上传递 | 专门处理 `-EPROBE_DEFER`，第 7 章详述 |
| `*_ratelimited` | 可能被攻击或硬件异常触发的重复错误 | 限速避免日志风暴，但不能代替根因修复 |

`pr_debug` 与 `dev_dbg` 在未开启 `CONFIG_DYNAMIC_DEBUG` 且未定义 `DEBUG` 时，通常被编译成空操作；开启 dynamic debug 后，它们会在运行时注册为可查询、可开关的 callsite。v6.18 相关的文档把 `/proc/dynamic_debug/control` 作为入口：若该文件存在，说明内核具备 dynamic debug 能力；挂载 debugfs 后，通常也能在 `/sys/kernel/debug/dynamic_debug/control` 找到同一份控制文件。通过向控制文件写入查询，可以只打开某个模块、函数或文件的调试输出。{{src:kernel-dynamic-debug}}

实际操作时，先用 `sudo sh -c "echo 'module hello +p' > /proc/dynamic_debug/control"` 打开目标模块，再用 `grep 'module hello' /proc/dynamic_debug/control` 查看匹配项（输出中的 `=p` 表示已启用）；不再需要时写 `-p` 关闭。也可以在加载时通过模块参数打开：`sudo modprobe hello dyndbg=+p`。查询语法还支持 `func`、`file`、`line`、`format` 等匹配条件，以及给消息加上 `t`（线程 ID）、`m`（模块名）、`f`（函数名）、`l`（行号）等装饰位，例如 `module hello +mf`。这些控制只影响被 dynamic debug 收录的 `pr_debug`/`dev_dbg`/`print_hex_dump_debug` 调用点，不会把 `pr_info` 变成可开关的。{{src:kernel-dynamic-debug}}

排障时，`dmesg -w` 可以边操作边看日志；`journalctl -k` 在 systemd 系统上等价地查看内核日志。日志没出现不一定是代码没执行：控制台的 `loglevel=` 可能把低级别消息挡在控制台之外，但通常仍留在环形缓冲里；`ignore_loglevel` 可让所有级别都上控制台。嵌入板上串口控制台与 `dmesg` 的配置不同，排障时应以 `dmesg` 缓冲为准，并确认日志级别。{{src:kernel-dynamic-debug}}

:::tip[日志要能回答“谁、对哪个设备、哪一步失败”]
用 `dev_err_probe()` 或 `dev_err(dev, "reason: %d\n", ret)` 报告失败时，设备身份和错误码都在一行里；避免只打印 `failed`。涉及用户地址、密钥、序列号等内容时，不要把原始指针或敏感值直接打进日志；`%p` 的打印格式在内核里已有哈希化处理，但最好的做法仍是只打印必要信息。
:::

## 错误处理：负 errno、错误指针与 goto 回滚

Linux 内核的返回约定与裸机不同：成功通常返回 `0`，失败返回**负的 errno**（例如 `-ENOMEM`、`-EINVAL`、`-EFAULT`）；只有返回值是 `int` 或 `long` 的接口用这种约定。返回指针的接口则有两种失败表示：`kmalloc()` 返回 `NULL`，而 `class_create()`、`device_create()`、`devm_kzalloc()` 之外的大量“可能失败”的对象获取函数会返回错误指针——一个落在 `[-MAX_ERRNO, -1]` 的非法指针值，需要用 `IS_ERR()` 判断、用 `PTR_ERR()` 取出 errno。`ERR_PTR(-ENOMEM)` 用来构造错误指针，`IS_ERR_OR_NULL()` 同时接受 NULL，`ERR_CAST()` 用于把一种指针类型的错误指针转成另一种，`PTR_ERR_OR_ZERO()` 可直接把“指针或错误”转成 0/负 errno。{{src:w2-linux-err-h}}

不要用 `if (!ptr)` 检查所有指针：对 `class_create()` 的返回值，它在失败时是非 NULL 的错误指针，`!ptr` 为假，解引用就会崩溃。也不要把 `PTR_ERR()` 用在 `NULL` 上（`NULL` 被当作 0，不会给出错误码）；若接口约定返回 NULL 或错误指针，使用 `IS_ERR_OR_NULL()`。`err.h` 中 `MAX_ERRNO` 为 4095，错误指针的判定正是基于这个范围，所以不能把任意负值指针当普通数据。{{src:w2-linux-err-h}}

下面是一个按“资源获取的逆序回滚”的初始化片段。为了让层次完整，它把第 6 章才会展开的 `cdev` 和 `class_create()` 也用上了；`demo_fops` 假设已在别处定义。**这是片段，不是完整模块。**

```c title="错误回滚示意：成功多少，回滚多少（片段）"
static dev_t demo_devt;
static struct cdev demo_cdev;
static struct class *demo_class;
static struct device *demo_device;

/* 假设 demo_fops 已在前面定义 */
static int __init demo_init(void)
{
	int ret;

	ret = alloc_chrdev_region(&demo_devt, 0, 1, "demo");
	if (ret)
		return ret;

	cdev_init(&demo_cdev, &demo_fops);
	demo_cdev.owner = THIS_MODULE;
	ret = cdev_add(&demo_cdev, demo_devt, 1);
	if (ret)
		goto err_region;

	demo_class = class_create("demo");
	if (IS_ERR(demo_class)) {
		ret = PTR_ERR(demo_class);
		goto err_cdev;
	}

	demo_device = device_create(demo_class, NULL, demo_devt, NULL, "demo");
	if (IS_ERR(demo_device)) {
		ret = PTR_ERR(demo_device);
		goto err_class;
	}

	return 0;

err_class:
	class_destroy(demo_class);
err_cdev:
	cdev_del(&demo_cdev);
err_region:
	unregister_chrdev_region(demo_devt, 1);
	return ret;
}
```

这个写法的要点不是“必须用 goto”，而是把“每一层失败时该撤销哪些已成功动作”写清楚：`goto err_class` 之前只成功拿到了 `cdev` 与 class，所以只销毁 class、删 cdev、释放设备号；不会去 `device_destroy()` 一个尚未创建的 device。标签按获取顺序的逆序排列，每个标签只做一件事，最后统一 `return ret`。内核编码风格明确推荐这种带描述性标签的集中式错误处理，而不是在每层复制多份 `return` 前的清理代码。{{src:kernel-coding-style}}

`class_create()` 在 v6.18 只接受一个参数（类名），返回 `struct class *` 或 `ERR_PTR`；`device_create()` 返回 `struct device *` 或 `ERR_PTR`；`cdev_add()` 返回 `int`。这三者的失败表示不同，正好提醒我们逐个查声明。退出路径则按相反顺序：`device_destroy()`、`class_destroy()`、`cdev_del()`、`unregister_chrdev_region()`。[第 6 章](#/chapter/06-char-device)会把这套设备号、`cdev`、`class` 与 `miscdevice` 的选择讲完整。{{src:w2-linux-device-class-h}}{{src:w2-linux-char-dev-c}}

| 错误码 | 常见含义 | 本模块语境中的触发点 |
| --- | --- | --- |
| `-EINVAL` | 参数或状态非法 | 模块参数越界、ioctl 参数不合法 |
| `-ENOMEM` | 内存不足 | `kmalloc` 失败、设备资源分配失败 |
| `-EFAULT` | 用户地址不可访问 | `copy_to_user`/`copy_from_user` 返回非 0 |
| `-EBUSY` | 资源被占用 | 设备号重复、模块仍被引用 |
| `-ENODEV` / `-ENXIO` | 设备不存在或不匹配 | probe 发现硬件不在、驱动拒绝匹配 |
| `-EPROBE_DEFER` | 依赖尚未就绪，请稍后重试 | 第 7 章的 probe 中等待时钟/regulator |

:::warning[错误处理的三个坑]
一，把 `copy_from_user()`、`copy_to_user()` 的返回值当成“成功复制的字节数”：它们返回的是**未复制的字节数**，0 才表示成功。二，在自旋锁或中断上下文里调用可能睡眠的函数（包括 `kmalloc(GFP_KERNEL)` 和用户拷贝），第 6、9 章会看到后果。三，回滚时释放尚未成功获取的资源，或漏掉已经注册成功的对象；用“获取顺序—标签逆序”对照表检查，比凭记忆可靠。{{src:w2-linux-uaccess-h}}{{src:kernel-coding-style}}
:::

## 排障视角：模块加载失败的观测顺序

看到 `insmod` 失败时，先不要改代码。按下面的顺序收集证据，通常一两轮就能缩小范围：

1. **先看 `dmesg` 的最后几十行。** 模块加载器、`modpost` 检查与 `init` 的日志都会出现在这里；`insmod` 的用户态错误往往只是内核返回码的翻译。用 `dmesg -w` 在另一个终端观察，能避免错过瞬时日志。
2. **核对版本与格式。** `uname -r`、`modinfo -F vermagic ./hello.ko`、目标内核树的 `Makefile` 版本；`Invalid module format` 多数来自 vermagic 不匹配，或拿错了体系结构/内核树。用 `modinfo` 查看 `vermagic`、`depends` 与 `license`。
3. **核对符号与依赖。** `Unknown symbol in module` 通常是符号未导出（缺 `EXPORT_SYMBOL*`）、依赖模块未加载，或 `Module.symvers` 与目标内核不一致。`modprobe` 会按依赖加载，`insmod` 不会；可先加载依赖，或检查 `KBUILD_EXTRA_SYMBOLS`。{{src:kernel-modules}}
4. **核对权限与签名。** `Operation not permitted` 可能是缺少 `CAP_SYS_MODULE`、模块签名校验失败、或内核 lockdown 策略；具体原因以 `dmesg` 为准。不要在未确认策略时反复 `sudo` 重试。
5. **核对是否真的执行了 `init`。** 若没有任何日志，先确认日志级别与控制台设置，再检查 `/sys/module/hello/` 是否出现、`lsmod` 是否有记录；`cat /sys/module/hello/parameters/count` 可验证参数是否按预期传入。
6. **卸载失败时查引用。** `rmmod` 报模块正在使用，先关闭所有打开的设备节点、取消持有引用的工作队列/定时器，并查看 `lsmod` 的引用计数；不要用强制卸载掩盖泄漏。

:::takeaway[本章速记]
- 内核模块没有 `main()`：`init` 由加载路径调用，返回 `0` 或负 errno；`exit` 只在成功卸载时运行。
- Kconfig 决定 `y/m/n` 与依赖，Kbuild 用 `obj-$(CONFIG_...)` 把源码接进内建或模块；树外模块针对匹配的内核树构建。
- 模块的 `init` 失败必须自己回滚；指针可能返回 `NULL` 或错误指针，分别用 `IS_ERR()`/`PTR_ERR()` 与 `NULL` 检查，`goto` 标签按资源获取逆序排列。
- `pr_*` 用于模块级日志，`dev_*` 用于有设备上下文的日志；`pr_debug`/`dev_dbg` 可通过 dynamic debug 在运行时开关。
- 模块是运行在调用者上下文中的内核代码，不是进程；卸载受引用计数约束，`fops.owner` 与设备打开状态都会影响卸载。

下一章[第 6 章 字符设备](#/chapter/06-char-device)从模块的 `init` 走到用户态真正能调用的入口：把 `read()`、`write()`、`ioctl()` 与 `poll()` 接到 `file_operations` 上，并让返回值、用户指针与阻塞语义对齐。
:::
