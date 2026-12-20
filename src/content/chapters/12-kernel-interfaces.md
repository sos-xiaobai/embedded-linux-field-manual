在 STM32 上，“调用驱动”通常就是一次函数调用：参数在寄存器里，返回值在 `r0`，出错时由你决定返回 `-1` 还是枚举值。到了 Linux，应用与内核之间隔着一条由 ABI 定义的边界：同一个 `read()`，可能是读文件、读串口、等一个传感器中断，也可能是从 socket 收包。驱动工程师要设计的往往不是“哪个函数能拿到数据”，而是**什么语义应该由哪种接口承载**。

这一章先沿着一条 AArch64 的 `write()` 走通系统调用路径，再谈错误码、用户指针、结构体布局与 32 位兼容这些“看不见但会咬人”的规则；然后给出一张接口选型表，用 eventfd/sysfs/netlink 的事件通知案例和 epoll、io_uring 的边界收尾。接口选型不是风格问题——它决定了这个驱动未来十年能不能改、能不能测、能不能被安全审计。

## 一条窄门：从 EL0 的 svc 到驱动的函数指针

AArch64 用户态执行 `svc #0` 触发同步异常，CPU 从 EL0 进入 EL1，跳到异常向量表中的 `el0t_64_sync_handler()`；内核据 ESR 识别出 SVC 后走 `el0_svc()` → `do_el0_svc()`，把 `regs->regs[8]` 当作系统调用号，经 `el0_svc_common()` 的审计与 seccomp 检查，再由 `invoke_syscall()` 用 `sys_call_table[scno]` 查到处理函数{{src:w4-arm64-syscall-src}}。x86-64 用 `syscall` 指令，调用号在 `rax`，参数依次放在 `rdi、rsi、rdx、r10、r8、r9`，而 `rcx` 与 `r11` 会被指令破坏；写内联汇编、seccomp 过滤器或 eBPF 程序时，这些寄存器约定都是 ABI 的一部分{{src:man7-syscall}}。

:::diagram[一次 write() 穿过边界的路径（AArch64）]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>EL0 用户态</strong><span>libc write() → svc #0；x8 放调用号</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>异常入口</strong><span>el0t_64_sync_handler → el0_svc → do_el0_svc</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>sys_call_table</strong><span>invoke_syscall；参数留在 pt_regs</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>VFS</strong><span>ksys_write → vfs_write → file->f_op</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>驱动</strong><span>write_iter/write 拷贝数据，返回值经 x0 回到用户态</span></div>
</div>
:::

`SYSCALL_DEFINE*` 宏生成形如 `__arm64_sys_write` 的包装函数，系统调用表里存的就是这些包装函数的指针。VFS 层再调用 `file->f_op->write_iter`（现代内核更常用）或遗留的 `.write`；`read` 同理{{src:kernel-vfs}}。参数从 `pt_regs` 取出、返回值放回 `x0`、返回用户态前检查信号与 `TIF_NEED_RESCHED`，这一整套都是架构入口代码完成的——驱动只需要遵守 `read_iter/write_iter` 的参数与返回值约定：返回实际处理的字节数（`ssize_t`），失败返回负错误码。

系统调用号、参数寄存器、结构体布局一旦发布就是永久 ABI。增加一个新系统调用要同时改多架构的表、libc、文档与测试，周期长、审查严；内核文档因此明确建议：优先复用已有系统调用族（`ioctl`、`read/write`、`mmap`、netlink、sysfs 等），新增 syscall 是最后手段{{src:kernel-syscall-adding}}。对驱动作者来说，结论更简单：**驱动通常不需要、也不应该新增系统调用**；你需要的是在已有系统调用下面设计一个稳定的设备接口。

### 32 位进程跑在 64 位内核上

AArch64 内核可以同时支持 AArch32 用户态。兼容路径从 `el0t_32_sync_handler()` 进入，`do_el0_svc_compat()` 用 `x7` 取调用号，并查 `compat_sys_call_table`，与原生路径不同{{src:w4-arm64-syscall-src}}。这意味着“64 位内核 + 32 位 rootfs”或“64 位内核 + 32 位厂商闭源库”的组合下，驱动里所有与用户态交换的结构体、`ioctl` 实现和 `mmap` 都要经得起 32 位调用者的考验，后文会专门讲。

## 错误的表达：负数返回、errno 与可重启系统调用

