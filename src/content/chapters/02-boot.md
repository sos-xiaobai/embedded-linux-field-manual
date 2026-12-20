串口上出现 U-Boot 的提示符，说明引导加载程序已经接管；敲下 `boot` 后打印一行 `Starting kernel ...`，随后却没有任何输出。另一块板子能一路打印到内核日志，最后停在 `No working init found`。两件事看起来都是“启动失败”，但前者可能连内核入口都没走到，后者却是 rootfs 里缺少一个可执行的 init。若没有阶段模型，排障就会变成盲目地重刷镜像。

AArch64 的启动没有一条放之四海而皆准的路径：不同 SoC 的 Boot ROM、是否使用 TF-A、有没有 SPL、内核是直接加载还是装进 FIT，都会改变交接次数。但“谁把什么准备好、交给谁、在哪个异常级别运行”这几个问题长期稳定。本章先建立一个典型阶段模型，再逐段看 Boot ROM、TF-A、U-Boot、内核入口与第一个用户进程，最后用日志把这些阶段对上号。

## 阶段模型：控制权经过谁的手

先看一条常见的 AArch64 启动链。它假设平台使用 TF-A 与 U-Boot，内核与设备树由 U-Boot 加载；这是许多 Arm 参考设计与开发板的做法，但不是唯一答案。

:::diagram[典型 AArch64 启动链：从复位到用户态]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>Boot ROM</strong><span>固化代码，选择启动介质</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>TF-A</strong><span>BL1 → BL2 → BL31（可选 BL32）</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>U-Boot（BL33）</strong><span>加载 Image、DTB、initramfs</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>Linux 内核</strong><span>初始化子系统、匹配驱动</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>init</strong><span>/init 或 /sbin/init</span></div>
</div>
:::

把每一段的运行位置、职责和可见证据列出来，就得到一张排障用的分诊表：

| 阶段 | 典型运行位置 | 主要职责 | 可观察证据 |
| --- | --- | --- | --- |
| Boot ROM | SoC 片上 ROM | 按启动配置选择介质，加载并跳转到下一阶段 | 通常无统一日志；取决于平台是否有早期串口输出 |
| TF-A | 安全世界；BL31 常驻 EL3 | 建立信任链、初始化安全世界、提供 EL3 运行时服务 | TF-A 的启动 banner；具体是否打印取决于构建配置 |
| U-Boot | 非安全世界，EL2 或 EL1 | 初始化存储与设备，加载镜像，准备启动参数，跳转内核 | U-Boot 版本行、命令提示符、`Starting kernel ...` |
| Linux 内核 | EL1 或 EL2 | 建立虚拟内存与调度，初始化子系统，匹配并探测驱动 | `Linux version ...`、`Kernel command line:`、驱动日志 |
| init | EL0 | 挂载文件系统、启动服务与应用；PID 1 回收孤儿进程 | `Run /sbin/init as init process`、systemd 或 BusyBox 日志 |

需要提醒的是，表里的“可观察证据”只是常见位置，不是标准输出协议。串口没有打印某一级，并不代表它没有执行：控制台可能还没初始化、日志级别可能被调低、也可能输出到了别的 UART。第 7 章会讨论更系统的观测手段；这里先记住：**证据要结合“控制权是否已经交接”来判断**。

## 上电第一段：Boot ROM 与 SPL

CPU 复位后从 SoC 内部固化的 Boot ROM 开始执行。Boot ROM 根据启动引脚、熔丝或寄存器配置选择启动介质，把下一阶段代码搬进片上 SRAM 或内存，然后跳转过去。这段代码通常不能由用户修改，其行为、启动介质顺序与是否验签由具体 SoC 决定，Linux 内核文档不会描述它；因此不要在排障时把某颗芯片的 Boot ROM 细节当作通用知识。

很多平台会在 Boot ROM 之后先运行一个小型第一阶段程序。U-Boot 生态里常见的是 **SPL**（Secondary Program Loader）：它在 SRAM 中运行，初始化 DRAM，再把完整的 U-Boot 搬进内存。SPL 是 U-Boot 自己的第一阶段，和 TF-A 不是同一个东西；某块板子可能用 U-Boot SPL，也可能用 TF-A 的 BL1/BL2，或者由 Boot ROM 直接加载 TF-A 的 BL2。把“SPL”与“TF-A”当成同义词，会在分析镜像布局时出错{{src:w1-tfa-firmware-design}}{{src:uboot-docs}}。

