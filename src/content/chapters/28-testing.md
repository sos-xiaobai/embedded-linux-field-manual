“驱动能上板点亮，就算跑通了。”这是嵌入式开发里最常见的测试状态，也是最危险的自信。硬件点亮只证明了某一次、某块板、某个温度下，正常路径走通了；它没有证明错误路径会正确回退，没有证明并发下不会释放后使用，没有证明掉电时不会把唯一一份配置写坏，也没有证明下个月换一批物料后时序仍然成立。

驱动最难测的从来不是正常路径。测试策略要跟着**失效模式**走：纯逻辑的边界与溢出、错误路径与资源释放、接口契约与用户态 ABI、系统级兼容性、硬件时序与掉电恢复——它们分别适合不同的工具和不同的运行环境。

## 测试金字塔：先问“它能证明什么”

“分层测试”不是把同一件事在三个地方各测一遍，而是把不同失效模式放到成本最低、可观测性最好的环境里。KUnit 在核内跑得快、能看内部状态；kselftest 从用户态验证系统调用与接口；LTP 覆盖大量系统级回归；HIL（Hardware-in-the-Loop）在真实板卡上验证电源、总线与时间。

:::diagram[一个驱动项目的测试分层（从快到慢，从纯逻辑到真实硬件）]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>KUnit</strong><span>纯逻辑/状态机/边界，秒级</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>kselftest</strong><span>ioctl/sysfs/驱动接口契约</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>LTP / 系统回归</strong><span>系统调用、文件系统、兼容性</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>HIL</strong><span>真实板卡、电源、总线、时序</span></div>
</div>
:::

| 层 | 典型内容 | 能证明 | 不能证明 | 运行环境 |
| --- | --- | --- | --- | --- |
| KUnit | 换算、解析、状态机、错误返回 | 逻辑在给定输入下的行为；错误路径可重复 | 真实寄存器、DMA、时序、电源 | UML、QEMU、目标板 |
| kselftest | 新增 ioctl/sysfs、驱动 UAPI | 用户态看到的接口契约与边界 | 芯片内部状态与电气时序 | 目标板/QEMU |
| LTP | syscall、IPC、文件系统、内存 | 系统级回归与兼容性 | 你的驱动特定功能 | 目标板 |
| HIL | 上下电、总线波形、suspend/resume、OTA | 真实硬件与时间条件下的行为 | 无法覆盖所有现场组合 | 带电源控制与串口采集的实验室 |

KUnit 与 kselftest 的定位差异，内核测试指南讲得很清楚：KUnit 是白盒、核内测试，适合小而自洽的代码与单条错误路径；kselftest 主要是用户态测试，用它验证内核暴露给用户态的接口与行为{{src:kernel-testing-overview}}。两者都不是“更高级”的替代品，而是互补的观测面。

## KUnit：把纯逻辑从寄存器里拽出来

KUnit 把测试代码编进内核，在 `late_init` 或测试模块加载时运行，结果以 TAP 输出；它默认跑在 UML 上，也可以对 QEMU 或真实板卡运行{{src:kernel-kunit}}。它最擅长的是**不依赖真实硬件的小函数**：寄存器值到物理量的换算、状态机的合法/非法迁移、环形缓冲区的边界、错误码的分支。把这些逻辑从 `i2c_transfer()` 等硬件访问里拆出来，测试才能稳定、快速、可重复。

下面的例子针对一个教学用的传感器换算函数 `demo_sensor_scale()`：它把 16 位原始值钳位到 12 位量程，再换算为毫度（milli-degree）整数。`demo_sensor.c` 负责调用 regmap 读寄存器，`demo_sensor_scale()` 是纯函数，因此可以被 KUnit 直接覆盖；测试文件与驱动一起构建（示例，需要按你的 Kconfig 和 Makefile 接入）：

