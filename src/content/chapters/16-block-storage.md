一次 `write()` 的数据，经过哪些层才真正落到 eMMC 或 NAND 上？答案取决于介质：在 eMMC/SD/NVMe 上，数据经 page cache、文件系统、`bio`、`request`/blk-mq，由 MMC 或 NVMe 驱动交给带闪存转换层（FTL）的设备；在 raw NAND 上，UBIFS 经 UBI 映射到 MTD，再由 NAND 驱动、ECC 与控制器写进擦除块。**两条栈在 page cache 之下分道扬镳**，选错文件系统、把 `mtdblock` 当普通块设备、或者以为 `fsync` 必然把数据送进闪存，都会在生产现场以奇怪的方式还债。

这一章沿块设备路径向下：page cache 脏页如何变成 `bio`、`request`，blk-mq 如何合并与调度，MMC 子系统如何驱动 eMMC/SD；再转到 MTD/UBI，理解 PEB/LEB、坏块与磨损均衡；最后比较启动介质与分区布局，把掉电一致性和寿命/性能观测落到可执行的检查上。

## 两条栈：块设备路径与 MTD/UBI 路径

**块设备**把存储抽象成固定大小的逻辑块（常见 512 B 或 4 KiB），可以随机读写，不暴露擦除、坏块与 ECC：`eMMC`、`SD`、`NVMe`、`loop` 设备都是块设备。`write()` 的数据先进 page cache，文件系统把它映射成块号，块层把 I/O 描述成 `bio`、组织成 `request`，最后由设备驱动交给控制器。坏块替换、磨损均衡、ECC 都由设备内部的 FTL 或 NVMe 控制器完成（或由更上层的软件卷管理完成）。

**MTD（Memory Technology Device）**暴露的是原始闪存：读/写以页为单位，写之前必须先擦除整个擦除块，NAND 还有 OOB（out-of-band）区、坏块与位翻转问题。`/dev/mtdN` 是字符设备，用户态可以直接按 MTD 的规则做读、写、擦除与 OOB 操作；文件系统（UBIFS、JFFS2）则通过 MTD 核心直接使用它。MTD 设备**不经过**块层；只有 `ubiblock` 这种只读封装或历史遗留的 `mtdblock` 才会以块设备形态出现。

:::diagram[一次写入的两条落地路径：块设备栈与 MTD/UBI 栈]
<div class="flow">
  <div class="flow-node"><span class="flow-step">BLOCK 01</span><strong>page cache</strong><span>write() 写入脏页；wb 线程/fsync 触发回写</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">BLOCK 02</span><strong>文件系统</strong><span>ext4_writepages → bio（块号、页向量、REQ_OP）</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">BLOCK 03</span><strong>blk-mq</strong><span>合并成 request → 软件队列/调度 → 硬件队列</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">BLOCK 04</span><strong>驱动</strong><span>mmc_mq_ops / nvme 驱动：queue_rq、DMA、中断完成</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">BLOCK 05</span><strong>设备</strong><span>eMMC/NVMe 控制器 + 内部 FTL/介质</span></div>
</div>
<div class="flow">
  <div class="flow-node"><span class="flow-step">MTD 01</span><strong>UBIFS</strong><span>write-buffer、journal、索引；脏页/节点写入 UBI</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">MTD 02</span><strong>UBI</strong><span>LEB → PEB 映射；磨损均衡、坏块池、卷管理</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">MTD 03</span><strong>MTD core</strong><span>mtd_info：read/write/erase、OOB、ECC 统计</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">MTD 04</span><strong>NAND/NOR 驱动</strong><span>命令序列、ECC 引擎、DMA/控制器</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">MTD 05</span><strong>raw flash</strong><span>NAND/NOR 擦除块与 OOB；坏块与位翻转</span></div>
</div>
:::

| 维度 | 块设备（eMMC/SD/NVMe） | MTD（raw NAND/NOR） |
| --- | --- | --- |
| 访问单位 | 逻辑扇区/块，随机读写 | 页读写、擦除块擦除、OOB 访问 |
| 擦除与覆盖 | 由 FTL/控制器隐藏 | 写前必须擦除；文件系统/UBI 负责 |
| 坏块与磨损 | 设备内部管理（FTL） | 软件管理（UBI、JFFS2 或驱动） |
| 典型文件系统 | ext4、squashfs、overlayfs | UBIFS、JFFS2、squashfs（经 ubiblock） |
| 内核路径 | page cache → FS → bio → blk-mq → 驱动 | FS → UBI（可选）→ MTD → 驱动 |

