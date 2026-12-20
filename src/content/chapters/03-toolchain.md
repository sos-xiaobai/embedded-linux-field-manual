在 x86 开发机上执行 `aarch64-linux-gnu-gcc hello.c -o hello`，编译和链接都可能顺利通过；把 `hello` 拷到 ARM 板子上，却出现三种完全不同的报错：在开发机上直接运行会得到 `Exec format error`；在板子上文件明明存在，Shell 却说 `No such file or directory`；换一个工具链重编后能运行，但一调用某个库函数就报 `version 'GLIBC_2.34' not found`。它们都不是“程序写错了”，而是交叉编译中某个边界没有对齐。

交叉编译要同时对齐三样东西：**指令集与 ABI**（CPU 能不能执行、函数调用约定是否一致）、**C 库与动态加载器**（目标板有没有对应的运行期）以及**构建与打包**（镜像里到底装进了哪个文件）。本章沿这三条坐标展开：先认识工具链与 target triple，再读懂 ELF 与 sysroot，然后看内核、DTB、模块与 rootfs 如何汇合，最后讨论 Buildroot、Yocto 与可复现构建。

## 交叉编译在“交叉”什么

交叉编译器不是在“把 x86 指令翻译成 ARM 指令”。它本身就是一段在 x86 上运行、但后端专门生成 AArch64 机器码的程序，并且按照目标平台的 ABI 安排寄存器、栈与数据类型。它依赖一套与目标匹配的 binutils、C 库头文件和库文件；这些文件放在 **sysroot** 这个“目标根目录视图”里{{src:bootlin-embedded-slides}}{{src:gcc-manual}}。

:::diagram[从源码到可启动系统：四个汇合点]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>源码与配置</strong><span>内核、U-Boot、应用、DTB 源文件</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>交叉工具链</strong><span>GCC、binutils、libc、sysroot</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>目标产物</strong><span>Image、DTB、.ko、ELF 应用</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>rootfs 与镜像</strong><span>库、init、模块、打包</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>启动与运行</strong><span>引导程序加载、动态加载器启动应用</span></div>
</div>
:::

这张图里最容易断的是“03 到 05”：产物在开发机上看起来都对，到了目标板却因为内核版本、CPU 特性、libc 或解释器路径不一致而失败。也可把它理解成一张“证据图”：出问题时，先判断故障发生在编译期、链接期、加载期还是运行期，再去找对应的产物与配置。

:::bridge[从单工程到多构建系统]
裸机工程通常是一个 IDE 工程或一组 Makefile，加上启动文件、链接脚本和源码，最后产出一个二进制。Linux 系统则至少有引导固件、内核镜像、设备树、内核模块与 rootfs 五类产物，它们可能来自不同的构建系统、使用不同的交叉参数。把它们“都编出来”不等于“能一起跑”：内核模块必须匹配内核版本与配置，DTB 必须与内核的 binding 对得上，rootfs 里的 libc 必须与应用和动态加载器同源。工程上，这靠固定的工具链、版本锁定与统一的构建流水线来保证。
:::

## 工具链的组成与 target triple

一套嵌入式交叉工具链通常包括：GCC 驱动与编译后端、binutils（汇编器 `as`、链接器 `ld`、`readelf`、`objdump`、`nm` 等）、目标 C 库（glibc、musl 或 uClibc-ng 等）、目标库的头文件与库文件、动态加载器，以及可选的调试器{{src:bootlin-embedded-slides}}。它们必须使用同一套目标设定，否则就会出现“头文件按 AArch64 编译、链接器却按别的格式布局”之类的隐性错配。

工具链的名字里常见一串 `aarch64-linux-gnu` 或 `arm-linux-gnueabihf`，这就是 **target triple**（目标三元组/四元组）。它大致表达了四件事：架构、厂商或平台、目标操作系统、C 库与 ABI。比如：

- `aarch64-linux-gnu`：AArch64、Linux、GNU C 库（glibc），最常见的一类。
- `aarch64-none-linux-gnu`：Arm 官方 GNU 工具链的常见拼法，`none` 是厂商占位。
- `aarch64-linux-musl`：AArch64、Linux、musl C 库。
- `aarch64_be-linux-gnu`：大端 AArch64。
- `arm-linux-gnueabihf`：32 位 Arm、glibc、EABI、硬浮点；它不能和 `aarch64` 混用。