内核里的函数和系统调用**不设置 errno**。内核约定把错误编码成 `-1` 到 `-4095` 的负值（`MAX_ERRNO` 为 4095）；返回指针的接口则用 `ERR_PTR()`/`IS_ERR()`/`PTR_ERR()` 把错误码藏进指针值{{src:w2-linux-err-h}}。libc 的 syscall 包装函数拿到这个负值后，把 `-1` 写进返回值、把 `-err` 写进 `errno`，用户态才看到熟悉的 `-1 + errno` 语义{{src:man7-syscall}}。所以驱动里 `return -EINVAL` 是“把 errno 值告诉 libc”，而不是“设置当前进程的 errno”。

常见错误码的选择应当稳定：参数非法用 `-EINVAL`，用户地址不可访问用 `-EFAULT`，非阻塞且暂不可用用 `-EAGAIN`，对象不存在用 `-ENOENT`/`-ENODEV`，资源不足用 `-ENOMEM`/`-ENOSPC`，未知 `ioctl` 命令用 `-ENOTTY`。内核 `ioctl` 文档专门指出：把未知命令返回成 `-EINVAL` 或 `-ENOSYS` 是错的，`-ENOTTY` 才表示“这个 fd 不支持这个命令”{{src:kernel-ioctl}}；这对依赖 ioctl 探测能力的库与测试工具很重要。

可中断等待返回 **`-ERESTARTSYS`** 而不是 `-EINTR`。`wait_event_interruptible()`、`mutex_lock_interruptible()` 等在等待被打断时返回这个内部码，架构返回路径会结合 `SA_RESTART` 决定重启系统调用还是向用户态投递 `EINTR`{{src:man7-signal}}。驱动要做的只是把 `-ERESTARTSYS` 继续往上返回；只有当你确实希望调用者看到 `EINTR` 且不可重启时，才用 `-EINTR`。把 `-ERESTARTSYS` 当成普通错误吞掉，是“信号来了系统调用为什么不返回 EINTR/不重启”类问题的常见来源。

:::bridge[从“返回 -1”到“负错误码”]
裸机里的 `HAL_I2C_Read()` 返回 `HAL_StatusTypeDef`，错误语义由枚举表达，调用者和被调用者共享同一个头文件。Linux 把错误码压进返回值本身：`-EIO` 是一个数字、一个 ABI、也是用户态 `errno` 的取值。写驱动时不要发明“私有错误码段”，也不要用正数表示错误——正数会被解释为成功处理的字节数。
:::

## 用户指针：只能复制，不能直接解引用

系统调用收到的 `void __user *` 是**用户虚拟地址**，它可能指向已映射合法内存，也可能指向未映射页、只读页、已被另一个线程 `munmap` 的区域，或一个精心构造、会在你访问时触发缺页的地址。内核不能直接 `memcpy`：在开启 SMAP/PAN 的 CPU 上会触发保护异常；即使硬件允许，访问也可能睡眠、触发缺页，还会与用户线程的 `mprotect()/munmap()` 竞争（TOCTOU）。必须使用 `copy_from_user()`、`copy_to_user()`、`get_user()`/`put_user()`、`strncpy_from_user()` 等受控访问器{{src:w4-uaccess-h}}。

`copy_from_user()`/`copy_to_user()` 的返回值是**未复制的字节数**，不是 0/-1。于是 `if (copy_from_user(&arg, up, sizeof(arg))) return -EFAULT;` 是正确写法；`if (copy_to_user(up, &out, sizeof(out)) < 0)` 则是错的，因为失败时返回的是正数，条件永远不成立。`copy_from_user()` 在短拷贝时会把目标剩余部分清零，但 `__copy_from_user()` 不会，两者不要混用{{src:w4-uaccess-h}}。

大块数据如果只读一次，用 `memdup_user()`/`vmemdup_user()`；需要长期持有用户页做 DMA 时，必须用 `pin_user_pages()` 一类接口把页钉住并单独记录，不能把“此刻有效的用户指针”保存下来以后再用——这是第 10 章 DMA 所有权问题在接口层的延续{{src:kernel-dma-api}}。涉及用户指针的算术要特别小心：`count * sizeof(*item)` 可能溢出，`count + offset` 也可能回绕；用 `check_add_overflow()`、`check_mul_overflow()`、`size_mul()`、`array_size()`、`struct_size()` 等助手，把“已经验证的长度”与“实际分配/拷贝的长度”绑定到同一个变量上{{src:w4-overflow-h}}。

