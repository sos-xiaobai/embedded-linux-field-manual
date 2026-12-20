拿到一块只有原理图的新板，最诱人的做法是“先把内核烧进去看看”。但 bring-up 不是碰运气：它是一串**可证伪的顺序**——先证明电到了、时钟稳了、复位放了，再证明启动介质读得到、串口出得来、bootloader 跑得起来，然后才是内核、rootfs、总线和外设。顺序错了，后面所有现象都会被前一级的错误污染。

这一章不再引入新 API。我们把前面 29 章放进同一个工程现场：以“新板首启”为叙事，给出 72 小时内的推进路线和排查决策树，再以一个带 I2C 传感器、显示、以太网/Wi-Fi 与 A/B OTA 的联网终端为例，串起架构、电源、观测、升级、安全、测试与交付。最后一节是一份可审查的交付清单和复盘问题。

## 先定坐标：bring-up 是按顺序排除不确定性

“72 小时”不是承诺，而是一种排序约束：先用最短路径拿到可交互的控制台，再逐层扩大系统能证明的范围。对一块带完整 BSP 的新板，72 小时通常足够走到“内核启动、基本外设、网络可用”的原型；安全启动、功耗、长稳、OTA 与量产测试往往需要数周。无论时间多紧，下面这个顺序不应跳过：

:::diagram[新板首启的五个证据阶段]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>电源与复位</strong><span>电压、时序、复位释放</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>启动介质</strong><span>拨码/熔丝、镜像、ROM 日志</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>控制台与启动链</strong><span>UART、earlycon、U-Boot</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>内核与 rootfs</strong><span>console、驱动、init</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>总线与外设</strong><span>I2C/SPI、显示、网络</span></div>
</div>
:::

| 阶段 | 要证明的事 | 关键证据 | 不通过时先查 |
| --- | --- | --- | --- |
| 原理图/BOM | 供电、时钟、复位、启动模式、调试口与测试点都在 | 电源树、引脚复用表、上电时序、测试点标记 | 缺页、版本错、DNP 件、电源域归属 |
| 电源与复位 | 各 rail 在规格内，时序正确，复位在时钟稳定后释放 | 万用表/示波器、PMIC 寄存器、`regulator_summary` | 使能脚、反馈分压、负载短路、时序依赖 |
| 时钟 | 晶振起振、PLL 锁定、外设时钟有输出 | 示波器、`clk_summary`、启动日志 | 负载电容、时钟源选择、门控/复位位 |
| 启动介质 | ROM 能从所选介质读到 bootloader | ROM 启动日志、`mmc list`、分区表 | 拨码/启动模式、镜像偏移、介质焊接、供电 |
| 串口/earlycon | 第一行可读日志能出来 | 串口波形、`earlycon` 输出 | 交叉 TX/RX、电平、波特率、pinmux、`stdout-path` |
| U-Boot | 能进命令行，能加载内核/DTB/FIT | `printenv`、`bootflow`/`bootm` 输出 | 环境变量、加载地址、文件系统/分区、签名 |
| 内核/rootfs | 内核解压、console 接管、init 启动 | `dmesg`、`console=`、`root=`、init 日志 | 镜像格式、DTB、cmdline、rootfs 类型、`rootwait` |
| 总线与外设 | 设备被枚举、驱动 probe 成功、功能可用 | `i2cdetect`、sysfs、`/proc/interrupts`、功能测试 | 供电、上拉、pinmux、时钟、复位 GPIO、地址、固件 |
| 产品闭环 | 能升级、能回滚、能观测、能恢复 | OTA 演练、掉电测试、pstore、看门狗 | 启动计数、签名、健康检查、日志持久化 |

每推进一级，都先把这一级的**最小可观测性**建立起来：串口抓稳、日志有地方存、时间戳可靠、失败能复现。没有这些，后面的“有时能启动、有时不能”会变成无法收敛的猜测。这一顺序也与嵌入式 Linux 启动链、设备模型与驱动 probe 的依赖关系一致，可对照培训材料与内核文档建立整体坐标{{src:bootlin-embedded-slides}}{{src:kernel-driver-model}}。

## 从原理图到第一行日志：电源、时钟、复位、启动介质、串口