```c title="drivers/iio/demo-sensor/demo_sensor_test.c（教学示例）"
// SPDX-License-Identifier: GPL-2.0
#include <kunit/test.h>
#include "demo_sensor.h"

/* raw: 12-bit ADC 原始值；expected_milli: 钳位后按 raw * 1250 / 4095 换算的毫度 */
struct scale_case {
	u16 raw;
	u16 expected_milli;
};

static const struct scale_case scale_cases[] = {
	{ .raw = 0,     .expected_milli = 0 },
	{ .raw = 2048,  .expected_milli = 625 },
	{ .raw = 4095,  .expected_milli = 1250 },
};

/* v6.18 的参数生成器：为数组里每个元素生成一个参数运行 */
KUNIT_ARRAY_PARAM(scale, scale_cases, NULL);

static void demo_scale_test(struct kunit *test)
{
	const struct scale_case *c = test->param_value;

	KUNIT_EXPECT_EQ_MSG(test, c->expected_milli, demo_sensor_scale(c->raw),
			    "raw=%u", (unsigned int)c->raw);
}

static void demo_scale_clamps_test(struct kunit *test)
{
	/* 超过 12 位量程的输入必须被钳位，而不是回绕或溢出 */
	KUNIT_EXPECT_EQ(test, 1250, demo_sensor_scale(0xffff));
}

static struct kunit_case demo_scale_cases[] = {
	KUNIT_CASE_PARAM(demo_scale_test, scale_gen_params),
	KUNIT_CASE(demo_scale_clamps_test),
	{}
};

static struct kunit_suite demo_scale_suite = {
	.name = "demo-sensor-scale",
	.test_cases = demo_scale_cases,
};
kunit_test_suite(demo_scale_suite);
```

这段代码里有几个值得注意的点：

- `KUNIT_EXPECT_EQ(test, expected, actual)` 的前两个参数顺序是“期望值、实际值”；`EXPECT` 失败后继续执行，`ASSERT`（如 `KUNIT_ASSERT_NOT_ERR_OR_NULL`）会终止当前用例。用例里用 `_MSG` 变体打印输入，是为了在参数化或循环中快速定位失败样本{{src:kernel-kunit-usage}}。
- `KUNIT_ARRAY_PARAM()` + `KUNIT_CASE_PARAM()` 是 v6.18 的参数化写法：生成器把数组元素逐个交给测试上下文，测试函数用 `test->param_value` 取当前参数；`KUNIT_ARRAY_PARAM` 的第三个参数是可选描述函数，不需要时传 `NULL`。这是按 6.18 的 `include/kunit/test.h` 核对的用法，不要照抄旧教程里更早的生成器签名{{src:w7-kunit-test-header}}{{src:kernel-kunit-usage}}。
- 测试函数只依赖纯函数，不访问 I2C/SPI 寄存器；如果 `demo_sensor_scale()` 需要芯片型号，把型号作为参数传入，而不是在函数里读全局状态。测试之间不要共享可变状态；需要分配内存时用 `kunit_kzalloc()` 等 KUnit 托管资源{{src:kernel-kunit-usage}}。

`kunit_tool` 把配置、构建、运行和 TAP 解析串起来。先给测试目录放一个 `.kunitconfig`：

```text title="drivers/iio/demo-sensor/.kunitconfig"
CONFIG_KUNIT=y
CONFIG_DEMO_SENSOR=y
CONFIG_DEMO_SENSOR_KUNIT_TEST=y
```

然后运行：

```bash title="kunit_tool：运行纯逻辑测试，并导出机器可读结果"
# 默认用 UML；构建目录与测试过滤都可控
./tools/testing/kunit/kunit.py run \
    --kunitconfig=drivers/iio/demo-sensor/.kunitconfig \
    --build_dir=.kunit-demo --jobs=$(nproc) \
    --json=.kunit-demo/report.json 'demo-sensor-scale*'

# 需要在 arm64 上验证依赖架构行为的测试时，改用 QEMU + 交叉工具链
./tools/testing/kunit/kunit.py run --arch=arm64 \
    --cross_compile=aarch64-linux-gnu- \
    --kunitconfig=drivers/iio/demo-sensor/.kunitconfig
```

`kunit.py` 支持 `--filter`、`--run_isolated`、`--raw_output`、`--json`/`--junit` 等选项；`--run_isolated` 会为每个用例单独启动内核，适合排查非 hermetic 的测试；`--raw_output` 能看到完整内核日志{{src:w7-kunit-tool}}。KUnit 不适合验证真实中断时序、电源状态和总线信号——那是 HIL 的工作；把“需要硬件的测试”硬塞进 KUnit，只会得到不稳定且失真的结果。

## kselftest 与 LTP：接口契约与系统回归

