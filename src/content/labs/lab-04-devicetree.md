:::lab[这个实验要证明什么]
不碰驱动里的“板级信息”：给 QEMU 的**真实设备树**增加一个节点，启动时把修改后的 DTB 交给内核，再加载一个只认 `compatible = "el,demo-platform"` 的 `platform_driver`。你要用 `/proc/device-tree`、`dmesg`、sysfs 三类证据证明：**DT 节点 → platform device → 匹配 → probe → 读取属性** 这条链真的发生了；卸载驱动后，设备节点还在，但已解除绑定。
:::

## 为什么用“定制 DTB”，而不是在驱动里硬编码

QEMU 的 `virt` 机器会生成一份完整的 DTB（CPU、内存、GIC、PL011、PCI、virtio 等）。我们把它导出、反编译，只在根节点下增加一个不触碰任何硬件的小节点，再让 QEMU 用 `-dtb` 加载它。这和真实产品里“板级 DTS 描述扩展板/传感器”是同一个机制；只是真实产品通常由 bootloader 选择 DTB 或应用 overlay，而 QEMU 用 `-dtb` 直接交给内核{{src:kernel-devicetree}}。

overlay 是另一种部署方式（基础 DTB 不动，运行时或 bootloader 叠加节点），节点内容可以与本文相同；本实验不依赖某个特定内核的 overlay 接口，而是验证最核心的 DT ABI 与匹配机制{{src:w1-dt-overlay-notes}}。真实产品的 `compatible` 与属性名属于 binding 契约，必须写 binding 文档并经过 review，不能像教学示例这样随意取名{{src:kernel-dt-bindings}}。

:::warning[本实验不需要改内核配置]
LAB 01 的默认内核已经支持设备树与 platform bus，**不要为了 LAB 04 重编内核**。LAB 05 才需要 `DEBUG_FS`、`FTRACE`、`DYNAMIC_DEBUG` 等追踪选项；到时再一起打开，避免多做一轮内核编译。
:::

## 第一步：编译驱动

源码在 [el_demo_platform.c](lab-code/platform/el_demo_platform.c) 与 [Makefile](lab-code/platform/Makefile)。驱动做四件事：

1. 用 `of_match_table` 声明只匹配 `compatible = "el,demo-platform"`；
2. 在 `probe()` 里用 `device_property_read_string()` 与 `device_property_read_u32()` 读 `label`、`magic`；
3. 用 `devm_kzalloc()` / `devm_kstrdup()` / `devm_device_add_group()` 托管内存与 sysfs 属性；
4. 用 `dev_err_probe()` 统一报告缺失属性等错误，`remove` 返回 `void`（Linux 6.18 的 `platform_driver` 约定）。

```c title="lab-code/platform/el_demo_platform.c（节选）"
static const struct of_device_id demo_of_match[] = {
    { .compatible = "el,demo-platform" },
    { }
};
MODULE_DEVICE_TABLE(of, demo_of_match);

static int demo_probe(struct platform_device *pdev)
{
    struct device *dev = &pdev->dev;
    struct demo_priv *priv;
    const char *label;
    u32 magic;
    int ret;

    priv = devm_kzalloc(dev, sizeof(*priv), GFP_KERNEL);
    if (!priv)
        return -ENOMEM;

    ret = device_property_read_string(dev, "label", &label);
    if (ret)
        return dev_err_probe(dev, ret, "missing 'label' property\n");
    priv->label = devm_kstrdup(dev, label, GFP_KERNEL);
    if (!priv->label)
        return -ENOMEM;

    ret = device_property_read_u32(dev, "magic", &magic);
    if (ret)
        return dev_err_probe(dev, ret, "missing 'magic' property\n");
    priv->magic = magic;
    platform_set_drvdata(pdev, priv);

    ret = devm_device_add_group(dev, &demo_attr_group);
    if (ret)
        return dev_err_probe(dev, ret, "cannot add sysfs attributes\n");

    dev_info(dev, "probe: label=%s magic=0x%08x\n", priv->label,
             priv->magic);
    return 0;
}
```

编译（主机侧；沿用 LAB 01 的 Buildroot 目录）：

```bash
export BR=~/embedded-linux/buildroot-2026.11
export KDIR="$BR/output/build/linux-6.18.7"
export CROSS="$BR/output/host/bin/aarch64-buildroot-linux-gnu-"
cd ~/embedded-linux/lab-code/platform
make KDIR="$KDIR" CROSS_COMPILE="$CROSS" ARCH=arm64
ls -lh el_demo_platform.ko
cp el_demo_platform.ko ~/embedded-linux/share/
```

## 第二步：在 QEMU 的 DTB 里加一个节点

需要 `dtc`（`sudo apt install device-tree-compiler`）。为了不修改 Buildroot 产物，我们在 `~/embedded-linux` 下单独生成一个用于本实验的 DTB。

```bash
cd ~/embedded-linux
qemu-system-aarch64 -M virt,dumpdtb="$PWD/virt.dtb" \
  -cpu cortex-a53 -m 512M -display none -monitor none -serial none

dtc -I dtb -O dts -o virt.dts virt.dtb
python3 "$PWD/lab-code/platform/inject-demo-node.py" virt.dts
dtc -I dts -O dtb -o virt-demo.dtb virt.dts
ls -lh virt.dtb virt.dts virt-demo.dtb
```

`dumpdtb` 不会启动系统，只把 QEMU 生成的 DTB 写到文件。`inject-demo-node.py` 会保留所有原有节点，只在根节点末尾插入：

```dts title="inject-demo-node.py 插入的节点"
el-demo {
    compatible = "el,demo-platform";
    status = "okay";
    label = "hello-from-dt";
    magic = <0x12345678>;
};
```

