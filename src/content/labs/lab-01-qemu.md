:::lab[这一实验的目标]
用 **QEMU AArch64 `virt`** 搭一台可重复启动的“虚拟开发板”：内核是 **Linux 6.18.7**，根文件系统来自 **Buildroot 2026.11**，串口就是你的终端。后面 LAB 02–05 都在这台机器上完成。
:::

## 你需要准备什么

- 一台 Linux 主机（Ubuntu 22.04/24.04，或 Windows 上的 WSL2 + Ubuntu）。**不要用 root 运行 Buildroot**；Buildroot 官方明确不建议这样做，若以 root 构建还需要额外绕过 configure 检查。
- 磁盘至少 15–20 GB 空闲（源码、工具链与构建产物），内存建议 8 GB 以上；时间上，第一次完整构建通常要 **20–60 分钟**（取决于 CPU、磁盘和网络）。
- 一个串口终端：QEMU 的 `-nographic` 会直接占用当前终端；退出按 `Ctrl-A` 然后 `X`（不是 `Ctrl-C`）。

安装主机基础包：

```bash
sudo apt update
sudo apt install -y git curl wget file bc bison flex libssl-dev \
  libncurses-dev unzip rsync cpio python3 qemu-system-arm
```

`qemu-system-arm` 包同时提供 `qemu-system-aarch64`。Buildroot 的 `qemu_aarch64_virt_defconfig` 默认还会构建一份 host QEMU；如果主机已装好系统 QEMU、想节省下载与编译时间，可在 `make menuconfig` 的 `Target packages → Host utilities` 中关闭 `host-qemu`，之后用系统 QEMU 启动。

## 第一步：取得 Buildroot 并构建

下面固定使用 **Buildroot 2026.11**（本手册验证时该版本为 stable，Linux 选用 6.18.7）。Buildroot 发布节奏较快，换版本时请以官方手册与 `configs/qemu_aarch64_virt_defconfig` 为准{{src:buildroot-manual}}。

```bash
mkdir -p ~/embedded-linux && cd ~/embedded-linux
wget https://buildroot.org/downloads/buildroot-2026.11.tar.xz
tar -xf buildroot-2026.11.tar.xz
cd buildroot-2026.11

make qemu_aarch64_virt_defconfig
make -j"$(nproc)"
```

若内存较小，把 `-j"$(nproc)"` 降为 `-j4`。构建期间可以用另一个终端看进度：

```bash
tail -f build.log   # 如果你把 make 输出重定向到了 build.log
```

构建完成后，关键产物应在 `output/images/`：

| 产物 | 作用 |
| --- | --- |
| `Image` | Linux 6.18.7 的 ARM64 内核镜像（非压缩） |
| `rootfs.ext4` | ext4 根文件系统，包含 BusyBox、init 脚本与库 |
| `start-qemu.sh` | 由 Buildroot 按 `board/qemu/aarch64-virt/readme.txt` 生成的启动脚本 |

:::warning[不要跳过这一步的“检查点”]
执行 `ls -lh output/images/`，必须看到非零字节的 `Image` 与 `rootfs.ext4`。如果只有 `rootfs.ext4` 没有 `Image`，通常是内核构建失败；回到 `make` 的输出日志查找第一个 `Error`，而不是继续后面的步骤。
:::

## 第二步：第一次启动

最省事的方式：

```bash
./output/images/start-qemu.sh
```

也可以按 Buildroot 的板级说明直接运行（两者等价；注意路径相对当前目录）：

```bash
cd ~/embedded-linux/buildroot-2026.11
qemu-system-aarch64 -M virt -cpu cortex-a53 -nographic -smp 1 \
  -kernel output/images/Image \
  -append "rootwait root=/dev/vda console=ttyAMA0" \
  -netdev user,id=eth0 -device virtio-net-device,netdev=eth0 \
  -drive file=output/images/rootfs.ext4,if=none,format=raw,id=hd0 \
  -device virtio-blk-device,drive=hd0
```

几秒后终端会滚出内核与 init 日志，最后停在登录提示。默认配置下 **root 没有口令**：在 `login:` 后输入 `root`，直接回车即可（若你在 `menuconfig` 里设置了 `BR2_TARGET_GENERIC_ROOT_PASSWD`，则输入你设置的口令）。AArch64 镜像加载方式与启动约定见内核文档{{src:arm64-booting}}。登录后：

```bash
uname -a
cat /proc/device-tree/compatible | tr '\0' ' '
cat /proc/cmdline
poweroff
```

预期你会看到 `Linux ... 6.18.7 ... aarch64 GNU/Linux`。`/proc/device-tree` 来自 QEMU 生成并传给内核的 DTB；这就是第 04 章讲的设备树，在你的虚拟板上真实存在{{src:kernel-devicetree}}。

:::tip[串口日志是你最重要的启动证据]
QEMU 控制台就是目标机的 `ttyAMA0`。后面无论启动失败、模块加载失败还是驱动 probe 未触发，先看这个控制台和 `dmesg`，再考虑其他工具。
:::

## 第三步：交叉编译第一个程序

Buildroot 构建出的交叉工具链在 `output/host/bin/`，前缀是 `aarch64-buildroot-linux-gnu-`。**必须使用与目标 rootfs 匹配的这套工具链**：它会自动带上目标 sysroot，避免“编译过了但运行时找不到动态库”。

在主机新开一个终端（工作目录 `~/embedded-linux/buildroot-2026.11`）：