:::warning[copy_to_user 没检查返回值，等于没检查]
失败时它返回剩余字节数（正数），很多 bug 写成 `if (copy_to_user(...) < 0) return -EFAULT;`，结果把未初始化内核内存当成“成功返回”给用户态，既泄露 KASLR 信息，也让用户读到垃圾。任何 `copy_*` 调用都要用 `if (ret) return -EFAULT;` 的形式检查。反过来，`copy_to_user` 返回 0 只说明这次拷贝期间没有缺页失败，不表示数据已经落盘，更不表示设备状态已提交。
:::

## 结构体与 32 位兼容：把 ABI 当成永久契约

`ioctl` 的命令号由 `_IO/_IOR/_IOW/_IOWR` 编码方向、类型（8 位，通常是一个字符）、序号和参数大小；参数大小字段只有 13/14 位，最大只能编码 8191 字节，而且宏的第三个参数是**类型名**而不是 `sizeof(type)`{{src:kernel-ioctl}}。`type` 应在 `Documentation/userspace-api/ioctl/ioctl-number.rst` 注册，避免与其他子系统冲突；新接口优先用 `_IOWR` 表达“读改写”的双向结构体，无参数命令用 `_IO`。驱动收到未知命令返回 `-ENOTTY`，并让 `default:` 分支可见、可测。

用户态与内核共享的结构体要遵守“跨架构稳定”的纪律{{src:kernel-ioctl}}：用 `__u8/__s32/__u64` 等固定宽度类型，不用 `long`、`unsigned long`、`size_t`；不用指针成员，用 `__u64` 保存用户地址（内核用 `u64_to_user_ptr()` 或 `(void __user *)(uintptr_t)` 转回）；显式补齐对齐空洞，避免隐式 padding 在不同 ABI 下位置不同；避免位域与 enum，注意 `char` 的有符号性；回传前 `memset` 清零，避免未初始化 padding 泄露内核数据。对齐情况可用 `pahole` 检查。

结构体需要扩展时，不要“猜版本号”。内核提供 `copy_struct_from_user()`：它接收用户声明的 `usize` 和内核认识的 `ksize`，拷贝 `min(usize, ksize)` 字节；用户结构体较小时把内核剩余字段清零，用户结构体较大时检查多出来的尾部字节是否全为零，非零返回 `-E2BIG`{{src:w4-uaccess-h}}。这正好对应“新字段只能追加、零值保持旧语义”的扩展规则。下面这段骨架把 `size` 作为结构体第一个字段、先读它再拷贝整个结构体，同时演示溢出检查与 `compat_ioctl`：

```c title="drivers/misc/demo_ioctl.c（教学骨架，省略设备实现）"
#include <linux/fs.h>
#include <linux/uaccess.h>
#include <linux/overflow.h>

struct demo_sample {
	__u64 seq;
	__s32 value;
	__u32 status;
};

struct demo_args {
	__u32 size;		/* 用户填自己的结构体大小，便于向后兼容 */
	__u32 count;
	__u64 ubuf;		/* 用户缓冲区地址，用 __u64 保证 32/64 位同布局 */
};

#define DEMO_IOC_MAGIC 'D'
#define DEMO_IOC_GET _IOW(DEMO_IOC_MAGIC, 1, struct demo_args)

static long demo_ioctl(struct file *filp, unsigned int cmd, unsigned long arg)
{
	struct demo_args a;
	struct demo_sample *kbuf;
	size_t bytes;
	u32 usize;
	int n, ret, err;

	if (cmd != DEMO_IOC_GET)
		return -ENOTTY;

	/* 先读出 size 字段；结构体未来扩展时，把下界改为旧版本的 sizeof */
	if (copy_from_user(&usize, (void __user *)arg, sizeof(usize)))
		return -EFAULT;
	if (usize < sizeof(a) || usize > 256)
		return -EINVAL;
	err = copy_struct_from_user(&a, sizeof(a), (void __user *)arg, usize);
	if (err)
		return err;	/* -EFAULT，或用户多传了非零尾巴时的 -E2BIG */

	if (!a.count || a.count > 4096 ||
	    check_mul_overflow((size_t)a.count, sizeof(*kbuf), &bytes) ||
	    bytes > (1U << 20))
		return -EINVAL;

	kbuf = kcalloc(a.count, sizeof(*kbuf), GFP_KERNEL);
	if (!kbuf)
		return -ENOMEM;

	n = demo_read_samples(kbuf, a.count);	/* 省略：锁与设备读取 */
	if (n < 0) {
		ret = n;
	} else if (copy_to_user((void __user *)(uintptr_t)a.ubuf, kbuf,
				n * sizeof(*kbuf))) {
		ret = -EFAULT;			/* 返回非 0 = 还有字节没拷到 */
	} else {
		ret = n;
	}
	kfree(kbuf);
	return ret;
}

static const struct file_operations demo_fops = {
	.owner          = THIS_MODULE,
	.unlocked_ioctl = demo_ioctl,
	.compat_ioctl   = compat_ptr_ioctl,	/* 参数均为兼容结构体指针时可用 */
};
```