这些名字是约定，而不是可以靠字符串精确解析的语法；最终以工具链自己的输出为准。GCC 在构建时通过 `--target` 等配置决定默认面向哪个目标、默认 sysroot 在哪里{{src:w1-gcc-configure}}。运行下面几条命令，比记名字可靠：

```bash title="先确认手里是哪条工具链"
aarch64-linux-gnu-gcc -dumpmachine
aarch64-linux-gnu-gcc -print-sysroot
aarch64-linux-gnu-gcc -print-search-dirs
aarch64-linux-gnu-gcc -v
```

`-dumpmachine` 打印配置时的 target triple；`-print-sysroot` 打印默认 sysroot（可能是空字符串，表示没有配置默认根）；`-print-search-dirs` 显示编译器与链接器实际搜索的目录；`-v` 能看到驱动调用的 `cc1`、`as`、`collect2`/`ld` 及其参数。不同工具链的输出不必相同，重点是对照“名字、默认 sysroot、实际搜索路径”三者是否一致{{src:gcc-manual}}。

需要特别区分 `aarch64` 与 `arm`：前者是 AArch64（64 位执行状态），用户态主流使用 LP64 数据模型；后者是 AArch32。AArch64 的 GCC 还提供 `-mabi=ilp32` 与 `-mabi=lp64` 两种数据模型，文档明确说明它们**不链接兼容**：必须整份程序用同一种 ABI 编译，并链接兼容的库{{src:w1-gcc-aarch64-options}}。主线 AArch64 Linux 的用户态以 LP64 为主；如果误选了 ILP32 工具链或库，可能在链接阶段就失败，也可能在运行期因类型布局不同而崩溃。

## sysroot、libc 与 ABI：运行期比编译期更挑剔

**sysroot** 是“目标根文件系统在开发机上的逻辑视图”。GCC 文档解释 `--sysroot=dir` 的语义：编译器本来会在 `/usr/include` 找头文件、在 `/usr/lib` 找库，现在改为在 `dir/usr/include` 和 `dir/usr/lib` 找；`-isysroot` 只影响头文件，而 `--sysroot` 同时作用于库；前提是链接器支持该选项{{src:w1-gcc-directory-options}}。交叉工具链通常在构建时通过 `--with-sysroot` 绑定一个默认 sysroot，于是你不加选项也能找到目标头文件与库{{src:w1-gcc-configure}}。

这带来两个直接推论。其一，**不要把开发机的 `/usr/include` 或 `/usr/lib/x86_64-linux-gnu` 当成目标的头文件和库**；里面有 x86 的 `crt1.o`、`libc.so` 和不同的类型定义。其二，**sysroot 要与目标 rootfs 的 libc 匹配**：用 glibc 2.38 的 sysroot 编译出的程序，要求目标板至少提供它所需的 GLIBC 符号版本；把程序放进更旧的 rootfs，就会出现 `version 'GLIBC_2.xx' not found`。反过来，目标板是 musl，却用 glibc 的 sysroot 编译，即使侥幸链接通过，动态加载器路径也对不上。

C 库的选择还影响“怎么链接”和“运行期需要什么”。glibc 功能最全、与多数发行版一致，但体积较大；musl 更小、静态链接更简单；uClibc-ng 常见于资源受限系统。它们**不是二进制兼容的**：用 glibc 编译的动态 ELF，不能直接换上 musl 的 `.so` 运行。一个 rootfs 内应保持同一套 libc，应用也要用对应的 sysroot 构建{{src:buildroot-manual}}。

ABI 还包括调用约定。AArch64 的过程调用标准 AAPCS64 规定了参数寄存器、返回值、栈对齐、可变参数与浮点/向量寄存器的使用规则{{src:aapcs64}}。C 编译器生成的代码与手写汇编、Linux 内核的 AArch64 C 代码都遵循这套约定；如果手写汇编或外部库调用的约定不一致，即使能链接也可能在函数调用处破坏寄存器或栈。

