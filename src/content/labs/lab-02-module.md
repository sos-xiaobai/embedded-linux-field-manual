:::lab[先记住一条规则]
模块是“插进正在运行的内核里的代码”，不是独立程序。它的入口不是 `main()`，而是内核在 `insmod` 时调用的 `module_init()`；它必须为内核而编译，并严格匹配目标内核的版本、配置与符号表。
:::

本实验在 LAB 01 的 QEMU 环境里加载一个最小模块：`hello_mod` 支持三个参数（`who`、`count`、`fail_init`），加载时打印日志，卸载时告别，并可通过 `fail_init=1` 观察“init 失败后模块不残留”的错误路径。

完整源码在 [hello_mod.c](lab-code/module/hello_mod.c) 与 [Makefile](lab-code/module/Makefile)，下面摘录关键部分。先读代码，再动手：

```c title="lab-code/module/hello_mod.c（节选）"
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

static int fail_init;
module_param(fail_init, int, 0444);

static int __init hello_init(void)
{
    int i;

    if (fail_init) {
        pr_err("fail_init=%d: refusing to load (simulated error path)\n",
               fail_init);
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
```

## 先理解三个“为什么”

**为什么没有 `main()`？** 内核自己有入口。模块加载器把 `.ko` 映射进内核、解析元数据与符号，然后调用由 `module_init()` 注册的初始化函数。若它返回非 0，内核会拒绝保留该模块并走失败清理；返回 0 之后模块才“活着”，直到 `rmmod` 调用 `module_exit()`。

**为什么需要 `MODULE_LICENSE("GPL")`？** 许可证声明不是装饰：它影响内核对模块可使用的导出符号（例如 GPL-only 符号）与 `tainted` 标记。具体规则见内核 `Licensing rules`{{src:kernel-license-rules}}。教学模块用 GPL；非 GPL 模块仍可能存在，但会受符号与合规约束。

**为什么三个参数不在代码里改？** `module_param()` 把变量暴露为 `/sys/module/hello_mod/parameters/<name>`，并在加载时接受 `name=value`。这让你不改代码就能测试 `count` 与错误路径。参数类型、权限与 `MODULE_PARM_DESC` 的细节见内核模块文档{{src:kernel-modules}}。

:::bridge[和裸机对比]
裸机里，你烧录后在 `main()` 里初始化，失败就 `while(1)` 或复位。模块里，**加载顺序由内核决定**，`init` 失败必须返回错误码；被 `rmmod` 时还可能正有别的代码引用你。于是“资源成对申请/释放、失败可回滚、卸载后不留下东西”变成硬要求。
:::

## 第一步：用目标内核的源码树编译

模块必须用**目标内核的构建树**编译。Buildroot 已经为 QEMU 目标构建了 Linux 6.18.7，目录通常是：

```text
output/build/linux-6.18.7/
```

先确认它存在，并找到交叉工具链前缀（默认 `aarch64-buildroot-linux-gnu-`）：

```bash
export BR=~/embedded-linux/buildroot-2026.11
ls "$BR/output/build" | grep '^linux-'
ls "$BR/output/host/bin" | grep gcc$
```

然后编译（在主机上；路径按你的实际位置调整）：

```bash
export KDIR="$BR/output/build/linux-6.18.7"
export CROSS="$BR/output/host/bin/aarch64-buildroot-linux-gnu-"
cd ~/embedded-linux/lab-code/module
make KDIR="$KDIR" CROSS_COMPILE="$CROSS" ARCH=arm64
ls -lh hello_mod.ko
```

`make` 会调用内核的 Kbuild，对当前目录里的 `hello_mod.c` 编译并链接成 `.ko`{{src:kernel-kbuild}}。看到 `hello_mod.ko` 即成功。若提示找不到规则或头文件，先核对 `KDIR` 是否真为目标内核的构建目录；若提示 `Module.symvers` 相关错误，确认 Buildroot 的内核构建已经完整完成。

:::danger[最常见的错误：对着宿主机内核编译]
`KDIR=/lib/modules/$(uname -r)/build` 是**宿主机**的内核头文件，编译出来的模块即使能编译，也会因 vermagic、未解析符号或 ABI 不匹配而无法在 QEMU 的 6.18.7 里加载。这个实验只有一个正确的 KDIR：目标内核的构建树。
:::

