# 实验代码与可复现材料

这些文件与网页「实验手册」一一对应。全部以 **Linux 6.18.7 / AArch64** 验证；测试环境、实际运行记录与未覆盖项见仓库根目录的 [VERIFICATION.md](../VERIFICATION.md)。

## 文件索引

| 目录 | 文件 | 对应实验 | 说明 |
| --- | --- | --- | --- |
| `hello/` | `hello.c` | LAB 01 | 打印 `uname` 的静态交叉编译程序 |
| `module/` | `hello_mod.c`, `Makefile` | LAB 02 | 树外模块：参数、日志、`fail_init` 错误路径 |
| `chardev/` | `demo_uapi.h`, `demo_chardev.c`, `test_chardev.c`, `Makefile` | LAB 03 | misc 设备 + 环形缓冲 + poll/ioctl + 用户态检查 |
| `platform/` | `el_demo_platform.c`, `inject-demo-node.py`, `Makefile` | LAB 04 | platform driver + 定制 QEMU DTB 节点 |
| `kunit/` | `demo_kunit.c`, `.kunitconfig`, `demo-kunit.patch` | LAB 06 | 7 个 KUnit 用例（1 固定 + 6 参数化）；补丁针对干净 6.18.7 源码 |
| `linux-lab.config` | 内核配置片段 | LAB 05 | `DEBUG_FS`、`FTRACE`、`DYNAMIC_DEBUG`、`KPROBE_EVENTS` 等 |

## 通用构建方法

以 LAB 01 的 Buildroot 环境为例（**不要用宿主机内核头文件**）：

```bash
export BR=~/embedded-linux/buildroot-2026.11
export KDIR="$BR/output/build/linux-6.18.7"
export CROSS="$BR/output/host/bin/aarch64-buildroot-linux-gnu-"
export ARCH=arm64

# 模块（各目录）
cd lab-code/module
make KDIR="$KDIR" CROSS_COMPILE="$CROSS" ARCH="$ARCH"
# 生成的 .ko 与用户程序按对应实验页面通过 HTTP 送进目标机
```

- `chardev/Makefile` 同时构建 `demo_chardev.ko` 与静态的 `test_chardev`；若工具链没有静态 libc，可去掉 `-static` 或覆盖 `CC_USER`。
- `platform/` 的 DTB 流程使用 `inject-demo-node.py` 与 `dtc`，详见 LAB 04 页面；不再依赖 configfs overlay。
- KUnit 必须使用**干净的** `linux-6.18.7` 源码副本（`kunit_tool` 不接受已有构建产物的源码树）；详见 LAB 06 页面。
- 本目录不包含构建出来的 `.ko`/二进制/DTB，避免把主机路径和工具链产物混入源码。

## 验证摘要

- `hello`：AArch64 静态 ELF 可执行；QEMU 6.18.7 中输出 `hello from Linux 6.18.7 (aarch64)`。
- `hello_mod.ko`：`insmod who=embedded count=2`、sysfs 参数读取、`rmmod`、`fail_init=1` 返回失败且不残留，全部通过。
- `demo_chardev.ko` + `test_chardev`：10/10 项检查通过（含回绕、EAGAIN、poll、fork 阻塞唤醒）。
- `el_demo_platform.ko` + 定制 DTB：`compatible` 匹配、probe 日志、`label`/`magic` sysfs、rmmod 后设备节点保留，全部通过。
- dynamic debug、function_graph、kprobe（入口与返回）：在 QEMU 6.18.7 中实际读出结果（`-EAGAIN` 在 retprobe 中显示为 `0xfffffffffffffff5`）。
- KUnit：干净 6.18.7 + 补丁 + `kunit_tool`（UML），7/7 通过（1 固定 + 6 参数化，约 86 秒含 UML 构建）。

> LAB 01 的 Buildroot **整包**构建未在编写环境端到端复现（网络/时间限制）；上面的 QEMU 验证使用了同一 Buildroot `qemu_aarch64_virt` 的内核配置（Linux 6.18.7）与 QEMU `virt` 机器 + BusyBox initramfs。请以 [VERIFICATION.md](../VERIFICATION.md) 的“验证边界”为准。