CPU 特性是另一个容易忽略的维度。GCC 的 `-march=armv8-a` 给出基础架构，`-march=armv8.2-a` 会允许更多扩展指令；`-mcpu` 则同时影响指令选择与调度调优{{src:w1-gcc-aarch64-options}}。用 `-march=armv8.2-a` 编译出的程序，在只支持 Armv8.0 的旧核上可能触发 `SIGILL`。工具链的“默认值”也不一定是最低公共基线，产品固件与第三方库尤其要确认这一点。大小端同理：面向 `aarch64_be-*` 的工具链默认生成大端代码，`-mbig-endian` 可以切换；把大端 ELF 放到小端内核上会遇到格式或数据解释问题{{src:w1-gcc-aarch64-options}}{{src:elf-gabi}}。

:::warning[别用“从主机拷库”来修运行期错误]
在目标板上遇到缺库时，从开发机 `/lib` 或 `/usr/lib` 拷贝 `.so` 看似最快，实际上常常把 x86_64 的库拷进 AArch64 rootfs，或者引入与现有 libc 不匹配的版本。正确做法是：用 `readelf -l` 查出程序要求的解释器，用 `readelf -d` 查出 `NEEDED` 的库，再通过工具链 sysroot、Buildroot/Yocto 的包配置或目标发行版的包管理补齐对应的目标库；若确实要静态链接，用同一套目标库重新构建。
:::

## ELF 与 ABI：读懂交叉编译产物

ELF 是 Linux 上可执行文件、共享库与可重定位目标文件（`.o`、`.ko`）的容器格式。ELF 头记录字长、字节序、机器类型、文件类型与入口地址；程序头描述运行时如何把段映射进内存；节则是链接器与调试器使用的细粒度内容；动态段记录共享库依赖与加载信息{{src:elf-gabi}}。链接器读取若干可重定位目标文件，按照链接脚本与符号表解析引用、重定位地址，最终生成 `ET_EXEC` 或 `ET_DYN` 的可执行/共享对象{{src:binutils-ld}}。

`readelf`、`objdump`、`nm` 都是 binutils 提供的分析工具，在 x86 开发机上也能直接读 AArch64 文件；它们不会执行目标代码。拿到一个“可疑的二进制”，至少看这几层：

```bash title="用 binutils 读 ELF：架构、解释器与依赖"
file hello
readelf -h hello
readelf -l hello
readelf -d hello
readelf -A hello
```

- `file` 给出高层摘要，例如“ELF 64-bit LSB pie executable, ARM aarch64, dynamically linked, interpreter /lib/ld-linux-aarch64.so.1”。它适合快速确认“这是不是 AArch64、是不是动态链接”。
- `readelf -h` 看 ELF 头：`Class`（ELF32/ELF64）、`Data`（小端/大端）、`Machine`（AArch64）、`Type`（`EXEC`/`DYN`/`REL`）、`Entry point`。`Type` 是 `DYN` 不一定表示“库”：PIE 可执行文件也是 `DYN`。
- `readelf -l` 看程序头：`PT_LOAD` 是可加载段；`PT_INTERP` 给出**动态加载器路径**；`PT_DYNAMIC` 指向动态段。程序启动时，内核先按 `PT_INTERP` 找到加载器，再把控制权交给它，由它加载依赖的共享库{{src:elf-gabi}}{{src:w1-ld-so-man}}。
- `readelf -d` 看动态段：`NEEDED` 列出直接依赖的 SONAME，`RPATH`/`RUNPATH` 记录额外的库搜索目录，`SONAME` 是共享库自己的名字。
- `readelf -A` 看 AArch64 的 ELF 属性，例如目标 CPU 架构与 ABI 相关的约定；它有助于判断“这份代码是按哪一档架构编的”。