## 第二步：传入模块并加载

沿用 LAB 01 的 HTTP 共享方式。主机侧把 `.ko` 放进共享目录，确保 HTTP 服务仍在运行：

```bash
cp hello_mod.ko ~/embedded-linux/share/
# 若之前没起服务：cd ~/embedded-linux/share && python3 -m http.server 8000
```

目标机（QEMU 串口 shell）中：

```bash
wget -O /tmp/hello_mod.ko http://10.0.2.2:8000/hello_mod.ko
insmod /tmp/hello_mod.ko who=embedded count=2
dmesg | tail -n 8
lsmod | grep hello_mod
cat /sys/module/hello_mod/parameters/who
```

预期看到（前缀是 `pr_fmt` 加的，时间戳由内核打印）：

```text
hello_mod: hello, embedded! (count=2)
hello_mod:   line 1/2
hello_mod:   line 2/2
```

`lsmod` 应列出 `hello_mod`；sysfs 参数文件里是加载时传入的 `embedded`。注意 `module_param` 的权限是 `0444`：**只能读，不能在加载后写**。这样设计是为了让参数在加载后保持不变；若你真需要运行时配置，再显式考虑读写锁与输入校验。

## 第三步：卸载，再验证错误路径

```bash
rmmod hello_mod
dmesg | tail -n 4
lsmod | grep hello_mod || echo "module is gone"
```

应看到 `hello_mod: goodbye, embedded`，且 `lsmod` 不再有它。然后加载一个必然失败的实例：

```bash
insmod /tmp/hello_mod.ko fail_init=1
echo "insmod exit=$?"
dmesg | tail -n 4
lsmod | grep hello_mod || echo "not loaded (expected)"
```

预期：`insmod` 返回非 0；日志里出现 `refusing to load (simulated error path)`；`lsmod` 中**没有** `hello_mod`。在 Linux 中，`init` 返回错误后模块不会被保留，`exit` 也不会被调用来“撤销”——所以真实驱动的初始化和错误路径必须自己保证回滚；用 `devm_*` 托管资源可减少遗漏，但不会自动处理并发与顺序依赖{{src:kernel-devres}}。

:::warning[不要在 fail_init 分支申请资源后再返回]
这个示例故意把失败放在申请任何资源之前。编写真实驱动时，如果 `init` 后半段失败，你需要用 `goto` 回滚已申请的资源，或全部使用 `devm_*` 并将初始化绑定到设备生命周期（见第 07 章）。错误路径的“半初始化”比加载失败更危险。
:::

## 第四步：改一个参数，观察生命周期

不重新编译，直接尝试不同的加载参数：

```bash
insmod /tmp/hello_mod.ko count=0 who=world
dmesg | tail -n 4
rmmod hello_mod
```

`count=0` 时循环不执行，只有一条问候日志；这验证参数在 `init` 执行前已经由模块加载器填好。再试试 `who=` 传一个长名字、`count` 传负数或非数字——观察内核如何处理参数解析错误。模块参数的类型检查发生在加载阶段，这是用户输入进入内核的一个小入口，也应带着“边界”意识看它。

## 验收清单

- [ ] 能用目标内核构建树编译出 `hello_mod.ko`，并说清为什么不能对宿主机内核编译。
- [ ] `insmod hello_mod.ko who=embedded count=2` 后 `dmesg` 出现预期日志，`/sys/module/hello_mod/parameters/who` 可读。
- [ ] `rmmod hello_mod` 后日志出现 goodbye，`lsmod` 不再列出。
- [ ] `insmod ... fail_init=1` 返回非 0，且模块没有留在 `lsmod` 中。
- [ ] 能指出 `module_init`、`module_exit`、`MODULE_LICENSE` 各自解决了什么问题。

把实际命令、内核版本、`dmesg` 关键行与失败时的完整错误信息记进实验记录。下一步（LAB 03）把模块做成一个真正的用户态设备。

:::takeaway[实验 02 带走什么]
你已经跨过了“写内核代码”的第一道门：**用对 KDIR、写对入口与退出、从返回值与日志理解生命周期**。认真看一次失败加载的完整错误，比背十条 API 更有用。
:::