:::warning[不要把 `/dev/mtdblockN` 当成可写文件系统的块设备]
`mtdblock` 只是在 MTD 上做了一层按擦除块缓存的块设备模拟：它没有磨损均衡、不管理坏块，写放大与擦除次数都不可控。对 NAND，内核在打开 `mtdblock` 时会直接告警，建议改用 UBI block 设备{{src:w4-mtdblock-src}}。可写文件系统要么用 UBI（UBIFS），要么用真正的块设备；`/dev/mtdblockN` 只适合只读镜像、历史兼容或调试。`ubiblock`（`CONFIG_MTD_UBI_BLOCK`）则是把 UBI 卷暴露为**只读**块设备，官方定位就是承载 squashfs 这类只读文件系统{{src:w4-ubi-kconfig}}。
:::

## 从 page cache 到 bio：块层的请求生命周期

上一章说过：`write()` 成功只是数据进了 page cache。真正触发块 I/O 的是回写（writeback）或 `fsync`：文件系统的 `writepages` 把脏页映射到块号并构造 `bio`；ext4 的延迟分配路径由 `ext4_writepages()` 调 `ext4_bio_write_folio()`，再通过 `ext4_io_submit()` 提交 bio{{src:w4-fs-ext4-inode}}。`bio` 是块层的基本 I/O 描述符：它记录目标块设备 `bi_bdev`、操作类型与标志 `bi_opf`、起始扇区与长度 `bi_iter`、由页/偏移/长度组成的向量表 `bi_io_vec`、完成回调 `bi_end_io` 与私有指针 `bi_private`{{src:w4-blk-types}}。一个 bio 可以描述多段不连续的物理页（scatter-gather），这正是 DMA 喜欢的形式。

`bi_opf` 的低位是操作类型：`REQ_OP_READ`、`REQ_OP_WRITE`、`REQ_OP_FLUSH`、`REQ_OP_DISCARD`、`REQ_OP_WRITE_ZEROES` 等；高位是修饰位：`REQ_SYNC`、`REQ_META`、`REQ_FUA`、`REQ_PREFLUSH` 等{{src:w4-blk-types}}。其中 `REQ_PREFLUSH` 表示“在本次 I/O 前先把设备易失写缓存刷到介质”，`REQ_FUA` 表示“本次写完成时数据必须已经持久”{{src:w4-blk-writeback-cache}}。`fsync` 的持久性最终就落在这两个位上。

提交路径大致是：`submit_bio()` → `blk_mq_submit_bio()`；块层先尝试把 bio 合并进已有的 request（plug 列表中的请求或调度器里可合并的请求，相关函数有 `blk_mq_attempt_bio_merge()`、`blk_attempt_plug_merge()`），合并不了就通过 `blk_mq_get_new_requests()` 取新 request，再经调度器插入软件队列或直接派发给硬件队列{{src:w4-blk-mq-src}}。文件系统在批量提交时常用 `blk_start_plug()`/`blk_finish_plug()` 建立 plug，把相邻 bio 攒起来再一次性下发，从而提高合并率。完成后，驱动调用 `blk_mq_end_request()`（或中断上下文中的 `blk_mq_complete_request()` → 完成路径），请求释放、`bio_endio()` 回调返回文件系统，回写页标记完成，等待 `fsync()` 的任务被唤醒。

需要记住一个语义：**块层与设备协议不保证请求的完成顺序**；顺序由文件系统（日志、屏障、依赖关系）与设备语义共同保证{{src:w4-blk-mq-doc}}。这也是为什么文件系统要自己处理 journal 的提交顺序，而不能假设“先提交的先完成”。

一个最小的 blk-mq 驱动骨架如下（省略硬件细节，仅展示回调契约）：

```c title="blk-mq 驱动的最小骨架（示意，硬件相关部分省略）"
#include <linux/blk-mq.h>

static blk_status_t demo_queue_rq(struct blk_mq_hw_ctx *hctx,
				  const struct blk_mq_queue_data *bd)
{
	struct request *rq = bd->rq;

	blk_mq_start_request(rq);
	/* 真实驱动在这里把 rq 拆成 bio 段、映射 DMA、写控制器命令。
	 * 完成后由中断路径调用 blk_mq_complete_request(rq)，
	 * 该路径最终进入 blk_mq_end_request() 并触发 bio_endio()。 */
	if (demo_start_hardware(rq))		/* 省略的硬件相关函数 */
		return BLK_STS_IOERR;		/* 启动失败：交给块层完成 request，切勿再 end 一次 */
	return BLK_STS_OK;
}

static const struct blk_mq_ops demo_mq_ops = {
	.queue_rq = demo_queue_rq,
};
```