**kselftest** 位于 `tools/testing/selftests/`，主要从用户态运行，按子系统组织；它要求先构建并启动目标内核，有些测试需要 root{{src:kernel-kselftest}}。常用的入口是：

```bash title="kselftest：构建、运行单个子系统、留下输出目录"
make headers
make -C tools/testing/selftests TARGETS=ptrace run_tests

# 一次构建并运行指定目标，输出放到独立目录
make O=/tmp/kselftest TARGETS="size timers" kselftest
make summary=1 kselftest
```

安装后也可用 `run_kselftest.sh -c <collection>` 或 `-t <test>` 选择测试；默认单个测试超时为 45 秒，可用 `--override-timeout` 调整{{src:kernel-kselftest}}。对驱动作者最有用的是：当你要新增/修改用户态 ABI（ioctl 命令、sysfs 属性、事件格式）时，在 `tools/testing/selftests/` 下写一个用户态测试或测试模块，验证合法值、非法值、权限错误、并发调用与部分读取。它证明的是“用户态看到的行为符合契约”，而不是内部实现细节。编写测试时应尽量不依赖 root、运行时间短、输出 TAP 格式，并保证在功能未配置时优雅 skip，避免破坏 CI{{src:kernel-kselftest}}。

**LTP（Linux Test Project）** 是系统调用与内核回归的大型测试套件，覆盖面包括 syscall、IPC、文件系统、内存、调度等。它适合放在目标板的系统级回归中，按需选择与产品相关的测试组；常见入口是 `runltp` 配合场景文件（具体用法随版本演进，以所用版本文档为准）{{src:ltp}}。LTP 不能替代你的驱动接口测试，也不验证产品业务功能；它的价值在于发现“内核版本升级、配置变化或补丁回归”带来的系统级破坏。

## 错误路径：故障注入、KCOV 与 KASAN

正常路径靠人工用例就能覆盖，错误路径需要**系统性地制造失败**。内核故障注入框架可以在分配、块 I/O、MMC 请求、函数返回等位置注入失败，并可通过 debugfs 配置概率、间隔、次数、任务过滤和调用栈范围{{src:kernel-fault-injection}}。常用入口包括：

| 接口 | 注入点 | 典型用途 |
| --- | --- | --- |
| `failslab` / `fail_page_alloc` | slab/页分配 | 验证 `-ENOMEM` 分支的释放顺序 |
| `fail_make_request` | 块层提交 | 存储路径 I/O 错误、文件系统与升级失败 |
| `fail_mmc_request` | MMC 请求 | eMMC/SD 驱动错误恢复 |
| `fail_function` | 标记了 `ALLOW_ERROR_INJECTION()` 的函数 | 精准让某个函数返回错误 |
| `fail-nth` | 当前任务第 N 个可失败点 | 遍历“第 1、2、3…次失败”的系统化测试 |

```bash title="failslab：只对标记了 make-it-fail 的任务注入分配失败（示意）"
# 前提：CONFIG_FAULT_INJECTION、CONFIG_FAULT_INJECTION_DEBUG_FS、CONFIG_FAILSLAB
# 在测试程序内部写 /proc/self/make-it-fail = 1；下面的开关只影响这类任务
echo Y > /sys/kernel/debug/failslab/task-filter
echo 100 > /sys/kernel/debug/failslab/probability
echo 1 > /sys/kernel/debug/failslab/interval
echo 16 > /sys/kernel/debug/failslab/times

# 运行触发 probe/read 的测试程序，随后检查：
# 1) 每个失败点都返回错误并正确回收资源；2) 无 KASAN/UAF/锁告警；3) 可再次 probe
```

`probability=100` 配合 `interval`/`times` 能避免“随机偶发”带来的不可复现；`task-filter` 把干扰限制在目标进程；`require-start`/`reject-start` 等可按调用栈限定注入范围。`fail-nth` 更系统：测试程序把自己的第 N 次可失败点设为失败，循环 N=1,2,3…，直到调用不再失败，从而把一条错误路径上的每个分配点都走一遍；用法可参考内核文档中的示例{{src:kernel-fault-injection}}。注入时尤其要关注：错误码是否正确向上传递、已分配资源是否逆序释放、状态是否回到可重试状态、是否遗漏 `put_device()`/`clk_disable_unprepare()`/`regulator_disable()`，以及是否留下半初始化的公开对象。