多核 SoC 还需要决定谁先跑。TF-A 的冷启动流程通常选一个主 CPU 执行主要初始化，其他 CPU 保持在平台相关的安全状态，之后再通过 PSCI 或 `spin-table` 启动{{src:arm64-booting}}。这解释了一个常见现象：早期日志只来自一个 CPU，直到内核的 SMP 初始化与 `CPU_ON` 调用才陆续看到其他核上线。

:::bridge[复位向量不再属于你]
STM32 的启动文件是你亲手写的：设置栈、清 BSS、调用 `SystemInit()`，然后进入 `main()`。在 Linux 板子上，复位之后运行的是 ROM 里的代码，接下来是厂商或 TF-A 的固件，再接下来是 U-Boot。你的代码要到内核阶段的驱动 `probe()` 才登场。不要试图在驱动里“补做”启动文件或 Boot ROM 的工作——内存控制器、时钟树和安全世界早已由前面的阶段初始化；驱动只需要在设备树描述的资源范围内，按框架约定接管自己的设备。
:::

## TF-A：EL3 中的可信固件

理解 TF-A 之前，先复习 AArch64 的异常级别：EL0 跑用户程序，EL1 跑操作系统内核，EL2 是虚拟化层，EL3 是安全监控层；EL2 和 EL3 都是可选的{{src:arm-exception}}{{src:arm-arm}}。TF-A（Trusted Firmware-A）是 Arm 主导的可信固件参考实现，它在安全世界完成启动，并把非安全世界交给 U-Boot 或 UEFI 这类 BL33 镜像{{src:tf-a-docs}}。

在 AArch64 的 TF-A 参考流程里，冷启动分为以下阶段{{src:w1-tfa-firmware-design}}：

- **BL1**：位于 AP Trusted ROM 中的第一阶段，负责把 BL2 加载到安全内存（启用可信启动时还包括认证），然后交接。
- **BL2**：可信启动固件，继续加载 BL31、可选的 BL32 与 BL33，准备它们的入口信息；启用可信启动时会在加载过程中认证这些镜像。
- **BL31**：EL3 运行时固件，常驻内存，负责非安全世界与安全世界之间的切换，并实现 PSCI 等运行时服务。
- **BL32**：可选的 Secure-EL1 负载，典型是 OP-TEE 之类的可信 OS；没有安全负载时可以不使用。
- **BL33**：非安全世界的固件，例如 U-Boot 或 UEFI，负责继续引导操作系统。

这些镜像经常被打包进一个 **FIP**（Firmware Image Package）里。FIP 里包含哪些镜像由平台决定：它可能包含 BL2、BL31、BL32、BL33 以及各阶段的配置，也可能把 BL1 留在 ROM 中；多数平台需要提供 BL33{{src:w1-tfa-image-terminology}}。理解“FIP 是一个容器，而不是某一种固定镜像”，在阅读构建脚本和烧写布局时很有帮助。

BL31 为什么要常驻？因为非安全世界运行期间仍需要进入 EL3：例如内核启动从核、CPU 热插拔、系统挂起与恢复，都会通过 SMC 指令调用 PSCI 服务，最终由 BL31 处理{{src:w1-tfa-firmware-design}}。AArch64 内核在设备树中用 `enable-method = "psci"` 描述从核的启动方式，并约定内核会发出 `CPU_ON` 调用{{src:arm64-booting}}。所以“BL31 被加载过一次”并不等于它已经退出；它通常要在整个运行期占据一块保留内存。

TF-A 的这些描述来自 Arm 参考设计与 TrustZone 实现，平台可以裁剪或替换：有的平台在 Boot ROM 之后直接进入 BL2（`RESET_TO_BL2`），有的安全监控由厂商固件承担。阅读厂商的 TF-A 移植代码时，应把“参考实现”与“本平台实际镜像”分开看{{src:w1-tfa-firmware-design}}。