## blk-mq 与调度：软件队列、硬件队列与合并

blk-mq（multi-queue block layer）解决的是单队列锁争用：它为每个 CPU 维护软件暂存队列（`blk_mq_ctx`），为设备的每个提交队列维护硬件派发队列（`blk_mq_hw_ctx`）；请求通过 tag 标识，完成后按 tag 回到块层，不需要线性查找{{src:w4-blk-mq-doc}}。路径尽可能短：如果不需要调度、也无需合并，bio 可以直接变成 request 派发到硬件队列；否则先进入软件队列，由 I/O 调度器（`none`、`mq-deadline`、`bfq`、`kyber` 等）决定派发顺序，再送到硬件队列。硬件队列无法立即接收的请求会进入 `hctx->dispatch` 链表，下次运行队列时优先派发。

“合并”和“调度”发生在不同位置：bio 先尝试与 plug 列表或已排队请求合并（相邻扇区合并成更大的 request），合并不再进调度器；调度器只在**同一个队列**内重排，不会跨硬件队列合并；`none` 调度器不做重排，适合本身就能高效并行、无需排序的设备（NVMe 常见；具体看 `/sys/block/<dev>/queue/scheduler` 的当前值）{{src:w4-blk-mq-doc}}。队列参数通过 sysfs 暴露：`scheduler`、`nr_requests`、`read_ahead_kb`、`logical_block_size`、`physical_block_size`、`rotational`、`write_cache` 等，都是稳定 ABI 的一部分{{src:w4-sysfs-block-abi}}。

eMMC/SD 的块设备同样接在 blk-mq 上：`drivers/mmc/core/queue.c` 定义了 `mmc_mq_ops`（`.queue_rq = mmc_mq_queue_rq`），通过 `blk_mq_alloc_disk()`/`blk_mq_alloc_tag_set()` 注册磁盘与标签集{{src:w4-mmc-queue-src}}。因此 `/sys/block/mmcblk0/queue/scheduler`、`/sys/block/mmcblk0/stat` 这些块层观测点对 eMMC 同样适用；而 NVMe 作为 PCIe 块设备，也是以多硬件队列的方式接入 blk-mq{{src:w4-blk-mq-doc}}。

| 层 | 代表对象 | 负责什么 | 观测入口 |
| --- | --- | --- | --- |
| page cache / writeback | `folio`、`address_space` | 缓存文件页、标记脏页、批量回写 | `/proc/meminfo` 的 `Dirty`/`Writeback` |
| bio | `struct bio` | 描述一次 I/O 的设备、扇区、页向量、操作与完成回调 | 块层 tracepoint（`block:block_bio_queue` 等） |
| request | `struct request` | 调度与合并的单位，可包含多个 bio；tag 完成 | `/sys/block/<dev>/stat` 的合并计数 |
| blk-mq | `blk_mq_ctx`、`blk_mq_hw_ctx` | 每 CPU 软件队列、硬件队列、标签与派发 | `/sys/block/<dev>/queue/*` |
| 驱动 / 设备 | MMC 驱动、NVMe 驱动 | 把 request 变成控制器命令并完成 | `dmesg`、设备健康接口 |

## eMMC/SD 与 MMC 子系统：块设备上的“受管闪存”

eMMC 与 SD 都把闪存封装成块设备：MMC 子系统由主机控制器驱动（`mmc_host`）、核心层与卡驱动组成，块驱动把卡暴露成 `/dev/mmcblk0`（SD 卡同样如此）；eMMC 与 SD 的区别主要在封装、可移除性、启动/RPMB 等特性与可靠性，而不在 Linux 的块接口。`/dev/mmcblk0p1` 这类分区节点可承载 ext4、squashfs、overlay 的 upper 等任意块文件系统（第 15 章）。

eMMC 内部控制器负责 ECC、坏块管理、磨损均衡与地址映射，Linux 只看到“逻辑块”——这带来两个工程后果。其一是方便：不用自己管 UBI，ext4/overlay 直接可用。其二是**可控性交给固件**：后台垃圾回收、写缓存、异常掉电时的行为、坏块替换策略，都由厂商 FTL 决定；某些器件/固件在写缓存、掉电保护或寿命上报上并不如规格书写得理想。选型时要看厂商的掉电与寿命文档，不要只比较容量和顺序读写速度。