`compat_ioctl` 是 32 位用户态在 64 位内核上的入口：若所有命令的参数都是“布局兼容的结构体指针”，可以直接赋 `compat_ptr_ioctl`，由它完成 `compat_ptr()` 转换后调用 `unlocked_ioctl`；只要有一个命令把参数当标量解释，就不能盲目套用，必须自己写 `compat_ioctl` 并只在指针类命令上调用 `compat_ptr()`{{src:kernel-ioctl}}。`compat_ptr()` 只负责把 32 位用户指针扩展成 64 位指针，对整数参数使用它会破坏“高位被置位”的语义。加 `CONFIG_COMPAT` 构建并跑一遍 32 位测试程序，是最低限度的验证；别把“编译过了”当成“ABI 兼容了”。

## 接口选型：把语义放进正确的容器

Linux 给驱动作者的“容器”很多，它们的差别不只是 API，而是**语义**：是字节流还是控制命令？是状态快照还是事件流？是一次性复制还是一段共享内存？是否需要对多个消费者广播？是否属于稳定 ABI？下面这张表是本章的主干，后面几节再逐项展开容易踩坑的边界。

| 接口 | 承载的语义 | 用户态形态 | 主要边界 |
| --- | --- | --- | --- |
| 字符设备 `read/write` | 有序字节流/帧流，阻塞或 `O_NONBLOCK` | `open`、`read`、`write`、`poll` | 不适合多字段原子配置；大块数据要考虑拷贝成本 |
| `ioctl` | 设备私有控制命令 + 固定布局结构体 | `ioctl(fd, cmd, arg)` | ABI 负担最重；不要搬大块数据；必须处理 `compat_ioctl` |
| `mmap` | 页粒度的共享内存或设备映射，按需缺页 | `mmap()` 后直接访存 | 粒度是页；权限、生命周期、缓存一致性由驱动负责 |
| `sysfs` | 设备或内核对象的单个（或同类数组）文本属性 | `cat`/`echo`、`udev` 规则 | 一值一文件；不是命令或事件队列；必须登记 ABI |
| `procfs` | 进程/系统状态；`/proc/sys` 放可调参数 | `cat`、`sysctl` | 新 procfs 文件通常不被接受，除非明确属于进程或系统语义 |
| `debugfs` | 开发期的统计、注入、调试旋钮 | 调试工具、开发脚本 | 无稳定 ABI；不能作为产品接口 |
| `configfs` | 用户态创建/销毁内核对象并配置属性 | `mkdir`/`rmdir`、`echo` | 面向对象生命周期，不是高频数据通道 |
| netlink | 结构化消息、批量 dump、多播通知 | `socket(AF_NETLINK)` | 属性需校验；协议设计与回调较重；适合多消费者事件 |
| `eventfd` | 纯计数/门铃，配合 `poll/epoll` | `eventfd()`、8 字节读写 | 不携带负载；计数器会合并事件 |
| `epoll` | 多 fd 就绪通知的复用器 | `epoll_create1/ctl/wait` | 不是数据通道；边缘触发必须排空到 `EAGAIN` |

表格之外，有几条来自内核文档的硬边界。`sysfs` 属性应当是 ASCII 文本，**尽量一个文件一个值**，混类型、多行格式化会被明确劝阻；新属性必须写进 `Documentation/ABI`，`show()` 用 `sysfs_emit()`/`sysfs_emit_at()`，因为 sysfs 是用户态 ABI{{src:kernel-sysfs}}。`procfs` 适合进程相关状态和 `/proc/sys` 参数，新驱动不应把 procfs 当成“历史遗留的 sysfs 替代品”。`debugfs` 明确用于“不需要稳定暴露给应用的调试功能”，且受 `CONFIG_DEBUG_FS` 控制，生产镜像可能根本没有{{src:kernel-debugfs}}。`configfs` 把“对象创建权”交给用户态：`mkdir` 创建一个内核对象，写属性完成配置，`rmdir` 销毁；USB gadget、target 等子系统用它表达“可组合的实例”，它不适合承载数据流{{src:kernel-configfs}}。