:::insight[为什么安全监控要留在 EL3]
把安全世界服务放在最高异常级别，非安全世界就不能绕过它直接访问安全内存；每次需要安全服务时，普通世界执行 SMC 陷入 EL3，由 BL31 决定是否放行。代价是常驻内存、上下文切换成本与更高的构建复杂度，收益是密钥、安全存储、可信执行环境等能力有了统一的入口。理解这一点，后面对 PSCI、TrustZone 与安全启动的讨论就不只是名词堆叠。
:::

## U-Boot：从硬件初始化到启动目标

在 TF-A 流程中，U-Boot 通常扮演 BL33；没有 TF-A 的平台也可能由 Boot ROM 或 SPL 直接加载 U-Boot。它的工作可以概括成三件事：让存储、串口、网络等必要设备可用；找到要启动的镜像；准备内核所需的参数并把控制权交出去。U-Boot 自己也有驱动模型与设备树：一套用于 U-Boot 自身的控制设备树，另一份才是传给内核的 DTB，两者不应混为一谈{{src:uboot-docs}}。

U-Boot 用环境变量保存启动配置，比如 `bootargs`、`bootcmd`、`fdtfile` 等。`bootargs` 的文档定义是“启动操作系统或二进制镜像时传入的命令行参数”{{src:w1-uboot-env}}。在典型的设备树引导路径中，U-Boot 会把它写进内核所收设备树的 `/chosen/bootargs`；最终以目标机上 `cat /proc/cmdline` 看到的为准。除了命令行，常见的启动材料还有内核镜像、设备树 blob、可选的 initramfs；它们放在哪个分区、文件名是什么，由平台的启动方案决定。

现代 U-Boot 推荐用 **standard boot** 组织启动流程。它把“从哪里读”（bootdev）、“用什么格式找”（bootmeth）与“找到的启动描述”（bootflow）分开，由 `bootflow` 命令统一操作{{src:uboot-bootstd}}。一个常见的交互是：

```bash title="用 bootflow 查看和启动候选"
bootflow scan -l
bootflow list
bootflow select 0
bootflow boot
```

`bootflow scan -l` 扫描启动设备并列出找到的 bootflow；`bootflow list` 再看一次扫描结果；`bootflow select` 选择序号；`bootflow boot` 启动它{{src:w1-uboot-bootflow}}。需要注意，完整命令集依赖 `CONFIG_BOOTSTD_FULL` 等配置；若只启用了精简支持，可能只有 `bootflow scan` 可用。很多产品仍使用板级脚本或旧的 distro boot 流程，读日志时应先看 U-Boot 的配置与启动命令，而不要假定它一定走 bootstd。

### 原始 Image 与 FIT

如果内核以原始 `Image` 提供，`booti` 负责把内核、initrd 与 DTB 放到约定位置并跳转。它的形式是 `booti [addr [initrd[:size]] [fdt]]`{{src:w1-uboot-booti}}。`booti` 还支持压缩的 `Image.gz`，但需要设置 `kernel_comp_addr_r` 与 `kernel_comp_size` 等环境变量，给解压留出内存{{src:w1-uboot-booti}}。这对应 AArch64 内核本身不带解压器的特点：镜像若被压缩，解压是引导程序的职责{{src:arm64-booting}}。

更常见的做法是把多个镜像打成 **FIT**（Flat Image Tree）。FIT 的源文件是 `.its`，用 U-Boot 源码树构建出的 `mkimage` 编译成 `.itb`；`mkimage -l` 可以列出镜像内容{{src:uboot-fit}}{{src:w1-fit-spec}}。下面是一份最小教学示例，假设镜像文件都在 `mkimage` 的工作目录中：