eMMC 的寿命与健康信息可以从 EXT_CSD 读出，Linux 的 MMC 核心把它导出为卡设备下的 sysfs 属性：`pre_eol_info` 是一个十六进制字节，`life_time` 是两个十六进制字节（`TYP_A`、`TYP_B`）；具体数值对应的寿命消耗区间与 EOL 预警等级由 JEDEC eMMC 规范与器件手册定义，内核只负责导出原始值{{src:w4-mmc-core-src}}。如果系统带 `mmc-utils`，也可以用 `mmc extcsd read <dev>` 查看更完整的 EXT_CSD 字段（工具是否可用取决于 rootfs）。另外，`erase_size`、`preferred_erase_size` 等属性有助于理解擦除粒度；`/sys/block/mmcblk0/device/name` 可以确认具体器件型号。

SD 卡与 eMMC 类似，但可移除、接触可靠性差、并非为长期固定的产品存储设计；在需要更换介质或开发阶段可以用 SD，量产设备通常选焊死的 eMMC（或更高性能的 UFS/NVMe）。`disk` 上的 `write_cache` 属性（`/sys/block/<dev>/queue/write_cache`）能告诉你内核眼中设备是否启用了易失写缓存；它显示 `write back` 并不代表设备一定保证掉电不丢，只是说明需要 `fsync`/flush 才能持久。

:::bridge[从裸机直接写 NAND 到块设备 + FTL]
裸机上写 NAND，必须自己处理页编程、擦除、ECC、坏块替换与磨损均衡；换一颗芯片还要重新验证 ECC 与坏块表。eMMC 把这些封装为 FTL，驱动只需读写逻辑块；raw NAND 上则由 UBI 接替了“坏块 + 磨损均衡”的职责。代价是抽象层越多，你能直接观测的状态越少：eMMC 的健康只能通过 EXT_CSD 等接口间接看，UBI 则把 PEB/LEB 与擦除计数暴露在 sysfs 中，各有各的可见性边界。
:::

## MTD、NAND/NOR 与 UBI：把坏块和磨损管起来

MTD 核心维护每个设备的 `mtd_info`：容量、擦除块大小 `erasesize`、写页大小 `writesize`、OOB 大小 `oobsize`、ECC 强度与 ECC 统计等，并通过 `/proc/mtd` 与 `/sys/class/mtd/mtdX/` 暴露出来{{src:w4-mtdcore-src}}。字符设备 `/dev/mtdN` 可以按页读写、按擦除块擦除，并通过 ioctl 访问 OOB、查询/标记坏块；`/dev/mtdblockN` 是前述的块模拟。MTD 的“设备树分区”在板级 DTS 的 `fixed-partitions` 中定义（或用 `mtdparts=` 启动参数），例如 bootloader、env、kernel、rootfs 等分区；DTS 方式下每个分区是一个 `partition@offset` 节点，`label` 与 `reg` 决定名字和范围。具体节点以板级 DTS 为准，不同 SoC 的 compatible 不同。

NAND 与 NOR 的差异决定了软件栈：

- **NAND**（raw NAND、SPI NAND）：页读写、擦除块大；存在坏块、位翻转，必须做 ECC；驱动通过 NAND 核心与 ECC 引擎接入 MTD，坏块表与 OOB 布局由 NAND 核心/驱动管理{{src:kernel-mtdnand}}。坏块管理、磨损均衡与 ECC 的纠错能力要匹配器件要求（以器件手册与控制器能力为准）。
- **NOR**（SPI NOR 为主）：通常按扇区擦除，读取可以随机访问，坏块问题远少于 NAND；SPI NOR 框架通过 SFDP 表自动探测容量、擦除粒度等参数，设备树里常用 `jedec,spi-nor` 兼容字符串{{src:w4-mtd-spi-nor}}。适合 bootloader、固件、环境变量与小容量数据。

**UBI** 是 NAND 上最常用的软件层：它把物理擦除块（PEB）与逻辑擦除块（LEB）分开管理，每个 PEB 头部记录擦除计数（EC header）与卷标识（VID header）；卷表把 LEB 映射到 PEB；坏块、磨损均衡、擦除计数与原子 LEB 更新都由 UBI 处理{{src:kernel-ubifs}}。UBI 的几个工程参数可以从 Kconfig 看到{{src:w4-ubi-kconfig}}：`MTD_UBI_WL_THRESHOLD` 是触发磨损均衡的最大擦除计数差（默认 4096；对寿命较短的 MLC NAND 应调低）；`MTD_UBI_BEB_LIMIT` 按每 1024 个 PEB 预留坏块（默认 20，约 1.9%）；`MTD_UBI_BLOCK` 提供只读的 `ubiblock` 块设备（适合 squashfs）；`gluebi` 用于兼容 JFFS2 等旧栈；`MTD_UBI_FASTMAP` 是减少挂接扫描时间的可选实验特性。

