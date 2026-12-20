一台联网设备的攻击面，从复位向量开始就存在：Boot ROM 之后加载的每一段固件、内核命令行、设备树、内核模块、rootfs、应用进程，以及升级时写入的每一个字节。安全不是最后加的一层壳；它由一条**信任链**（谁有权决定下一步运行什么）和一条**恢复链**（坏事发生后怎样回到可用状态）共同构成。两条链中的任何一环断开，整机安全或可用性都会失守。

本章的主线是：先建立“谁验证谁”的模型，再分别看内核缺陷检测、启动信任、用户态收缩攻击面、看门狗与掉电恢复，最后把 A/B 更新与回滚放进同一张状态机里。

## 两条链：信任链与恢复链

信任链回答“我为什么相信接下来要执行的代码”。恢复链回答“如果它坏了、旧了或没能启动，我怎样回到一个好版本”。两者相关但不等价：一个签名完全正确的坏版本，需要靠 A/B 回滚救回来；一个没有签名但能启动的版本，则可能已经让攻击者获得了持久化入口。

:::diagram[从复位向量到应用：一条信任链的五个检查点]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>Boot ROM</strong><span>不可变的第一段代码；可验证下一级</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>可信固件</strong><span>TF-A BL1/BL2/BL31 认证链</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>U-Boot</strong><span>FIT 签名配置与公钥</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>kernel/DTB/模块</strong><span>FIT 验证、模块签名、lockdown</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>rootfs 与应用</strong><span>dm-verity 根哈希、只读挂载</span></div>
</div>
:::

| 环节 | 要回答的问题 | 主要机制 | 典型断点 |
| --- | --- | --- | --- |
| Boot ROM / 熔丝 | 第一段可信代码是谁 | SoC 安全启动配置（厂商相关） | 未烧录/未锁定、调试口开放 |
| 可信固件 | EL3 之前谁被认证 | TF-A Trusted Board Boot 的证书链 | 认证被关闭、降级到旧 BL |
| Bootloader | 内核、DTB、initramfs 是否可信 | FIT 签名配置、required 公钥 | 只验镜像不验配置、bootargs 可被改写 |
| 内核与模块 | 谁能向内核加代码 | module signing、lockdown、能力受限 | 允许未签名模块、引导参数不受保护 |
| rootfs | 运行中的文件是否被改过 | dm-verity、只读根文件系统 | 根哈希放在不可信处、`ignore_corruption` |
| 更新 | 新版本能否被回滚 | A/B、启动计数、健康检查 | 自动标记成功、旧槽被覆盖 |

这张表也提示了威胁模型：如果攻击者能改 bootloader 环境、内核命令行或 rootfs，前面所有签名都可能被绕过。安全设计要逐个回答“这个值由谁写、写之前验证了什么”，而不是只列一串已开启的配置项。

## 缺陷检测：把内存与并发错误变可见

可靠性工程里的第一类问题是**实现缺陷**：越界、释放后使用、数据竞争、死锁。它们平时可能不报错，却会在高温、压力或恶意输入下变成崩溃或提权。内核提供了一组动态检测工具，但它们的开销、覆盖面和适用阶段完全不同。

| 工具 | 抓什么 | 主要限制 | 适用阶段 |
| --- | --- | --- | --- |
| KASAN | 堆/栈/全局对象的越界、use-after-free 等 | 性能与内存开销大；不适合常规生产 | 开发、CI、问题复现 |
| KFENCE | 采样保护的堆对象越界、UAF、非法释放 | 采样，有固定内存池，会漏报 | 可进生产内核做“狗粮” |
| KCSAN | 采样观察数据竞争 | 依赖 watchpoint，未命中不代表没有竞争 | 并发代码审计与压力测试 |
| lockdep | 锁依赖图中的潜在死锁/上下文反转 | 有开销，报告的是“可能性”不是已发生事实 | 开发、压力测试 |
| DEBUG_ATOMIC_SLEEP | 原子上下文里睡眠 | 只能抓显式注解路径 | 开发、驱动调试 |

