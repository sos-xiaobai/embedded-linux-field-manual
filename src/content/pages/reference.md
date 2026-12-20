:::warning[先看这一句]
这是一页“把知识叫出来”的索引，不是数据手册或 API 手册的替代品。命令与路径默认你在目标板或 QEMU 实验环境中、有 root 权限且已挂载相应文件系统；遇到板级差异，以你的 BSP 内核配置、设备树与芯片文档为准。
:::

## 启动与 Bring-up 速查

先判断“控制权在谁手里”，再决定看哪里。下面的命令与现象用于缩小范围，不替代逐阶段日志。启动镜像格式、参数传递与 initramfs 的角色，见内核 `Booting AArch64 Linux` 与 initramfs 文档{{src:arm64-booting}}{{src:kernel-initrd}}；U-Boot 的启动流程与标准启动框架见其官方文档{{src:uboot-docs}}。

| 阶段 | 你应看到的证据 | 第一组动作 | 典型问题 |
| --- | --- | --- | --- |
| 上电 / Boot ROM | 串口完全无输出，或 ROM 固定字样 | 量电源、复位、启动引脚；确认串口引脚复用与电平 | 供电时序、BOOT 配置、串口接错 |
| 可信固件 / SPL | 出现 BL 阶段日志；DDR 初始化信息 | 核对启动介质、镜像、DDR 参数 | 镜像不对、DDR 初始化失败、签名失败 |
| U-Boot | `U-Boot>` 提示符或启动日志 | 查 `printenv`、`mmc list`/`sf probe`、`bootflow scan`、`bootargs` | 环境变量、介质、FIT/DTB 与内核不匹配 |
| 内核早期 | `earlycon` 输出、`Starting kernel ...` 之后 | 确认 `Image` 加载地址与 bootargs、DTB；开 `earlycon` | 串口基址、bootargs、DT 与内核不匹配 |
| 内核 → rootfs | 出现 `Run /init as init process` 或挂载日志 | 检查 `root=`、`rootfstype=`、initramfs 内容、块设备驱动 | 缺驱动、根设备名变、initramfs 缺模块 |
| init → 应用 | 服务启动日志 / 登录提示 | 查 `/sbin/init`、`/etc/inittab` 或 systemd journal | rootfs 不完整、init 脚本错误、权限/动态库缺失 |

:::tip[U-Boot 常用环境与命令]
`printenv` / `setenv` / `saveenv` 用来观察与修改环境；`bootflow scan -lb` 与 `bootflow boot` 可走标准启动流程；`bootm` 启动 FIT/uImage 时注意地址与 `bootargs`。不同版本/板级可能用 `booti` 或 `bootm` 启动 ARM64 `Image`，以 `help` 与本地配置为准{{src:uboot-bootstd}}{{src:uboot-fit}}。
:::

QEMU `virt` 的最小串口示例（仅示例，地址以 QEMU 生成的 DT 为准）：

```bash
qemu-system-aarch64 -M virt -cpu cortex-a57 -m 512M -nographic \
  -kernel output/images/Image \
  -drive file=output/images/rootfs.ext2,format=raw,if=virtio \
  -append "root=/dev/vda rootwait console=ttyAMA0,115200 earlycon=pl011,0x09000000"
```

## 驱动开发检查清单

拿到一个驱动改动，先按“生命周期 → 资源 → 执行上下文 → 硬件时序 → 可观测性”过一遍。设备模型、devres 与 DMA 的规则分别见内核文档{{src:kernel-driver-model}}{{src:kernel-devres}}{{src:kernel-dma-api}}；时钟与电源部分见 CCF、regulator、runtime PM 文档{{src:kernel-clk}}{{src:kernel-runtime-pm}}。