:::tip[dtc 的警告与 QEMU 参数]
反编译再编译 QEMU 的 DTB 时，`dtc` 可能打印一些关于单元地址/别名的警告；只要命令退出码为 0 且输出文件存在，本实验即可继续。**保持 dump 与启动时的 `-cpu`、`-m`、`-smp` 与设备参数一致**：这份 DTB 是给这台虚拟机的；若你之后加了 `-device` 或改了内存大小，请重新 dump，而不是复用旧文件。
:::

## 第三步：用新 DTB 启动并观察

启动时只需在 LAB 01 的 QEMU 命令中加 `-dtb "$PWD/virt-demo.dtb"`；为了让内存大小与 dump 时一致，这里保持 `-m 512M`、`-cpu cortex-a53`、`-smp 1`：

```bash
cd ~/embedded-linux
qemu-system-aarch64 -M virt -cpu cortex-a53 -nographic -smp 1 -m 512M \
  -dtb "$PWD/virt-demo.dtb" \
  -kernel buildroot-2026.11/output/images/Image \
  -append "rootwait root=/dev/vda console=ttyAMA0" \
  -netdev user,id=eth0 -device virtio-net-device,netdev=eth0 \
  -drive file=buildroot-2026.11/output/images/rootfs.ext4,if=none,format=raw,id=hd0 \
  -device virtio-blk-device,drive=hd0
```

若机器/网络参数与 LAB 01 不同，按你的实际路径与参数替换，但保留 `-dtb`、`-cpu`、`-m` 与 `-smp` 三者与 dump 时一致。登录后先确认节点已经存在于内核看到的 DT 中：

```bash
ls /proc/device-tree/el-demo
cat /proc/device-tree/el-demo/label; echo
hexdump -C /proc/device-tree/el-demo/magic
```

预期：目录里有 `compatible`、`label`、`magic`、`name`、`status`；`label` 打印 `hello-from-dt`；`magic` 的 4 个字节是 `12 34 56 78`（大端）。**此时还没有加载驱动**，所以 `/sys/bus/platform/devices/` 里应已有 `el-demo`（未绑定），这正说明“设备先存在，驱动后匹配”。

## 第四步：加载驱动，验证匹配与属性读取

```bash
wget -O /tmp/el_demo_platform.ko http://10.0.2.2:8000/el_demo_platform.ko
insmod /tmp/el_demo_platform.ko
dmesg | tail -n 5

ls /sys/bus/platform/devices/ | grep el-demo
readlink /sys/bus/platform/devices/el-demo/driver
cat /sys/bus/platform/devices/el-demo/label
cat /sys/bus/platform/devices/el-demo/magic
```

预期 `dmesg` 出现：

```text
el-demo-platform el-demo: probe: label=hello-from-dt magic=0x12345678
```

`readlink .../driver` 指向 `el-demo-platform` 驱动；sysfs 的 `label` 与 `magic` 应分别打印 `hello-from-dt`、`0x12345678`。这三类证据分别说明：

| 证据 | 说明 |
| --- | --- |
| `/proc/device-tree/el-demo` | DTB 节点被内核正确解析 |
| `/sys/bus/platform/devices/el-demo` | 节点被填充成 platform device，进入设备模型 |
| `probe` 日志与 sysfs 属性 | `compatible` 匹配成功，`device_property_*` 读到了 DT 属性 |

## 第五步：卸载驱动——设备并不消失

```bash
rmmod el_demo_platform
dmesg | tail -n 4
readlink /sys/bus/platform/devices/el-demo/driver 2>&1 || echo "unbound"
cat /sys/bus/platform/devices/el-demo/magic 2>&1 || echo "sysfs attributes gone"
ls /sys/bus/platform/devices/ | grep el-demo
insmod /tmp/el_demo_platform.ko
dmesg | tail -n 2
```

预期：`remove` 被调用（`remove: devres will drop sysfs attributes`）；`driver` 链接消失，`magic` 读取失败（属性组由 `devm` 在解绑时移除）；但 `/sys/bus/platform/devices/el-demo` 仍在，因为 DT 节点仍然存在。再次 `insmod` 会重新触发 `probe`。这就是**设备生命周期（DT/设备模型）与驱动生命周期（模块）分离**。

:::bridge[和裸机的“板级初始化”对比]
裸机里，板级信息通常和驱动代码绑在一起；这里 `el_demo_platform.ko` 里没有任何引脚、地址或 `label` 常量，它只“认识”一类设备与属性契约。换一块板/换一份 DTB，只要 `compatible` 与属性符合，驱动可以不改一行代码。代价是：DT 与 binding 变成了需要维护的 ABI。
:::

## 验收与思考题

- [ ] 不加载驱动时，`/sys/bus/platform/devices/el-demo` 是否出现？为什么？
- [ ] `compatible` 写错一位、或把 `magic` 拼成 `magik` 时，分别会观察到什么？probe 的错误路径如何体现？
- [ ] `rmmod` 之后设备目录为何还在？如果想“拔掉这个设备”，本实验里应该改哪个环节？
- [ ] `devm_device_add_group()` 在你的驱动里托管了什么？哪些硬件资源它无法替你回滚？
- [ ] 把 `inject-demo-node.py` 生成的节点改成 `status = "disabled";` 再试一次，发生了什么？

把 `/proc/device-tree`、`dmesg`、sysfs 三处输出和你的匹配链图记进实验记录。完成本实验后，再按 LAB 05 的要求打开追踪配置。

:::takeaway[实验 04 带走什么]
你亲手验证了“**描述与驱动分离**”：DT 节点是硬件的声明，driver 是对一类设备的行为，platform bus 把两者按 `compatible` 配对，devres 负责绑定期的清理。下一步，让内核自己告诉你 probe 与读写路径经过了哪些函数。
:::