**KASAN** 有三种模式：Generic（`CONFIG_KASAN_GENERIC`，调试用，代价较高）、Software Tag-Based（`CONFIG_KASAN_SW_TAGS`，arm64，可在资源受限设备上做更长期的测试）与 Hardware Tag-Based（需硬件支持）{{src:kernel-kasan}}。看 KASAN 报告时，重点不是“哪一行报了”，而是三组证据：访问类型与大小（读/写、越界多少）、对象由谁分配/由谁释放的调用栈（开启 `CONFIG_STACKTRACE` 后更完整），以及触发路径。`panic_on_warn=1` 或 `kasan.fault=panic` 可以把报告变成 panic，交给 pstore 留现场；默认只报第一次，`kasan_multi_shot` 会改变这一行为{{src:kernel-kasan}}。它不是“跑一次就干净”的工具：没触发的路径照样可能有 bug。

**KFENCE** 用固定大小的内存池和采样定时器，只保护少量堆对象，换取“接近零开销”，因此被设计为可以放进生产内核{{src:kernel-kfence}}。它抓的是被采样对象的越界、UAF 和非法 free；采样间隔由 `kfence.sample_interval` 控制，池满后不再保护新对象，报告行为可通过 `kfence.fault=` 调整{{src:kernel-kfence}}。KFENCE 的哲学是“靠大量运行时间弥补单次覆盖不足”，不能替代 KASAN 的系统性测试。

**KCSAN** 通过编译期插桩和 watchpoint 采样检测数据竞争，报告形如 `BUG: KCSAN: data-race in ...`，会给出冲突访问、值变化与两侧调用栈{{src:kernel-kcsan}}。它只能报告被观测到的竞争；“没有报告”不是无竞争证明。并发驱动仍要靠锁设计、lockdep、压力测试和代码评审。

**lockdep** 记录锁类之间的获取顺序，发现潜在循环依赖、在同一上下文重复加锁、以及在原子上下文错误地获取可变睡眠锁等问题；它报告的是锁依赖图上的可能性，能提前暴露“某条少见路径会死锁”的风险{{src:kernel-lockdep}}。但它无法替代运行时同步正确性的推理，也不检测无锁数据竞争。

一个典型 debug 配置片段如下（这些开关不应机械地一起塞进量产内核，应按目标选择）：

```kconfig title="debug profile 的候选开关（按目标取舍）"
CONFIG_KASAN=y
CONFIG_KASAN_GENERIC=y
CONFIG_KASAN_INLINE=y
CONFIG_STACKTRACE=y
CONFIG_KFENCE=y
CONFIG_PROVE_LOCKING=y
CONFIG_DEBUG_ATOMIC_SLEEP=y
CONFIG_DEBUG_INFO=y
CONFIG_PSTORE=y
CONFIG_PSTORE_RAM=y

# KCSAN 单独开一个压力测试 profile，避免与其它 sanitizer 的噪声混在一起
# CONFIG_KCSAN=y
```

那么生产环境该保留什么？首先是**加固**而不是检测：只读内核文本与模块内存、栈保护、fortify、`init_on_alloc`/`init_on_free`、slab freelist 加固、随机的 kmalloc cache、refcount 检查、hardened usercopy 等，都属于“降低缺陷被利用的概率”，具体选项与架构支持见内核自保护文档{{src:kernel-self-protection}}。KASAN、KCSAN、lockdep 这类诊断设施会显著改变开销与时序；它们属于开发、验证与问题复现环境，而不是默认的生产配置。KFENCE 是少数可以认真讨论“是否随生产内核开启”的检测器，但也必须评估功耗、内存与极小概率的误报/性能影响。

## 启动信任链：从 ROM 到只读 rootfs

