:::lab[本实验的产出]
把一个“纯逻辑”的环形缓冲从驱动里分出来，用 **KUnit** 写出 1 个固定用例 + 6 个参数化用例，覆盖 FIFO 顺序、回绕、满/空与溢出计数；用 `kunit_tool` 在 **UML**（User Mode Linux）里跑通，并读懂 TAP 结果。这个实验**不需要启动 QEMU**，但需要一份**干净的 Linux 6.18.7 源码树**（注意：Buildroot 已经构建过的内核目录不能直接给 `kunit_tool` 用，见下）。
:::

## 为什么先测环形缓冲，而不是直接测驱动？

驱动测试最贵的是硬件：上板、上电、接传感器、复现时序。但“环形缓冲在回绕后顺序还对不对”“满时是否返回 `-ENOSPC`、空时是否返回 `-ENODATA`”这些问题**与硬件无关**。把它们抽成纯 C 逻辑后，KUnit 可以在几百毫秒内把边界跑一遍；剩下的硬件访问层再用 QEMU 或板级测试验证。KUnit 的定位与方法见内核文档{{src:kernel-kunit}}，用例写法见 KUnit 使用指南{{src:kernel-kunit-usage}}。测试层次的选择见内核测试指南{{src:kernel-testing-overview}}。

本实验的完整代码在 [demo_kunit.c](lab-code/kunit/demo_kunit.c)，补丁在 [demo-kunit.patch](lab-code/kunit/demo-kunit.patch)，配置在 [.kunitconfig](lab-code/kunit/.kunitconfig)。核心被测逻辑就是一个 8 槽环形缓冲：

```c title="lab-code/kunit/demo_kunit.c（被测逻辑节选）"
#define DEMO_RING_CAP 8

struct demo_ring {
    u8 data[DEMO_RING_CAP];
    unsigned int head, tail, count;
};

static int demo_ring_push(struct demo_ring *ring, u8 value)
{
    if (ring->count == DEMO_RING_CAP)
        return -ENOSPC;
    ring->data[ring->tail] = value;
    ring->tail = (ring->tail + 1) % DEMO_RING_CAP;
    ring->count++;
    return 0;
}

static int demo_ring_pop(struct demo_ring *ring, u8 *value)
{
    if (ring->count == 0)
        return -ENODATA;
    *value = ring->data[ring->head];
    ring->head = (ring->head + 1) % DEMO_RING_CAP;
    ring->count--;
    return 0;
}
```

## 用例设计：固定用例 + 参数化用例

**固定用例 `demo_ring_fifo_wrap_test`** 一次覆盖“FIFO 顺序 + 回绕”：先压入 1–6、弹出 1–4，此时 `tail=6, head=4`；再压入 7–10 会跨过数组末尾回绕；最后依次弹出 5–10 并检查空状态。它验证的是多个操作组合后的状态机，而不是单点函数。

**参数化用例 `demo_ring_push_limit_test`** 接收 0、1、7、8、9、17 六种“尝试 push 的次数”：前 `min(n, 8)` 次成功，之后每次必须返回 `-ENOSPC`；已存入的前缀必须按 FIFO 顺序完整弹出，最后 `pop` 必须返回 `-ENODATA`。这样用一个函数覆盖了空、未满、刚好满、溢出、多次溢出等边界：

```c title="lab-code/kunit/demo_kunit.c（用例注册节选）"
static const struct demo_ring_param demo_ring_params[] = {
    { .pushes = 0 }, { .pushes = 1 }, { .pushes = 7 },
    { .pushes = 8 }, { .pushes = 9 }, { .pushes = 17 },
};
KUNIT_ARRAY_PARAM(demo_ring_push_cases, demo_ring_params,
                  demo_ring_param_desc);

static struct kunit_case demo_ring_test_cases[] = {
    KUNIT_CASE(demo_ring_fifo_wrap_test),
    KUNIT_CASE_PARAM(demo_ring_push_limit_test,
                     demo_ring_push_cases_gen_params),
    {}
};
```

:::insight[为什么测试里要用 `KUNIT_EXPECT_*` 而不是 `assert()`]
内核里没有用户态 `assert()` 的运行时环境；KUnit 的宏记录的是**可解释的期望值**，在失败时打印实际值/期望值与所在行，并允许测试继续检查其他期望（`KUNIT_ASSERT_*` 则中止当前用例）。这让一次运行能收集多条边界信息，而不是在第一处 `abort()`。
:::

## 第一步：准备一份干净的源码树并接入测试

KUnit 测试是内核树的一部分，不能像普通模块那样随手 `insmod` 就自动执行。补丁只做三件小事：把 `demo_kunit.c` 放到 `lib/kunit/`，在 `lib/kunit/Kconfig` 里加一个 `DEMO_KUNIT_TEST` 符号，并在 `lib/kunit/Makefile` 里按该符号编译它。