| 检查点 | 要问自己的问题 |
| --- | --- |
| 匹配与绑定 | `compatible` / `id_table` 是否与 DT/总线一致？`probe` 返回 `-EPROBE_DEFER` 的场景是否被保留？ |
| 资源获取 | 时钟、复位、regulator、GPIO、IRQ、DMA、内存分别由谁申请、谁释放？`devm_*` 的释放顺序是否满足硬件依赖？ |
| 错误路径 | 第 1 步成功、第 2 步失败时，已申请资源是否全部回滚？`remove` 与 `probe` 是否严格配对？ |
| 执行上下文 | 这段代码可能在进程、硬中断、softirq、工作队列还是多 CPU 上运行？是否可以睡眠？锁是否覆盖了所有共享状态？ |
| 寄存器与并发 | 对同一设备的访问是否串行化？读-改-写是否需要锁？regmap 缓存是否与 `volatile` 属性一致？ |
| 中断 | 触发类型/极性是否与硬件一致？硬中断里是否只做最小应答？`IRQF_ONESHOT` / threaded handler 是否用对？ |
| DMA | buffer 的所有权何时转给设备、何时归还 CPU？map/unmap/sync 是否按方向配对？DMA mask、IOMMU、cache 一致性是否考虑？ |
| 时间与电源 | 用的是 `msleep`、`usleep_range`、`mdelay` 还是 hrtimer？runtime PM 引用计数是否在每条路径上平衡？suspend/resume 顺序是否正确？ |
| 用户态 ABI | ioctl 命令、结构体布局与错误码是否稳定？`copy_to_user` 的返回值是否检查？64/32 位兼容是否考虑？ |
| 可观测性与测试 | 失败时我能看到什么？dmesg/dynamic debug/ftrace 能定位到哪一步？正常、错误、并发、边界路径怎么验证？ |

:::bridge[从裸机检查表迁移]
裸机时你检查“时钟开了没、引脚复用对没、中断标志清了没、volatile 读到了没”。到了 Linux，这些问题仍然存在，只是多了一层：资源是否通过正确的内核框架申请、在正确的上下文访问、并在所有退出路径上释放。
:::

## 内核调试速查

以下命令依赖内核配置与挂载点：先确认 `/proc/config.gz`（若启用 `IKCONFIG_PROC`）或你的 `.config` 中相应选项，再决定用哪件工具。dynamic debug、ftrace 与 kprobe 的完整语法分别以官方文档为准{{src:kernel-dynamic-debug}}{{src:kernel-ftrace}}{{src:kernel-kprobes}}。

```bash
# 1) 先看内核日志（时间戳、持续跟随）
dmesg -T | tail -n 80
dmesg -w

# 2) 检查相关内核配置（若启用了 /proc/config.gz）
zcat /proc/config.gz | grep -E 'DYNAMIC_DEBUG|FUNCTION_GRAPH_TRACER|KPROBE_EVENTS|FTRACE'
```

**dynamic debug：把 `dev_dbg()` / `pr_debug()` 在运行时打开。**

```bash
# debugfs 通常挂载在 /sys/kernel/debug；没有的话先 mount -t debugfs none /sys/kernel/debug
echo 'file drivers/misc/demo_chardev.c +p' > /sys/kernel/debug/dynamic_debug/control
echo 'func demo_read +p' > /sys/kernel/debug/dynamic_debug/control
grep demo_read /sys/kernel/debug/dynamic_debug/control
```

**ftrace：不重编内核，观察函数调用与耗时。**

```bash
cd /sys/kernel/tracing          # 旧内核/旧配置可能在 /sys/kernel/debug/tracing
echo 0 > tracing_on
echo function_graph > current_tracer
echo demo_read > set_ftrace_filter   # 需要函数可追踪；也可用 set_ftrace_filter 的通配符
echo 1 > tracing_on
# 触发一次 read() 后：
cat trace | tail -n 60
echo 0 > tracing_on
echo nop > current_tracer
```

**tracepoint / kprobe：观察事件，而不是改代码。** tracepoint 适合已有稳定事件；kprobe 适合临时看一个函数入口/返回值，但要注意符号、优化与安全限制。

```bash
cd /sys/kernel/tracing
echo 1 > events/sched/sched_switch/enable
echo 1 > events/kmem/kmalloc/enable
echo 1 > tracing_on
# ... 复现问题 ...
echo 0 > tracing_on
cat trace | tail -n 80
echo 0 > events/sched/sched_switch/enable
```

```bash
# kprobe 事件示例：给已加载符号 demo_read 添加入口探针（需要 KPROBE_EVENTS）
cd /sys/kernel/tracing
echo 'p:demo_read demo_read' > kprobe_events
echo 1 > events/kprobes/demo_read/enable
echo 1 > tracing_on
# ... 调用一次 demo_read ...
echo 0 > tracing_on
cat trace | tail -n 30
echo '-:demo_read' > kprobe_events
```

**perf：先统计，再采样。** 目标机若没有 `perf`，需要在工具链/Buildroot 中启用对应工具；采样与符号解析依赖你的二进制与内核符号。`perf_event_open` 的内核接口与权限模型见 man 页。