UBI 的观测入口主要在 sysfs：设备级有 `total_eraseblocks`、`bad_peb_count`、`reserved_for_bad`、`max_ec`（最大擦除计数）、`avail_eraseblocks`；卷级有 `name`、`type`（dynamic/static）、`reserved_ebs`、`usable_eb_size`、`corrupted`、`upd_marker` 等{{src:w4-ubi-abi}}。`max_ec` 相对器件的额定擦写次数能提示磨损进度（但不要用某一固定数字当“寿命线”）；`bad_peb_count` 增长、`corrupted`/`upd_marker` 置位、内核日志里的 UBI 错误，都是需要调查的信号。

下面是从零准备一个 UBI 设备并挂载 UBIFS 的示意流程。**`ubiformat` 会擦除整个 MTD 分区**，执行前必须确认设备号与目标板一致；命令参数随 mtd-utils 版本可能不同，先看 `--help`：

```bash title="MTD/UBI 的格式化、挂接与观测（会清空 /dev/mtd4，先确认设备）"
cat /proc/mtd
mtdinfo -a
ubiformat /dev/mtd4 -f rootfs.ubi      # 擦除 /dev/mtd4 并写入含 UBI 头的镜像
ubiattach -m 4 -d 0                     # 把 MTD4 挂接为 ubi0；也可由 ubi.mtd=4 启动参数自动完成
ubinfo -a
cat /sys/class/ubi/ubi0/{total_eraseblocks,bad_peb_count,reserved_for_bad,max_ec,avail_eraseblocks}
cat /sys/class/ubi/ubi0_0/{name,type,reserved_ebs,usable_eb_size,corrupted}
# 新建卷（若镜像中尚无）、更新卷、挂载 UBIFS 的常见命令：
# ubimkvol /dev/ubi0 -N data -s 64MiB
# ubiupdatevol /dev/ubi0_0 data.ubi
# mount -t ubifs ubi0:rootfs /mnt/root
# 只读 squashfs 可经 ubiblock：ubiblock -c /dev/ubi0_0；随后挂载 /dev/ubiblock0_0
```

如果从 raw MTD 直接挂 JFFS2，挂载源写 `mtd:name` 或 `mtdN` 即可（旧式 `/dev/mtdblockN` 只是查找设备号的兼容写法，不会真的走块缓存）{{src:w4-mtdsuper}}；但大容量 NAND 上应优先用 UBIFS/UBI，原因见第 15 章的对比。

## 启动介质、分区与布局：bootloader 之后谁读什么

启动链通常是：芯片 ROM → SPL/TPL → U-Boot → 内核 + DTB → initramfs 或根文件系统。存储介质要分别承载这些阶段：在 eMMC 上，bootloader 常放在 eMMC 的 boot 分区或用户区的前部保留区域，`boot` 分区（FAT）放内核/DTB/启动脚本，`rootfs_a`/`rootfs_b` 放 A/B 根镜像，`data` 分区放持久数据；在 raw NAND 上，bootloader、env、kernel、rootfs（UBI）各占 MTD 分区，UBI 卷再承载 rootfs 与 data；SPI NOR 则通常放 bootloader、固件与配置分区。具体布局由 SoC 启动流程、bootloader 与板级 DTS 决定，没有通用模板。

对块设备，`lsblk`、`fdisk -l`、`sfdisk -d`、`parted -s print` 可以看清分区与对齐；`lsblk -f` 显示文件系统与 UUID；挂载时优先用 `root=PARTUUID=...` 而非 `/dev/mmcblk0p2`（枚举顺序可能变化），并在 `bootargs` 里加 `rootwait` 等 eMMC 就绪。对 MTD，`cat /proc/mtd`、`mtdinfo -a`、`/sys/class/mtd/mtdX/` 给出分区与几何；内核命令行用 `ubi.mtd=<n> root=ubi0:rootfs rootfstype=ubifs` 让内核挂接 UBI 并挂载 UBIFS{{src:kernel-ubifs}}；分区来自 DTS 的 `fixed-partitions` 或 `mtdparts=`。