`ioctl` 文档给出的替代建议与这张表一致：系统级、不绑定具体设备的操作用系统调用；网络相关配置首选 netlink；调试用 debugfs；对象状态用 sysfs；更复杂的配置用 configfs；需要极高灵活性才考虑自定义文件系统{{src:kernel-ioctl}}。把这些接口混在同一个“驱动文件”上当然可以（很多真实驱动同时有 char dev + sysfs），但应当让每个接口只承担一种语义，而不是把所有功能塞进一个万能 `ioctl`。`seq_file` 则不是接口类型，而是 procfs/debugfs 生成文本输出的编程辅助：它用 `seq_operations` 的 `start/next/stop/show` 逐项遍历，用 `seq_printf()` 输出，输出缓冲溢出时会扩大缓冲并重新生成，避免把整个输出一次性拼进内核栈{{src:kernel-seq-file}}。

## 事件驱动：poll、epoll 与 eventfd 的配合

“可读/可写”不是轮询出来的，而是等待队列通知出来的。驱动在 `file_operations.poll` 中调用 `poll_wait(file, &wq, pt)` 把当前等待者挂到自己的 `wait_queue_head_t` 上，再根据设备状态返回 `EPOLLIN/EPOLLOUT/EPOLLERR` 等掩码；状态变化时调用 `wake_up_interruptible(&wq)` 或带事件掩码的唤醒函数。`poll_wait()` 在注册后带一个 `smp_mb()`，与等待队列的 `wq_has_sleeper()` 配对，保证“先挂队列、后检查状态”的顺序不会丢唤醒{{src:w4-poll-h}}。因此顺序必须是：**先 `poll_wait`，再读状态、返回掩码**；反过来写，检查完状态到挂上队列之间发生的事件就丢了。

`epoll` 把这个机制变成可扩展的 fd 集合：`epoll_ctl(ADD)` 时内核调用一次驱动的 `poll`，此后驱动唤醒等待队列，epoll 再回来重查。水平触发（LT，默认）只要条件为真就持续报告；边缘触发（`EPOLLET`）只在状态变化时报告一次，应用程序必须循环 `read` 直到返回 `EAGAIN`，否则即使数据还在也不会再收到通知{{src:man7-epoll}}。多个线程等同一个 fd 时，用 `EPOLLONESHOT` 保证同一时刻只有一个线程处理，处理完用 `EPOLL_CTL_MOD` 重新武装；多个进程监听同一个监听 socket 时，`EPOLLEXCLUSIVE` 可避免“惊群”。`EPOLLERR` 与 `EPOLLHUP` 不需要在 `events` 里申请，内核总会报告{{src:man7-epoll}}。

驱动侧的最小 poll 骨架与 eventfd 门铃如下。`eventfd_signal(ctx)` 在 v6.18 里每次把计数器加 1（旧的“带计数值”调用已不再存在，另有 `eventfd_signal_mask()` 可附加 poll 掩码），它用 `spin_lock_irqsave()` 保护计数与唤醒，可以在中断等不可睡眠上下文中调用{{src:w4-eventfd-h}}{{src:w4-eventfd-src}}。`eventfd_ctx_fdget(fd)` 从用户传来的 eventfd fd 取得上下文并持有引用，驱动在 `release` 中要 `eventfd_ctx_put()` 归还。

```c title="驱动侧：poll 与 eventfd 门铃（教学骨架）"
#include <linux/eventfd.h>
#include <linux/poll.h>
#include <linux/wait.h>

struct demo_dev {
	spinlock_t lock;
	wait_queue_head_t wq;
	struct eventfd_ctx *evfd;	/* 用户在 ioctl 里交来的 eventfd */
	bool ready;
};

static __poll_t demo_poll(struct file *f, poll_table *pt)
{
	struct demo_dev *d = f->private_data;
	__poll_t mask = 0;

	poll_wait(f, &d->wq, pt);	/* 先挂等待队列，再检查状态 */
	spin_lock_irq(&d->lock);
	if (d->ready)
		mask |= EPOLLIN | EPOLLRDNORM;
	spin_unlock_irq(&d->lock);
	return mask;
}

static irqreturn_t demo_irq(int irq, void *data)
{
	struct demo_dev *d = data;

	spin_lock(&d->lock);
	d->ready = true;
	spin_unlock(&d->lock);
	wake_up_interruptible(&d->wq);	/* 唤醒 poll/epoll 等待者 */
	if (d->evfd)
		eventfd_signal(d->evfd);	/* 原子上下文可用；每次 +1 */
	return IRQ_HANDLED;
}
```