**KCOV** 用来确认“错误路径是否真的被走到”。它按任务采集内核代码覆盖率，用户态通过 `/sys/kernel/debug/kcov` 的 `KCOV_INIT_TRACE`、`KCOV_ENABLE`（可选 PC 或比较操作数模式）等接口开启；覆盖范围包括被插桩的内核代码，远程覆盖（`KCOV_REMOTE_ENABLE` 配合 `kcov_remote_start/stop`）还能覆盖中断或软中断上下文的执行{{src:kernel-kcov}}。KCOV 是 syzkaller 等模糊测试器的覆盖反馈来源，也可用于检查故障注入是否触发了你预期的分支；它不是正确性证明，覆盖率 100% 仍可能漏掉竞态与时序问题。错误路径失败时的现场保存（oops 解码、pstore）见[第 25 章](#/chapter/25-debug-trace)。

**KASAN/KFENCE/KCSAN** 在测试中的角色是“让隐藏错误发出声音”：错误路径中最常见的是释放顺序错误、重复释放与访问已释放对象，KASAN 会在 debug 内核里报告并给出分配/释放栈；KFENCE 适合在板子上长时间、低开销地采样；KCSAN 适合并发压力测试{{src:kernel-kasan}}{{src:kernel-kfence}}{{src:kernel-kcsan}}。错误路径测试应在开启这些检测器的内核上跑，并且用 lockdep 验证锁的顺序。

## 静态检查与提交前门禁

动态测试证明“跑到的路径是对的”，静态检查则在代码进入测试前抓一类可判定的问题。它们都应该进 CI，而不是靠提交者“有空跑一下”。

| 工具 | 抓什么 | 边界 |
| --- | --- | --- |
| checkpatch | 补丁格式、风格、常见错误 | 不是正确性证明，风格判断以 maintainer 为准 |
| sparse | 地址空间标注（`__user`、`__iomem`、`__rcu`）与部分类型问题 | 需要正确的注解；不检查运行时竞态 |
| Coccinelle | 语义补丁、API 迁移、重复模式 | 规则有误报/漏报，需要看 diff |
| 编译器警告 | `W=1` 等新增告警、未初始化/类型转换 | 编译器与配置相关，要对比基线 |

**checkpatch** 用于补丁与可选的文件检查；`--strict` 会启用更严格的 CHECK 项，`--file` 用于检查源文件，`--git` 检查提交，`--no-tree` 可在没有完整内核树时运行。文档提醒它并非总是正确，代码判断优先于工具提示{{src:kernel-checkpatch}}。**sparse** 通过 `make C=1`（只查重新编译的文件）或 `make C=2`（查全部 C 文件）接入构建，`CHECK=sparse` 可显式指定；`__user`、`__iomem`、`__rcu` 等标注是它能发现地址空间混淆的基础{{src:kernel-sparse}}。**Coccinelle** 的 `make coccicheck` 支持 `MODE=patch/report/context/org`，可用 `M=` 限定目录、`COCCI=` 指定语义补丁；报告模式适合发现“应该统一改成新 API 的旧写法”，补丁模式生成候选修改，需要人工审阅{{src:kernel-coccinelle}}。

```bash title="提交前门禁：格式、地址空间、语义模式与编译警告"
# 对最近一个提交做格式检查；--strict 会增加检查项
git format-patch -1 --stdout | ./scripts/checkpatch.pl --strict -

# 对驱动目录做 sparse 与 Coccinelle 检查
make C=2 CHECK=sparse M=drivers/iio/demo-sensor
make coccicheck MODE=report M=drivers/iio/demo-sensor

# 在目标架构的配置上额外打开编译警告；与基线对比新增告警
make W=1 O=build/arm64 ARCH=arm64 CROSS_COMPILE=aarch64-linux-gnu- \
     M=drivers/iio/demo-sensor
```

把这些门禁与 `kernel-submitting-patches` 的提交流程放在一起看：补丁说明要交代“为什么”、测试结果与影响范围，风格、签核与评审流程同样属于工程质量的一部分；功能改动与大规模风格清理不要混在一个补丁里，否则评审者无法分辨回归来自哪里{{src:kernel-submitting-patches}}。

## CI 矩阵：让失败可复现

一个只在本机“偶尔能过”的测试没有工程价值。CI 的价值在于：**固定环境、扩大组合、保存证据、让失败可在本地重现**。矩阵不是越大越好，而是覆盖你自己宣称支持的维度。

| 维度 | 建议覆盖 | 目的 |
| --- | --- | --- |
| 内核版本 | 6.18 基线、目标 stable/BSP、必要的旧 LTS | 发现 API 变化与回归；BSP 才是产品实际内核 |
| 架构 | arm64（产品）、x86_64/UML（开发/模拟） | 覆盖 32/64 位差异、对齐与访问宽度 |
| 配置 | defconfig、`allmodconfig`、debug（KASAN/lockdep）、RT | 编译覆盖与运行时检测互补 |
| 工具链 | 产品所用 GCC/Clang，加上新版本 | 发现新增警告与未定义行为 |
| 测试层 | KUnit、kselftest 子集、LTP 子集、启动冒烟、HIL 夜间任务 | 按失败成本分层 |

每个任务至少要归档：源码 commit/tag 与补丁集、最终 `.config`（或 `savedefconfig`）、编译器与工具版本、构建日志、KUnit/kselftest 原始 TAP 或 JSON、内核启动日志、失败时的串口日志与复现命令。KUnit 的 `--json`/`--junit` 与 `--raw_output` 可直接产出机器可读结果与完整日志；kselftest 的 TAP 输出也便于 CI 解析{{src:w7-kunit-tool}}{{src:kernel-kselftest}}。建议把“如何一键复现一个失败 job”写成脚本：同一 commit、同一配置、同一 QEMU 参数/板卡固件，避免出现“CI 挂了，本地过了”这种无法推进的状态。

一个示意的 job 结构如下（不是某个具体 CI 产品的完整语法）：

```yaml title="CI matrix 的示意骨架（按团队平台改写）"
jobs:
  build-and-test:
    strategy:
      matrix:
        arch: [arm64, x86_64]
        profile: [defconfig, debug]
    steps:
      - checkout: {commit: "$GIT_COMMIT"}
      - run: make O=build/$ARCH ARCH=$ARCH defconfig
      - run: ./scripts/config --file build/$ARCH/.config -e KUNIT -e KASAN -e DEBUG_INFO
      - run: make O=build/$ARCH ARCH=$ARCH olddefconfig
      - run: make O=build/$ARCH ARCH=$ARCH -j$(nproc)
      - run: make O=build/$ARCH ARCH=$ARCH C=2 CHECK=sparse
      - run: ./tools/testing/kunit/kunit.py run --build_dir=.kunit \
               --kunitconfig=drivers/iio/demo-sensor/.kunitconfig \
               --json=.kunit/report.json
      - archive: [build/$ARCH/.config, .kunit/report.json, dmesg.log]
```

CI 运行时间要分层：每次提交跑构建、KUnit、sparse、checkpatch；每日跑完整 kselftest、LTP 子集、KASAN/lockdep 压力；每周或发布前跑 HIL 长稳、掉电与 OTA 演练。flaky 用例应被隔离并记录重试次数，不能靠“重跑三次”掩盖；如果它在真实硬件上偶发失败，往往正是最有价值的信号。对上游驱动，syzkaller 这类覆盖引导的模糊测试器值得接入：它用 KCOV 获取覆盖反馈、生成并最小化 C 复现器，擅长发现系统调用可达的生命周期与边界问题，但它不等于硬件/时序测试，也不保证找到所有 bug{{src:syzkaller}}。

## HIL：软件测不出的那一半

实验室里最容易被跳过、但量产前最不能省的是硬件在环测试。软件测试可以 mock 寄存器，却无法证明：电源时序是否正确、复位释放是否满足器件要求、I2C/SPI 在真实负载与温度下的波形、suspend/resume 后引脚状态、掉电瞬间 eMMC 的写入行为、Wi-Fi 在弱信号下的重连、面板初始化是否偶发失败。

一套最小 HIL 通常包括：可编程电源或继电器（控制 DUT 上下电）、串口/网络日志采集、用于烧录与恢复的接口、可选的逻辑分析仪或示波器（抓 I2C/SPI/GPIO/复位信号）、隔离网络与测试控制器（整机 bring-up 顺序与案例见[第 30 章](#/chapter/30-bringup-product)）。测试脚本应能记录板卡编号、固件/内核版本、每次上下电结果、串口日志与失败现场；对“复位后是否恢复”的判定要检查业务功能，而不只是“串口有输出”。

| HIL 场景 | 触发方式 | 判定证据 |
| --- | --- | --- |
| 冷启动/热复位稳定性 | 重复上下电、复位、看门狗触发 | 启动到服务可用次数、失败日志、pstore |
| 升级掉电 | 在写非活动槽、写 bootloader 环境、切换启动、首次启动各阶段断电 | 旧槽仍可启动或明确回滚；无半写配置；版本号符合预期 |
| suspend/resume | 定时唤醒、外设中断唤醒、长时挂起 | 唤醒源正确、外设恢复、延迟与功耗可接受 |
| 总线异常 | 从设备掉电/拉低 SDA/断线/错误地址 | 超时、错误码、总线恢复、驱动可再次 probe |
| 网络异常 | 断网、弱信号、AP 切换、MTU/路由变化 | 重连时间、服务可用性、无内存/锁泄漏 |
| 传感器/显示时序 | 上电后立刻读取、连续采样、面板初始化 | 首帧/首采样成功率、超时与重试日志 |

[实验 6：给驱动写第一组 KUnit 测试](#/lab/lab-06-kunit) 会把你带到 KUnit 的实际操作；把纯逻辑测试做扎实后，再决定哪些路径必须上 HIL 验证。一个实用原则是：**能稳定复现的时序/掉电问题，先在 HIL 上固化成可重复的脚本；不能稳定复现的，先用 ftrace/timerlat/pstore 把证据留下来**，不要靠“多试几次”当作修复。

:::warning[测试的四个伪安全信号]
第一，“覆盖率 100%”不等于没有 bug，很多 bug 在未被断言的路径上“被执行”了但没有被检查；第二，KUnit 全绿不代表驱动能上板，寄存器、DMA、时序与电源都没被覆盖；第三，在开着 KASAN/lockdep 的 debug 内核上得到的延迟与性能数字不能直接作为量产结论；第四，“我本地能过”但没记录 commit/config/工具版本，别人无法复现，也就无法定位回归。测试报告要写清环境、输入与判定标准，而不是只写“PASS”。
:::

:::bridge[从“上板点灯”到可回退的验证]
裸机时代我们常用示波器、逻辑分析仪、看门狗和高温老化来验证硬件，这些手段在 Linux 上仍然不可替代；Linux 额外给了我们可自动化的纯逻辑测试、用户态接口测试、覆盖率与故障注入框架。迁移时不要把“能上板”当成终点：先用 KUnit 把能脱离硬件的逻辑测透，再用 kselftest 固定 UAPI 契约，用故障注入与 KASAN 扫错误路径，最后交给 HIL 验证只有真实硬件才能暴露的问题。测试分层的目的不是增加流程，而是让每个失效模式都在最便宜的层次被抓住。
:::

:::insight[测试是设计的镜子]
如果一个驱动很难写 KUnit，往往说明它的逻辑与寄存器访问、全局状态或时间耦合过深；如果一个接口很难写 kselftest，往往说明它的 UAPI 语义没有定义清楚。可测试性本身就是架构质量的一部分：把纯函数、状态机、资源所有权与硬件访问拆开，测试会变简单，错误路径也会变清晰（相关设计模式见[第 29 章](#/chapter/29-design-patterns)）。反过来，如果必须反复上板才能验证一个简单换算，说明抽象边界还没有找对。
:::

:::takeaway[本章速记]
- 按失效模式分层：KUnit 测纯逻辑，kselftest 测接口契约，LTP 做系统回归，HIL 验证真实硬件与时序。
- KUnit 要写完整 suite/case、断言与参数化用例，用 `kunit_tool` 在 UML/QEMU 上跑，并导出机器可读结果；不要用它测真实硬件时序。
- 错误路径靠故障注入系统化地走；KCOV 看是否走到，KASAN/KFENCE/KCSAN/lockdep 让隐藏错误可见。
- checkpatch、sparse、Coccinelle、`W=1` 是提交前门禁，但最终判断仍靠人；功能改动与风格清理分开。
- CI 固定版本、配置、工具链与日志；HIL 覆盖掉电、上下电、总线异常和 suspend/resume；没有复现证据的 PASS 不算通过。
:::