A/B 更新在两种介质上思路相同：升级时写**非活动槽**（块设备上的另一个 rootfs 分区，或另一个 UBI 卷），校验哈希/签名后再切换 bootloader 的活动槽；失败则回滚到旧槽；`data` 分区（或 UBI data 卷）跨槽共享，保存配置与用户数据。块设备上的 A/B 可以直接用两个 ext4 或两个 squashfs 分区；raw NAND 上可以建两个 UBI 卷放只读 squashfs/ext4（经 ubiblock 时只读）或两个 UBIFS 卷。无论哪种，**不要在活动槽上原地覆盖写**，也不要在系统运行时修改只读镜像；切换前的校验与失败的兜底路径，是 A/B 方案比“单分区原地升级”更可靠的原因。

分区对齐与粒度也值得注意：eMMC/SD 有擦除组与内部页大小，分区/文件系统块大小、`optimal_io_size` 对齐会影响 FTL 的写放大（以器件手册与 `/sys/block/<dev>/queue/optimal_io_size` 为准）；raw NAND 的 UBI 卷大小按 LEB 取整，卷的 `usable_eb_size` 会小于 `eraseblock_size`（见 `ubinfo` 与 sysfs 属性）{{src:w4-ubi-abi}}。这些都不是“格式化时随便选”的参数。

## 掉电一致性：fsync 之后还要经过什么

第 15 章讲了文件系统层：ext4 依赖 jbd2 日志与 `data=ordered`，UBIFS 依赖日志与片上索引，squashfs 只读，overlay 的持久性落在 upper。这里补上块层与设备的半段：

1. 应用 `fsync(fd)` → VFS → 文件系统 `fsync`（ext4 为 `ext4_sync_file()`）：回写数据页、等待写完成、提交相关日志事务，必要时发起 cache flush{{src:w4-fs-ext4-fsync}}。
2. 文件系统通过 `bio` 的 `REQ_PREFLUSH`/`REQ_FUA` 或 `blkdev_issue_flush()` 把“先刷缓存/写完成即持久”的要求交给块层；块层根据 `queue_limits` 中的 `BLK_FEAT_WRITE_CACHE`、`BLK_FEAT_FUA` 决定是直接下发 flush/FUA，还是用 flush 序列替代 FUA{{src:w4-blk-writeback-cache}}。
3. 驱动把 FLUSH/FUA 命令发给设备（例如 MMC 的 cache flush、NVMe 的 Flush）；设备只有真正把数据写入非易失介质并回应完成，才算兑现。设备若带易失写缓存却未正确实现 flush，或固件在掉电时丢失缓存，文件系统的 `fsync` 也无法补救。

因此“掉电一致性”的保证是一条链：应用按规定顺序 `fsync`（文件 → rename → 目录）→ 文件系统落实数据/元数据顺序 → 块层正确下发 flush/FUA → 设备实打实执行。任何一段打折，都需要在系统层补偿（例如超级电容、备用电池、只读/不可变设计、A/B 升级与校验、上电后自检与恢复）。

不同栈的侧重点：

- **ext4**：日志保证元数据一致；`data=ordered` 保证数据先于引用它的元数据落盘；`barrier=1`（默认）依赖设备正确支持 flush/FUA；`commit=5` 的窗口与延迟分配意味着未 `fsync` 的最近数据可能丢（见第 15 章）。
- **UBIFS/UBI**：UBIFS 的 journal 与 UBI 的原子 LEB 更新/擦除计数机制面向掉电设计，挂载时可重放日志恢复；但这不等于“任意写都持久”，需要持久化的数据仍要 `fsync`，而 UBI 层的擦除/写入顺序与坏块处理也依赖 NAND 驱动正确实现 ECC 与擦除。
- **squashfs**：只读，不存在写一致性；风险在“更新镜像时写坏”或“选了错误的槽”。A/B + 校验 + 回滚是它的配套。
- **eMMC/SD**：写缓存与 FTL 行为由固件决定；`write_cache` 为 `write back` 时，没有 flush 的写可能停在缓存里；量产前应做断电循环测试并与器件厂商确认掉电行为。`discard`/TRIM 或 `fstrim` 只是告诉设备哪些块不再使用，**不是安全擦除，也不保证数据被清零**，更不代表掉电安全。

:::warning[掉电测试不要只测“重启后能开机”]
“能开机”只说明引导与只读部分没坏，不代表你的配置文件、数据库或 UBI 卷在掉电后仍完整。应当对写入路径做反复断电测试（在 write/fsync/rename 的不同阶段切断电源），上电后校验数据内容、日志恢复结果与 A/B 槽选择；同时用 `fsync` 返回值、内核日志与文件系统自检确认没有隐藏错误。只读 rootfs 与 A/B 可以把“系统起不来”的风险降到很低，但用户数据分区的掉电一致性仍需单独设计。
:::

