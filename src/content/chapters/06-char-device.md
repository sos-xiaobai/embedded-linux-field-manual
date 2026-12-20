裸机里操作外设很直接：往寄存器地址写值、轮询状态位、等中断，然后把结果放进全局变量。到了 Linux，用户态看到的是另一套语言：`open("/dev/demo_rb", …)` 得到一个文件描述符，`read()`、`write()`、`ioctl()`、`poll()` 都是系统调用。驱动不能决定这些调用何时发生，它只提供一组回调，让虚拟文件系统（VFS）在合适的时机调用，并按约定的返回值解释结果。

所以字符设备的核心不是“怎么读写一个寄存器”，而是**把设备语义映射成文件语义**：一次 `read()` 能返回多少字节？没有数据时是返回 0、返回 `-EAGAIN`，还是让调用者睡下去？用户传进来的指针能直接解引用吗？`ioctl()` 的命令号在 32 位兼容进程里会发生什么？这些问题的答案都会变成用户态看得见的 ABI。本章沿“fd → `struct file` → `file_operations` → 驱动回调”的主线，用一个带环形缓冲的 `miscdevice` 把 `read`、`write`、`unlocked_ioctl` 与 `poll` 串起来；模块如何构建与加载，见[第 5 章 内核源码与模块](#/chapter/05-kernel-module)。

## 一次 read() 的路径：从 fd 到 file_operations

用户态调用 `read(fd, buf, n)` 时，内核先根据 fd 找到 `struct file`。每打开一次设备就有一个 `struct file`，它记录 `f_op`（回调表）、`f_flags`（如 `O_NONBLOCK`）、`f_pos` 与 `private_data`；`struct inode` 描述文件本身（设备号、权限等），同一个 inode 可以被多个 `file` 引用。VFS 不关心设备类型，只通过 `file->f_op` 找到具体实现。v6.18 的 `vfs_read()` 会检查 `FMODE_READ` 与 `FMODE_CAN_READ`，对用户缓冲做 `access_ok()`，再调用 `rw_verify_area()` 检查位置与范围；如果 `file->f_op->read` 存在，就直接调用它，否则才走 `read_iter` 路径；两者都没有则返回 `-EINVAL`。`vfs_write()` 的结构对称。`FMODE_CAN_READ`/`FMODE_CAN_WRITE` 在 `open` 路径中根据 `file_operations` 是否提供对应回调来设置。{{src:w2-linux-read-write-c}}{{src:w2-linux-open-c}}

:::diagram[一次 read() 从用户态到驱动的路径]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>read(fd, buf, n)</strong><span>系统调用进入内核，按 fd 找到 struct file</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>vfs_read()</strong><span>检查 FMODE_READ、access_ok、rw_verify_area</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>file->f_op</strong><span>有 .read 就调用；否则走 .read_iter</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>demo_read()</strong><span>取数据、更新状态，copy_to_user()</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>返回用户态</strong><span>字节数 / 0 / 负 errno</span></div>
</div>
:::

`file_operations` 是驱动与 VFS 之间的契约表。v6.18 里常见回调的语义如下（完整字段以 `include/linux/fs.h` 为准）：

| 回调 | 用户态触发 | 关键约定 |
| --- | --- | --- |
| `open` / `release` | 第一次打开 / file 引用归零 | `open` 返回 0 或负 errno；`release` 返回 `int`，但通常无法阻止关闭 |
| `read` / `write` | `read(2)` / `write(2)` | 返回实际传输字节数，或负 errno；`0` 对 read 表示 EOF |
| `read_iter` / `write_iter` | 同类调用或内核内部 I/O | 使用 `iov_iter`，适合向量 I/O 与异步路径；与 `.read` 同时实现要谨慎 |
| `poll` | `poll(2)`、`select(2)`、`epoll` | 返回当前就绪位掩码；只注册等待队列，不阻塞 |
| `unlocked_ioctl` | `ioctl(2)` | 返回 `long`；成功通常 0，未知命令返回 `-ENOTTY` |
| `llseek` | `lseek(2)` | 返回新位置或负 errno；不实现时可能得到 `-ESPIPE` |
| `mmap` | `mmap(2)` | 把设备内存映射到用户空间；[第 10 章](#/chapter/10-memory-dma)、[第 14 章](#/chapter/14-vm)再展开 |

`file_operations` 的第一个字段是 `owner`。把它设为 `THIS_MODULE` 不是形式主义：`fops_get()` 会对 `owner` 调用 `try_module_get()`，`misc_open()` 与 `chrdev_open()` 都会在打开时取出并替换 `fops`，从而在文件打开期间持有模块引用。若省略 `.owner`，模块可能在设备仍被打开时被卸载，回调地址随即失效。{{src:w2-linux-fs-h}}{{src:w2-linux-misc-c}}{{src:w2-linux-char-dev-c}}

:::bridge[从寄存器窗口到文件描述符]
裸机里，`read` 通常是你自己写的“读一个字节缓冲区”的函数，调用时机由主循环或中断决定；Linux 里，函数名与参数由 VFS 规定，调用时机由用户进程的系统调用决定。你熟悉的状态机没有消失，只是被放进了 `file_operations` 的回调里；而“返回值”从内部约定升级成了用户态可观察的 ABI。
:::

## 设备节点与注册：cdev 和 miscdevice 各管什么

用户态要能 `open("/dev/demo_rb")`，内核里至少要有三样东西：一个设备号（主设备号 + 次设备号）、一个把设备号映射到 `file_operations` 的注册、一个让 `/dev` 下出现节点的设备对象。**手写 cdev** 的路径是：`alloc_chrdev_region()` 申请设备号，`cdev_init()` 绑定 `file_operations`，`cdev_add()` 让字符设备生效；再通过 `class_create()` 与 `device_create()` 创建设备对象，由 devtmpfs/udev 生成 `/dev` 节点。卸载时按相反顺序 `device_destroy()`、`class_destroy()`、`cdev_del()`、`unregister_chrdev_region()`。`chrdev_open()` 会在 inode 的 `i_rdev` 上查 cdev，取出模块引用、替换 `fops`，再调用驱动自己的 `.open`。{{src:w2-linux-char-dev-c}}

**miscdevice** 把上述“固定主设备号 + 单个控制设备”的重复工作包装起来。驱动只需准备一个 `struct miscdevice`：`minor = MISC_DYNAMIC_MINOR` 表示动态分配次设备号，`name` 同时用于设备名与节点名，`fops` 指向回调表，`mode` 可给出默认权限，`nodename` 可指定不同节点名。`misc_register()` 负责分配 minor、注册设备并调用 `device_create_with_groups()`；`misc_deregister()` 负责反向清理。打开 `/dev/demo_rb` 时，`misc_open()` 按 minor 找到对应的 `miscdevice`，把 `file->private_data` 指向它，再用 `replace_fops()` 换成驱动自己的 `file_operations`；因此驱动不实现 `.open` 也能拿到这个指针。{{src:w2-linux-miscdevice-h}}{{src:w2-linux-misc-c}}

| 维度 | 自建 cdev | miscdevice |
| --- | --- | --- |
| 设备号 | 自行申请主/次设备号范围 | 使用 misc 的固定主设备号，次设备号可动态分配 |
| 注册步骤 | `alloc_chrdev_region` + `cdev_add` + class/device | 一次 `misc_register()` 完成 |
| `/dev` 节点 | `device_create` 触发，由 devtmpfs/udev 创建 | `misc_register` 内部创建设备对象，同样交给 devtmpfs/udev |
| 适用范围 | 多个同类实例、需要独立 class 或复杂设备号管理 | 单个控制、配置或小型数据设备 |
| 打开入口 | `chrdev_open` 按设备号查 cdev | `misc_open` 按 minor 查 `miscdevice` |

节点创建要分清“内核对象”和“用户态文件”。`misc_register()` 或 `device_create()` 先在内核里创建 `struct device` 并发出 uevent；若内核启用了 devtmpfs，`/dev` 下通常会立即出现节点；若系统还运行 udev/mdev，则由它们按规则调整权限、属组与软链接。`misc.mode` 只是 `misc_devnode()` 给出的默认模式，udev 规则仍可能覆盖它。没有 devtmpfs 的 initramfs 环境可以手工 `mknod`，设备号可从 `/sys/class/misc/<name>/dev` 读出。`/proc/misc` 列出 misc 设备的次设备号与名字，便于核对动态分配结果；`misc` 设备对象在设备模型中的位置与 `platform` 驱动如何自动创建节点，见[第 7 章 设备模型](#/chapter/07-device-model)。{{src:w2-linux-misc-c}}

:::warning[旧教程里的 class_create(THIS_MODULE, "demo") 已经不存在]
在 Linux v6.18 中，`class_create()` 的声明是 `struct class *class_create(const char *name)`，只有一个参数；它在失败时返回错误指针，必须用 `IS_ERR()`/`PTR_ERR()` 处理。旧教材中的 `class_create(THIS_MODULE, name)` 属于早期 API；同样，`platform_driver.remove` 现在返回 `void`（见[第 7 章](#/chapter/07-device-model)）。遇到旧例子，先对照 `include/linux/` 与 `drivers/` 的当前源码。{{src:w2-linux-device-class-h}}{{src:ldd3}}
:::

## 完整示例：一个带环形缓冲的 misc 设备

下面是一个自洽的教学示例：`/dev/demo_rb` 提供一个 64 字节的环形缓冲，支持阻塞/非阻塞 `read`、`write`，支持 `poll`，以及三个 `ioctl` 命令（读取统计、复位统计、开关“满时覆盖最旧数据”）。它刻意做得小而完整，方便逐行解释；**未在本手册中实际编译或上板验证**，请按目标内核树检查后再用。

先定义内核与用户态共享的 ABI 头文件。固定宽度类型、显式方向与大小，是后面讨论 ioctl ABI 的实物基础：

```c title="demo_rb.h（内核与用户态共享的 UAPI 头文件）"
/* SPDX-License-Identifier: GPL-2.0 WITH Linux-syscall-note */
#ifndef DEMO_RB_UAPI_H
#define DEMO_RB_UAPI_H

#include <linux/types.h>
#include <linux/ioctl.h>

#define DEMO_IOC_MAGIC 'd'

struct demo_stats {
	__u32 bytes_read;
	__u32 bytes_written;
	__u32 dropped;
	__u32 buffered;
	__u32 capacity;
	__u32 drop_oldest;
};

#define DEMO_IOC_GET_STATS		_IOR(DEMO_IOC_MAGIC, 0, struct demo_stats)
#define DEMO_IOC_RESET_STATS		_IO(DEMO_IOC_MAGIC, 1)
#define DEMO_IOC_SET_DROP_OLDEST	_IOW(DEMO_IOC_MAGIC, 2, __u32)

#endif /* DEMO_RB_UAPI_H */
```

下面是驱动主体。文件虽长，但结构很清楚：一个嵌入 `miscdevice` 的私有结构，两组环形缓冲辅助函数，四个文件回调，最后是 `misc_register()` 与模块入口。

```c title="demo_rb.c（完整教学示例）"
// SPDX-License-Identifier: GPL-2.0-only
#define pr_fmt(fmt) KBUILD_MODNAME ": " fmt

#include <linux/container_of.h>
#include <linux/fs.h>
#include <linux/init.h>
#include <linux/kernel.h>
#include <linux/minmax.h>
#include <linux/miscdevice.h>
#include <linux/module.h>
#include <linux/poll.h>
#include <linux/spinlock.h>
#include <linux/string.h>
#include <linux/uaccess.h>
#include <linux/wait.h>

#include "demo_rb.h"

#define DEMO_RB_SIZE 64

struct demo_rb {
	struct miscdevice misc;
	spinlock_t lock;
	wait_queue_head_t readq;
	wait_queue_head_t writeq;
	u8 buf[DEMO_RB_SIZE];
	size_t head;		/* next slot to write */
	size_t tail;		/* next slot to read */
	size_t count;		/* bytes currently buffered */
	u32 bytes_read;
	u32 bytes_written;
	u32 dropped;
	bool drop_oldest;	/* overwrite oldest bytes when full */
};

static struct demo_rb demo;

/* misc_open() 把 file->private_data 设为 &demo.misc；没有自定义 .open 覆盖它 */
static struct demo_rb *file_to_demo(struct file *file)
{
	return container_of(file->private_data, struct demo_rb, misc);
}

static size_t demo_rb_avail(struct demo_rb *dev)
{
	unsigned long flags;
	size_t n;

	spin_lock_irqsave(&dev->lock, flags);
	n = dev->count;
	spin_unlock_irqrestore(&dev->lock, flags);
	return n;
}

static bool demo_rb_writable(struct demo_rb *dev)
{
	unsigned long flags;
	bool ok;

	spin_lock_irqsave(&dev->lock, flags);
	ok = dev->drop_oldest || dev->count < DEMO_RB_SIZE;
	spin_unlock_irqrestore(&dev->lock, flags);
	return ok;
}

static size_t demo_rb_pop_locked(struct demo_rb *dev, u8 *dst, size_t len)
{
	size_t n = min(len, dev->count);
	size_t i;

	for (i = 0; i < n; i++) {
		dst[i] = dev->buf[dev->tail];
		dev->tail = (dev->tail + 1) % DEMO_RB_SIZE;
	}
	dev->count -= n;
	dev->bytes_read += (u32)n;
	return n;
}

static size_t demo_rb_push_locked(struct demo_rb *dev, const u8 *src,
				  size_t len)
{
	size_t n, i;

	if (dev->drop_oldest)
		n = min(len, (size_t)DEMO_RB_SIZE);
	else
		n = min(len, (size_t)DEMO_RB_SIZE - dev->count);

	for (i = 0; i < n; i++) {
		if (dev->count == DEMO_RB_SIZE) {
			dev->tail = (dev->tail + 1) % DEMO_RB_SIZE;
			dev->count--;
			dev->dropped++;
		}
		dev->buf[dev->head] = src[i];
		dev->head = (dev->head + 1) % DEMO_RB_SIZE;
		dev->count++;
	}
	dev->bytes_written += (u32)n;
	return n;
}

static ssize_t demo_read(struct file *file, char __user *ubuf, size_t len,
			 loff_t *ppos)
{
	struct demo_rb *dev = file_to_demo(file);
	u8 tmp[DEMO_RB_SIZE];
	unsigned long flags;
	size_t n;
	int ret;

	if (!len)
		return 0;
	if (len > DEMO_RB_SIZE)
		len = DEMO_RB_SIZE;

	for (;;) {
		if (file->f_flags & O_NONBLOCK) {
			spin_lock_irqsave(&dev->lock, flags);
			if (!dev->count) {
				spin_unlock_irqrestore(&dev->lock, flags);
				return -EAGAIN;
			}
			n = demo_rb_pop_locked(dev, tmp, len);
			spin_unlock_irqrestore(&dev->lock, flags);
			break;
		}

		ret = wait_event_interruptible(dev->readq,
					       demo_rb_avail(dev) > 0);
		if (ret)
			return -ERESTARTSYS;

		spin_lock_irqsave(&dev->lock, flags);
		/* 被唤醒后可能已被别的读者取空，重新检查 */
		if (!dev->count) {
			spin_unlock_irqrestore(&dev->lock, flags);
			continue;
		}
		n = demo_rb_pop_locked(dev, tmp, len);
		spin_unlock_irqrestore(&dev->lock, flags);
		break;
	}

	/* 数据已从环形缓冲弹出，空间已经释放；先唤醒等空间的写者，再拷贝 */
	wake_up_interruptible(&dev->writeq);
	if (copy_to_user(ubuf, tmp, n))
		return -EFAULT;
	return n;
}

static ssize_t demo_write(struct file *file, const char __user *ubuf,
			  size_t len, loff_t *ppos)
{
	struct demo_rb *dev = file_to_demo(file);
	u8 tmp[DEMO_RB_SIZE];
	unsigned long flags;
	size_t n, done = 0;
	int ret;

	if (!len)
		return 0;
	n = min(len, (size_t)DEMO_RB_SIZE);
	if (copy_from_user(tmp, ubuf, n))
		return -EFAULT;

	while (done < n) {
		if (file->f_flags & O_NONBLOCK) {
			spin_lock_irqsave(&dev->lock, flags);
			if (!dev->drop_oldest && dev->count == DEMO_RB_SIZE) {
				spin_unlock_irqrestore(&dev->lock, flags);
				if (!done)
					return -EAGAIN;
				break;
			}
			done += demo_rb_push_locked(dev, tmp + done, n - done);
			spin_unlock_irqrestore(&dev->lock, flags);
			break;
		}

		ret = wait_event_interruptible(dev->writeq,
					       demo_rb_writable(dev));
		if (ret)
			return done ? (ssize_t)done : -ERESTARTSYS;

		spin_lock_irqsave(&dev->lock, flags);
		if (!dev->drop_oldest && dev->count == DEMO_RB_SIZE) {
			spin_unlock_irqrestore(&dev->lock, flags);
			continue;
		}
		done += demo_rb_push_locked(dev, tmp + done, n - done);
		spin_unlock_irqrestore(&dev->lock, flags);
		break;
	}

	wake_up_interruptible(&dev->readq);
	return (ssize_t)done;
}

static __poll_t demo_poll(struct file *file, struct poll_table_struct *wait)
{
	struct demo_rb *dev = file_to_demo(file);
	__poll_t mask = 0;
	unsigned long flags;

	poll_wait(file, &dev->readq, wait);
	poll_wait(file, &dev->writeq, wait);

	spin_lock_irqsave(&dev->lock, flags);
	if (dev->count)
		mask |= EPOLLIN | EPOLLRDNORM;
	if (dev->drop_oldest || dev->count < DEMO_RB_SIZE)
		mask |= EPOLLOUT | EPOLLWRNORM;
	spin_unlock_irqrestore(&dev->lock, flags);

	return mask;
}

static long demo_ioctl(struct file *file, unsigned int cmd, unsigned long arg)
{
	struct demo_rb *dev = file_to_demo(file);
	unsigned long flags;
	struct demo_stats st;
	__u32 val;

	if (_IOC_TYPE(cmd) != DEMO_IOC_MAGIC)
		return -ENOTTY;

	switch (cmd) {
	case DEMO_IOC_GET_STATS:
		if (_IOC_SIZE(cmd) != sizeof(st))
			return -EINVAL;
		spin_lock_irqsave(&dev->lock, flags);
		memset(&st, 0, sizeof(st));
		st.bytes_read = dev->bytes_read;
		st.bytes_written = dev->bytes_written;
		st.dropped = dev->dropped;
		st.buffered = dev->count;
		st.capacity = DEMO_RB_SIZE;
		st.drop_oldest = dev->drop_oldest ? 1 : 0;
		spin_unlock_irqrestore(&dev->lock, flags);
		if (copy_to_user((void __user *)arg, &st, sizeof(st)))
			return -EFAULT;
		return 0;

	case DEMO_IOC_RESET_STATS:
		spin_lock_irqsave(&dev->lock, flags);
		dev->bytes_read = 0;
		dev->bytes_written = 0;
		dev->dropped = 0;
		spin_unlock_irqrestore(&dev->lock, flags);
		return 0;

	case DEMO_IOC_SET_DROP_OLDEST:
		if (_IOC_SIZE(cmd) != sizeof(val))
			return -EINVAL;
		if (copy_from_user(&val, (void __user *)arg, sizeof(val)))
			return -EFAULT;
		if (val > 1)
			return -EINVAL;
		spin_lock_irqsave(&dev->lock, flags);
		dev->drop_oldest = val;
		spin_unlock_irqrestore(&dev->lock, flags);
		wake_up_interruptible(&dev->writeq);
		return 0;

	default:
		return -ENOTTY;
	}
}

static const struct file_operations demo_fops = {
	.owner		= THIS_MODULE,
	.read		= demo_read,
	.write		= demo_write,
	.poll		= demo_poll,
	.unlocked_ioctl	= demo_ioctl,
	.compat_ioctl	= compat_ptr_ioctl,
	.llseek		= noop_llseek,
};

static int __init demo_init(void)
{
	int ret;

	spin_lock_init(&demo.lock);
	init_waitqueue_head(&demo.readq);
	init_waitqueue_head(&demo.writeq);

	demo.misc.minor = MISC_DYNAMIC_MINOR;
	demo.misc.name = "demo_rb";
	demo.misc.fops = &demo_fops;
	demo.misc.mode = 0660;

	ret = misc_register(&demo.misc);
	if (ret) {
		pr_err("misc_register failed: %d\n", ret);
		return ret;
	}

	pr_info("registered /dev/%s, minor=%d\n",
		demo.misc.name, demo.misc.minor);
	return 0;
}

static void __exit demo_exit(void)
{
	misc_deregister(&demo.misc);
	pr_info("unregistered\n");
}

module_init(demo_init);
module_exit(demo_exit);

MODULE_LICENSE("GPL");
MODULE_AUTHOR("Embedded Linux Field Manual");
MODULE_DESCRIPTION("Teaching ring-buffer misc char device");
```

几个设计点值得停下来看。`misc` 嵌入在 `demo` 里，`file_to_demo()` 用 `container_of(file->private_data, struct demo_rb, misc)` 找回整个设备；这依赖 `misc_open()` 已经把 `private_data` 设为 `&demo.misc`，因此示例故意不实现 `.open`。私有结构里的 `spinlock_t` 保护 `head/tail/count` 与计数器；`readq`/`writeq` 两个等待队列分别让“等数据”的读者和“等空间”的写者睡眠。`drop_oldest` 为真时，写满后不阻塞，而是覆盖最旧字节并累加 `dropped`；默认关闭，写满时阻塞或返回 `-EAGAIN`。

`demo_init()` 先初始化锁与等待队列，再登记 `miscdevice`。`misc_register()` 失败就返回错误，不需要额外清理；成功时 `demo.misc.minor` 已经被填成实际分配的次设备号。`demo_exit()` 只调用 `misc_deregister()`；由于 `fops.owner = THIS_MODULE`，还有进程打开着 `/dev/demo_rb` 时，模块引用计数不会归零，卸载会被拒绝。示例里的 `head/tail/count` 都只在持锁时修改；`copy_to_user()`/`copy_from_user()` 被特意放在锁外，原因会在下一节展开。

## 返回语义、用户指针与 llseek

`read` 与 `write` 的返回值是 ABI 的一部分：

- `read` 返回 `> 0` 的实际字节数、`0` 表示 EOF、负 errno 表示失败。**暂时无数据不是 EOF**：阻塞模式下应该等待，非阻塞模式下返回 `-EAGAIN`。返回少于请求的字节数（短读）完全合法，用户态必须用循环处理。本示例的环形缓冲永远不会“结束”，所以只会在非阻塞且为空时返回 `-EAGAIN`。
- `write` 返回 `> 0` 的已接收字节数，或负 errno；短写同样合法。本示例最多接收一次传入的前 64 字节，参数 `len > 64` 时只接受一部分并返回实际数量，调用者应继续写。
- 被信号打断的阻塞等待通常返回 `-ERESTARTSYS`，由系统调用层根据是否设置 `SA_RESTART` 决定自动重启还是让用户看到 `EINTR`。不要在驱动里随意返回 `-EINTR` 来绕过这个机制。
- 其余常见错误码：`-EFAULT`（用户缓冲不可访问）、`-EINVAL`（参数不合法）、`-ENOTTY`（ioctl 不支持）、`-EAGAIN`（非阻塞且条件未满足）、`-ESPIPE`（不支持 seek）。返回错误时必须保持设备状态自洽，至少不能破坏锁与队列。

用户指针只能在 `copy_to_user()`/`copy_from_user()`、`get_user()`/`put_user()` 等受控接口里访问，不能直接解引用。v6.18 中，`copy_to_user()` 返回**未复制的字节数**，0 才表示全部成功；`copy_from_user()` 同理，并且在复制失败时会把目标缓冲区剩余部分清零，避免把半截未初始化数据当作有效内容。两个接口内部都做地址范围检查（`access_ok()`），并且可能因为用户页缺页而睡眠，因此**绝不能在自旋锁、中断上下文或其他原子上下文里调用**。{{src:w2-linux-uaccess-h}}

```c title="错误与正确写法对照（片段）"
/* 错误：在自旋锁内调用 copy_to_user()；它可能睡眠，且直接访问环形缓冲还需处理回绕 */
spin_lock_irqsave(&dev->lock, flags);
if (copy_to_user(ubuf, dev->buf + dev->tail, n))
	ret = -EFAULT;
spin_unlock_irqrestore(&dev->lock, flags);

/* 正确：锁内只做内核内存操作并更新状态，锁外再与用户空间拷贝 */
spin_lock_irqsave(&dev->lock, flags);
n = demo_rb_pop_locked(dev, tmp, n);
spin_unlock_irqrestore(&dev->lock, flags);
if (copy_to_user(ubuf, tmp, n))
	return -EFAULT;
```

示例在拷贝失败时返回 `-EFAULT`，但数据在这之前已经从环形缓冲弹出；也就是说，**一次失败的 `copy_to_user()` 会丢弃这批数据**。这是一种明确的教学取舍：它让临界区保持短、锁外不重试，也符合“read 已经发生”的简单模型；如果业务要求“拷贝成功才算消费”，就需要把“预留/提交”分开，或在互斥锁保护下完成拷贝。后一种方案会拉长持锁时间，且要评估用户缺页带来的延迟。无论选哪种，都要在文档或代码注释里说清楚，不能让错误语义靠猜。

`llseek` 决定设备是否“可寻址”。v6.18 的 `vfs_llseek()` 先检查 `FMODE_LSEEK`，再调用 `file->f_op->llseek`；`open` 路径在 `fops` 没有 `llseek` 时会清除 `FMODE_LSEEK`，于是 `lseek()` 得到 `-ESPIPE`。`noop_llseek()` 返回当前 `file->f_pos`，不改变位置；`fixed_size_llseek()` 适合固定长度的设备；`default_llseek()` 按文件的 `i_size` 处理 `SEEK_SET/CUR/END`。本示例是字节流，读写回调都忽略 `*ppos`，因此用 `noop_llseek` 让 `lseek()` 成为一个“返回当前位置”的空操作；若你希望明确拒绝寻址，可以省略 `.llseek`（或调用 `nonseekable_open()` 清除相关 `FMODE_*` 标志），让用户态拿到 `-ESPIPE`。{{src:w2-linux-read-write-c}}{{src:w2-linux-open-c}}{{src:w2-linux-fs-h}}

:::insight[短读、短写与“部分进度”是契约的一部分]
裸机里的 `uart_read(buf, n)` 常被写成“要么读满 n，要么返回错误”；文件接口不是这样。流式设备随时可能有部分数据、部分空间；返回“已经完成多少”是正常结果，也是让用户态与 `poll`/非阻塞 I/O 协作的关键。驱动作者需要决定：阻塞模式下等到多少才返回？非阻塞时返回 `-EAGAIN` 还是尽可能多的数据？这些决定没有唯一答案，但必须稳定、可测试，并和 `poll` 的就绪条件一致。
:::

## ioctl：把命令编码成稳定的 ABI

`read`/`write` 适合传输流式数据，控制与查询则常用 `ioctl`。`ioctl(fd, cmd, arg)` 的 `cmd` 是一个 32 位命令号，`arg` 可解释为整数或用户指针。UAPI 的 `_IO`/`_IOR`/`_IOW`/`_IOWR` 把四类信息编码进命令号：方向（2 位）、参数大小（14 位）、类型（8 位）与序号（8 位）。方向位是从**用户态视角**定义的：`_IOW` 表示用户写入、内核读取；`_IOR` 表示内核写入、用户读取；`_IOWR` 双向；`_IO` 用于无参数命令。参数大小编码的是 `sizeof(argtype)`，最大约 16 KB 减 1，所以不要把指针本身编进“数据大小”，也不要把 `sizeof(指针)` 当作结构体大小。{{src:w2-linux-ioctl-uapi-h}}{{src:kernel-ioctl}}

示例里的三个命令对应三种典型用法：`DEMO_IOC_GET_STATS` 用 `_IOR(..., struct demo_stats)`，内核填结构体后拷给用户；`DEMO_IOC_RESET_STATS` 无参数，用 `_IO`；`DEMO_IOC_SET_DROP_OLDEST` 用 `_IOW(..., __u32)`，用户传一个指向 `__u32` 的指针，内核用 `copy_from_user()` 取出。处理函数先检查 `_IOC_TYPE(cmd)` 是否属于本驱动，再 `switch (cmd)`；对带结构体的命令，额外检查 `_IOC_SIZE(cmd)` 与内核期望的大小是否一致，这样用户用旧头文件编译出的、大小不同的命令会被拒绝，而不是越界读写。未知命令返回 `-ENOTTY`，这与 `ioctl(2)` 手册页的约定一致：`ENOTTY` 表示“该文件描述符不支持这个请求”。{{src:man7-ioctl}}{{src:kernel-ioctl}}

ABI 稳定的关键不在命令号本身，而在**你承诺了什么**：

- 已发布的命令号、参数结构布局与语义不要改；需要扩展时新增命令号和新结构，旧命令保留并继续工作。不要用“结构体里加一个版本号，再按版本解释同一个命令”的方式偷偷改布局，旧程序并不会因为你加了字段就自动适配。
- 结构体只用固定宽度类型（`__u32`、`__u64` 等），不用 `long`、裸指针、枚举和位域；需要对齐或填充时显式写保留字段，并用 `pahole` 或编译期断言检查布局。示例的 `struct demo_stats` 由六个 `__u32` 组成，在 32/64 位下布局一致。
- 复制给用户的结构体要先 `memset()` 或逐字段初始化，避免把内核栈上的未初始化字节泄露出去。示例在锁内先 `memset(&st, 0, sizeof(st))` 再填字段。{{src:kernel-ioctl}}
- 32 位用户态跑在 64 位内核上时，需要 `.compat_ioctl`。若所有指针参数指向的都是布局兼容的结构体，可以把 `.compat_ioctl` 设为 `compat_ptr_ioctl`；它负责把 compat 指针转换成内核可用的用户指针并转调 `unlocked_ioctl`。示例的命令都符合这个条件（`__u32` 与固定宽度结构体），所以直接用了该辅助函数；如果参数里有 `long`、指针或依赖 ABI 的 `timespec`，就必须自己写转换。{{src:w2-linux-fs-h}}{{src:kernel-ioctl}}
- 成功返回 0；返回正数虽然技术上可行，但会把“输出参数”与“返回值”混在一起，内核文档不推荐。失败返回负 errno，由系统调用层转成用户态 `-1` 与 `errno`。

`ioctl` 不是万能入口。只读状态、不绑定文件描述符的对象适合 sysfs；批量配置和设备模型属性适合 configfs 或子系统自己的 netlink；纯流式数据应走 `read`/`write`。本章示例把“流数据”与“控制/统计”分开，正是这个取舍：环形缓冲的数据走读写，统计与模式切换走 ioctl。{{src:kernel-ioctl}}

## 阻塞、非阻塞与 poll

阻塞 I/O 的实现核心是**等待队列（wait queue）**。读者发现缓冲为空时，把自己挂到 `readq` 上睡眠；写者放入数据后调用 `wake_up_interruptible(&dev->readq)`，让等待者重新检查条件。v6.18 的 `wait_event_interruptible(wq, condition)` 会把“登记等待、检查条件、在条件不满足时睡眠”封装好；它返回 0 表示条件满足或被唤醒，返回负值表示被信号打断。条件表达式会在等待前后被反复求值，因此这里用 `demo_rb_avail(dev)`/`demo_rb_writable(dev)` 这两个持锁读取状态的辅助函数；不能在宏里直接读取未加保护的 `dev->count`。{{src:w2-linux-fs-h}}{{src:kernel-vfs}}

“被唤醒”不等于“条件仍然成立”。两个读者同时被唤醒时，先拿到锁的读者可能把数据取空；所以示例在 `wait_event_interruptible()` 之后重新加锁、再次检查 `dev->count`，若为空则继续等待。写者同理：被唤醒后若发现缓冲又被别人填满，就 `continue` 重新等待。唤醒动作放在释放锁之后，避免在持锁时唤醒后引发不必要的竞争；标准的等待队列协议要求在修改条件前登记等待，否则会丢唤醒。我们的 `poll_wait()` 在检查状态之前调用，就是为了避免“刚检查完条件、还没来得及登记等待，数据就到了”的窗口。

非阻塞 I/O 由每个打开文件的 `file->f_flags & O_NONBLOCK` 控制。`open()` 时的 `O_NONBLOCK` 或之后 `fcntl(F_SETFL)` 都能设置它；示例每次回调都重新读取 `f_flags`，因此运行期切换也能生效。非阻塞模式下，条件不满足就立刻返回 `-EAGAIN`，让调用者去做别的事；阻塞模式下则睡到条件满足或被信号打断。需要强调的是：**驱动不会替用户“轮询”**；轮询是调用者使用 `poll`/`select`/`epoll` 的选择，驱动只负责报告“现在能不能读/写”。

`poll` 回调的写法固定为三步：先用 `poll_wait()` 把当前 `file` 的等待项挂到相关等待队列，再用与读写相同的条件计算就绪掩码，最后立即返回。`poll_wait()` 本身不会睡眠，它只是登记；真正睡眠的是调用者的 `poll(2)`。示例在缓冲非空时报告 `EPOLLIN | EPOLLRDNORM`，在可写时（有空间或允许覆盖）报告 `EPOLLOUT | EPOLLWRNORM`。`vfs_poll()` 在没有 `.poll` 时返回默认掩码；`epoll` 也是通过 `file->f_op->poll` 获取就绪状态，再决定是否唤醒等待者，并不是另一套驱动接口。{{src:w2-linux-poll-h}}{{src:man7-epoll}}

水平触发（level-triggered，默认）下，只要条件仍成立，`epoll_wait()` 会持续报告；边缘触发（`EPOLLET`）只在状态变化时报告一次，因此必须配合非阻塞 I/O，并循环读写到返回 `-EAGAIN` 为止，否则可能漏事件。对本章的设备，非阻塞 `read()` 在空时返回 `-EAGAIN`、非阻塞 `write()` 在满且不允许覆盖时返回 `-EAGAIN`，这与 `poll` 的掩码一致。若把 `drop_oldest` 打开，`poll` 的 `EPOLLOUT` 恒为真，`write` 也不会因满而阻塞——这是由 ioctl 切换的设备语义，用户态必须知道。{{src:man7-epoll}}

:::bridge[从“轮询 RXNE”到等待队列]
裸机里常见 `while (!(UART_SR & RXNE)) ;`，CPU 空转等状态位；或者关中断后死等。Linux 让“等数据”的进程睡眠，调度器去运行别的任务，等中断或另一个写者来唤醒它。区别不在于谁更“高级”，而在于约束：用户进程不应为了等一个字节占住 CPU，驱动也不能在中断里睡眠。等待队列与 `poll` 是把硬件事件、调度器与用户态 I/O 事件连接起来的标准方式。
:::

:::warning[阻塞路径上的两个常见错误]
一是在持锁时 `wait_event_interruptible()`：等待前必须释放锁，否则写者永远拿不到锁来唤醒你。二是被唤醒后不再检查条件，直接假设“轮到我了”：多读者/多写者场景下，条件可能已被别人改变。示例的循环与重新检查不是多余代码，而是正确性的一部分。
:::

## 用户态验证与排障

下面的测试程序用非阻塞方式打开设备，写入 5 字节、读出，切换一次 `drop_oldest`，调用 `poll`，再取统计。它同时演示了 `_IOR` 结构体指针与 `_IOW` 标量指针的用法。**同样是教学示例，未实际运行。**

```c title="test_rb.c（用户态测试）"
// SPDX-License-Identifier: GPL-2.0-only
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

#include "demo_rb.h"

int main(void)
{
	struct demo_stats st;
	struct pollfd pfd = { .events = POLLIN | POLLOUT };
	__u32 one = 1;
	char buf[32];
	ssize_t n;
	int fd;

	fd = open("/dev/demo_rb", O_RDWR | O_NONBLOCK);
	if (fd < 0) {
		perror("open");
		return 1;
	}

	if (write(fd, "hello", 5) != 5) {
		perror("write");
		close(fd);
		return 1;
	}

	n = read(fd, buf, sizeof(buf));
	if (n < 0)
		perror("read");
	else
		printf("read %zd bytes: %.*s\n", n, (int)n, buf);

	if (ioctl(fd, DEMO_IOC_SET_DROP_OLDEST, &one) < 0)
		perror("SET_DROP_OLDEST");

	pfd.fd = fd;
	if (poll(&pfd, 1, 1000) < 0)
		perror("poll");
	else
		printf("revents=0x%x\n", pfd.revents);

	if (ioctl(fd, DEMO_IOC_GET_STATS, &st) == 0) {
		printf("read=%u written=%u buffered=%u dropped=%u\n",
		       st.bytes_read, st.bytes_written, st.buffered, st.dropped);
	} else {
		perror("GET_STATS");
	}

	close(fd);
	return 0;
}
```

模块的 Kbuild 文件只有一行核心规则，加上树外构建常用的入口：

```makefile title="Makefile（demo_rb 模块与测试）"
ifneq ($(KERNELRELEASE),)

obj-m += demo_rb.o

else

KDIR ?= /lib/modules/$(shell uname -r)/build
PWD  := $(shell pwd)

all:
	$(MAKE) -C $(KDIR) M=$(PWD) modules

clean:
	$(MAKE) -C $(KDIR) M=$(PWD) clean

endif
```

在目标板或开发机上，依次完成构建、加载、确认节点、运行测试与卸载。这里不贴终端输出，因为动态 minor、设备名与 udev 规则都会因系统而异：

```bash title="构建、加载与验证 demo_rb"
# 在模块目录内：
make
# 若交叉编译，给 make 传 ARCH / CROSS_COMPILE，并让 KDIR 指向目标内核树
sudo insmod ./demo_rb.ko
dmesg | tail -n 20
cat /proc/misc | grep demo_rb
cat /sys/class/misc/demo_rb/dev
ls -l /dev/demo_rb

# 若系统没有 devtmpfs/udev 自动建节点，按 sysfs 中的 major:minor 手工创建
MAJ=$(cut -d: -f1 /sys/class/misc/demo_rb/dev)
MIN=$(cut -d: -f2 /sys/class/misc/demo_rb/dev)
sudo mknod /dev/demo_rb c "$MAJ" "$MIN"

# 编译并运行测试；按目标架构选择交叉编译器或板端 gcc
gcc -Wall -O2 -o test_rb test_rb.c
sudo ./test_rb
# 用 strace 核对系统调用层面的行为
strace -e trace=openat,read,write,ioctl,poll ./test_rb

sudo rmmod demo_rb
```

排障时优先看三处：`dmesg` 里的 `misc_register`/`open` 错误（`-EBUSY` 常是次设备号冲突，`-ENOMEM` 是分配失败）；`/proc/misc` 与 `/sys/class/misc/demo_rb/dev` 是否出现（没有节点先分清内核注册失败还是设备管理未建节点）；以及 `/dev/demo_rb` 的权限与属组（`0660` 下普通用户未必能打开）。如果 `rmmod` 报占用，先确认测试进程已退出、没有其他 fd 仍打开设备。`open` 返回 `ENOENT` 通常是节点不存在；返回 `EACCES` 是权限；`read` 返回 `EAGAIN` 是非阻塞条件下没有数据，这些都不应先归咎于“驱动没加载”。

:::lab[实验 3：字符设备]
可以把示例扩展成“写入满 64 字节后打开覆盖模式”“两个进程一边写一边读”“用 `epoll` 边缘触发排空缓冲”等场景，并用 `strace` 对照 `EAGAIN`、`poll` 返回值与 ioctl 参数。具体步骤见 [实验 3：字符设备](#/lab/lab-03-chardev)。
:::

## 设计取舍：锁、拷贝与设备语义

示例用手写环形缓冲，是为了把并发与所有权讲清楚；实际项目里，内核已经提供 `kfifo` 等环形缓冲设施，能减少回绕与边界代码。若采用现成设施，仍要自己回答：读写在锁内还是锁外？生产者与消费者是否可能在不同上下文（进程、中断、工作队列）？`kfifo` 适合单生产者单消费者，也可能需要自己的锁与等待队列来组合。选择哪套设施，取决于并发模型，而不是“代码短不短”。

锁的选择也服务于语义。示例的临界区只碰内存和索引，用自旋锁即可；用户拷贝放在锁外，因此锁的持有时间很短，`poll` 也能直接取锁读取状态而无需睡眠。如果改成互斥锁，允许在持锁时睡眠和拷贝，但用户页缺页会拉长持锁时间，阻塞其他读者；如果改成“先拷贝到临时缓冲，再提交索引”，则要考虑失败回滚与并发重叠。没有一种做法对所有设备都最优，关键是让“临界区里能做什么”与“回调可能在哪种上下文执行”一致。[第 9 章 并发与同步](#/chapter/09-concurrency)会系统比较自旋锁、互斥锁、RCU 与等待队列的适用边界。

设备实例的粒度同样值得想清楚。本例只有一个全局 `demo`，所有打开者共享同一条环形缓冲——这对控制类小设备是合理简化。若产品需要多个独立通道，应让每个实例拥有自己的 `miscdevice` 与数据（或用 `cdev` + `ida` 管理多个 minor），并在 `open` 时按 `inode->i_rdev` 或 `container_of` 找到实例；`file->private_data` 就是天然的“每个打开文件的设备指针”位置。ioctl 的替代方案也应按语义挑选：状态量用 sysfs，复杂配置用 configfs/netlink，数据流用 read/write；把所有东西都塞进 ioctl，最终会把 ABI 变成难以维护的“命令大全”。{{src:kernel-ioctl}}

最后，别忽略与[第 5 章](#/chapter/05-kernel-module)模块生命周期的连接：`fops.owner` 决定打开期间能否卸载，`misc_deregister()` 只应在没有未处理回调时调用，工作队列或定时器若持有 `struct demo_rb *`，必须在 deregister 前取消或排空。示例没有后台任务，所以退出路径很短；真实设备往往需要“先停新流量、再排空/取消异步工作、最后注销”，[第 7 章](#/chapter/07-device-model)的 `devm_*` 与[第 11 章](#/chapter/11-time-pm)的运行时电源管理会继续讨论这些资源的所有权。

:::takeaway[本章速记]
- `read`/`write` 最终经 VFS 调用 `file_operations`；v6.18 的 `vfs_read()` 优先 `.read`，否则走 `.read_iter`；`.owner = THIS_MODULE` 让打开期间持有模块引用。
- 字符设备要提供设备号注册、`file_operations` 与设备对象三件事；`miscdevice` 用固定主设备号与动态 minor 简化了单设备场景，节点由 devtmpfs/udev 创建。
- 返回值是 ABI：`read` 用 0 表示 EOF、`-EAGAIN` 表示非阻塞无数据；`write` 可以短写；用户内存只能用 `copy_*_user` 访问，二者返回未复制字节数，且可能睡眠，不能在自旋锁内调用。
- `llseek` 决定可寻址性：`noop_llseek` 只返回当前位置，省略 `.llseek` 可能让 `lseek()` 得到 `-ESPIPE`；字节流设备的读写忽略 `*ppos` 是常见做法。
- `ioctl` 命令由方向、大小、类型、序号编码；固定宽度结构体、检查 `_IOC_SIZE`、零初始化、保留旧命令，并为 32 位用户态实现 `compat_ioctl`。
- 阻塞读写的核心是等待队列与“唤醒后重新检查条件”；`poll` 只登记等待并返回掩码，必须与读写条件一致；`epoll` 水平触发与边缘触发对用户态循环有不同要求。

下一章[第 7 章 设备模型](#/chapter/07-device-model)把 `misc_register()` 换成 `platform_driver_register()`：设备节点不再由驱动的 `init` 直接创建，而是设备树节点先变成 `platform_device`，再由总线匹配到驱动、调用 `probe()`。你会看到 `probe` 如何取代“在 `main` 里初始化”，以及 `devm_*` 为什么能把清理逻辑从 `remove` 中拿走。
:::
