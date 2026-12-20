在 STM32 上，上电后的世界几乎是线性的：CPU 从复位向量取指，启动文件设置栈并跳到 `main()`，你在 `main()` 里配置时钟、GPIO、UART 和中断，最后在 `while (1)` 中等待事件。外设寄存器就是一个地址，谁先谁后由你决定。

换到一块运行嵌入式 Linux 的板子，物理世界没有变，软件世界却变成了一场接力：Boot ROM 先找下一段代码，引导固件准备内存和镜像，U-Boot 加载内核与设备树，内核初始化各种子系统并让驱动与硬件匹配，最后才轮到 init 进程和应用。同样一句“初始化 UART”，在裸机里是一个函数；在 Linux 里，它分散在设备树、pinctrl、时钟框架和串口驱动几处。

初次接触 Linux 驱动的人常把 Linux 当成“功能更多的裸机程序”：在驱动里寻找 `main()` 的替代品，把裸机的初始化顺序搬进 `probe()`，或者直接解引用物理地址。编译可以通过，加载也可能成功，但设备就是不动。问题往往不在某条寄存器操作，而在于没有看清谁拥有资源、谁负责初始化、谁在什么时候调用你的代码。

本章先不写驱动。我们先把整机拆成六种角色，画出一条从上电到应用的控制流；再把裸机经验逐项映射到 Linux 的抽象；最后给出驱动工程师的源码地图。[第 2 章 启动链](#/chapter/02-boot)、[第 3 章 工具链与构建](#/chapter/03-toolchain) 与 [第 4 章 设备树](#/chapter/04-devicetree) 会分别展开这三条坐标轴，它们都是挂在这张地图上的位置。

## 整机的六种角色与一条控制流

先看这条控制流。AArch64 平台的典型路径是：上电后由 Boot ROM 开始，经可信固件与引导加载程序，把控制权交给 Linux 内核，再由内核启动第一个用户态进程。不同 SoC 的细节差异很大，但这几个“交接点”长期稳定，是建立直觉的好骨架。

:::diagram[启动控制流：从上电到应用的五段接力]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>Boot ROM</strong><span>复位后固化代码，寻找下一阶段</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>引导固件</strong><span>TF-A 阶段与 U-Boot</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>Linux 内核</strong><span>初始化子系统、匹配驱动</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>init</strong><span>PID 1，建立用户态</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>应用与服务</strong><span>业务逻辑、网络、界面</span></div>
</div>
:::

在这条流程背后，需要区分六种角色。它们不是六个依次启动的程序，而是六种职责边界；其中只有一部分是真正运行在板子上的实体。

| 角色 | 主要职责 | 典型产物或位置 |
| --- | --- | --- |
| SoC 与板级硬件 | CPU 核、内存控制器、中断控制器、外设；给出手册、参考设计与电气约束 | 芯片、板卡、数据手册 |
| BSP | 把 SoC 和板卡的差异翻译成引导、内核配置、设备树、板级驱动与用户态配置 | 引导镜像、内核配置、DTS、板级驱动、脚本 |
| 引导固件 | 初始化内存与必要硬件，加载并启动内核，传递设备树和启动参数 | Boot ROM 之后运行的 TF-A 阶段、U-Boot 等 |
| Linux 内核 | 管理 CPU、内存、进程、文件系统与中断，匹配并调用驱动 | `Image`、`vmlinux`、模块 |
| rootfs | 提供 `/init`、C 库、守护进程、应用与配置 | initramfs、ext4、squashfs、UBIFS |
| 工具链 | 在开发主机上把源码变成目标架构的 ELF、内核、DTB 和镜像 | 交叉 GCC、binutils、libc、sysroot |

BSP 值得多说一句。它不是一个运行时组件，而是一组适配工作的集合：引导配置、内核配置、设备树、尚未进入主线的驱动、用户态启动脚本与打包规则都可以属于 BSP。厂商交付的 BSP 常常基于较旧的内核，和主线内核不是同一棵树；因此“这块板子的 BSP 文档这么说”和“主线 v6.18 的 binding 这么写”需要分别核对{{src:bootlin-embedded-slides}}。

工具链则完全运行在开发主机上，不属于目标板的启动链。分清“运行实体”和“工程边界”很重要：后面讨论启动失败、升级签名与构建复现时，它们能帮你判断问题究竟落在固件、内核、rootfs 还是构建系统。

## 启动链：控制权经过谁的手

对采用 TF-A 与 U-Boot 的典型 AArch64 平台，控制权大致这样交接：Boot ROM 加载第一阶段固件；TF-A 依次执行 BL1、BL2，随后 BL31 常驻 EL3 提供运行时服务，可选的 BL32 承载安全世界负载，BL33 通常就是 U-Boot；U-Boot 再加载内核、设备树与 initramfs；内核完成初始化后执行 `/init` 或 `/sbin/init`{{src:tf-a-docs}}{{src:uboot-docs}}。

这里有两个容易混淆的点。第一，TF-A 的 BL1 在 Arm 参考设计里位于“AP Trusted ROM”，但不少 SoC 的 Boot ROM 是厂商固化的另一套代码，可能直接加载 U-Boot SPL，或走 `RESET_TO_BL2` 这类简化路径{{src:w1-tfa-firmware-design}}。第二，SPL 与 TF-A 不是同义词：SPL 是许多引导加载程序自带的小型第一阶段，是否出现、与 TF-A 如何组合，取决于平台。把它当成固定套路，就会在阅读启动日志时把阶段对错。

内核这一侧也有自己的入口约定：引导程序需要按 AArch64 的要求把镜像放到合适位置，准备设备树，并满足寄存器、异常级别、MMU 与中断屏蔽等条件{{src:arm64-booting}}。内核从设备树了解“这块板子有什么”，再让驱动去匹配这些设备{{src:kernel-devicetree}}。至于 U-Boot 如何用 FIT 打包、initramfs 如何解包、`/sbin/init` 如何被选中，第 2 章会逐段展开；这里只需要记住：**启动不是一次跳转，而是多次“准备—交接—再准备”**。

:::insight[为什么启动链要分这么多段]
每一段都在为下一段创造更舒适的运行条件：Boot ROM 只负责把一小段代码搬进 SRAM；BL2 负责把更多镜像搬进 DRAM 并做校验；BL31 留在 EL3，处理运行时安全监控与电源管理调用；U-Boot 提供存储、网络、命令行等交互能力；内核才真正建立虚拟内存、进程和驱动模型。分工的代价是镜像多、加载地址多、失败点也多，收益是每一层都能按自己的资源约束保持简单，并且可以独立更新与验签。
:::

## 裸机经验怎样映射到 Linux

从裸机转到 Linux，最根本的变化不是“寄存器变多了”，而是**控制反转**：在裸机里，你的代码是主动方，按自己的顺序初始化一切；在 Linux 里，你的驱动只是一个被注册的组件，内核在匹配到设备时调用 `probe()`，在卸载时调用清理路径，在打开文件或发起 I/O 时调用你提供的回调{{src:kernel-driver-model}}。

:::bridge[从 main() 到 probe()]
裸机里的 `main()` 是唯一的入口，你决定先开时钟还是先配引脚。Linux 里没有“驱动的 main()”：内核在启动时已经初始化了调度器、内存管理、中断控制器和总线，你的驱动通过 `of_match_table` 声明自己能处理哪个 `compatible`，由设备模型在合适的时机调用 `probe()`。你不能决定自己何时被调用，也不能假定两个全局初始化函数的先后；需要别的资源时，使用框架提供的 get/enable 接口，并准备处理 `-EPROBE_DEFER`。
:::

下面这张表把常见的裸机直觉映射到 Linux 对应物。它只给坐标，不替代后续章节的机制细节。

| 裸机里的做法 | Linux 中的对应物 | 关键差异 |
| --- | --- | --- |
| 启动文件、复位向量 | Boot ROM、TF-A、U-Boot、内核 `head.S` | 启动被拆成多段，每段有自己的镜像、加载地址和运行级别 |
| 在 `main()` 中按序初始化 | initcall、驱动 `probe()` | 控制反转：驱动注册后等待匹配，不能假定初始化顺序 |
| 外设寄存器结构体指针 | DT `reg` + `devm_platform_ioremap_resource()` | CPU 用内核虚拟地址访问；物理地址来自 DT，不能直接解引用 |
| NVIC、中断向量表 | GIC、内核 IRQ 子系统、`request_threaded_irq()` | 硬件中断号要经 irqdomain 映射，执行上下文受内核约束 |
| RCC 时钟使能 | CCF 的 `clocks`/`clock-names` | 时钟是带引用计数的共享资源，由 provider 与 consumer 协作 |
| GPIO 寄存器、引脚复用 | pinctrl 与 gpiolib、`gpios` 属性 | 先复用引脚再申请 GPIO，电气属性与所有权都归框架管理 |
| SysTick、忙等延时 | clocksource/clockevent、hrtimer、`msleep()` | 时间由内核统一管理；可睡眠上下文不能忙等 |
| 全局变量加中断服务程序 | 自旋锁、互斥锁、RCU、原子操作 | 抢占、多核、软中断、工作队列带来更多并发来源 |
| `printf()` 与串口重定向 | libc 的 `write()`/`printf()`、内核的 `printk()`/`dev_*` | 用户态与内核态各有一套输出路径、缓冲与日志级别 |
| `while (1)` 主循环 | 调度器与 idle 线程 | CPU 时间是调度资源，任何线程都不能独占 |

有两个变化最容易被低估。第一个是**地址空间**：裸机里 `0x40000000` 就是外设；Linux 开启 MMU 后，内核代码运行在虚拟地址空间，外设寄存器必须先映射成内核虚拟地址再访问。`kmalloc()` 返回的虚拟地址、总线地址与物理地址也不是一回事，这一点会在第 10 章展开。

第二个是**生命周期**：裸机程序从复位跑到掉电，驱动通常没有“卸载”；Linux 驱动要能经历 `probe()`、设备使用、`remove()` 或模块卸载，还要在失败路径上释放已经申请的资源。`devm_*` 能减轻负担，但不会替你决定并发和顺序{{src:kernel-driver-model}}。

:::warning[把裸机的初始化顺序直接搬进 probe()]
“先写 GPIO 复用寄存器，再开时钟，再配波特率”在裸机里是合理顺序，在 Linux 里却可能什么也没做对：引脚复用可能属于 pinctrl，时钟属于 CCF，波特率属于串口驱动或某个子系统。绕过这些框架直接写寄存器，常见结果是 `probe()` 返回成功、设备却毫无反应，因为时钟没开、引脚还停在复位功能、或者寄存器被别的驱动改了。正确做法是先读设备树中的资源关系（第 4 章），再通过对应框架获取资源，最后才做寄存器访问。
:::

## 在运行中的板子上核对地图

这张地图不是纸上的概念。只要拿到一个能登录的 Linux 系统，就可以用几条命令核对它的身份、启动参数与设备来源。下面的命令只读，不改变系统状态；部分系统需要 root 权限，或者限制了 `dmesg`。

```bash title="核对一台运行中的 Linux 板子"
uname -a
cat /proc/cmdline
tr '\0' '\n' < /proc/device-tree/compatible
readlink /proc/1/exe
ls /sys/bus/platform/devices | head -n 10
dmesg | head -n 20
```

逐条看它们回答了什么：

- `uname -a` 给出内核版本、架构与构建信息。本手册以 Linux 6.18 LTS 为基线{{src:kernel-releases}}，但你手上的板子完全可能运行厂商 BSP 的旧内核；对照源码前先确认版本。
- `/proc/cmdline` 是内核实际收到的命令行，通常来自引导程序。`console=`、`earlycon`、`root=`、`init=` 这些参数的含义会在第 2 章结合启动阶段解释{{src:w1-kernel-params}}。
- `/proc/device-tree/compatible` 是内核所看到的设备树根节点 `compatible` 列表，字符串之间用 `\0` 分隔。它告诉你“固件怎样称呼这块板子”，也是驱动匹配与 machine 识别的起点。
- `readlink /proc/1/exe` 指出 PID 1 到底是谁：可能是 systemd、BusyBox init，也可能是厂商自己写的初始化程序。如果权限不足，可以退而查看 `ps -p 1 -o comm=`。
- `/sys/bus/platform/devices` 列出已经从设备树或 ACPI 填充出来的 platform 设备。节点名通常带着地址，如 `10004000.i2c`，与 DTS 中的单元地址对应。
- `dmesg | head -n 20` 提供最早的启动日志。如果 `dmesg` 被限制，可以看看 `journalctl -k -b` 是否可用；连早期日志都没有时，才需要回到 `earlycon` 这类更前置的观测手段。

如果系统里装了 `dtc`，还可以把内核眼中的设备树直接反编译出来，与源码树里的 DTS 对照。`-I fs` 读取 `/proc/device-tree` 这种目录形式的设备树，`-O dts` 输出文本：

```bash title="把运行中的设备树反编译出来（需 dtc）"
dtc -I fs -O dts /proc/device-tree | sed -n '1,60p'
```

这一步在调试“源码里明明写了、板子上却没生效”时很有用：它看到的是启动时真正交给内核的那棵树，而不是你希望它成为的样子。设备树的语法、绑定与 `dtc` 的更多用法放在第 4 章。

:::lab[实验 1：在 QEMU 上核对这张地图]
[实验 1：搭一套 QEMU AArch64 实验台](#/lab/lab-01-qemu) 会从 Buildroot 构建最小 rootfs，启动 QEMU 并登录串口。把上面六条命令在实验台里跑一遍，记录 `uname -a`、`/proc/cmdline`、`/proc/device-tree/compatible` 与 PID 1，你就拥有了一台可以反复验证“地图”的机器。
:::

## 驱动工程师的源码地图

Linux 源码树很大，但驱动工程师的常用入口相当稳定。下面这些目录不是“要背的清单”，而是排障时最常落脚的几个面。

| 路径 | 放什么 | 什么时候会来 |
| --- | --- | --- |
| `arch/arm64/` | 启动、异常、内存布局、`boot/dts/` 下的板级 DTS | 查启动约定、板级设备树、架构相关代码 |
| `drivers/base/` | device、driver、bus、class、probe 机制、devres | 理解匹配、probe 时机、资源生命周期 |
| `drivers/<子系统>/` | 各类设备驱动与子系统框架 | 找同类驱动、看框架如何调用驱动 |
| `include/linux/` | 内核内部 API 与数据结构 | 查函数声明、结构体字段与宏 |
| `kernel/` | 调度、中断、时间、同步等核心机制 | 查一次回调是在什么上下文里发生的 |
| `mm/` | 页分配、slab、vmalloc、DMA 映射相关 | 查内存与地址映射 |
| `fs/` | VFS 与具体文件系统 | 查 `open()`/`read()`/`write()` 落到哪里{{src:kernel-vfs}} |
| `Documentation/devicetree/bindings/` | binding 契约 | 写或审设备树之前先查 |
| `scripts/`、`tools/` | kbuild、dtc、checkpatch、perf 等工具 | 构建、检查与观测 |

读源码时，建议沿着“可观察现象 → 调用路径 → 数据结构”走，而不是从第一个文件开始读。比如想知道一颗 I2C 传感器为什么没有 `probe()`：先在 DTS 找到节点和 `compatible`，查对应的 binding，再找驱动的 `of_match_table`，最后看 I2C 核心如何创建设备并匹配驱动。这条链会在第 4、7、18 章逐步补全。调度器、VFS、设备模型这些“大块头”并不是每章都从零讲起，而是作为驱动运行的背景出现{{src:kernel-scheduler}}{{src:kernel-vfs}}{{src:kernel-driver-model}}。

查 API 时以目标内核源码为准。本手册以 v6.18 为基线，可以在 GitHub 的 `torvalds/linux` 仓库 `v6.18` 标签下看真实声明{{src:linux-kernel-docs}}；如果板子跑的是厂商 BSP，先找 BSP 自己的内核树和文档，不要假设它与主线一致。

## 边界与排障视角

拿到一块“不工作”的板子，最容易犯的错是从自己最熟悉的寄存器开始改，而不是先判断故障落在哪一段。下面这张表给的是分诊顺序：先找“最后一条成功证据”，再看它后面是谁。

| 阶段或层 | 典型现象 | 第一手证据 |
| --- | --- | --- |
| 上电与 Boot ROM | 串口完全无输出，或电流异常 | 启动介质、启动引脚或熔丝配置、Boot ROM 版本、串口硬件 |
| 引导固件 | U-Boot 能进但内核起不来；FIT 校验失败 | U-Boot 版本、加载地址、FIT 配置、DTB、`bootargs` |
| 内核早期 | `Starting kernel ...` 之后没有任何内核日志 | `earlycon`、Image 与 DTB 是否符合 arm64 启动约定 |
| 内核初始化 | kernel panic、`No working init found` | `dmesg`、`root=`、initramfs 内容、内置驱动 |
| 用户态 | 服务起不来，应用报 ABI 或共享库错误 | `readelf`、动态加载器、rootfs 中的库与 init 脚本 |
| 驱动与设备 | `probe()` 不执行、无中断、读写无响应 | 设备树、binding、匹配表、pinctrl、时钟与 regulator |

这张表只是分诊，不是诊断。真正的定位需要在相邻阶段之间找证据：U-Boot 打印了 `Starting kernel ...`，说明镜像已经被交给内核；若此后完全没有日志，问题更可能在内核入口、DTB 或早期控制台，而不是 `/sbin/init`。如果 U-Boot 能正常输出、内核日志也正常，但某个外设没有 `probe`，则应回到设备树和驱动匹配，而不是先重装 rootfs。各阶段的典型日志与判读方法会在第 2 章展开。

还有一条边界来自 BSP：厂商内核里可能存在主线没有的 binding、私有 API 或补丁。把主线 DTS 直接塞进厂商旧内核，或者把厂商驱动当主线 API 来学，都会引入难以定位的偏差。判断依据应当是板子实际运行的内核版本、厂商文档和对应源码，而不是“某块开发板可以这样写”。

:::insight[为什么 Linux 要加“设备模型 + 设备树”这层间接]
裸机项目通常是一块板子配一份代码，板级差异写成宏或直接写进 `main()`。当芯片厂商希望同一份内核支持许多板卡时，这种做法的代码量会随板卡数膨胀。Linux 把“设备在哪里、有哪些资源”抽成数据（设备树），把“驱动程序能处理什么”抽成匹配键（`compatible`），再由设备模型统一完成匹配、探测、电源管理与资源生命周期{{src:kernel-driver-model}}{{src:kernel-devicetree}}。代价是运行时的间接更多、`probe()` 时机受依赖关系影响、binding 必须作为 ABI 维护；收益是板级描述与驱动逻辑解耦，同一个内核镜像可以搭配多份 DTB。
:::

## 设计取舍：一块板，一个内核，还是一条产品线

最朴素的做法是“一块板子一份内核源码”，把板级差异写死在代码里。它在单板、短周期项目里并非不可行，尤其当团队已经熟悉厂商 BSP 时。但随着板卡变体、外设组合和产品线增多，会把大量重复代码带进内核，也让“升级内核”变成逐板合入的工作。把硬件描述移到设备树、让一个内核支持多份 DTB，是主线 Linux 的选择；它把一部分复杂度从 C 代码转移到了 binding 与启动配置上{{src:kernel-devicetree}}。

另一条边界是 ABI。内核对外提供的系统调用与用户态接口需要保持稳定，所以“升级内核后旧应用仍能跑”是目标；而内核内部 API 并没有这样的承诺，驱动需要随内核版本重编甚至修改，这一点在内核文档里写得很直白{{src:w1-stable-api}}。设备树的 binding 则处在中间：它连接固件与内核，同样需要按 ABI 来维护，第 4 章会专门讨论。

因此，阅读驱动代码前先确认三件事会很有帮助：目标内核版本、板卡的设备树与 binding 来源、该驱动是否来自主线。本手册统一以 Linux 6.18 LTS 为基线{{src:kernel-releases}}，但方法比版本更重要：看清每层职责，沿着证据定位，再把版本差异当作需要核对的事实，而不是靠记忆猜。

:::takeaway[本章速记]
- 整机有六种角色：SoC、BSP、引导固件、内核、rootfs、工具链；只有其中一部分是板上运行实体。
- 典型启动链是 Boot ROM → TF-A 阶段 → U-Boot → 内核 → init；具体路径因平台而异。
- 裸机到 Linux 的核心转变是控制反转：驱动注册后等待匹配，由内核调用 `probe()` 与各回调。
- 外设资源来自设备树，访问前要经过 pinctrl、时钟、regulator、IRQ 等框架；不能把物理地址当指针用。
- 用 `uname -a`、`/proc/cmdline`、`/proc/device-tree/compatible`、`readlink /proc/1/exe` 核对一台真实系统。
- 下一步：[第 2 章 启动链](#/chapter/02-boot) 会把“控制权怎样一段段交接”拆开，并教你在日志里找到每一段的证据。
:::