## 性能、寿命与排障观测

先确认工具是否存在——很多嵌入式 rootfs 只带 BusyBox，`iostat`、`mmc`、`mtdinfo` 未必可用；而 `/sys`、`/proc` 里的内核接口只要配置了对应子系统就存在。下面的命令集把“工具可用性”也当作第一步：

```bash title="存储栈观测：先确认工具，再看内核接口"
command -v lsblk findmnt iostat mmc mtdinfo ubinfo ubiformat 2>/dev/null
lsblk -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT 2>/dev/null || cat /proc/partitions
findmnt -T / -o TARGET,SOURCE,FSTYPE,OPTIONS
cat /sys/block/mmcblk0/queue/{scheduler,logical_block_size,physical_block_size,nr_requests,read_ahead_kb,write_cache}
cat /sys/block/mmcblk0/stat
cat /sys/block/mmcblk0/device/{name,pre_eol_info,life_time,erase_size,preferred_erase_size} 2>/dev/null
grep -E 'mmcblk0|nvme0n1' /proc/diskstats
iostat -x 1 2>/dev/null || echo "iostat 不可用：用 /sys/block/<dev>/stat 与 /proc/diskstats"
```

`/sys/block/<dev>/stat` 是**一致性快照**：17 个十进制数依次记录读/写 I/O 数、合并数、扇区数（512 字节单位）、等待毫秒数，`in_flight`、`io_ticks`、`time_in_queue`，以及 discard 与 flush 计数{{src:w4-blk-stat}}。`/proc/diskstats` 提供同类累计计数器；`iostat -x`（sysstat）只是把它们算成速率与平均延迟，并非内核必需。排队与合并的效果可以看 `read/write merges`；设备是否一直忙看 `io_ticks` 与 `in_flight`；平均等待看 `read/write ticks` 的增量（注意多请求等待时该值会按请求数累加）。

子系统相关的观测点：

| 子系统 | 观测点 | 看什么 / 何时需要调查 |
| --- | --- | --- |
| 块层/调度 | `/sys/block/<dev>/queue/scheduler`、`nr_requests`、`read_ahead_kb`、`write_cache`；`stat` 的合并数 | 调度器是否符合设备类型；合并是否在发生；设备忙但无 in-flight 可能是调度/plug 或上层阻塞 |
| eMMC/SD | `/sys/block/mmcblk0/device/{name,pre_eol_info,life_time}`；`dmesg` 的 mmc 超时/错误；`mmc extcsd read`（若可用） | 寿命/EOL 原始字节（按 JEDEC 与器件手册解释）；I/O 错误与超时；写缓存设置 |
| MTD/NAND | `/sys/class/mtd/mtdX/{type,size,erasesize,writesize,oobsize,ecc_strength,corrected_bits,ecc_failures,bad_blocks}`；`dmesg` 的 ECC 错误 | `ecc_failures`/`bad_blocks` 增长、`corrected_bits` 持续上升表示介质变差（先排除干扰与驱动问题）{{src:w4-mtdcore-src}} |
| UBI/UBIFS | `ubinfo -a`；`/sys/class/ubi/ubiX/{bad_peb_count,max_ec,avail_eraseblocks}`；卷的 `corrupted`/`upd_marker`；`dmesg` | 坏块增长、最大擦除计数接近器件寿命、卷损坏/更新标记未清；UBI attach 与 UBIFS 挂载错误 |
| NVMe | `/dev/nvme0n1`；`nvme smart-log`（若带 nvme-cli）；`dmesg` | 介质错误、温度/寿命告警、I/O 超时；块层 `stat` 的延迟与队列压力 |

:::insight[分层抽象的价值与代价]
page cache 让 `write()` 很快，块层用合并、调度与多队列把随机 I/O 整理成设备擅长的形式，FTL/UBI 把闪存的擦除、坏块与磨损藏起来——每一层都用“延迟承诺”换取性能与编程简化。代价是问题发生时要穿过更多层找证据：一次慢 I/O 可能是 page cache 回写争用、块层排队、eMMC 固件垃圾回收，或 NAND ECC 重试。分层观测（先看块层 `stat`，再看 `dmesg` 与设备/UBI 健康）比直接猜某一层更可靠。
:::

## 选型与设计取舍