**第一步的信任根由 SoC 决定。** Boot ROM 内固化的代码通常是不可修改的起点；它是否校验下一级镜像、公钥/哈希存在 OTP、eFuse 还是 ROM、怎样处理密钥吊销，都是具体 SoC 与板级设计的一部分，不能当作通用标准来写。可以抽象出的原则是：**信任根必须不可变或难以修改，且链上每一级在跳转前都要验证下一级**。

TF-A 的 Trusted Board Boot 用认证框架和证书链组织这条链：在典型 AArch64 启动中，BL1、BL2、BL31 等可信固件阶段逐级验证，BL33 通常承载 U-Boot 等非安全世界固件；证书、镜像哈希与签名策略由板级配置描述{{src:w7-tfa-tbb}}{{src:tf-a-docs}}。具体密钥放哪里、怎样烧录、是否支持安全恢复，仍要回到所用 SoC 的安全手册与 TF-A 平台移植代码；本章只要求你在架构评审时问清“BL1 之前谁验证、失败后走哪条路”。

**U-Boot 的 FIT 签名**是这条链在 bootloader 里的落点。FIT 可以把内核、DTB、initramfs 等打成一个镜像树，并对镜像或配置签名；公钥通常嵌入 U-Boot 的 control DTB 的 `/signature` 节点，签名时由 `mkimage -K <control.dtb>` 写入。文档特别指出：只签镜像不够，攻击者仍可把已签名的 kernel 和另一个已签名的 FDT 组合成新配置（mix-and-match）；因此要签**配置**，让配置的签名覆盖它引用的镜像哈希。`required` 属性约定哪些公钥必须验证通过，`CONFIG_FIT_REQUIRE_CONFIG_SIGS` 让配置签名成为强制要求，否则存在 fail-open 的风险；还需要 `CONFIG_FIT_SIGNATURE` 以及 RSA/ECDSA 支持{{src:w7-uboot-fit-signature}}。签名只解决“来源与完整性”，并不自动提供回滚保护：版本降级需要额外的可信单调计数器或安全存储策略，具体能力取决于平台。

**内核与模块**是下一个信任边界。内核镜像和 DTB 若已纳入 FIT 签名，就继承前面的信任；但内核启动后动态加载模块会重新打开“向内核加代码”的门。`CONFIG_MODULE_SIG` 启用签名校验，`CONFIG_MODULE_SIG_FORCE`（或启动参数 `module.sig_enforce`）要求所有模块必须带有效签名，`CONFIG_MODULE_SIG_ALL` 在安装时自动签所有模块，`CONFIG_MODULE_SIG_KEY` 指定签名密钥{{src:w7-module-signing}}。要记住两点：签名证明“这个模块由持有私钥的人构建”，不证明其代码没有漏洞；一旦模块加载，它拥有内核态能力，所以**模块签名密钥的保护等级等同于内核发布密钥**。如果不需要可加载模块，直接构建 monolithic 内核或使用 `modules_disabled` 也能消除这条攻击面{{src:kernel-self-protection}}。

**rootfs 完整性**通常由 dm-verity 承担。它把只读数据设备按块映射，每个数据块的哈希组成树，最终收敛到一个 root hash；读取时按需验证，任一环节不匹配就返回 I/O 错误。核心前提是 **root hash 必须来自可信渠道**——由已验证的启动链通过 cmdline 传入，或用签名保护（如 `root_hash_sig_key_desc` 配合 `CONFIG_DM_VERITY_VERIFY_ROOTHASH_SIG`）——否则攻击者可以同时替换数据和哈希树{{src:kernel-dm-verity}}。dm-verity 不提供机密性，也不保护可写数据分区；它默认只读，`ignore_corruption`、`restart_on_corruption`、`panic_on_corruption` 等选项会改变出错时的行为，选错选项等于削弱保护{{src:kernel-dm-verity}}。

