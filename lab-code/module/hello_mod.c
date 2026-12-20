// SPDX-License-Identifier: GPL-2.0
#define pr_fmt(fmt) KBUILD_MODNAME ": " fmt

#include <linux/init.h>
#include <linux/kernel.h>
#include <linux/module.h>
#include <linux/moduleparam.h>

static char *who = "linux";
module_param(who, charp, 0444);
MODULE_PARM_DESC(who, "Name to greet (default: linux)");

static int count = 1;
module_param(count, int, 0444);
MODULE_PARM_DESC(count, "How many lines to print (default: 1)");

static int fail_init;
module_param(fail_init, int, 0444);
MODULE_PARM_DESC(fail_init, "If non-zero, return -EIO from init to exercise the error path");

static int __init hello_init(void)
{
    int i;

    if (fail_init) {
        pr_err("fail_init=%d: refusing to load (simulated error path)\n", fail_init);
        return -EIO;
    }

    pr_info("hello, %s! (count=%d)\n", who, count);
    for (i = 0; i < count; i++)
        pr_info("  line %d/%d\n", i + 1, count);

    return 0;
}

static void __exit hello_exit(void)
{
    pr_info("goodbye, %s\n", who);
}

module_init(hello_init);
module_exit(hello_exit);

MODULE_LICENSE("GPL");
MODULE_AUTHOR("Embedded Linux Field Manual");
MODULE_DESCRIPTION("Smallest useful out-of-tree module: parameters, logs and error path");
MODULE_VERSION("1.0");