用户态则用 `eventfd()` 创建门铃，再把 fd 通过 `ioctl` 交给驱动。下面的片段把“事件通知”和“取数据”分开：eventfd 只告诉你有事件，真实数据仍在驱动的环形缓冲或 mmap 区域里。

```c title="用户态：eventfd + epoll 边缘触发"
int efd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
int ep = epoll_create1(EPOLL_CLOEXEC);
struct epoll_event ev = { .events = EPOLLIN | EPOLLET, .data.fd = efd };

epoll_ctl(ep, EPOLL_CTL_ADD, efd, &ev);
/* 通过 ioctl 把 efd 交给驱动；驱动 eventfd_ctx_fdget(efd) */
for (;;) {
	struct epoll_event out[8];
	int n = epoll_wait(ep, out, 8, -1);

	for (int i = 0; i < n; i++) {
		uint64_t cnt;

		if (out[i].data.fd != efd)
			continue;
		/* 边缘触发：必须读到 EAGAIN；cnt 是合并后的事件次数 */
		while (read(efd, &cnt, sizeof(cnt)) == sizeof(cnt))
			;
		drain_ring_buffer();	/* 把真实数据取空，直到没有新样本 */
	}
}
```

eventfd 的语义细节值得记住：它是一个 64 位计数器，`read()` 返回计数值并把计数器清零；若创建时带 `EFD_SEMAPHORE`，每次 `read()` 只返回 1 并减 1；计数溢出时 poll 返回 `EPOLLERR`{{src:man7-eventfd}}{{src:w4-eventfd-src}}。这意味着 eventfd **不是事件队列**：100 次信号可能只让你读到 `100`，也可能在你 drain 之前又叠加了更多；消费者必须自己保证“从数据源读取到空”。它也不是数据传输通道——只有 8 个字节的计数。

:::insight[为什么 eventfd 这么“小”]
因为真正的数据通道已经有了：`read()`、`mmap()`、DMA 环形缓冲。eventfd 只解决“把等待者从睡眠中叫醒”这一件事，所以它可以同时服务中断上下文、`epoll`、多进程，并有极简的 ABI。一旦你试图让 eventfd 携带“事件类型/时间戳/错误码”，就会重新发明一个队列，最后还是要回到 `mmap` 环形缓冲或 netlink。
:::

## 案例：数据就绪事件，选 eventfd、sysfs 还是 netlink

设想一颗 6 轴 IMU：采样率 100 Hz，驱动要把样本交给采集服务；产品后期还希望“多进程订阅异常事件”，并能在不打开设备时查询当前量程与最新温度。接口设计可以拆成三个问题：

1. **样本以什么形式传输？** 单消费者、顺序读取，直接让字符设备的 `read()` 返回样本最自然：一次系统调用同时完成“等数据 + 取数据”，不需要 eventfd；如果缓冲大、拷贝多，则用 `mmap` 环形缓冲 + `read` 的“索引/就绪”语义，或再加 eventfd 做门铃。
2. **“有新数据”如何通知？** 只要一个“门铃”，用 eventfd 最省事，且能和 `epoll` 无缝配合；如果消费者就是通过 `poll/epoll` 读同一个字符设备，字符设备自己的 `poll` 已经够用，不必多此一举。让一个 fd 同时承担“可读”与“控制”也常见，但事件源要单一。
3. **状态查询和结构化事件怎么暴露？** 最新温度、量程、溢出计数这类单值状态，适合 sysfs：`cat` 即可读，属性对应 `Documentation/ABI` 中的稳定 ABI；要让等待者感知变化，驱动在更新属性后调用 `sysfs_notify()`，它会唤醒对该属性文件做 poll 的等待者{{src:w4-sysfs-file-src}}。但 sysfs 不是队列：两次读取之间发生的变化会被覆盖，多个属性也不是一个原子快照。若需要“带时间戳、事件类型、异常等级”的结构化事件，且可能有多个订阅者，则应考虑 generic netlink：用属性（TLV）承载字段，用多播组分发，请求与通知使用不同命令号，并按 netlink 内核开发约定处理 ACK、回显与 dump 一致性{{src:man7-netlink}}{{src:w4-netlink-kernel-doc}}。