```dts title="acme-board.its：内核 + DTB 的 FIT（教学示例）"
/dts-v1/;

/ {
	description = "ACME board FIT";
	#address-cells = <2>;

	images {
		kernel {
			description = "Linux 6.18 Image";
			data = /incbin/("Image");
			type = "kernel";
			arch = "arm64";
			os = "linux";
			compression = "none";
			load = <0x0 0x80080000>;
			entry = <0x0 0x80080000>;
			hash-1 {
				algo = "sha256";
			};
		};

		fdt-1 {
			description = "ACME board DTB";
			data = /incbin/("acme-board.dtb");
			type = "flat_dt";
			arch = "arm64";
			compression = "none";
			hash-1 {
				algo = "sha256";
			};
		};
	};

	configurations {
		default = "conf-1";

		conf-1 {
			description = "ACME board";
			kernel = "kernel";
			fdt = "fdt-1";
		};
	};
};
```

这个例子里，`images` 定义可被加载的组件，`configurations` 把它们组合成一个可启动配置：`kernel` 指定内核镜像，`fdt` 指定设备树，`default` 指定默认配置。`load` 与 `entry` 的地址编码取决于根节点的 `#address-cells`：本例声明为 2，所以每个地址用两个 cell 表示；示例中的 `0x80080000` 是**假定的板级加载地址**，实际值必须服从平台内存布局与 U-Boot 的加载规划，不能照抄{{src:w1-fit-spec}}。`hash-1` 让 FIT 能校验镜像完整性；若要防篡改，还需签名与密钥管理，这属于第 26 章的安全话题{{src:uboot-fit}}。

用 `mkimage -f acme-board.its acme-board.itb` 生成镜像，再用 `bootm` 之类支持 FIT 的命令启动。与“裸 Image + 单独 DTB”相比，FIT 把组件、配置、校验信息打包在一起，也更容易为同一份内核选择不同的 DTB；代价是构建链多了一步 `mkimage`，启动命令和配置也更复杂。

## 内核入口：x0、DTB 与命令行

U-Boot 打印 `Starting kernel ...` 并跳转后，CPU 从 AArch64 内核镜像的第一条指令开始执行。内核文档对“引导程序必须保证什么”有明确要求；其中最关键的是{{src:arm64-booting}}：

- 主 CPU 直接跳到内核镜像第一条指令；`x0` 存放设备树 blob 的物理地址，`x1` 到 `x3` 为 0。
- CPU 处于非安全状态，可以是 EL2（文档推荐，便于使用虚拟化扩展）或 EL1；所有 CPU 以相同异常级别进入内核。
- 所有中断在 `PSTATE.DAIF` 中被屏蔽；MMU 关闭；指令缓存可以开，但不得残留旧内核镜像的缓存行；进入前要停止可能写内存的 DMA 设备。
- DTB 必须 8 字节对齐、不超过 2 MB，且不能落在需要特殊内存属性的 2 MB 区域内。
- 内核 `Image` 放在 2 MB 对齐基址加 `text_offset` 的位置；若传 initramfs，其物理位置还有额外窗口约束。

`Image` 开头有一个 64 字节的头部：`code0`/`code1` 负责跳到 `stext`，`text_offset` 给出加载偏移，`image_size` 给出有效大小，`flags` 记录大小端与页大小等信息，偏移 `0x38` 处的 magic 是 `0x644d5241`（小端字节序对应 `ARM\x64`）{{src:arm64-booting}}。这些字段解释了为什么“把 vmlinux 直接下载到内存”通常不能启动：`vmlinux` 是带符号与段信息的 ELF，引导程序要加载的是经过处理的 `Image`。`vmlinux` 仍然是调试与符号解析的关键，第 25 章会用到它。

AArch64 内核没有内置解压器，所以 `Image.gz` 需要引导程序解压；若引导程序不支持，就直接用未压缩的 `Image`{{src:arm64-booting}}。U-Boot 的 `booti` 通过 `kernel_comp_addr_r` 和 `kernel_comp_size` 支持压缩 Image，正是这一约束的体现{{src:w1-uboot-booti}}。

内核命令行决定了很多早期行为。几个最常用的参数是{{src:w1-kernel-params}}：