`kunit_tool` 会用 `O=<build_dir>` 做树外构建，内核的构建系统要求源码树没有已生成的构建文件；因此不要直接对 Buildroot 的 `output/build/linux-6.18.7` 打补丁跑 KUnit。Buildroot 已经把内核源码包下载在 `dl/linux/linux-6.18.7.tar.xz`，从中解出一份干净副本即可：

```bash
mkdir -p ~/embedded-linux/kunit-src
tar -xf ~/embedded-linux/buildroot-2026.11/dl/linux/linux-6.18.7.tar.xz -C ~/embedded-linux/kunit-src
cd ~/embedded-linux/kunit-src/linux-6.18.7

patch -p1 --dry-run < ~/embedded-linux/lab-code/kunit/demo-kunit.patch
patch -p1 < ~/embedded-linux/lab-code/kunit/demo-kunit.patch
```

如果你没有 Buildroot 的 `dl/` 缓存，可从 kernel.org 或可信镜像下载 `linux-6.18.7.tar.xz` 并解压到同一位置。如果 `--dry-run` 报错，先不要强行打补丁：确认你的内核源码确实是 **6.18.7**、`lib/kunit/` 路径存在。补丁只用于本实验的这份干净副本，做完后可用 `patch -R -p1 < ...demo-kunit.patch` 还原。

## 第二步：用 kunit_tool 构建并运行

```bash
./tools/testing/kunit/kunit.py run \
  --kunitconfig=$HOME/embedded-linux/lab-code/kunit/.kunitconfig \
  --build_dir=.kunit-demo
```

`kunit.py` 默认构建 **UML**（在主机上直接运行的内核，不需要 QEMU），并读取 `.kunitconfig` 中的 `CONFIG_KUNIT=y` 与 `CONFIG_DEMO_KUNIT_TEST=y`。第一次会编译 UML 内核，需要几十秒到几分钟；之后修改测试会更快。若主机缺少 `gcc`、`make`、`flex`、`bison`、`bc`、`libssl-dev`、`libelf-dev` 等，按报错安装对应包。

运行结束后，输出中应包含 `el-demo-ring` 套件的 1 个固定用例与 6 个参数化子用例，且每个都显示 `[PASSED]`。最后一行类似（不同版本可能附加 `failed: 0` 或耗时信息）：

```text
Testing complete. Ran 7 tests: passed: 7
```

参数化用例会分别显示 `attempt 0 pushes into a 8-slot ring`、`attempt 8 ...`、`attempt 17 ...` 等描述。如果失败，从第一个 `[FAILED]` / `not ok` 开始看：它通常会给出期望值、实际值与源码行号。

## 第三步：故意让它失败一次

把 `demo_ring_push_limit_test` 里的 `KUNIT_EXPECT_EQ(test, stored, expected_stored);` 临时改成 `expected_stored + 1`，重新运行：

```bash
./tools/testing/kunit/kunit.py run \
  --kunitconfig=$HOME/embedded-linux/lab-code/kunit/.kunitconfig \
  --build_dir=.kunit-demo
```

你应该看到对应用例变为 `not ok`，`kunit_tool` 汇总中 failed 增加，并能从输出中指到断言行。改回原值，再跑一次确认恢复全绿。这个小动作的意义是：**先确认测试真的能失败**；永远通过的测试没有信息量。

## 第四步：把它放回驱动架构

回到 LAB 03 的字符设备：`demo_read()/demo_write()` 同时承担了拷贝、唤醒与缓冲逻辑。更清晰的拆分是：

```text
文件操作层：copy_to/from_user、wait queue、mutex、poll
      │  调用纯逻辑 API
      ▼
环形缓冲：push/pop/init/count  ← KUnit 在这里穷举边界
      │
      ▼
（可选）硬件 FIFO：在 QEMU/真实硬件上验证
```

拆分后，改缓冲容量、改满/空策略、改错误码，不再需要上板；但**不要**误以为 KUnit 覆盖了并发与 DMA 时序。KUnit 适合纯逻辑与通过 mock/模拟隔离的接口；中断并发、硬件寄存器、掉电时序仍需要 KASAN、压力测试与板级验证。

## 验收与思考题

- [ ] 说明为什么 `demo_ring_push_limit_test` 用 6 个参数就能覆盖空、满、溢出；还需要补哪些边界（例如并发 push/pop）？
- [ ] 能读懂 `not ok` 输出并定位到具体断言；故意破坏后能修回。
- [ ] 能解释 KUnit、kselftest、板级 HIL 的职责差别（参考第 28 章）。
- [ ] 给出一个你所在项目中“可以抽成纯逻辑、立刻用 KUnit 覆盖”的候选函数。
- [ ] 记录补丁是否干净应用、kunit_tool 版本/内核版本与最终 7/7 结果。

:::takeaway[实验 06 带走什么]
你完成了从“写一个能跑的驱动”到“让一部分正确性可证明”的一步。测试不是为了截图好看，而是让你在下次改缓冲策略或错误路径时，**能快速知道有没有破坏旧约定**。
:::