因此这个案例的结论不是什么“eventfd 比 sysfs 好”，而是**把三种语义拆开**：控制配置走 `ioctl`（固定结构体、同步返回）；样本走 `read`（或 `mmap` 环形缓冲 + `poll`）；“门铃”走 eventfd 或字符设备自己的 `poll`；最新状态走 sysfs；跨进程的结构化异常事件走 netlink。若只允许一个“事件通知接口”，选择取决于消费者数量与负载：单消费者、低延迟、要取数据 → 字符设备 `poll` 或 eventfd 门铃；多消费者、要结构化负载 → netlink；只读状态 → sysfs。最差的方案是让用户态轮询 sysfs 里的二进制大字段，或把 100 Hz 样本塞进 `ioctl` 里反复拷贝。

:::warning[把 sysfs 当归一化事件队列]
sysfs 的每次读都是“当前值”，不是“下一条事件”；属性文件之间也没有事务。用户态用“先读 count，再读 value”去拼一个快照，会被并发更新撕裂。需要一致性快照就用一个 `ioctl`/`read` 结构体或 mmap 区域，并在文档中定义内存序与版本字段。
:::

## io_uring：能力、限制与安全面

`io_uring` 是另一条“用户态与内核态”的窄门：`io_uring_setup()` 返回一个 fd，应用用 `mmap()` 把提交队列（SQ）、完成队列（CQ）和 SQE 数组映射进用户态；填好 SQE 后调用 `io_uring_enter()` 提交，内核把完成结果写进 CQE{{src:man7-io-uring}}。相比“每个请求一次系统调用”，它把提交/完成变成了共享内存里的生产者—消费者环，适合高 IOPS 的存储与网络负载；它还支持注册缓冲区、注册文件、链式请求等能力。

它的限制同样明确：`io_uring` 只能执行内核显式支持的 opcode；异步化程度取决于文件类型与操作（某些路径仍要落到 io-wq 工作线程，某些操作无法真正异步）；注册的缓冲区/文件会带来额外的生命周期与资源核算；它与 `epoll` 是并行的两套模型，不要把两者混着设计。`io_uring` 也不改变驱动的 ABI：普通驱动继续实现 `read_iter/write_iter/poll/mmap` 即可；只有需要设备专有命令时，才考虑 `file_operations.uring_cmd` 这类可选钩子{{src:w4-fs-h}}。它不能让一个本来会睡眠的驱动路径自动变成非阻塞。

安全面上，`io_uring` 是历史上漏洞较多、攻击面较大的子系统之一，许多加固系统默认限制它。Linux 提供 `kernel.io_uring_disabled`：`0` 允许所有进程创建（默认），`1` 只允许具备 `CAP_SYS_ADMIN` 或在 `io_uring_group` 中的进程，`2` 则禁止所有进程创建，`io_uring_setup()` 返回 `-EPERM`；已经创建的实例仍可使用{{src:w4-sysctl-kernel}}。seccomp 也可以直接按系统调用号拦截 `io_uring_setup`{{src:man7-seccomp}}。对资源受限、威胁模型保守的嵌入式产品，若只是读传感器、写日志，经典的 `read/write/epoll` 更容易审计与验证；确有高并发异步 I/O 需求时，再评估目标内核配置、LTS 维护周期与安全策略。

## 排障视角与设计取舍

排障的第一手证据是**用户态看到的返回值与 errno**，不是驱动作者的猜测。`strace -f -e trace=openat,read,write,ioctl,epoll_wait` 能把“哪个调用、哪个参数、返回什么错误”钉住；注意 `strace` 需要目标或开发机安装，量产镜像没有时可用 `perf trace`、ftrace 或驱动里的 `dev_dbg()`（配合 dynamic debug）。下面的命令块给出一个最小观测起点，具体可用工具取决于目标 rootfs：

```bash title="定位接口问题的最小观测集"
cat /proc/sys/kernel/io_uring_disabled 2>/dev/null
strace -f -e trace=openat,read,write,ioctl,epoll_wait ./demo_app 2>&1 | head -n 60
cat /proc/$(pidof demo_app)/maps | head -n 20
```