| 介质 | 典型接口与内核路径 | 谁来管坏块/磨损 | 容量/成本定位 | 适合的文件系统与场景 |
| --- | --- | --- | --- | --- |
| SPI NOR | SPI → MTD | 通常无坏块问题，仍需注意擦写次数 | 小容量、成本较高 | bootloader、固件、环境变量、小配置分区；JFFS2 或只读方案 |
| raw NAND / SPI NAND | MTD（NAND + ECC） | UBI（或 JFFS2）；NAND 驱动做 ECC | 中高容量、成本敏感 | UBIFS（rootfs/data）、squashfs + ubiblock（只读）；需要 UBI 运维能力 |
| eMMC | MMC → blk-mq → 块设备 | 器件内部 FTL/控制器 | 中高容量、焊死、产品化 | ext4、squashfs、overlay + A/B；最省心的量产选择 |
| SD | MMC → blk-mq → 块设备 | 器件内部 FTL | 可移除、开发/升级方便 | FAT/ext4/squashfs；开发板、现场升级、非严苛环境 |
| NVMe | PCIe → blk-mq → 块设备 | 控制器/介质 | 高吞吐、低延迟、成本较高 | ext4 等块文件系统；边缘计算、日志/缓存/数据密集场景 |

没有一种介质在所有维度都最优：SPI NOR 适合小容量启动与固件，raw NAND 在成本敏感的中大容量上有优势，但把坏块/磨损/ECC 的复杂度留给了软件；eMMC 用 FTL 把复杂度收进器件，换来更简单的系统与更短的上市时间，但你对固件行为的控制更少；SD 适合开发与可更换场景，不适合要求高可靠的产品存储；NVMe 为高吞吐边缘计算提供 PCIe 级性能，但 BOM、功耗与散热要另算。

落到设计上，可以先定文件系统与更新策略，再选介质。只读 rootfs + overlay + A/B（squashfs + ext4/UBIFS upper + data 分区）兼顾可恢复性与可写性，是嵌入式产品的常见组合；raw NAND 上把 squashfs 放到 `ubiblock`、把可写数据放到 UBIFS 卷，避免把 FTL 假设搬错介质；eMMC 上保持分区对齐、用 `PARTUUID` 定位、用 ext4 的 `data=ordered` + 显式 `fsync` 落实持久化；对任何会掉电的系统，都要把“写非活动槽 → 校验 → 切换 → 可回滚”做成流程，而不是依赖单分区原地升级。最后，寿命与性能都要用器件手册、厂商工具与现场数据说话：`pre_eol_info`/`life_time`、UBI 的 `max_ec`/`bad_peb_count`、MTD 的 ECC 统计与块层 `stat` 只是观测入口，阈值与解释要以具体器件和系统要求为准。

:::takeaway[本章速记]
- 块设备（eMMC/SD/NVMe）走 page cache → 文件系统 → bio → blk-mq → 驱动；raw NAND/NOR 走 UBIFS/UBI（或 JFFS2）→ MTD → NAND/NOR 驱动，不经过块层。
- `bio` 描述一次 I/O（设备、扇区、页向量、标志、完成回调）；块层把它合并成 `request`，blk-mq 用每 CPU 软件队列、硬件队列与 tag 完成调度；完成顺序不由块层保证。
- `REQ_PREFLUSH`/`REQ_FUA` 与 `BLK_FEAT_WRITE_CACHE`/`FUA` 是 `fsync` 持久性在块层的落点；设备不兑现 flush，文件系统无法补救。
- eMMC/SD 用 FTL 管理坏块/磨损；eMMC 的 `pre_eol_info`、`life_time` 是 JEDEC 原始字段；MMC 块设备也接在 blk-mq 上（`mmc_mq_ops`）。
- UBI 把 PEB 映射为 LEB，负责坏块、磨损均衡与卷管理；`ubiformat`/`ubiattach`/`ubimkvol`/`ubinfo` 与 `/sys/class/ubi/*` 是基本工具与观测点；`mtdblock` 不能当可写文件系统的块设备，`ubiblock` 是只读块封装。
- 选型先看介质前提、可靠性与可维护性，再谈性能；A/B 槽 + 校验 + 回滚、显式 `fsync`、`PARTUUID`、分区对齐与掉电测试，比任何单点调参都重要。

至此，S3 系统核心机制的主线走完：从用户态的 syscall 边界，到 CPU 时间的分配、虚拟内存与页缓存、VFS 与文件系统，最后落到块层与闪存。下一阶段将进入驱动子系统：从 GPIO 与 pinctrl 开始，把驱动接回具体的板级硬件。
:::