```bash title="dm-verity：生成树、在可信前提下激活、只读挂载"
# 在构建主机生成哈希树并得到 root hash；数据/哈希设备名仅为示例
veritysetup format /dev/mmcblk0p5 /dev/mmcblk0p6
# 输出中的 Root hash 必须通过可信启动链传递（签名 root hash 或受保护的 cmdline）

# 目标机激活；ROOT_HASH 必须是上一步从可信渠道得到的根哈希（不要写进不可信脚本/环境）
veritysetup open /dev/mmcblk0p5 rootfs /dev/mmcblk0p6 "$ROOT_HASH"
mount -o ro /dev/mapper/rootfs /mnt/rootfs
```

一个常用的组合是：squashfs 等只读文件系统作为 rootfs，放在 dm-verity 保护的块设备上；需要可写状态时，单独挂载数据分区，或用一个 tmpfs/overlay 承载运行时配置。这样即使应用被攻破，攻击者也不能直接篡改系统文件；但 `/data`、日志和升级代理仍是需要设计的高价值目标。**升级时要同时换掉数据块和哈希树，并让新的 root hash 由下一步启动链信任**——A/B 槽位的意义之一就是让“写新槽”和“切换启动”解耦。

## 用户态：把 root 拆成最小权限

即便启动链和 rootfs 都可信，运行在系统里的服务仍可能被网络输入攻破。Linux 的权限模型不是只有“root / 非 root”：capabilities 把 root 的特权拆成独立能力，LSM 在访问检查点做更细的策略，seccomp 限制可达的系统调用，namespaces 限制可见的资源。

| 机制 | 能约束什么 | 不能替代什么 |
| --- | --- | --- |
| capabilities | 把 `CAP_NET_ADMIN`、`CAP_BPF`、`CAP_SYS_ADMIN` 等逐项授予/收回 | 不能约束同一进程内的逻辑漏洞；`CAP_SYS_ADMIN` 仍接近全能 |
| LSM（SELinux/AppArmor 等） | 对文件、进程、网络、能力等对象的强制访问策略 | 不能替代及时打补丁；策略写错会误伤或形同虚设 |
| seccomp | 限制进程可调用的系统调用及参数范围 | 不能检查指针指向的内容；过宽的白名单等于没限制 |
| namespaces | 隔离 PID、网络、挂载、IPC、用户、cgroup、时间等视图 | 不是完整的容器安全边界；需与权限、LSM 配合 |

**capabilities** 的要点是“按需授予”。服务若只需要绑定 1024 以下端口，就只给 `CAP_NET_BIND_SERVICE`；需要抓包/管理网络链路，才考虑 `CAP_NET_RAW`/`CAP_NET_ADMIN`；调试观测可能用 `CAP_BPF` 与 `CAP_PERFMON`；而 `CAP_SYS_ADMIN` 覆盖面极广，在服务单元里应尽量避免{{src:man7-capabilities}}。`setcap` 设置文件能力、`capsh --print` 查看当前能力集合；systemd 服务可用 `CapabilityBoundingSet=` 限制能力边界、`AmbientCapabilities=` 为进程保留少数能力、`NoNewPrivileges=yes` 阻止通过 setuid/setgid 程序提权{{src:w7-systemd-exec}}。注意：如果进程以非 root 启动，`AmbientCapabilities` 要真正生效，能力必须同时处于允许/可继承集合中，不能只写一行了事。

**LSM（Linux Security Modules）** 在内核的关键访问点调用钩子，由策略模块做决定；`/sys/kernel/security/lsm` 报告当前启用的模块列表，`CONFIG_LSM` 决定默认顺序，`lsm=` 启动参数可覆盖{{src:kernel-lsm}}{{src:w1-kernel-params}}。SELinux 用类型/标签策略做强制访问控制，运行模式有 enforcing 与 permissive；AppArmor 以路径和 profile 约束进程，未配置 profile 的进程处于 unconfined 状态{{src:kernel-selinux}}{{src:kernel-apparmor}}。SELinux 与 AppArmor 一般是二选一的主 LSM，Yama、Landlock、Lockdown 等可以叠加；最终启用集合以 `/sys/kernel/security/lsm` 为准。Landlock 允许普通进程对自己做文件访问沙箱；Lockdown（`lockdown=integrity|confidentiality`）则在内核层面限制会修改内核或泄露内核数据的功能{{src:w1-kernel-params}}。LSM 不是“装上就安全”：策略要覆盖真实服务、要测试拒绝路径，也要随应用升级维护。