```bash
perf stat -e cycles,instructions,cache-misses -- sleep 1
perf record -g -a -- sleep 5
perf report
```

**oops / panic 之后保留现场。** 让日志能活过重启：`pstore` + `ramoops`（需保留内存与内核配置），从 `/sys/fs/pstore` 取回日志；同时保留完整的启动日志与内核版本。配置方式见内核文档{{src:kernel-ramoops}}。看到 oops 时先读：出错地址、调用栈、模块列表、CPU 状态、是否可复现、最近改了什么；不要只截最后一行。

## 错误码与返回值

内核内部用**负的 errno** 表示失败，用户态系统调用返回 `-1` 并把 `errno` 设为正值。驱动里要让错误码表达“为什么失败”，不要一律返回 `-EINVAL`。ioctl 的返回值约定见内核文档与 man 页{{src:kernel-ioctl}}{{src:man7-ioctl}}。

| 返回 | 常见含义 | 驱动中的典型场景 |
| --- | --- | --- |
| `-EINVAL` | 参数无效 | ioctl 命令/长度/模式不支持，配置值越界 |
| `-EFAULT` | 用户指针不可访问 | `copy_to_user` 非零、访问用户缓冲区失败 |
| `-ENOMEM` | 内存不足 | `kmalloc`、`alloc_pages`、DMA 分配失败 |
| `-EBUSY` | 资源忙 | 设备正在被占用、电源域/时钟被别的消费者持有 |
| `-EAGAIN` | 暂时不可用，可重试 | 非阻塞读时无数据、锁/资源暂时不可得 |
| `-EINTR` | 被信号中断 | 可中断等待被信号唤醒，应返回并让用户态重试 |
| `-ENODEV` | 设备不存在/不匹配 | 硬件未探测到、设备已被移除 |
| `-EPROBE_DEFER` | 依赖尚未就绪，稍后重试 probe | 时钟/regulator/总线资源还没注册 |
| `-ETIMEDOUT` | 硬件或传输超时 | 总线无应答、等待设备响应超时 |
| `-EOPNOTSUPP` / `-ENOTTY` | 操作不支持 / 非该设备的 ioctl | ioctl 命令未实现，应返回 `-ENOTTY` 而非 `-EINVAL` |

:::warning[三类最常见的“看起来没问题”]
- `copy_to_user()` 返回的是**未拷贝的字节数**，不是 0/1；忘记判断会把 `-EFAULT` 当成成功。
- `poll()` 返回的是事件掩码（`EPOLLIN`、`EPOLLRDNORM` 等），不是“0 成功、负数失败”；要配合 `poll_wait()` 与正确唤醒。
- `wait_event_interruptible_timeout()` 返回 `>0` 表示条件满足，`0` 表示超时，`<0` 表示被信号打断；不要把所有非零都当成功。
:::

## 源码路径地图

不要背所有目录；先把“问题属于哪一层”映射到入口文件。下面都是 v6.18 中稳定存在的路径；读源码时用你的 BSP 版本与 `git grep` 验证。

| 想理解什么 | 从哪里读起 |
| --- | --- |
| 内核启动与 init 流程 | `init/main.c`、`init/Kconfig`、`kernel/fork.c` |
| 调度与 EEVDF | `kernel/sched/core.c`、`kernel/sched/fair.c`、`kernel/sched/rt.c`{{src:kernel-eevdf}} |
| 中断与 irqdomain | `kernel/irq/manage.c`、`kernel/irq/irqdomain.c`、`include/linux/interrupt.h`{{src:kernel-genericirq}} |
| 设备模型与 platform | `drivers/base/dd.c`、`drivers/base/platform.c`、`drivers/base/driver.c` |
| 字符设备与 VFS | `fs/char_dev.c`、`fs/open.c`、`fs/read_write.c`、`fs/namei.c`{{src:kernel-vfs}} |
| 虚拟内存与缺页 | `mm/mmap.c`、`mm/memory.c`、`mm/page_alloc.c`、`include/linux/mm_types.h` |
| 文件系统与 page cache | `fs/read_write.c`、`mm/filemap.c`、`fs/ext4/`、`fs/squashfs/` |
| 块层 | `block/blk-core.c`、`block/blk-mq.c`、`include/linux/bio.h` |
| GPIO / pinctrl | `drivers/gpio/gpiolib.c`、`drivers/pinctrl/core.c`、`drivers/pinctrl/pinmux.c`{{src:kernel-pinctrl}} |
| I2C / SPI | `drivers/i2c/i2c-core-base.c`、`drivers/spi/spi.c`、`drivers/base/regmap/` |
| 网络栈与 NAPI | `net/core/dev.c`、`net/core/skbuff.c`、`include/linux/netdevice.h`、`include/linux/skbuff.h`{{src:kernel-napi}} |
| Wi‑Fi | `net/wireless/`、`net/mac80211/`、`drivers/net/wireless/`{{src:kernel-mac80211}} |
| USB | `drivers/usb/core/`、`drivers/usb/host/`、`drivers/usb/gadget/`{{src:kernel-usb}} |