- `console=`：指定正式的控制台设备，例如 `ttyAMA0` 或 `ttyS0`，具体名称取决于 UART 驱动。
- `earlycon=`：在完整控制台驱动就绪之前，使用轮询方式输出早期日志。无参数时，它会看设备树 `/chosen/stdout-path` 或 ACPI SPCR；带参数时可以写成 `earlycon=pl011,<addr>` 这样的形式，要求串口已由更早阶段配置好。
- `keep_bootcon`：调试时保留 boot console，不因正式控制台注册而注销它。
- `root=`、`rootwait`、`rw`：指定根文件系统设备与挂载等待策略；`init=` 与 `rdinit=` 分别覆盖真实 root 与 initramfs 的 init 程序{{src:w1-kernel-params}}。

一个设备树中的 `/chosen` 片段可能长这样。这是 QEMU `virt` 风格的教学示例：PL011 在 QEMU 中的常见基址是 `0x09000000`，`serial0` 还需要在 `aliases` 中定义；其他平台必须按自己的 DTS 与手册替换。

```dts title="chosen：命令行与 earlycon（QEMU virt 风格示例）"
chosen {
	bootargs = "console=ttyAMA0,115200 earlycon=pl011,0x09000000 root=/dev/mmcblk0p2 rootwait rw";
	stdout-path = "serial0:115200n8";
};
```

要注意，`earlycon` 是早期调试工具，不是正式控制台：当真正的 console 注册后，boot console 通常会被注销，这就是为什么有些平台早期日志有输出、进入驱动阶段后反而“安静”了；调试时可用 `keep_bootcon` 观察这段空窗{{src:w1-kernel-params}}。`console=` 写错设备名、`earlycon` 写错 UART 类型或地址，也会得到“没有日志”的假象。

:::warning[Starting kernel ... 之后没日志，不等于内核没运行]
`Starting kernel ...` 是 U-Boot 在跳转前打印的，只能证明镜像已经被交接。此后没有输出，可能是内核还没到控制台初始化、DTB 解读或早期映射就卡住，也可能是 `console=`/`earlycon` 配置没有匹配上实际 UART。排障时应先用正确的 `earlycon` 或设备树 `stdout-path` 建立早期观测，再核对 Image 类型、加载地址与 DTB 是否符合 AArch64 启动约定；不要一开始就怀疑 `/sbin/init`。
:::

## 从内核到第一个用户进程

内核启动后，`start_kernel()` 建立调度器、内存管理、中断与各种子系统，随后创建 PID 1 的内核线程 `kernel_init`。理解 `kernel_init` 的分支，就能解释大多数“已经看到内核日志但进不了系统”的问题。v6.18 的 `init/main.c` 中，流程可以概括为{{src:w1-kernel-init-main}}：

1. `kernel_init_freeable()` 执行大部分初始化，包括 `do_basic_setup()` 中的 initcall、等待 initramfs 解包完成 `wait_for_initramfs()`，并尝试把 `/dev/console` 接到标准输入输出。
2. 检查 `ramdisk_execute_command`（默认是 `/init`，可用 `rdinit=` 覆盖）是否可执行。若可执行，就把它作为 PID 1 运行；否则调用 `prepare_namespace()` 挂载 `root=` 指定的根文件系统。
3. 接着按顺序尝试：`init=` 指定的程序（`execute_command`）、编译时配置的 `CONFIG_DEFAULT_INIT`、`/sbin/init`、`/etc/init`、`/bin/init`、`/bin/sh`。
4. 若都失败，panic 并提示 `No working init found. Try passing init= option to kernel.`；若显式指定的 `init=` 失败，也会直接 panic。

这里的关键是 **initramfs**。按内核文档，initramfs 是一个 gzip 压缩的 cpio 归档，启动时被解包到 rootfs（ramfs/tmpfs 的一个实例）；解包后若 rootfs 中存在 `/init`，内核就把它作为 PID 1 执行，由它负责寻找并挂载真正的根设备{{src:w1-kernel-ramfs-initramfs}}。若 rootfs 中没有 init 程序，内核才回退到旧的根分区挂载路径。initramfs 可以内嵌在内核中（`CONFIG_INITRAMFS_SOURCE`），也可以由引导程序单独传入；两者最终都是把归档解到 rootfs{{src:kernel-initrd}}{{src:w1-kernel-ramfs-initramfs}}。