**seccomp** 让进程在进入内核时用 cBPF 过滤器决定每个系统调用是允许、返回错误还是终止进程。没有 `CAP_SYS_ADMIN` 的进程在安装 filter 前需要先设置 `no_new_privs`；严格模式只允许极少数调用，实际服务更多使用白名单过滤。过滤器只能看系统调用号和标量参数，不能安全地解引用用户指针；它限制的是“能调用哪些入口”，不是“内核参数一定合法”{{src:man7-seccomp}}。systemd 的 `SystemCallFilter=@system-service` 是一组常用白名单，适合作为起点，但必须用实际服务跑一遍，否则某些运行时分支会触发 `SIGSYS`。

**namespaces** 让进程看到自己的 PID、网络、挂载、IPC、UTS、user、cgroup、time 视图。它们对隔离“环境”非常有用，但不是完整的权限边界：容器里的 root 仍可能通过内核漏洞逃逸；user namespace 还扩大了内核攻击面，是否允许非特权用户创建取决于发行版 sysctl 与安全策略{{src:man7-namespaces}}。把服务装进 namespace 之前，先确认攻击者拿到该服务后还能访问什么：设备节点、/proc、/sys、宿主网络、挂载点和 D-Bus。

一个可审查的 systemd drop-in 示例（假设服务用户为 `demo`，具体能力与过滤集合按实际程序裁剪）：

```ini title="/etc/systemd/system/demo-sensor.service.d/sandbox.conf"
[Service]
User=demo
Group=demo
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
SystemCallFilter=@system-service
SystemCallArchitectures=native
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
RestrictSUIDSGID=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
```

其中 `User=demo` 先降到普通用户，`CapabilityBoundingSet=` 清空能力边界；若服务确实需要某个能力，再把对应的 `CAP_*` 加回 `CapabilityBoundingSet` 与 `AmbientCapabilities`。`NoNewPrivileges=yes` 阻止 exec 一个带 setuid 位的程序重新获得权限；`SystemCallFilter` 限制系统调用；`ProtectSystem=strict` 把整个文件系统视为只读，只对显式 `ReadWritePaths=` 开放可写目录{{src:w7-systemd-exec}}。这些指令不是“越严格越好”：过于严格的过滤会在升级运行时或库后表现为偶发崩溃，需要纳入启动与回归测试。

**漏洞与供应链** 同样属于安全设计。内核安全问题的私密报告渠道是 `security@kernel.org`，不要把未修复的细节先发到公开邮件列表；不要公开可复现的利用代码。内核安全团队不负责分配 CVE，需要编号时可联系内核的 CVE 分配团队；无论是否有 CVE，修复流程都应继续。修复发布前的保密窗口按文档一般以天计（最多 7 天，特殊情况可延长到 14 天），但这不是“必须保密多久”的承诺{{src:kernel-security-bugs}}。对产品而言，更实际的是：维护组件清单（SBOM）、跟踪稳定分支与 BSP 的安全修复、把“跟随上游版本”纳入发布节奏，并为安全公告建立可执行的升级与回滚流程。

## 看门狗、panic 与掉电：把异常当常态

设备不能假设软件永远正确。可靠性设计要把“卡死、崩溃、掉电”当作正常输入：硬件看门狗负责在软件失去响应时复位系统，panic 策略决定崩溃后是否重启，pstore 负责保存现场，A/B 负责让重启后还能回到可用版本。