动态加载器的搜索顺序值得单独记住。按 `ld.so(8)`，对于依赖的共享库，加载器依次检查：`DT_RPATH`（仅在不存在 `DT_RUNPATH` 时）、环境变量 `LD_LIBRARY_PATH`（安全执行模式下忽略）、`DT_RUNPATH`、`/etc/ld.so.cache`，最后是默认的系统库目录{{src:w1-ld-so-man}}。这解释了几类常见现象：把库放在 `/opt/acme/lib`、没有设置 `LD_LIBRARY_PATH`、也没有 `RPATH`/`RUNPATH`，加载器根本不会去那里找；`LD_LIBRARY_PATH` 在 setuid 等安全执行模式下会被忽略；`RPATH` 与 `RUNPATH` 的生效条件与传递性也不同，细节要看 `ld.so(8)`。交叉环境里 `ldd` 往往不可靠（它可能运行目标加载器或读错库路径），优先用 `readelf -d` 静态查看依赖。

另一个实用判断是“静态还是动态”。`-static` 链接的 ELF 不依赖 `PT_INTERP` 与外部共享库，适合没有动态加载器的极简 rootfs 或救援工具；代价是体积更大，且库的静态链接行为（尤其是 glibc 的某些功能）需要单独验证。是否静态链接应由目标 rootfs 的条件与功能需求决定，而不是作为“万能修复”。用 `readelf -l` 看有没有 `PT_INTERP`，一眼就能区分。

## 从源码到可启动镜像：内核、DTB 与模块汇合

内核是这套构建里最特殊的一环：它既是“被构建的产物”，又是“模块的构建环境”。Kbuild 用 `ARCH` 选择架构，用 `CROSS_COMPILE` 指定工具链前缀（必须以 `-` 结尾），用 `O=` 做树外输出目录{{src:kernel-kbuild}}。一次典型的 AArch64 构建如下：

```bash title="内核、DTB 与模块的交叉构建"
make ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu- O=build defconfig
make ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu- O=build -j"$(nproc)" Image dtbs modules
make ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu- O=build INSTALL_MOD_PATH="$ROOTFS" modules_install
```

这里 `defconfig` 只是某个架构的默认配置，不等于“这块板子的完整配置”；真实产品通常会基于它打开外设驱动、关闭不需要的功能，得到自己的 `.config`。`Image` 生成在 `build/arch/arm64/boot/Image`，`dtbs` 生成在 `build/arch/arm64/boot/dts/` 下对应的 `dtb` 文件；`modules` 生成 `.ko` 模块，`modules_install` 把它们装到 `$ROOTFS/lib/modules/<内核版本>/` 下。第 2 章已经讲过，引导程序加载的是 `Image` 而不是 `vmlinux`；`vmlinux` 留给符号解析与调试。

模块的“匹配”比用户态程序更严格。内核加载模块时会检查版本与配置指纹（`vermagic`），启用了 `CONFIG_MODVERSIONS` 时还会检查符号 CRC；内核发布版本、SMP 与抢占等配置都会反映在这些指纹里，不匹配时会出现 `Invalid module format` 或 `disagrees about version of symbol` 一类的错误。因此模块应当用**目标内核的源码树、`.config` 与同一套工具链**构建，并把 `modules_install` 的输出放进 rootfs；不要拿 x86 主机内核的头文件或另一版本的内核树“凑合”{{src:kernel-kbuild}}{{src:kernel-modules}}。

把各类产物放在一起，可以看到“一个可启动系统”其实由多次构建汇合而成：

| 产物 | 典型生成者 | 去向 |
| --- | --- | --- |
| TF-A 的 BL31/BL32 或 FIP | TF-A 构建 | 启动介质或 FIP 所在分区 |
| U-Boot（含 SPL） | U-Boot 构建 | 启动介质 |
| `Image`（及可选的 FIT） | 内核 `make Image`/`mkimage` | 启动介质或 FIT |
| `*.dtb` | 内核 `make dtbs` | 与 Image 一起交给内核，或封入 FIT |
| `.ko` 模块 | 内核或树外模块构建 | rootfs 的 `/lib/modules/<release>/` |
| rootfs 镜像 | Buildroot、Yocto 或手工打包 | 存储分区，或作为 initramfs |
| 应用 ELF | 交叉编译或构建系统打包 | rootfs 的 `/usr/bin` 等位置 |

