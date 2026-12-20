:::lab[本实验的产出]
一个名为 `/dev/el_demo` 的字符设备：1024 字节环形缓冲，支持**阻塞/非阻塞 read/write**、**poll** 和两个 **ioctl**（读容量、清空）；再加一个用户态程序逐项验证。它不是“能跑就行”的 demo，而是把第 06、09、12 章最容易出错的边界做成可复现的检查。
:::

本实验建构在 LAB 02 之上。源码在 [demo_chardev.c](lab-code/chardev/demo_chardev.c)、[demo_uapi.h](lab-code/chardev/demo_uapi.h)、[test_chardev.c](lab-code/chardev/test_chardev.c) 与 [Makefile](lab-code/chardev/Makefile)。先看数据路径，再看代码：

:::diagram[一次 read() 如何被唤醒并返回数据]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>用户 read()</strong><span>VFS → file_operations.read</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>demo_read()</strong><span>拿 mutex，检查 avail</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node green"><span class="flow-step">03</span><strong>等待队列</strong><span>空则 wait_event_interruptible</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node accent"><span class="flow-step">04</span><strong>copy_to_user()</strong><span>唤醒 write_wq，返回字节数</span></div>
</div>
:::

## 关键设计：为什么这样锁、这样唤醒

- **环形缓冲由 `mutex` 保护。** `copy_to_user()` / `copy_from_user()` 可能触发缺页而睡眠，所以不能在自旋锁里拷贝。等待（`wait_event_interruptible`）必须在**释放 mutex 之后**进行，否则写者永远拿不到锁，形成“睡着的锁”。这条 read 路径从 VFS 进入 `file_operations.read` 的约定见内核 VFS 文档{{src:kernel-vfs}}。
- **`avail` 用原子变量，让 `poll()` 不必拿锁。** `poll()` 只需观察“现在能不能读/写”，随后 `poll_wait()` 把等待项挂到读/写等待队列上；真正改变状态的地方用 `wake_up_interruptible()` 唤醒。水平/边缘触发与 poll 用户态语义见 man 页{{src:man7-epoll}}。
- **环形缓冲的拷贝要处理回绕。** 当 `tail + n > DEMO_BUFSZ` 时，数据分布在数组尾部与头部两段，必须分两次 `copy_to_user()`；写路径同理。示例把这段逻辑写全，而不是假设 buffer 永远连续。
- **ioctl 的 ABI 要稳定。** 命令使用 `_IOR('D', 0x01, unsigned int)` 编码；未实现的命令返回 `-ENOTTY`，而不是随手 `-EINVAL`。内核与用户态共享 [demo_uapi.h](lab-code/chardev/demo_uapi.h)，这是最朴素的“UAPI 放在同一份头文件里”的做法。ioctl 的约定可对照内核文档与 man 页{{src:kernel-ioctl}}{{src:man7-ioctl}}。

:::warning[两个高频错误]
1. **`copy_to_user()` 返回未拷贝的字节数**。它在成功时返回 0；返回非 0 要 `return -EFAULT`，不能当成“复制了一点也算成功”。
2. **阻塞 read 被信号唤醒**。`wait_event_interruptible` 返回非 0，应返回 `-ERESTARTSYS` 让用户态有机会重试；不要把它当“超时”继续读。
:::

## 第一步：编译模块与测试程序

```bash
export BR=~/embedded-linux/buildroot-2026.11
export KDIR="$BR/output/build/linux-6.18.7"
export CROSS="$BR/output/host/bin/aarch64-buildroot-linux-gnu-"
cd ~/embedded-linux/lab-code/chardev
make KDIR="$KDIR" CROSS_COMPILE="$CROSS" ARCH=arm64
ls -lh demo_chardev.ko test_chardev
```

`test_chardev` 用同一套交叉工具链静态链接。如果你的 Buildroot 配置没有静态 libc，去掉 Makefile 中的 `-static`（或直接用 `make CC_USER=...` 覆盖命令）即可；运行环境有匹配的动态加载器与库。

把两个文件放到 HTTP 共享目录：

```bash
cp demo_chardev.ko test_chardev ~/embedded-linux/share/
```

## 第二步：加载并观察设备节点