## 常用观测命令

- **目标文件与 ABI**：`readelf -h file`、`readelf -d file`、`readelf -A file`（ARM 属性，若适用）、`nm -u file`、`objdump -d file`；用 `file file` 看架构与动态链接器。
- **动态库依赖**：`ldd` 在交叉环境中不一定可靠；优先看 `readelf -d` 的 `NEEDED` 与 `RPATH/RUNPATH`，并在目标 rootfs 中验证。
- **系统调用**：`strace -f -e trace=openat,read,write,ioctl,ppoll,mmap ./app`；在目标机上跑或通过 `qemu-aarch64 -L sysroot`（仅用户态模拟时）。
- **GPIO**：`gpiodetect`、`gpioinfo`、`gpioset`、`gpioget`（libgpiod 工具）；先在 `gpioinfo` 确认 line 名称、方向与占用者。
- **I2C / SPI**：`i2cdetect -l`、`i2cdetect -y <bus>`、`i2cget -y <bus> <addr> <reg>`；SPI 常通过 `spidev` 或专用测试工具。若总线本身不通，先查控制器/时钟/pinctrl 与上拉，而不是怀疑传感器。
- **输入 / 传感器**：`evtest`（input 事件）、`iio_info` / `iio_readdev`、`sensors`（hwmon 视发行版）、`thermal_zone*` sysfs。
- **音频 / 显示 / 摄像头**：`aplay -l`、`aplay -D hw:0,0 file.wav`；`modetest -M <driver>`；`v4l2-ctl --list-devices`、`v4l2-ctl -d /dev/video0 --list-formats-ext`、`media-ctl -p -d /dev/media0`。
- **网络**：`ip -br link`、`ip -s link`、`ethtool eth0`、`ethtool -S eth0`、`ethtool -i eth0`、`ss -tulpen`、`tcpdump -i eth0 -nn`；DSA 端口通常以独立 netdev 出现，查设备树与 `ip link`。
- **USB**：`lsusb -t`、`dmesg -w`、`usbmon`（`cat /sys/kernel/debug/usb/usbmon/0u` 或 `usbmon` 工具）；gadget 侧查看 `/sys/class/udc/` 与 configfs 目录。
- **调度与实时**：`ps -eo pid,cls,rtprio,ni,psr,comm`、`chrt -p <pid>`、`taskset -pc <pid>`、`cyclictest`（测量延迟分布）、`rtla timerlat`（见 rtla 文档{{src:kernel-rtla}}）。先确认配置文件、负载与环境，再谈数字。
- **资源与内存**：`cat /proc/meminfo`、`cat /proc/pagetypeinfo`、`slabtop`、`vmstat 1`、`cat /proc/interrupts`、`cat /proc/iomem`、`ls /sys/kernel/debug`（视配置）。
- **内核配置**：优先保留目标机的 `.config` 与 `/proc/config.gz`；对比 `zcat /proc/config.gz` 与构建产物，不要假设“主线默认开了”。

:::insight[工具的选择顺序]
先用**不改变系统的观测**（日志、/proc、sysfs、统计），再用**低扰动追踪**（tracepoint、ftrace 过滤、perf 采样），最后才用**改代码或停止系统**的手段（dynamic debug、kgdb、kprobe 注入、重编内核）。每加一层观测，都要问：它会改变时序吗？会放大我正要定位的问题吗？
:::

## 把“看懂了”变成“说得出”

读一个子系统时，试着回答四句话：**它的对象是什么？谁拥有它？谁在什么上下文访问它？失败时如何回滚？** 这四问适用于字符设备、设备模型、DMA、VFS、网络与摄像头——也是面试与代码评审里最能区分“背过”和“理解”的地方。

下面是本页的术语索引。把术语放回路径里理解，比孤立地背定义更有效。