这些产物的“版本配对”是工程上最容易被低估的部分：DTB 与内核应来自同一份源码与同一套 binding；模块的 `vermagic` 要与运行内核一致；U-Boot 的加载地址与 Image 的 `text_offset`、内存布局要匹配；rootfs 的 libc 要与应用匹配。任何一处错配，都可能在启动或运行期以看似无关的症状暴露出来。

## Buildroot 与 Yocto：两种构建哲学

Buildroot 的模型很直接：一个 Makefile 加一套 Kconfig 配置，`make menuconfig` 选包、选工具链、选内核与根文件系统类型，`make` 从源码下载、编译，最后把 rootfs 与内核等镜像放到 `output/images/`。它默认使用内部交叉工具链，也支持外部工具链；`make sdk` 可以把工具链与 sysroot 打包成 SDK；`BR2_EXTERNAL` 用来把项目自定义内容放在 Buildroot 主树之外{{src:buildroot-manual}}。它默认对每个包内部并行，但顶层包的构建默认是串行的；手册还专门说明顶层并行构建仍是实验特性，所以常见用法是直接 `make`，由 `BR2_JLEVEL` 控制每个包的并行度{{src:buildroot-manual}}。

```bash title="Buildroot：一次配置，整体出镜像"
make qemu_aarch64_virt_defconfig
make menuconfig
make
ls output/images/
```

上面用当前 Buildroot 树里的 `qemu_aarch64_virt_defconfig` 作例子；具体有哪些 defconfig 可用 `make list-defconfigs` 查。Buildroot 的强项是“从零到镜像”的路径短、元数据少、构建时间相对可控；它不生成目标机上的二进制包，也不把运行期包管理作为目标——FAQ 里解释了为什么 `.deb`/`.ipkg` 这类需求会牵动整个 sysroot 与依赖图{{src:buildroot-manual}}。因此它更适合单一配置、无需在设备上在线装包、以整镜像升级为主的产品。

Yocto/OpenEmbedded 则是另一套思路：BitBake 作为构建引擎，layer 组织元数据，recipe 描述一个软件包如何获取、配置、编译、安装与打包；镜像、SDK、包源都可以由同一套元数据生成。典型入口是 `source oe-init-build-env` 进入构建环境，然后：

```bash title="Yocto：用 BitBake 构建镜像与 SDK"
source oe-init-build-env build
bitbake core-image-minimal
bitbake core-image-minimal -c populate_sdk
```

`bitbake core-image-minimal` 构建一个最小镜像；`-c populate_sdk` 生成与镜像配套的 SDK，里面包含目标 sysroot 与工具链包装脚本，适合分发给应用开发者{{src:yocto-docs}}。Yocto 支持 package feed 与目标机包管理，能做分层复用、多机型构建、license 与 SBOM 管理；代价是元数据多、学习曲线陡、首次构建与磁盘占用都明显高于 Buildroot。它适合多产品线、长生命周期、需要严格合规与持续集成的大型团队{{src:yocto-docs}}。

| 维度 | Buildroot | Yocto / OpenEmbedded |
| --- | --- | --- |
| 构建模型 | Make 与 Kconfig，单树配置 | BitBake，layer 与 recipe 元数据 |
| 配置入口 | `make menuconfig`、defconfig | `local.conf`、`bblayers.conf`、recipes |
| 工具链与 SDK | 默认内部工具链；`make sdk` 可导出 | 由构建系统生成；`populate_sdk` 导出 |
| 目标机包管理 | 默认不提供运行期包管理，以整镜像为主 | 支持 package feed 与目标包管理 |
| 可复现构建 | `BR2_REPRODUCIBLE` 实验性支持 | 自 3.1 起强调二进制级可复现，并提供测试 |
| 扩展方式 | 包目录、`BR2_EXTERNAL` | 自定义 layer、recipe、bbappend |
| 适合场景 | 小到中型系统、配置少、快速迭代 | 多产品线、大团队、长期维护与合规 |