在 QEMU 目标机中：

```bash
wget -O /tmp/demo_chardev.ko http://10.0.2.2:8000/demo_chardev.ko
wget -O /tmp/test_chardev http://10.0.2.2:8000/test_chardev
chmod +x /tmp/test_chardev

insmod /tmp/demo_chardev.ko
dmesg | tail -n 3
ls -l /dev/el_demo
cat /sys/class/misc/el_demo/dev
```

预期：`dmesg` 出现 `demo_chardev: registered /dev/el_demo (buffer 1024 bytes)`；`/dev/el_demo` 存在且权限为 `crw-rw-rw-`（来自 `miscdevice.mode = 0666`）。如果节点没出现，检查 `CONFIG_DEVTMPFS`、`mdev`/devtmpfs 是否正常；不要手工 `mknod` 绕过根因。

## 第三步：运行用户态验证

```bash
/tmp/test_chardev
echo "test exit=$?"
dmesg | tail -n 20
```

测试会依次验证：

1. `ioctl(GET_SIZE)` 返回 1024；
2. 写入 `"hello"` 再读出同样的 5 字节；
3. 两次大块写入/读取跨过环形缓冲回绕点，顺序与内容仍保持正确；
4. 清空后，非阻塞 read 返回 `-1`，`errno == EAGAIN`；
5. 写满 1024 字节后再非阻塞写 1 字节返回 `EAGAIN`；
6. 写入 `"abc"` 后 `poll(POLLIN)` 报告可读，再读出 `"abc"`；
7. 子进程阻塞在 read，父进程 200 ms 后写入 `"ping"`，子进程被正确唤醒并读到 4 字节。

全部通过时最后一行应为 `ALL CHECKS PASSED`。若哪一项失败，按行号定位到 `test_chardev.c` 的 `check()`，再看 `dmesg` 里模块的日志。动态调试未开启时模块只打印注册/注销；LAB 05 会把它打开。

:::tip[可选：用 strace 看系统调用]
Buildroot 默认不一定包含 strace。可在 `make menuconfig` 的 `Target packages → Debugging tools → strace` 中启用并重新 `make`，然后在目标机执行：

```bash
strace -f -e trace=openat,read,write,ioctl,ppoll,close /tmp/test_chardev
```

重点看：`poll()` 返回的 `revents` 是否包含 `POLLIN`；非阻塞 read 对应的是 `-1 EAGAIN`；`ioctl` 的请求码是否为 `0x80044401` / `0x4402` 这类编码（以你的头文件展开为准）。这能把“驱动返回值”和“libc 封装后的系统调用”对上。
:::

## 第四步：卸载与清理

```bash
rmmod demo_chardev
dmesg | tail -n 3
ls -l /dev/el_demo 2>&1 || true
```

预期出现 `unregistered /dev/el_demo`；设备节点随 misc 设备注销与 devtmpfs 移除。如果卸载时 `rmmod` 报 `Resource temporarily unavailable`，通常是还有进程打开着文件（包括你忘了关的后台测试）；用 `ls -l /proc/*/fd` 或 `fuser`（若可用）排查，而不是强删节点。

## 架构视角：如果要再前进一步

- **把 ABI 变成稳定的版本化接口。** 当前 `DEMO_IOC_GET_SIZE` 只携带一个整数；真实设备应约定结构体大小、字段保留位与兼容策略，避免 32/64 位下布局漂移。
- **把环形缓冲抽离成纯逻辑。** 若把 `demo_ring_push/pop` 从文件操作中分离，就可以像 LAB 06 那样用 KUnit 覆盖回绕、满/空、并发状态机；驱动层只负责拷贝与唤醒。
- **读写语义先于性能。** 当前用 mutex 串行化所有读写，简单正确；高吞吐场景再考虑 per-CPU 缓冲、无锁队列或 `read_iter/write_iter`，但要先证明瓶颈真的在这里。

:::takeaway[实验 03 带走什么]
字符设备的难点不在 `misc_register()`，而在 **边界与语义**：空/满、回绕、阻塞/非阻塞、用户指针错误、信号打断、并发唤醒。能把这份测试逐条讲清，比再写十个“能读写”的 demo 更有价值。
:::