**先读图，不要先上电。** 在原理图上标出：输入电源与各 rail 的电压/电流、使能脚来自哪里、上电顺序和 PG（power good）关系、复位源与释放条件、启动模式选择（拨码、eFuse 或 PMIC 配置）、调试串口引脚与电平、启动介质（eMMC/SD/SPI-NOR）、以及可测的测试点。把“哪个 rail 给哪个外设”“哪个 GPIO 负责使能/复位”“UART 的 TX 是否经过电平转换/缓冲”写成一张表。很多“串口没输出”最终是 TX 方向、电平或 pinmux 的问题，而不是内核问题。

**电源与时序** 要用仪器确认，而不是看 LED。先空载或最小负载量各 rail 的静态电压，再带上负载看跌落、纹波与上电斜率；对照 PMIC 数据手册检查各轨的先后关系和复位释放时间。某些 SoC 要求 core 先于 IO、某些外设要求先供电再释放 reset；如果 bootloader 或驱动在启动早期把某路 regulator 关掉，可能表现为“U-Boot 能跑、内核一启动就挂”。进入内核后，`regulator_summary`（若开启对应 debugfs）能显示每路 regulator 的消费者、电压与使能状态；这比在 log 里猜“是不是没供电”更直接{{src:kernel-regulator}}。原理图上的电源域也会决定后面软件怎么设计：哪些 rail 常开、哪些可以被 runtime PM 关掉、哪些在 suspend 时保持{{src:kernel-runtime-pm}}。

**时钟与复位** 是第二道门。晶振是否起振、负载电容是否匹配、PLL 是否锁定、复位是否在电源和时钟稳定后释放，这些在 SoC 的启动 ROM 里通常有最低要求。没有示波器时，可以先看 BootROM/SPL 的串口日志是否出现；能出现中断/时钟初始化日志，说明第一级时钟至少在工作。进入内核后，`clk_summary` 能核对关键时钟的父子关系、速率和 enable 计数；如果驱动拿不到时钟，优先检查设备树的 `clocks`/`clock-names` 与驱动里的名字是否匹配，而不是先怀疑 PLL{{src:kernel-clk}}。

**启动介质** 与启动模式强相关。确认拨码/熔丝选择的是哪一路、镜像写入偏移是否符合 ROM 约定、分区表与文件系统类型是否匹配。对 U-Boot 来说，`mmc list`、`mmc dev`、`part list`、`fatload`/`ext4load` 是最直接的验证；能用 `bootflow scan -lb` 的 bootstd 环境，也可以让框架按启动顺序自动发现并加载{{src:uboot-bootstd}}{{src:uboot-docs}}。镜像加载地址不是随便填的：AArch64 的 `Image` 有对齐与加载位置要求，`booti` 与 `bootm` 对镜像格式的期待不同{{src:arm64-booting}}。加载地址、DTB 地址与 initramfs 位置应由板级环境定义，不要从别的板子抄数字。

**串口与 earlycon** 是 bring-up 的眼睛。串口要先确认引脚复用与方向（TX 是 SoC 输出）、电平转换、GND 共地、波特率与流控。U-Boot 有自己的一套 console；内核的 `earlycon` 则是“在完整串口驱动和 console 注册之前，先打印早期日志”的机制。`earlycon` 不带参数时，会按设备树 `chosen` 节点的 `stdout-path`（或 ACPI SPCR）选择；也可以显式指定 `earlycon=uart8250,mmio32,<UART_BASE>,115200`，其中 `<UART_BASE>` 必须来自 SoC 手册与原理图，不能猜{{src:w1-kernel-params}}。`console=ttyS0,115200n8` 是最终的控制台，`keep_bootcon` 可在 boot console 被注销后继续保留输出，用于排查“earlycon 有、正式 console 没了”的空窗{{src:w1-kernel-params}}。设备树里 `chosen { stdout-path = "serial0:115200n8"; }` 能让参数更简洁，具体节点名与别名以板级 DT 为准{{src:kernel-devicetree}}。

```text title="内核命令行（示意；UART 地址与 root 设备必须按板子填写）"
console=ttyS0,115200n8 earlycon=uart8250,mmio32,<UART_BASE>,115200 keep_bootcon root=/dev/mmcblk0p2 rootwait ro
```