硬件看门狗是独立于 CPU 的定时器，超时未喂就触发复位。Linux 侧的 `/dev/watchdog` 在打开后通常启动计时，`WDIOC_KEEPALIVE` 喂狗、`WDIOC_SETTIMEOUT` 调整超时；驱动可支持 magic close（关闭前写入特定字符才允许停止）和 nowayout（一旦启动不能停止），`CONFIG_WATCHDOG_NOWAYOUT` 让后者成为编译期默认{{src:w7-watchdog-api}}{{src:kernel-watchdog}}。驱动侧通过 `watchdog_device`/`watchdog_ops` 注册设备，内核提供 `watchdog_register_device()` 或 `devm_watchdog_register_device()`；`watchdog_init_timeout()`、`watchdog_set_drvdata()` 与 `watchdog_set_nowayout()` 是常见辅助接口{{src:kernel-watchdog}}。

用户态的喂狗策略比驱动更重要：**只在健康检查通过时喂狗**。如果喂狗线程和应用主循环一起卡死，看门狗会复位设备；但如果喂狗线程独立存活、盲目按周期喂，那么应用已经死锁设备却永远不复位。systemd 的 `WatchdogSec=` 配合 `sd_notify("WATCHDOG=1")` 是一种把“服务还活着”的判定放进服务自身的做法{{src:systemd-man}}；多服务系统可以让一个最小的健康监控进程汇总关键服务、网络、传感器与更新状态，再决定是否喂狗。还要考虑：看门狗超时是否覆盖启动与升级窗口，suspend 期间看门狗是否继续计时（很多硬件会，需要在挂起前配置/暂停或确保唤醒后先喂），以及复位后如何区分“正常重启”与“看门狗复位”。