两者并非互斥：都可以用外部工具链、都可以做根文件系统覆盖；团队也可能用 Yocto 做基础平台、再为局部项目用 Buildroot 或手写包。选型的关键不是“谁更先进”，而是产品需要多少元数据复用、谁维护、要交付什么形态的 SDK 与升级包，以及团队愿意承担多少构建系统复杂度。

## 可复现构建：相同输入，相同输出

可复现构建（reproducible builds）指的是：相同的源码、配置与工具链，无论何时、在哪个路径、由哪个主机用户构建，都产生逐字节一致的产物。内核文档把它的价值说得很直接：这能验证构建基础设施没有被篡改，也能判断一次源码或工具链变更是否真的改变了二进制{{src:w1-kbuild-reproducible}}。Yocto 文档同样把可复现与安全审计、变更边界和缓存复用联系起来{{src:w1-yocto-reproducible}}。

内核构建会嵌入几类“非代码”信息：`uname()` 与 `/proc/version` 中的版本字符串会包含构建时间与构建者；内嵌 initramfs 的文件时间戳可能被写入；启用 `CONFIG_IKHEADERS` 时还会打包头文件的时间戳。内核文档给出的对策是用 `KBUILD_BUILD_TIMESTAMP` 覆盖时间、用 `KBUILD_BUILD_USER` 与 `KBUILD_BUILD_HOST` 覆盖用户名与主机名；内核自身不鼓励使用 `__DATE__`/`__TIME__`，外部代码若用了，需要通过 `SOURCE_DATE_EPOCH` 统一时间{{src:w1-kbuild-reproducible}}。此外，树外构建的调试信息可能包含绝对路径，需要用 `-fdebug-prefix-map`（内核代码由 Kbuild 自动加 `-fmacro-prefix-map`）处理；启用 `CONFIG_MODULE_SIG_ALL` 时每次生成临时签名密钥也会破坏可复现性；`CONFIG_RANDSTRUCT` 需要固定随机种子；git 工作区的提交与未提交改动也会进入版本字符串{{src:w1-kbuild-reproducible}}。

```bash title="给内核构建固定时间、用户与主机名"
export KBUILD_BUILD_TIMESTAMP="$(git log -1 --format=%cI)"
export KBUILD_BUILD_USER=build
export KBUILD_BUILD_HOST=buildhost
export SOURCE_DATE_EPOCH="$(git log -1 --format=%ct)"
make ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu- O=build -j"$(nproc)" Image dtbs modules
```

这只是内核这一环。整套系统里，Buildroot 与 Yocto 各有自己的处理方式。Buildroot 的 `BR2_REPRODUCIBLE` 会尽量移除构建中的不确定因素，但它在 Config.in 中被标为“实验性”，并且明确受限：当前实现要求使用**同一个输出目录**，因为绝对路径可能泄漏到中间文件甚至目标 rootfs；它还依赖 GCC 工具链包装脚本对 `SOURCE_DATE_EPOCH` 的支持{{src:w1-buildroot-reproducible}}。Yocto 的可复现支持更系统：自 3.1（dunfell）起把时间戳在内的二进制可复现作为目标；实现手段包括用 `DEBUG_PREFIX_MAP` 映射调试路径、用 `PACKAGECONFIG` 显式固定配置、为 recipe 使用隔离的 sysroot、用 `HOSTTOOLS` 限定主机工具，并在 Autobuilder 上持续测试{{src:w1-yocto-reproducible}}。

验证可复现不能只看一次构建成功。可操作的做法是：固定源码提交、工具链版本、配置与 `SOURCE_DATE_EPOCH`；在相同路径（或按构建系统要求）从干净状态连续构建两次；对产物做哈希比较，必要时用 `diffoscope` 这类工具分析差异；把环境信息与哈希写进构建记录。发现差异时，按“时间戳、路径、用户/主机、顺序、随机种子、网络内容、签名”逐项排查，而不是凭感觉改编译选项。

:::insight[可复现是流程属性，不是单个开关]
一个可复现的系统，靠的是版本固定、路径规范化、时间归一、工具链可追溯与签名流程分离，而不是某个 Kconfig 选项。它的收益也不只“哈希一样”：当只有被修改的包发生变化时，安全更新的验证范围、缓存复用与问题定位都会简单得多{{src:w1-yocto-reproducible}}。代价是团队要维持构建环境与流程纪律；在受监管或长期维护的产品上，这笔投入通常值得。
:::