initramfs 与旧式 initrd 不要混淆：initrd 通常是某个文件系统的镜像，需要内核有对应文件系统驱动，再以 `/dev/ram0` 方式挂载；initramfs 是 cpio 归档，直接解包到 rootfs。initramfs 本身就是 rootfs，所以不能对它 pivot_root 或直接卸载；要从早期用户态切到真实根文件系统，通常由 `/init` 清空 rootfs、把新根挂载到某处，再用 `switch_root` 或等价方式切换{{src:w1-kernel-ramfs-initramfs}}。initrd 的文档则描述了另一套 `pivot_root` 流程{{src:kernel-initrd}}。

一个最小教学版 `/init` 可能只做这几件事：

```sh title="initramfs 中的 /init（教学片段，省略错误处理）"
#!/bin/sh
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev
mount -t ext4 /dev/mmcblk0p2 /root
exec switch_root /root /sbin/init
```

它先挂上 `proc`、`sysfs` 与 `devtmpfs`，把真正的根文件系统挂到 `/root`，再通过 BusyBox 的 `switch_root` 切换并执行 `/sbin/init`。真实产品的 initramfs 往往还要加载模块、处理 dm-verity、检查 A/B 分区或进入恢复模式；这个片段只说明“交接”发生在哪里。`/root` 必须预先存在于 initramfs 中，挂载失败时要有回退，这些都属于实验与工程实现细节，不能把这段脚本直接当成可用的生产 init。

内核只认“可执行文件”，并不知道 systemd、BusyBox init 或厂商自写 init 的差别。systemd 作为 init 时，用 target 单元组织启动：它激活 `default.target` 的依赖，通常 `default.target` 是 `graphical.target` 或 `multi-user.target` 的别名；启动过程高度并行，具体顺序由依赖关系与 target 决定{{src:w1-systemd-bootup}}{{src:systemd-man}}。BusyBox init 则通常读 `/etc/inittab`，更轻量。选择哪一种，取决于产品对启动时间、服务管理、日志与升级的需求。

## 排障视角：用日志给启动链分段

有了阶段模型，就可以把“没起来”拆成几个可判定的问题。下表按控制权顺序列出常见症状与优先检查项。

| 症状 | 最可能在哪一段 | 先收集什么证据 | 下一步 |
| --- | --- | --- | --- |
| 串口完全无输出 | Boot ROM、第一阶段固件或串口硬件 | 电源与复位、启动介质、启动引脚配置、串口连接与波特率 | 用示波器或厂商工具确认最早输出；换启动介质 |
| U-Boot 提示符正常，但 `booti` 报镜像错误 | 镜像格式或加载方式 | 启动的是 `Image` 还是 `vmlinux`，`booti` 还是 `bootm`，FIT 配置文件 | 换用正确镜像与命令；核对加载地址 |
| FIT 启动报 hash 或配置错误 | FIT 内容或签名 | `.its` 的 `images`/`configurations`，`mkimage -l` 输出 | 重新生成 FIT；核对默认配置与 hash |
| 打印 `Starting kernel ...` 后无日志 | 内核最早阶段或控制台 | `earlycon`、DTB 来源、Image 类型与加载地址、`x0` 约定 | 打开 earlycon；核对 arm64 启动条件 |
| 已有内核日志，随后 panic 或报无法挂载根文件系统 | 命令行、存储驱动或 rootfs | `Kernel command line:`、`root=`、分区与文件系统类型、initramfs | 修正 rootfs 与启动参数；确认内置驱动 |
| 报 `No working init found` | 根文件系统或 initramfs 内容 | `/init` 或 `/sbin/init` 是否存在且可执行；动态加载器是否齐全 | 修正 init 路径或补全库；用 `init=` 指定 |
| 内核正常、init 也启动，但服务失败 | 用户态 | init 日志、unit 状态、应用自身报错 | 转用户态与第 15 章文件系统排查 |

有四个“分段标记”很实用：TF-A 的启动 banner（如 `NOTICE: BL31: ...`）、U-Boot 的版本行、内核的 `Linux version ...` 与 `Kernel command line:`、以及 `Run /sbin/init as init process`。它们的具体文本会随版本和配置变化，但分别对应“安全固件已运行”“引导加载程序已运行”“内核已进入并读取命令行”“内核已尝试执行 init”这几个事实{{src:w1-tfa-firmware-design}}{{src:w1-kernel-init-main}}。

