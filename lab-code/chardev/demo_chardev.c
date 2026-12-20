// SPDX-License-Identifier: GPL-2.0
#define pr_fmt(fmt) KBUILD_MODNAME ": " fmt

#include <linux/atomic.h>
#include <linux/fs.h>
#include <linux/init.h>
#include <linux/ioctl.h>
#include <linux/kernel.h>
#include <linux/minmax.h>
#include <linux/miscdevice.h>
#include <linux/module.h>
#include <linux/mutex.h>
#include <linux/poll.h>
#include <linux/uaccess.h>
#include <linux/wait.h>

#include "demo_uapi.h"

#define DEMO_BUFSZ 1024

/*
 * A small stream device:
 *   - a ring buffer protected by a mutex (buffer copies may sleep);
 *   - atomic "avail" only lets poll() peek without taking the mutex;
 *   - wait queues provide blocking and poll() wakeups;
 *   - read/write return -EAGAIN for O_NONBLOCK when empty/full.
 * The teaching point is the separation between "state protected by a
 * sleeping lock" and "wakeup condition that poll() must inspect".
 */
static unsigned char ring[DEMO_BUFSZ];
static size_t head;
static size_t tail;
static atomic_t avail = ATOMIC_INIT(0);
static DEFINE_MUTEX(lock);
static DECLARE_WAIT_QUEUE_HEAD(read_wq);
static DECLARE_WAIT_QUEUE_HEAD(write_wq);

static ssize_t demo_read(struct file *filp, char __user *ubuf, size_t len,
			 loff_t *ppos)
{
	size_t first, n;
	int used;

	if (len == 0)
		return 0;

	for (;;) {
		if (mutex_lock_interruptible(&lock))
			return -ERESTARTSYS;
		used = atomic_read(&avail);
		if (used > 0)
			break;
		mutex_unlock(&lock);
		if (filp->f_flags & O_NONBLOCK)
			return -EAGAIN;
		if (wait_event_interruptible(read_wq, atomic_read(&avail) > 0))
			return -ERESTARTSYS;
	}

	n = min(len, (size_t)used);
	first = min(n, DEMO_BUFSZ - tail);
	if (copy_to_user(ubuf, ring + tail, first)) {
		mutex_unlock(&lock);
		return -EFAULT;
	}
	if (n > first && copy_to_user(ubuf + first, ring, n - first)) {
		mutex_unlock(&lock);
		return -EFAULT;
	}

	tail = (tail + n) % DEMO_BUFSZ;
	atomic_sub(n, &avail);
	*ppos += n;
	pr_debug("read %zu bytes, avail=%d\n", n, atomic_read(&avail));
	wake_up_interruptible(&write_wq);
	mutex_unlock(&lock);

	return n;
}

static ssize_t demo_write(struct file *filp, const char __user *ubuf,
			  size_t len, loff_t *ppos)
{
	size_t first, n;
	int used;

	if (len == 0)
		return 0;

	for (;;) {
		if (mutex_lock_interruptible(&lock))
			return -ERESTARTSYS;
		used = atomic_read(&avail);
		if (used < DEMO_BUFSZ)
			break;
		mutex_unlock(&lock);
		if (filp->f_flags & O_NONBLOCK)
			return -EAGAIN;
		if (wait_event_interruptible(write_wq,
					     atomic_read(&avail) < DEMO_BUFSZ))
			return -ERESTARTSYS;
	}

	n = min(len, (size_t)(DEMO_BUFSZ - used));
	first = min(n, DEMO_BUFSZ - head);
	if (copy_from_user(ring + head, ubuf, first)) {
		mutex_unlock(&lock);
		return -EFAULT;
	}
	if (n > first && copy_from_user(ring, ubuf + first, n - first)) {
		mutex_unlock(&lock);
		return -EFAULT;
	}

	head = (head + n) % DEMO_BUFSZ;
	atomic_add(n, &avail);
	*ppos += n;
	pr_debug("write %zu bytes, avail=%d\n", n, atomic_read(&avail));
	wake_up_interruptible(&read_wq);
	mutex_unlock(&lock);

	return n;
}

static __poll_t demo_poll(struct file *filp, poll_table *wait)
{
	__poll_t mask = 0;
	int used = atomic_read(&avail);

	poll_wait(filp, &read_wq, wait);
	poll_wait(filp, &write_wq, wait);

	if (used > 0)
		mask |= EPOLLIN | EPOLLRDNORM;
	if (used < DEMO_BUFSZ)
		mask |= EPOLLOUT | EPOLLWRNORM;

	return mask;
}

static long demo_ioctl(struct file *filp, unsigned int cmd,
		       unsigned long arg)
{
	unsigned int size = DEMO_BUFSZ;

	switch (cmd) {
	case DEMO_IOC_GET_SIZE:
		if (copy_to_user((unsigned int __user *)arg, &size,
				 sizeof(size)))
			return -EFAULT;
		return 0;
	case DEMO_IOC_RESET:
		mutex_lock(&lock);
		head = tail = 0;
		atomic_set(&avail, 0);
		wake_up_interruptible_all(&read_wq);
		wake_up_interruptible_all(&write_wq);
		mutex_unlock(&lock);
		pr_debug("reset\n");
		return 0;
	default:
		return -ENOTTY;
	}
}

static const struct file_operations demo_fops = {
	.owner          = THIS_MODULE,
	.read           = demo_read,
	.write          = demo_write,
	.poll           = demo_poll,
	.unlocked_ioctl = demo_ioctl,
};

static struct miscdevice demo_dev = {
	.minor = MISC_DYNAMIC_MINOR,
	.name  = DEMO_DEV_NAME,
	.fops  = &demo_fops,
	.mode  = 0666,
};

static int __init demo_init(void)
{
	int ret = misc_register(&demo_dev);

	if (ret) {
		pr_err("misc_register failed: %d\n", ret);
		return ret;
	}
	pr_info("registered /dev/%s (buffer %d bytes)\n", DEMO_DEV_NAME,
		DEMO_BUFSZ);
	return 0;
}

static void __exit demo_exit(void)
{
	misc_deregister(&demo_dev);
	pr_info("unregistered /dev/%s\n", DEMO_DEV_NAME);
}

module_init(demo_init);
module_exit(demo_exit);

MODULE_LICENSE("GPL");
MODULE_AUTHOR("Embedded Linux Field Manual");
MODULE_DESCRIPTION("Teaching misc char device: ring buffer, blocking/nonblocking read/write, poll, ioctl");
MODULE_VERSION("1.0");