把现象、假设与观测点对应起来，能省掉很多“改代码试一下”的循环：

| 现象 | 先怀疑 | 观测点 / 判断依据 |
| --- | --- | --- |
| `ioctl` 返回 `ENOTTY` | 命令号、方向或大小不匹配；驱动没有该分支；32 位兼容层缺失 | 在用户态与内核各展开一次 `_IOC_*`；检查 `default:`；确认 `compat_ioctl` 是否被调用 |
| `ioctl` 返回 `EFAULT` | 用户指针无效，或 `copy_*` 返回值被误判；长度越界 | 打印失败前的地址与长度（不要打印内容）；`/proc/<pid>/maps`；用 KASAN 复现 |
| `ioctl` 返回 `EINVAL` 而参数看似正确 | 版本或 size 字段、未初始化 padding、`count` 溢出检查 | 对齐用户与内核的 `struct` 定义；`pahole`；检查 `copy_struct_from_user()` 的 `usize` |
| ET 模式只收到一次通知 | 没有读到 `EAGAIN`；数据未清空；`EPOLLONESHOT` 后没有重新 arm | `read` 的返回值序列；`epoll_ctl(MOD)`；用 LT 模式对照 |
| eventfd 触发了但“事件变少” | 计数器合并、消费速度慢于生产；未 drain 真实数据源 | `read(efd)` 的计数值；环形缓冲水位；把通知数与实际样本数对比 |
| `poll` 偶发“睡死” | 先检查状态后 `poll_wait`；唤醒发生在检查与挂队之间 | 驱动顺序是否为 `poll_wait → 检查状态`；waitqueue 唤醒是否在锁内或使用正确掩码 |

:::warning[未知 ioctl 命令不要返回 EINVAL]
内核明确要求未知命令返回 `-ENOTTY`（或内部 `-ENOIOCTLCMD`，同样会变成 `-ENOTTY`），返回 `-EINVAL`/`-ENOSYS` 是错误做法{{src:kernel-ioctl}}。很多用户态库通过“试几个 ioctl，看是否 ENOTTY”来探测设备能力；错误的 errno 会让它们得出完全相反的结论。
:::

设计取舍上，可以记住三条经验。第一，**接口是长期契约**：syscall 号、ioctl 号、结构体字段、sysfs 路径与语义都要按“十年后还要能兼容”的标准设计；能用 `copy_struct_from_user()` 预留扩展位，就不要用“版本号分支”硬编码{{src:kernel-syscall-adding}}。第二，**一个接口一种语义**：事件用事件通道，状态用属性文件，配置用同步命令，数据用流或共享内存；多消费者、结构化负载优先考虑 netlink，高频大块数据优先 `mmap` 或 `read/write`。第三，**把失败路径当作接口的一部分**：`-ERESTARTSYS`、`-EAGAIN`、`-EFAULT`、`-ENOTTY` 都要有确定的语义和可测试的行为；用 syzkaller 一类工具对 ioctl 参数做模糊测试，是比“写个 demo 能跑”更可靠的验收方式{{src:kernel-ioctl}}。

:::takeaway[本章速记]
- 系统调用从架构入口进入 `sys_call_table`，再落到 VFS 的 `file_operations`；驱动只接 `read_iter/write_iter/poll/ioctl/mmap` 等既有回调，不轻易新增 syscall。
- 内核返回负错误码（`-1..-4095` 或 `ERR_PTR` 编码），libc 才设置 errno；可中断等待返回 `-ERESTARTSYS`；未知 ioctl 返回 `-ENOTTY`。
- 用户指针只能经 `copy_*_user` 访问；`copy_to_user` 返回未拷贝字节数；长度算术用 `check_*_overflow`/`size_mul`/`struct_size`。
- 共享结构体用固定宽度类型、显式对齐、零初始化；扩展用 `copy_struct_from_user`；32 位兼容要提供 `.compat_ioctl` 并实际测试。
- 语义决定接口：`read/write` 传流，`ioctl` 做控制，`mmap` 共享页，sysfs 放状态，netlink 传结构化事件，eventfd 只做门铃，epoll 做就绪复用；`io_uring` 能力大但安全面与复杂度也大，按需启用。

下一章把 CPU 时间本身当作资源：当多个任务同时就绪，内核是根据什么决定“下一个轮到谁”的？
:::