如果看不到某一级的日志，先问两个问题：这一级有没有可能运行但没打印？它的输出是否被引到了别的控制台？比如，TF-A 可能没有开启串口日志，Boot ROM 可能从不打印；反过来，内核已经运行但 `console=` 写错时也会一片安静。用 `earlycon` 建立独立于正式 console 的观测，是打破这类循环的常用手段{{src:w1-kernel-params}}。

## 平台差异与设计取舍

把本章的流程当作“参考路径”，而不是“标准答案”。平台差异至少体现在三个地方：其一，第一阶段固件可能是厂商 Boot ROM 直接加载的 SPL、TF-A BL1，或被 `RESET_TO_BL2` 跳过的 BL2；其二，安全监控可能由 TF-A、厂商固件，甚至在不需要安全扩展的设计中不存在；其三，内核可以由 U-Boot 的 `booti`/`bootm` 加载，也可以由 UEFI、厂商 loader 或网络启动加载{{src:w1-tfa-firmware-design}}{{src:uboot-docs}}。理解“每一段在准备什么”比记住某个芯片的启动顺序更有迁移价值。

在构建启动方案时，有几组常见取舍：

- **直接挂载 rootfs，还是使用 initramfs？** 直接挂载更简单、启动更快，但要求存储、文件系统、必要的加密或逻辑卷驱动都编进内核；initramfs 把用户态工具带进早期启动，便于挂载复杂根设备、加载模块、做校验与恢复，代价是额外的内存、启动时间与维护两套环境{{src:kernel-initrd}}{{src:w1-kernel-ramfs-initramfs}}。
- **原始 Image，还是 FIT？** 原始 Image 加 `booti` 适合 bring-up 与简单系统；FIT 把内核、DTB、initramfs 与校验信息封装在一起，便于多配置与签名，但引入 `mkimage`、`.its` 维护和更多启动配置{{src:uboot-fit}}{{src:w1-fit-spec}}。
- **systemd，还是 BusyBox init？** systemd 提供依赖管理、并行启动与统一日志，适合功能多的产品；BusyBox 更小、更可预测，适合资源受限或启动路径固定的设备{{src:w1-systemd-bootup}}。这没有绝对优劣，取决于服务管理需求与团队经验。

:::warning[不要把 QEMU 的启动参数当成通用值]
`ttyAMA0`、`0x09000000`、`0x80080000` 这些示例值只适用于相应的 QEMU 或教学场景；换成真实板卡，UART 类型、地址、内存布局、启动介质都会变化。判断依据应当是板子的 DTS、手册与 U-Boot 环境，而不是“网上某块板子这么写”。同样，`console=` 用的是设备名而不是物理地址，写错设备名不会报错，只会没有输出。
:::

:::takeaway[本章速记]
- 典型 AArch64 链是 Boot ROM → TF-A（BL1/BL2/BL31，可选 BL32）→ U-Boot（BL33）→ 内核 → init；平台可能裁剪或替换其中若干段。
- TF-A 的 BL31 常驻 EL3，通过 SMC 提供 PSCI 等运行时服务；FIP 只是打包容器，内容因平台而异。
- U-Boot 用 `bootargs` 传命令行，用 `booti` 或 FIT + `bootm` 启动；bootstd 用 bootdev/bootmeth/bootflow 组织启动。
- AArch64 入口要求：`x0` 指向 DTB，`x1`–`x3` 为 0，非安全 EL2/EL1，MMU 关闭、DAIF 屏蔽；DTB 有对齐与大小限制，压缩 Image 需引导程序解压。
- 内核先尝试 initramfs 的 `/init`，否则挂载 `root=` 并按 `init=` → `/sbin/init` 等顺序回退；全失败才 panic。
- 用 TF-A banner、U-Boot 版本、`Starting kernel ...`、`Linux version`、`Kernel command line:`、`Run /sbin/init` 给故障分段；下一步进入 [第 3 章 工具链与构建](#/chapter/03-toolchain)，看这些镜像怎样被编译出来。
:::