`rootwait` 让内核等启动介质就绪；`ro` 与后续的 dm-verity/只读 rootfs 策略一致。注意，`earlycon` 地址是**示例值**，不是通用常量；有些平台的串口需要先由 bootloader 完成 pinmux 与时钟配置，早期控制台才能工作。若 earlycon 完全没有输出，先把问题退回到“U-Boot 串口是否有输出、UART 引脚是否已经复用、波特率与 TX 波形是否正确”，这比继续换内核参数更有效。

U-Boot 中最常用的验证路径如下（分区类型、文件名和加载地址按板级环境修改）：

```bash title="U-Boot：从启动介质加载 Image + DTB，或加载 FIT"
# 查看介质与分区
mmc list
mmc dev 0
part list mmc 0

# 路径一：Image + DTB（非 FIT）；booti 的 initrd 位置用 "-" 表示无
fatload mmc 0:1 $kernel_addr_r Image
fatload mmc 0:1 $fdt_addr_r board.dtb
booti $kernel_addr_r - $fdt_addr_r

# 路径二：FIT（签名校验见第 26 章）；bootm 负责选择配置并验证
fatload mmc 0:1 $loadaddr fitImage
bootm $loadaddr
```

能进 U-Boot 却起不了内核时，依次核对：镜像文件是否存在、加载地址是否满足 AArch64 要求、DTB 是否与板子匹配、`bootargs` 是否被环境覆盖、控制台参数是否正确、FIT 是否因签名/配置校验失败。不要同时改五个变量；每次只改一个，并保留 `printenv` 与串口日志。

## 72 小时：按证据推进的路线与排查决策树

下表把 72 小时分成若干“带出口条件”的时间盒。每段的结束条件不是“感觉差不多了”，而是一条可复现的证据。

| 时间盒 | 目标 | 必须留下的证据 | 未达成时不要进入下一段 |
| --- | --- | --- | --- |
| 0–4 h | 读图、确认供电/启动模式/串口、上电不冒烟 | 电源树与测试点表、各 rail 电压/时序、启动模式设置 | 电源异常或复位不释放 |
| 4–8 h | 抓到 BootROM/U-Boot 输出，能进命令行 | 串口波形、完整启动日志、U-Boot `printenv` | 串口链路或介质读取未确认 |
| 8–24 h | 内核启动到 rootfs/init，console 可交互 | 完整 `dmesg`、cmdline、rootfs 挂载证据 | 内核/DTB/cmdline 问题未定位 |
| 24–48 h | I2C/SPI 枚举、时钟/电源/显示/网络的基础功能 | 设备树、`i2cdetect`/sysfs/中断、功能测试日志 | 核心外设仍无法稳定 probe |
| 48–72 h | 网络/显示/传感器完整链路、升级与观测原型 | 端到端功能日志、A/B 或 OTA 演练、pstore/看门狗验证 | 关键路径没有可重复验证方式 |

“72 小时排查决策树”可以压缩成下面这张表。它的用法是：**先看最可能且最容易验证的假设，拿到证据再决定下一步**，不要在还没有确认前一级时跳到下一级。