```bash
export PATH="$PWD/output/host/bin:$PATH"
which aarch64-buildroot-linux-gnu-gcc
aarch64-buildroot-linux-gnu-gcc --version

# 假设你已经把本手册的 lab-code/ 放在 ~/embedded-linux/lab-code/
aarch64-buildroot-linux-gnu-gcc -O2 -Wall -Wextra -static \
  -o /tmp/hello ~/embedded-linux/lab-code/hello/hello.c
file /tmp/hello
readelf -h /tmp/hello | grep -E 'Class|Machine|Entry'
```

`file` 应报告 AArch64 ELF；`readelf -h` 的 `Machine` 应为 `AArch64`。如果你遇到 `-static` 相关的库缺失，可先去掉 `-static`（Buildroot 的 glibc rootfs 带动态加载器）；但静态链接在“拷贝到任意根文件系统”时更省心。

## 第四步：把程序送进虚拟机

Buildroot 的 QEMU 命令行已经带了用户态网络（`-netdev user`），虚拟机内的网关是 `10.0.2.2`。利用这个网关，在主机起一个临时 HTTP 服务即可，不必给 rootfs 打补丁、也不必重新构建镜像。

**主机侧**（在 `/tmp` 或任意共享目录）：

```bash
mkdir -p ~/embedded-linux/share
cp /tmp/hello ~/embedded-linux/share/
cd ~/embedded-linux/share
python3 -m http.server 8000
```

**目标机侧**（串口 shell 中）：

```bash
ip -4 addr show dev eth0          # 若已有 10.0.2.15 之类地址，可直接下一步
udhcpc -i eth0                    # 没有地址时手动获取 DHCP
wget -O /tmp/hello http://10.0.2.2:8000/hello
chmod +x /tmp/hello
/tmp/hello
```

预期输出类似（日期是编译时间）：

```text
hello from Linux 6.18.7 (aarch64)
built Dec 20 2026 01:50:00
```

若 `wget` 连不上：先在主机确认 `python3 -m http.server` 仍在运行、8000 端口未被防火墙占用；在目标机确认 `ip addr` 有地址、`ping -c 1 10.0.2.2` 是否通。QEMU 的用户网络默认允许访问主机网关 `10.0.2.2`。

:::bridge[你刚完成的三件事]
1. **构建了一个目标系统**：内核、DTB、rootfs、工具链来自同一次构建，版本一致。
2. **启动了它**：QEMU 提供了 ARM64 CPU、GIC、PL011 UART、virtio 块设备与网卡，并生成了一份设备树。
3. **运行了目标架构的用户程序**：x86 主机只负责编译与传输，真正执行它在 AArch64 内核与 rootfs 上。
:::

## 验收清单与留档

- [ ] `uname -r` 显示 `6.18.7`，`uname -m` 显示 `aarch64`。
- [ ] 能从串口登录并执行 `cat /proc/cmdline`。
- [ ] 主机上 `file /tmp/hello` 显示 AArch64 ELF，并能通过 HTTP 传到目标机执行。
- [ ] 记录下你的 Buildroot 版本、内核版本、主机 CPU 架构与构建耗时。

把下面这些写入实验记录，后面排查问题会用到：

```text
Buildroot: 2026.11
Kernel: 6.18.7
Host: Ubuntu 22.04 / x86_64 / 8 vCPU
QEMU: output/images/start-qemu.sh (or explicit command)
Acceptance: uname -a OK; hello OK; HTTP transfer OK
```

## 常见问题

| 现象 | 优先检查 |
| --- | --- |
| `make` 报权限/configure 错误 | 是否以 root 运行了 Buildroot？用普通用户重来。 |
| 卡在下载某个包，速度很慢 | 网络问题；查看构建日志中的 URL，换时间或换网络重试。也可尝试先关闭 `host-qemu` 减小构建量。 |
| 启动后没有任何输出 | 确认用的是 `-nographic`、`console=ttyAMA0` 与 `Image`；不要误用压缩内核或其他机器的 dtb。 |
| 登录失败 | 用 `root`、空密码；若改过配置，确认你记得 `BR2_TARGET_GENERIC_ROOT_PASSWD`。 |
| `wget` 失败 | 目标机是否有 IP；主机 HTTP 服务是否在监听；QEMU 是否带了用户网络设备。 |
| 退出不了 QEMU | `Ctrl-A` 松开，再按 `X`；或登录后 `poweroff`。 |

:::note[验证边界]
本手册编写时，LAB 02–06 的代码与 QEMU 流程已在 **Linux 6.18.7 + QEMU `virt` + BusyBox initramfs** 的等价环境中实际运行；LAB 01 的 **Buildroot 整包构建**未在编写环境端到端完成（受下载/时间限制），本页命令取自 Buildroot 2026.11 官方手册、`qemu_aarch64_virt_defconfig` 与板级 `readme.txt`。目标内核、QEMU 参数与串口链路已按同一配置验证；如果你按当前 Buildroot 版本执行时遇到差异，以官方手册与你下载版本的 defconfig 为准。详见 [VERIFICATION.md](VERIFICATION.md)。
:::

:::takeaway[实验 01 带走什么]
你不是在“跑一个现成镜像”，而是在建立一条**可重复的构建—启动—交付**链路：此后每加一个模块、改一条内核配置、写一个测试程序，都从这条链路出发。下一实验开始写内核模块。
:::