软件 lockup 检测器与硬件看门狗不是一回事：前者观察 CPU 是否长时间不让调度或关中断，默认可能只打印栈而不重启，可通过 `softlockup_panic`、`hardlockup_panic` 改变行为；其周期性中断本身会给实时系统增加抖动{{src:kernel-lockup-watchdogs}}，实时延迟分析见[第 27 章](#/chapter/27-realtime)。[第 25 章](#/chapter/25-debug-trace)已讨论过它的报告与 pstore 现场保存。**崩溃现场先保存、再重启**：配置 `panic_on_oops` 或 `oops=panic` 把 oops 转为 panic，用 `panic_timeout`（sysctl 名为 `kernel.panic`）决定自动重启前等待多久，并用 ramoops/pstore 保存日志；`panic_on_warn` 只适合调试/测试环境，生产环境把每个 WARN 都变成 panic 可能放大故障{{src:w1-kernel-params}}。同时要保留复位原因、启动计数与上一启动日志，否则“它自己好了”会掩盖反复复位的根因。

**掉电安全** 是另一类恢复问题。原则是：任何持久化状态都要么是“旧值或新值”，要么是“带校验且可恢复的中间态”。常用手段包括只读 rootfs + 独立数据分区、日志文件系统、写入临时文件后 `fsync` 再原子 rename、对双备份配置做 CRC/代数、U-Boot 环境的冗余存储，以及 A/B 槽位；不要在原地截断再重写唯一一份关键配置。具体文件系统语义与写入顺序要按其文档与硬件特性验证，不能假设“rename 一定原子”而不检查文件系统与挂载选项。

## A/B OTA 与回滚：升级是状态机

A/B 更新的基本模型是：设备有两个可启动槽位（A/B），当前运行 A 时把新版本写入 B；写完、校验并落盘后，把启动器的首选槽切到 B；重启后由新系统通过健康检查，再**显式确认**（mark-good），否则启动器在若干次失败尝试后回退到 A。空间换来了可用性，但每一步都需要防掉电、防误判。

RAUC 是这一模型的常见实现：`rauc bundle` 在构建端用证书/私钥生成签名 bundle，目标端 `rauc install <bundle>` 安装到非活动槽，`rauc status --detailed` 查看槽位状态，`rauc status mark-good` 在新系统确认可用后重置启动尝试计数并确认当前槽，`rauc status mark-bad` 用于明确失败时切回。使用 U-Boot bootchooser 时，RAUC 通过 `BOOT_A_LEFT`、`BOOT_B_LEFT` 记录各槽剩余启动尝试次数，`BOOT_ORDER` 决定启动顺序；这些变量由 bootloader 与 RAUC 共同维护，不能只在一个地方修改{{src:w7-rauc-using}}{{src:w7-rauc-integration}}。

```bash title="RAUC：安装到非活动槽，重启后由健康检查决定 mark-good/bad"
# bundle 已由发布端签名；安装前 RAUC 会验证签名与兼容性
rauc install /var/tmp/app-v2.raucb
rauc status --detailed

# 重启后，由用户态健康检查判断：服务、网络、传感器、无崩溃、可回滚
rauc status mark-good

# 若新系统确认失败，且 bootloader 后端支持回退
rauc status mark-bad
```

SWUpdate 是另一套常见框架：更新包 `.swu` 是包含镜像与 `sw-description` 的归档，`images` 描述写入目标，`bootenv`/`bootloader` 处理器更新 bootloader 环境，`software collections` 可描述双副本安装位置；更新事务期间通常会在 bootloader 环境里写入 `recovery_status` 标记（如 `in_progress`、`failed`），让上层能判断上次更新是否完成的语义。签名校验需要在构建与系统配置中启用（例如 `CONFIG_SIGNED_IMAGES`），**不是打包了就自动可信**；可用 `install-if-higher`、`hardware-compatibility` 等约束避免错误版本或降级安装{{src:swupdate}}{{src:w7-swupdate-description}}{{src:w7-swupdate-signed}}。

:::diagram[一次安全升级的状态机：写入与提交必须分开]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>验证</strong><span>签名、兼容性、版本、电量/空间</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>写非活动槽</strong><span>流式写、校验哈希、落盘</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>切换启动</strong><span>更新 bootcount 与启动顺序</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>健康检查</strong><span>服务、网络、外设、稳定窗口</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>提交或回滚</strong><span>mark-good；失败则旧槽接管</span></div>
</div>
:::

| 失败点 | 可能的后果 | 设计动作 |
| --- | --- | --- |
| 下载/校验阶段掉电 | 旧系统仍在运行，或新增文件残缺 | 先写临时文件、校验完整后再切换；保留旧槽 |
| 写非活动槽时掉电 | 非活动槽损坏，但不应影响当前启动 | 当前槽只读；写入可分块校验；启动器不选未完成槽 |
| 切换启动后首次启动失败 | 新系统起不来，设备变砖 | bootcount 递减、超限自动回滚；串口/pstore 留证据 |
| 新系统“能启动”但服务不可用 | 自动确认会把坏版本固化 | 健康检查覆盖关键功能，确认前保留尝试次数；不要开机即 mark-good |
| 回滚后数据不兼容 | 旧二进制读不了新数据 | 数据迁移与版本化；必要时预留备份/导入导出，回滚包兼容 |
| 攻击者重放旧签名包 | 降级到有漏洞版本 | 版本策略与可信的防回滚计数（能力取决于平台与密钥体系） |

更新系统还有几个容易忽略的边界：**签名私钥**应由离线签发或 HSM/PKCS#11 保护，不能放在联网构建机上；**更新代理**应只拥有写目标槽、更新 bootloader 环境和重启所需的最小权限，而不是整个 root；**升级服务器**的认证、TLS、版本元数据与降级策略同样属于安全边界；**A/B 不能替代备份**，如果两个槽共享同一个 bootloader、同一个 key 或同一个数据分区，故障仍可能同时影响两者。最重要的是：回滚路径必须像升级路径一样被测试，尤其是“写一半断电”“启动到一半挂起”“健康检查永远不通过”这三种场景；测试分层与 HIL 方法见[第 28 章](#/chapter/28-testing)。

## CVE、密钥与威胁模型：把安全做成过程

安全不是一张打勾清单，而是一组关于**资产、攻击者能力与失效后果**的判断。至少要回答：设备被物理接触后，攻击者能做什么？能改启动介质吗？能接调试口吗？能访问网络吗？拿到一个普通服务后能得到什么？固件和密钥怎样签发、轮换、吊销？出现漏洞时，谁在多久内能把修复送到现场？

从这些回答出发，才能决定关键取舍：为了防篡改写 Secure Boot 和 dm-verity，代价是密钥丢失可能让设备无法启动、合法维修变困难；为了可维护性留一个调试口，代价是物理接触者可能绕过信任链——除非调试口在量产时熔断/锁定，或用认证调试（具体能力取决于 SoC）。`lockdown=integrity` 或 `confidentiality` 会进一步限制内核功能，可能影响性能分析、驱动调试与部分设备访问；它是产品安全策略的一部分，不是“开了更安全”的免费开关{{src:w1-kernel-params}}。

对开发团队来说，更可执行的抓手是：把安全需求写进启动链设计评审；把 debug 配置和量产配置明确分仓；维护签名密钥与证书的生命周期；给每个网络服务建立最小权限单元与 seccomp/LSM 策略；把 CVE 跟踪、SBOM、OTA 演练纳入发布流程；并保留一条可验证的恢复路径（救援槽、串口/恢复模式或现场返修流程）。安全做得好不好，最终不体现在“用了哪些机制”，而体现在**攻击者最弱的那条路径有多难走，以及出问题时能否快速回到可信状态**。

:::warning[信任链最常见的四种断法]
第一，只验证 kernel 而不验证 DTB、initramfs 与 bootargs，攻击者仍可改启动参数或注入 init；第二，FIT 签名没有配置强制校验（如未开 `CONFIG_FIT_REQUIRE_CONFIG_SIGS`）或仍允许旧镜像格式，导致未签名镜像被接受；第三，dm-verity 的 root hash 来自可被改写的地方（未受保护的环境变量、可写 cmdline），等于把钥匙放在锁边上；第四，只签模块却允许 bootloader 启动任意内核，或者签名私钥与构建机一起被攻破。逐条检查“验证谁、用什么公钥、失败时是拒绝还是继续”，比背配置名更可靠。
:::

:::bridge[从 MCU 双 Bank 到 Linux A/B]
裸机上做固件升级，我们常靠内部 Flash 的双 Bank、跳转地址和看门狗；MCU 的信任根通常更简单，因为整个应用是一个连续镜像。Linux 把这些概念拆开了：bootloader 有环境变量和启动脚本，内核、DTB、rootfs 各自是对象，用户态还要判断“功能是否健康”。因此 MCU 上“写完复位验证版本号”的简单办法，在 Linux 上要扩展为“签名验证 → 写非活动槽 → 切换启动 → 健康检查 → 显式提交/回滚”的状态机。看门狗、掉电原子性和密钥保护的原则没有变，只是参与者和可被篡改的界面变多了。
:::

:::insight[安全与可靠性在架构阶段就分叉]
安全首先关心“谁能改、改之前验证了什么”，可靠性首先关心“改坏了、写一半断电、启动失败之后怎样回到可用状态”。dm-verity 让文件不能被悄悄改，但不负责把坏版本换掉；A/B 让坏版本能被换掉，却不能阻止攻击者往活动槽写恶意代码。二者必须和启动信任、签名密钥、健康检查、回归测试一起设计，任何单点都不能被当成整机方案。
:::

:::takeaway[本章速记]
- 画两条链：信任链（ROM → 可信固件 → bootloader → kernel/DTB/模块 → rootfs/应用）与恢复链（看门狗 → panic/pstore → A/B → 健康检查/回滚）。
- KASAN/KCSAN/lockdep 是开发与复现工具，KFENCE 可做生产采样；加固选项与诊断选项要分仓。
- 签名要覆盖 bootargs、DTB、配置与 rootfs；root hash 必须来自可信渠道；模块签名密钥等同内核发布密钥。
- 用户态用 capabilities、LSM、seccomp、namespaces 层层收缩；服务默认非 root，权限按需授予，策略要测试。
- 升级必须“先写非活动槽、健康检查后再提交”；没有回滚验证的 A/B 只是空间浪费。
:::