| 现象 | 第一假设（先查） | 一分钟内看什么 | 若假设不成立 |
| --- | --- | --- | --- |
| 串口完全无输出 | 没上电/复位没释放/串口接错 | 各 rail 电压、复位脚、TX 波形与 TX/RX 交叉 | 查启动模式、启动介质与 ROM 是否有别的输出通道 |
| 有 BootROM 日志，U-Boot 起不来 | 启动介质或镜像偏移/校验问题 | U-Boot/SPL 日志停在哪、介质能否被 ROM 读到 | 换最小镜像，查拨码、分区/偏移与 DDR/时钟初始化 |
| U-Boot 正常，内核无输出 | 加载地址/格式/DTB/cmdline | `booti`/`bootm` 返回、`$kernel_addr_r`、`console=`/`earlycon` | 换 `earlycon`、检查 DTB 与 `stdout-path`、确认 Image 格式 |
| 内核能启动，卡在 rootfs | `root=` 不对/驱动未就绪/文件系统不匹配 | cmdline、`dmesg` 中 block/fs 初始化、`rootwait` | 用 initramfs 或最小 rootfs 隔离；检查分区与 root 设备 |
| 启动到用户态很慢 | initcall 慢、deferred probe 重试、console 打印 | `initcall_debug`、`dmesg` 时间戳、probe 次数 | 用[第 25 章](#/chapter/25-debug-trace) ftrace/perf 定位，再决定是否异步化 |
| I2C 设备全部探不到 | 总线没供电/上拉/时钟/pinmux | `i2cdetect -l`、总线速率、SCL/SDA 波形、稳压器 | 检查设备树 alias/节点、控制器时钟、复位脚与地址 |
| 单独设备 probe 失败 | `-EPROBE_DEFER`、缺 clock/regulator/IRQ | `dmesg` 错误码、`devices_deferred`、设备树资源 | 用 ftrace 看 probe 路径，核对 supplier 是否已就绪 |
| 网络不 link | PHY 复位/供电/时钟/MAC 配置 | `ip link`、`ethtool`、PHY 寄存器、`dmesg` | 查 MDIO、RMII/RGMII 时钟与 pinmux、设备树 PHY 节点 |
| Wi-Fi 扫不到 AP | 固件/regulatory/供电/天线 | `dmesg` 固件加载、`iw dev`、`rfkill list` | 查 firmware 路径、SDIO/USB 枚举、国家码与校准数据 |
| 升级后设备变砖 | 启动计数/签名/健康检查/rootfs 校验 | U-Boot 环境、`rauc status`、pstore、串口日志 | 走救援槽或恢复介质；再检查 bootcount 与回滚策略 |

## 综合案例：一台联网传感终端

假设产品是一台室内环境终端：I2C 温湿度传感器、显示面板与背光、以太网、Wi-Fi、eMMC、PMIC（regulator/RTC/电源键/看门狗）、A/B rootfs、联网升级。这个案例不绑定具体 SoC 或引脚；重点是把前面各章的选择放在一起，看它们如何互相制约。

:::diagram[联网终端的四层架构与观测/升级闭环]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>硬件与设备树</strong><span>PMIC、传感器、显示、PHY/Wi-Fi、eMMC</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>内核子系统</strong><span>IIO、DRM/背光、netdev/PHY、cfg80211、block/dm-verity</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>系统服务</strong><span>传感器、UI、网络、更新代理、健康监控</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>应用与观测</strong><span>业务、遥测、pstore/journal、A/B 升级</span></div>
</div>
:::

| 功能 | 子系统/驱动选择 | 总线与电源域 | 观测点 | 主要失败模式 |
| --- | --- | --- | --- | --- |
| 温湿度传感器 | IIO + `i2c`/regmap；可选数据就绪中断 | I2C；可关断的 3.3 V 传感器电源 | IIO sysfs/buffer、`dmesg`、I2C tracepoint | 上电时序、总线锁死、采样溢出、校准/换算错误 |
| 显示与背光 | DRM/KMS + panel/bridge；backlight 子系统 | 面板逻辑电源；背光升压/限流 | DRM 调试日志、背光 sysfs、HIL 拍照/亮度计 | 面板时序、背光漏电/闪烁、suspend 后黑屏 |
| 以太网 | 内核网络栈 + MAC 驱动 + PHY 驱动（MDIO） | 常开或按需供电的 PHY/接口电源 | `ip link`、`ethtool`、`/proc/interrupts`、`dmesg` | PHY 复位时序、时钟、MAC 地址未烧录、link flap |
| Wi-Fi | cfg80211/mac80211 + 总线驱动 + 固件 | SDIO/USB 供电与复位；可能独立 1.8 V/3.3 V | `iw`、`wpa_cli`、`rfkill`、固件加载日志 | 固件/regulatory db、供电、天线、重连与省电策略 |
| 存储与升级 | eMMC + 只读 rootfs（squashfs 等）+ dm-verity + A/B；RAUC 等 | 常开；与 PMIC 电源时序协调 | 启动日志、`rauc status`、pstore、bootcount | 掉电写坏、root hash 不受信、误 mark-good、回滚不兼容 |
| 电源/RTC/看门狗 | PMIC 的 MFD 子驱动（regulator/RTC/pwrkey）+ watchdog | 常开 PMIC 域；RTC 唤醒 | `regulator_summary`、`rtc`/`wakealarm`、watchdog | 喂狗策略错误、suspend 期间超时、RTC 唤醒失败 |
| 安全与更新 | Secure Boot、签名模块、dm-verity、签名 bundle、最小权限服务 | — | 启动链日志、`/sys/kernel/security/lsm`、`/proc/self/status` 能力 | 信任链断裂、调试口开放、密钥泄漏、策略误伤 |

**先做架构选择，再写驱动。** 传感器用 IIO 而不是自创字符设备：通道、scale、采样率、buffer/trigger 都由子系统统一提供给用户态{{src:kernel-iio}}；显示用 DRM/KMS，面板时序与背光交给对应的 panel/bridge/backlight 驱动{{src:kernel-drm-kms}}{{src:kernel-drm-internals}}；网络用内核的 netdev/PHY 框架{{src:kernel-networking}}{{src:kernel-phy}}，Wi-Fi 走 cfg80211/mac80211{{src:kernel-cfg80211}}{{src:kernel-mac80211}}。这些选择降低的是“重新发明接口”的成本，也让你能复用已有的测试、工具与电源管理；它们背后的分层、ops 与聚合/拆分取舍见[第 29 章](#/chapter/29-design-patterns)。只有在子系统确实无法表达需求时，才考虑自定义接口，并评估 ABI 维护成本。

**电源域按“谁需要常开、谁能被关、关掉后怎么恢复”来划分。** PMIC 的常开域给 RTC、看门狗与唤醒逻辑供电；PMIC 本身通常由 MFD 驱动拆成 regulator、RTC、pwrkey 等子设备，共享 regmap 与 IRQ 资源，例如 RK8xx 的 cell 组织方式{{src:w7-rk8xx-core}}；传感器、显示背光可以按需开关，但必须确认上电稳定时间、采样前的初始化延迟与掉电后的复位；Wi-Fi 模块通常有严格的电源/复位时序，驱动与 regulator 必须共同保证顺序；其固件与 regulatory 数据库的加载也要纳入启动与升级验证{{src:kernel-firmware}}。引脚复用与电气属性同样需要在设备树和板级配置里核对{{src:kernel-pinctrl}}。`regulator-always-on` 不是“省事选项”：它会让本可关闭的轨常开，增加功耗与热；但该常开的轨（例如需要维持 RTC/唤醒的域）也不能被 runtime PM 误关。挂起/唤醒设计要和电源域一起做：谁负责唤醒、唤醒后谁先恢复、看门狗在 suspend 期间是否还在计时、显示/网络是否需要在恢复时重新初始化，这些问题在原理图阶段就能决定，不要等到量产前才补。

**升级与回滚放在系统层，而不是塞进某一个业务进程。** Secure Boot 与签名模块为启动链提供信任起点，FIT 签名配置与内核自保护是其中的具体机制（见[第 26 章](#/chapter/26-security-reliability)）{{src:w7-uboot-fit-signature}}{{src:kernel-self-protection}}；发布端生成带签名的 bundle；设备上的更新代理只做“验证 → 写非活动槽 → 校验/落盘 → 切换启动 → 健康检查 → mark-good/bad”这一条状态机（见[第 26 章](#/chapter/26-security-reliability)）。健康检查应覆盖关键业务：服务是否运行、传感器是否采样、显示是否初始化、网络是否连通、是否有异常 reset/崩溃；确认前保留启动尝试次数。rootfs 用只读文件系统加 dm-verity{{src:kernel-dm-verity}}{{src:kernel-squashfs}}，用户配置与采集数据放独立数据分区；升级时同时考虑数据格式迁移与回滚兼容性{{src:rauc}}{{src:w7-rauc-using}}。**不要把应用和升级代理放在同一个 root 权限进程里，也不要让 UI 服务拥有改 bootloader 环境的能力**；更新代理应只拥有写目标槽、改启动环境与重启所需的最小权限。

**观测与恢复必须从第一天就存在。** 串口日志只在实验室可靠；现场要靠持久化日志（受限大小与轮转）、pstore/ramoops、重启原因、看门狗与健康心跳。看门狗由独立的最小监控进程/服务喂，而不是由可能死锁的业务线程顺手喂；触发条件要区分“应用卡死”“内核 oops”“升级失败”。pstore 区域在设备树中尽早预留，且要验证复位后确实可读；日志可能包含用户数据或密钥线索，要限制读取权限与保留时间。现场的“黑盒”至少应能回答：最近一次为什么重启、上次 OTA 做了什么、哪个服务先失败；ramoops/pstore 与看门狗 API 的行为分别见[第 25 章](#/chapter/25-debug-trace)与[第 26 章](#/chapter/26-security-reliability){{src:kernel-ramoops}}{{src:kernel-watchdog}}{{src:w7-watchdog-api}}。

**测试与交付是同一件事的两面。** 纯换算与状态迁移用 KUnit；新增的 IIO 属性或 ioctl 用 kselftest；系统调用/文件系统回归用 LTP；掉电、上下电、总线异常、suspend/resume 用 HIL；看门狗、OTA、安全启动各做一次真实演练（见[第 28 章](#/chapter/28-testing)）{{src:kernel-kunit}}{{src:kernel-kselftest}}{{src:ltp}}。产线测试不能只测“能开机”：还要测传感器读数、屏幕/背光、以太网/Wi-Fi、序列号与 MAC、升级包验签、恢复模式。没有通过可靠性与安全门禁的板子，不能因为“功能都亮了”就放行。

## 交付清单：可审查的门禁

下面的清单按“证据可被他人检查”来写：每一项都不是“做了”，而是“有文件、有命令、有日志、有负责人”。不必每一行都同样重，但放行前必须逐项确认；清单的维护者与放行签字人应分开。

**设计与硬件**

| 交付项 | 可审查证据 | 放行条件 |
| --- | --- | --- |
| 电源树与上电时序 | 原理图标注、各 rail 电压/时序测量记录、PMIC 配置 | 所有 rail 在规格内；时序满足数据手册；测试点可测 |
| 时钟/复位/启动模式 | 时钟树、复位源、启动介质与拨码/熔丝配置说明 | 冷启动与热复位均可重复进入 bootloader |
| 调试口与测试点 | UART/测试点位置、电平、量产时是否封闭的决策 | 实验室可抓日志；量产镜像的调试口策略已评审 |
| 设备树与 binding | DT 源文件、binding 文档/校验、pinmux 与电源域表 | 无硬编码板级地址；新增 binding 已按规范评审 |
| 热与功耗预算 | 各状态功耗估算/实测、散热与温度范围 | 满载与充电/升级场景不超限；温升降级策略明确 |
| 复位原因与保留存储 | watchdog/RTC/复位控制器、ramoops 预留区 | 复位原因可读；pstore 掉电/复位后可取（按产品定义） |

**驱动与内核**

| 交付项 | 可审查证据 | 放行条件 |
| --- | --- | --- |
| 子系统与接口选择 | 架构说明：IIO/DRM/netdev/regmap 等选择及替代方案 | 不重复造子系统；UAPI 有文档与兼容策略 |
| 错误路径与资源释放 | 故障注入记录、KASAN/lockdep 报告、`remove`/rebind 测试 | 错误码可传播；无泄漏/UAF/锁告警；可重复 probe |
| 电源管理与热插拔 | suspend/resume、runtime PM、外设上下电测试日志 | 唤醒源正确；恢复后功能正常；无漏电/异常复位 |
| 内核配置与版本 | 最终 `.config`、版本/commit、补丁集、编译日志 | 生产配置不含 KASAN/KCSAN/lockdep 等调试开关；可复现构建 |
| 静态检查与告警 | checkpatch、sparse、Coccinelle、`W=1` 记录 | 无新增高优先级告警；已知问题有解释与负责人 |
| 模块与固件来源 | 模块签名/固件版本清单、加载日志 | 只加载受信任来源；固件版本可追溯 |

**安全与升级**

| 交付项 | 可审查证据 | 放行条件 |
| --- | --- | --- |
| 启动信任链 | 启动链图、密钥/证书保管策略、FIT/签名配置与失败日志 | 每级验证下一级；失败时拒绝启动并可进入恢复路径 |
| rootfs 完整性 | dm-verity 根哈希来源、只读挂载、只读/可写分区划分 | 根哈希受信；篡改有检测；可写数据有备份/校验 |
| A/B 与回滚 | 升级/回滚演练记录、bootcount 与环境变量、健康检查阈值 | 写一半掉电、首次启动失败、回滚后数据兼容均经验证 |
| 最小权限与沙箱 | systemd unit/策略、capabilities、seccomp/LSM 配置与测试 | 服务非 root；权限按需；拒绝路径有测试 |
| 密钥与签名流程 | 私钥位置（离线/HSM）、轮换/吊销流程、构建机隔离 | 私钥不落联网构建机；轮换可演练；泄露有处置方案 |
| 漏洞与 SBOM | 组件清单、CVE 跟踪流程、安全更新与公告流程 | 能识别受影响设备；修复可发布、可回滚 |

**测试、观测与交付**

| 交付项 | 可审查证据 | 放行条件 |
| --- | --- | --- |
| 测试计划与报告 | KUnit/kselftest/LTP/HIL 报告、版本/配置/工具链记录 | 关键失效模式均有覆盖；flaky 已定位或有解释 |
| 掉电与长稳 | 各升级阶段掉电、上下电循环、72h/更长时间老化日志 | 无不可恢复变砖；异常可自动回滚或现场恢复 |
| 看门狗与 panic 演练 | 人为挂起/崩溃/喂狗失败记录、pstore 日志 | 看门狗能复位；现场可读；不会死循环重启而不留证据 |
| 现场可观测性 | 日志位置/轮转、pstore、遥测、健康检查看板 | 能回答“上次为何重启、上次升级结果”；不泄露敏感数据 |
| 制造与维修 | MAC/序列号/密钥注入流程、产线测试、RMA 取日志方法 | 每台唯一身份；产线能筛出“能开机但功能坏”的板 |
| 恢复与交付包 | 恢复镜像/救援槽、版本说明、已知问题、回滚步骤、联系人 | 现场工程师可按文档恢复；发布包内容可审查、可复现 |

以下情况应视为**不能放行**：回滚路径从未演练；看门狗只在“进程正常时”被喂；签名私钥留在构建服务器；量产镜像仍开着 root shell 或未锁调试口；dm-verity root hash 可被改写；掉电测试只做了“升级完成后断电”；已确认的高危 CVE 没有处置计划；或者任何一条“已知问题”没有负责人、复现步骤和影响范围。清单不是用来给项目“增加仪式感”的，它的作用是让放行决定有据可查，让问题在变成现场故障前被看见。

## 复盘问题

每一次 bring-up 或现场事故结束后，值得用半小时回答下面这些问题。复盘对事不对人；目标是把隐含假设、缺失工具与流程缺口变成下一次的默认能力。

1. **最早可以证伪的假设是什么？** 我们当时用了哪条证据？如果重来，哪一步可以更快地否掉它？
2. **这次真正花时间的是哪一段？** 是文档/工具缺失、驱动 bug、硬件问题，还是我们同时在改太多变量？
3. **如果明天量产，最可能先坏的是哪三个部件或路径？** 对应的证据是什么——测试记录、现场日志，还是仅仅是“应该没问题”？
4. **掉电测试覆盖了哪些时刻？** 写非活动槽、写 bootloader 环境、切换启动、首次启动中段、rootfs/数据迁移、健康检查之前——每个时刻都试过吗？
5. **看门狗真的能救“应用卡死但内核还活着”吗？** 谁在喂狗、依据什么健康信号、超时为什么是这个值？suspend/升级期间它的行为验证过吗？
6. **上一次 panic 的日志现在在哪里？** 谁能取到？保留多久？如果掉电后 pstore 也没了，我们还有什么证据？
7. **回滚是经过真实演练，还是只存在于设计文档里？** 回滚后数据与配置兼容吗？谁有权决定回滚、谁批准重新升级？
8. **产线测试能识别“能开机但功能坏”的板子吗？** 传感器、显示、网络、升级各自的最小测试与判定标准是什么？
9. **量产镜像里还留着哪些调试能力？** 串口、root shell、未签名模块、debugfs、未锁 JTAG——谁确认过它们在最终配置下确实关闭？
10. **升级签名私钥在哪里？** 如何轮换/吊销？如果构建机或 CI 被攻破，现有设备会不会接受攻击者的包？
11. **哪些日志/遥测可能泄露用户数据或密钥线索？** 保留多久、谁能读、如何清理？
12. **这次复盘中，哪一条应该变成自动化测试、清单项或设计约束？** 谁负责、在哪个版本前完成？

“72 小时”不是用来衡量英雄主义的 KPI。真正有价值的是三个指标：第一次可见日志用了多久、每次失败能否被复现和定位、以及**有多少假设被证据替换了**。如果 72 小时后系统能启动，但没有任何日志、没有任何回滚、没有任何可审查的清单，那只是把问题推迟到了现场。

## 取舍：从“能跑”到“能交付”

Bring-up 的过程充满临时绕过：飞线、降低频率、关闭看门狗、禁用安全启动、把 rootfs 改成可写、用串口输入 `init=/bin/sh`。这些手段在实验室是合理的诊断工具，**一旦进入量产配置就会变成债务**。有效的做法是把每个绕过登记成一条技术债：为什么需要、影响范围、临时替代方案、关闭条件、负责人和截止时间；并在发布前逐项确认它没有进入最终镜像。

架构上的取舍同样如此。用成熟的 IIO/DRM/netdev 子系统、regmap 与 devres，会带来学习成本和一层间接调用，但换来的是统一的用户态接口、电源管理与可复用测试；自创接口可能让第一版更快，却让升级、调试和人事交接变难。把业务逻辑放在应用层、驱动只负责机制，会让系统更容易测试与替换硬件；把所有逻辑塞进驱动，短期省事，长期让任何需求变化都要改内核并重新认证。没有一种架构适合所有产品，但好的架构总能让变化落在局部，并让失败可观测、可回滚。若产品里还有实时控制环，[第 27 章](#/chapter/27-realtime)的最坏延迟预算与测量方法应和功能测试一起进入验收。

:::bridge[从裸机 bring-up 到整机 bring-up]
裸机上电先量电源、再看时钟、确认复位，然后点灯、串口、定时器；Linux 的 bring-up 仍然遵守这个物理顺序，只是每一级多了软件参与者和证据要求：BootROM 与启动介质决定第一行日志，设备树描述硬件连接，U-Boot 负责加载与验证，内核枚举总线，用户态服务决定产品是否“可用”。裸机调试可以靠断点和寄存器，Linux 还要靠日志、trace、pstore、升级状态机与交付清单。两者的差别不是“要不要严谨”，而是系统里可出错的界面从几个变成了几十个，必须用分层证据把它们逐一收敛。
:::

:::warning[“72 小时”里最容易犯的四个错]
第一，串口还没抓稳就同时改内核、DTB 和 cmdline，现象一变就无法归因；第二，用飞线、降频、关闭看门狗和安全启动来“先跑起来”，却忘了在发布清单里把它们关掉；第三，只证明“能启动”，不证明异常路径与掉电恢复；第四，出了故障先问“谁的锅”，而不是先保存现场（pstore、串口日志、bootcount、复位原因）。Bring-up 的速度来自顺序与证据，不来自一次改五个变量。
:::

:::insight[Bring-up 的本质是把不确定性关进可观测、可回滚的边界]
新板首启的难点不是“某一个驱动不会写”，而是太多未知同时存在：电源、时钟、启动介质、DT、内核配置、外设时序、固件。每推进一级，就把未知压缩成一个可独立验证的命题；每建立一个观测点，就多一条可证伪的证据。产品化则进一步把这些证据变成门禁与自动化：能升级、能回滚、能取日志、能恢复。到最后，决定产品能否交付的往往不是最亮的功能，而是最坏情况下系统是否仍然可预期。
:::

:::takeaway[本章速记]
- Bring-up 按“电源 → 时钟/复位 → 启动介质 → 串口/earlycon → U-Boot → 内核/rootfs → 总线/外设 → 用户态”推进；每一级都有出口证据。
- 先抓第一行日志、先保存现场；每轮只改一个变量；`earlycon` 的地址、加载地址、分区都不是通用常量。
- 综合案例的关键是边界：传感器/显示/网络交给成熟子系统，电源域与唤醒一起设计，升级/回滚放在系统层，观测与恢复从第一天就存在。
- 交付清单要“可审查”：设计、驱动、安全、升级、测试、产线、恢复各有证据与放行条件；临时绕过必须登记为技术债。
- 复盘问“哪条假设最早可被证伪、哪条应变成自动化”，而不是问“谁的锅”。至此，你已走完从裸机到 Linux 产品化的全景路线。
:::