## 排障视角：从运行期症状回溯工具链

把症状按“编译期、链接期、加载期、运行期”分类，比从错误信息里的库名直接猜要快。下面是最常见的一批：

| 症状 | 很可能的原因 | 怎么验证与修复 |
| --- | --- | --- |
| `Exec format error` | ELF 架构/字长/字节序与当前内核不匹配 | `file`、`readelf -h` 看 `Machine`、`Class`、`Data`；换正确的目标工具链或板子 |
| 文件存在却报 `No such file or directory` | `PT_INTERP` 指向的动态加载器不存在；glibc/musl 选错 | `readelf -l` 看 `Requesting program interpreter`；对照目标 `/lib`；统一 libc 或改静态链接 |
| `cannot open shared object file` | `NEEDED` 的库不在搜索路径 | `readelf -d` 看 `NEEDED`/`RPATH`/`RUNPATH`；对照 `ld.so(8)` 搜索顺序；安装库或设路径 |
| `version 'GLIBC_2.xx' not found` | 构建 sysroot 的 glibc 比目标 rootfs 新 | 在目标上查 glibc 版本；用匹配的 sysroot/工具链重建，或升级 rootfs |
| `SIGILL` | 编译目标启用了目标 CPU 不支持的指令 | `readelf -A`；查 `-march`/`-mcpu`；用更低基线重建或换支持该扩展的 CPU |
| `Invalid module format`、符号版本不一致 | 模块与目标内核版本/配置/符号不匹配 | 用目标内核树与 `.config` 重建模块；对照 `modinfo` 的 `vermagic` 与 `uname -r` |
| 启动后 DTB 没生效或内核找不到设备 | DTB 没编、没装进启动介质，或与内核不匹配 | 查构建产物与启动介质；核对 DTS/DTB 与 binding（第 4 章） |

对于模块，`modinfo` 是快速核对工具：

```bash title="核对模块与内核是否配套"
modinfo ./acme.ko | grep -E 'vermagic|depends'
```

如果 `vermagic` 里的内核版本、SMP/抢占等配置与板上的 `uname -r` 不一致，先别怀疑代码；回到内核树与配置，重新构建模块。若硬件能跑但某条新指令触发 `SIGILL`，则回到编译器选项与目标 CPU 能力。

:::lab[实验 1：把交叉编译跑通一遍]
[实验 1：搭一套 QEMU AArch64 实验台](#/lab/lab-01-qemu) 会让你用 Buildroot 构建最小 rootfs，再用交叉工具链编译一个程序放进 QEMU 运行。建议在实验里顺手执行 `readelf -h/-l/-d`，并尝试把一个动态链接程序与一个 `-static` 程序放到目标 rootfs 中对比，观察 `PT_INTERP` 的差异。
:::

:::takeaway[本章速记]
- 交叉编译要同时对齐指令集/ABI、C 库/加载器与构建打包；编译通过只是第一关。
- target triple 表达架构、平台、OS 与 libc/ABI；用 `-dumpmachine`、`-print-sysroot`、`-print-search-dirs` 核对，不要只凭前缀猜。
- sysroot 是目标的根视图；`--sysroot` 同时影响头文件与库，`-isysroot` 只影响头文件；不要拷主机的库来“修”目标板。
- 用 `readelf -h/-l/-d/-A` 看架构、`PT_INTERP`、`NEEDED`/`RPATH`/`RUNPATH` 与 AArch64 属性；用 `ld.so(8)` 解释库搜索顺序。
- 内核模块要用目标内核树与配置构建；`Image`、DTB、模块与 rootfs 必须版本配套。
- Buildroot 简单直接、以整镜像为主；Yocto 元数据丰富、适合多产品线与可持续维护；可复现要靠流程而非单一开关。
- 下一步：[第 4 章 设备树](#/chapter/04-devicetree) 会解释板级硬件描述怎样成为内核可匹配的资源，以及 binding 为什么是 ABI。
:::
