## 三类地址，一个常见误会

写过 STM32 DMA 的人大概都做过类似的事：把静态缓冲的地址直接写进 `DMA1_Channel1->CMAR`，因为 CPU 看到的地址、物理地址和设备看到的总线地址是同一个数。Linux 把这三个概念拆开了：MMU 把 CPU 虚拟地址映射到物理页；IOMMU 或总线桥再把物理地址翻译成设备使用的 DMA 地址；cache 则可能在 CPU 与设备之间制造可见性差异。

于是，`kmalloc()` 返回的指针“有时能给 DMA 用，有时不能”这个问题的答案并不在 `kmalloc()` 本身，而在四个条件：这块内存来自哪类分配器、是否物理连续、是否经过 DMA API 映射、以及设备是否已经拿到所有权。本章按“地址 → 分配器 → GFP → MMIO → DMA API → 示例”的顺序展开，最后给出偶发数据损坏与映射失败的排查路径。DMA 缓冲的所有权交接同样受[第 9 章 并发与同步](#/chapter/09-concurrency) 的约束；本章只强调它与 CPU 内存模型不同的一面。{{src:kernel-dma-howto}}

## 一张图：CPU 指针、物理页与总线地址

:::diagram[CPU 地址、物理地址与 DMA 地址是三种东西]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>CPU 虚拟地址</strong><span>kmalloc 的直接映射、vmalloc、ioremap、用户 VA；CPU 用指针访问</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>物理地址</strong><span>MMU 页表翻译；目标可能是 RAM 页帧，也可能是 MMIO 寄存器</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>DMA / 总线地址</strong><span>IOMMU 或总线桥翻译；由 DMA API 以 dma_addr_t 交给驱动</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>设备</strong><span>寄存器里只能写 DMA 地址；CPU 指针对它没有意义</span></div>
</div>
:::

`dma_addr_t` 是设备视角的地址，不是 CPU 指针的别名。即使某块板子上“物理地址等于 DMA 地址”，驱动也不应该把这种巧合写进代码：带 IOMMU 的平台会返回 I/O 虚拟地址（IOVA），而 32 位设备可能看到与 CPU 物理地址不同的低位地址。把 CPU 指针直接写进设备寄存器，或者在设备正在 DMA 的缓冲上做 `memcpy()`，是嵌入式驱动里最常见、也最难复现的两类错误。{{src:kernel-dma-api}}

| 地址或区域 | 谁产生 | 特点 | 能否直接用作 DMA 缓冲 |
| --- | --- | --- | --- |
| 用户虚拟地址 | `malloc()`/`mmap()` | 属于某个进程，可换页、可迁移 | 不能直接给设备；需 pin 页并由框架映射，或先用 `copy_from_user()` |
| 内核直接映射（linear map） | `kmalloc()`、页分配器 | 单次分配内物理连续，CPU 用普通指针访问 | 可以，但必须先经 DMA API 映射得到 `dma_addr_t` |
| vmalloc 区 | `vmalloc()`/`vzalloc()` | 虚拟连续，物理页可能分散 | 不能直接映射；大块软件缓冲首选，DMA 需另想办法 |
| ioremap 区 | `devm_platform_ioremap_resource()` 等 | 设备寄存器或 MMIO 窗口，不是 RAM 页 | 不能当 RAM 缓冲；用 `readl()`/`writel()` 访问 |
| DMA / 总线地址 | DMA API、IOMMU、总线桥 | 设备看到的地址，可能是 IOVA | 设备唯一应看到的地址，由 `dma_addr_t` 表示 |

## 物理页、buddy 与 slab：先理解分配器

Linux 把物理内存按 node、zone、page frame 组织。node 对应 NUMA 节点；zone 按可用性和用途划分，例如受设备寻址能力限制的 DMA 区域和普通内存区域；每个物理页对应一个 `struct page`，页大小由架构与内核配置决定。驱动不需要直接管理这些结构，但理解 zone 和页帧有助于解释 `GFP_DMA`、高地址内存与 `dma_mask` 为什么存在。{{src:kernel-mm-concepts}}

页分配器在 Linux 里采用两级策略：先尝试每 CPU 的页集（per-CPU pagesets），不够时再向 buddy 分配器申请。buddy 以 order 为单位管理 `2^order` 个连续页，空闲块按 order 挂在链表中，分配时分裂、释放时与伙伴合并；order 越大，找到连续物理页越难，内存碎片会显著增加失败概率。内存回收与 compaction 会在后台整理页，但驱动不能假设“大块连续页总能等到”。{{src:w3-physical-memory}}

驱动最常接触的是分配在这些页之上的两个接口族：`alloc_pages()` 直接得到 `struct page *`（`page_address()` 可转成 CPU 地址），适合按整页或页块使用；`kmalloc()` 则从 slab 缓存中取小块对象，`kzalloc()` 额外清零，`kmalloc_array()`/`kcalloc()` 在乘法可能溢出时更安全。需要大量同尺寸对象时，用 `kmem_cache_create()` 建专用缓存并配合 `kmem_cache_alloc()`/`kmem_cache_free()`；`kmalloc()` 背后也是类似的 slab 缓存，只是按大小分档。{{src:w3-memory-allocation}}

| 需求 | 分配接口 | 释放接口 | 物理连续 | 关键提醒 |
| --- | --- | --- | --- | --- |
| 小对象或短缓冲 | `kmalloc()`/`kzalloc()`/`kcalloc()`/`kmalloc_array()` | `kfree()` | 单次分配内连续 | `kzalloc()` 清零；数组长度注意溢出；可作 streaming DMA 的 CPU 缓冲，但要经 DMA API 映射 |
| 大量同尺寸对象 | `kmem_cache_create()` + `kmem_cache_alloc()`/`kmem_cache_zalloc()` | `kmem_cache_free()`、`kmem_cache_destroy()` | 对象内连续 | 适合高频固定尺寸；创建缓存可能失败，注意销毁时机 |
| 大块、不要求物理连续 | `kvmalloc()`/`kvzalloc()`/`kvcalloc()` | `kvfree()` | 不一定 | 先尝试 `kmalloc()`，失败再用 `vmalloc()`；不能用于原子上下文，不能直接 DMA |
| 大块、虚拟连续即可 | `vmalloc()`/`vzalloc()` | `vfree()` | 否 | 适合软件缓冲、配置表；虚拟地址连续不代表物理连续 |
| 按页或页块分配 | `alloc_pages()` | `__free_pages()` | 是（`2^order` 页） | 返回 `struct page *`；高阶分配在碎片化时容易失败；可配 `dma_map_page()` |
| 设备长期共享的缓冲 | `dma_alloc_coherent()`/`dmam_alloc_coherent()` | `dma_free_coherent()`/`dmam_free_coherent()` | 设备侧 DMA 地址连续 | 一致性由 DMA API 保证；适合描述符、状态块；见后文 |

:::note[kmalloc 的指针为什么“有时能”给 DMA 用]
能：缓冲来自 `kmalloc()` 家族、页分配器或 `kmem_cache_alloc()`，在 DMA 期间保持有效，并且通过 `dma_map_single()`/`dma_map_page()` 映射出 `dma_addr_t`；`dma_alloc_coherent()` 则是另一种专门为共享缓冲设计的分配。不能：`vmalloc()`/`vzalloc()` 的地址、栈变量、模块镜像、`ioremap()` 或 `kmap()` 返回的地址；把未经映射的 `kmalloc()` 指针或它的虚拟地址直接写进设备寄存器；以及设备尚未完成 DMA 就 `kfree()` 或 unmap 的缓冲。{{src:kernel-dma-howto}}
:::

## GFP 标志与上下文：分配器也可能睡眠

`GFP_KERNEL` 是最常用的分配标志：它允许直接回收与等待 I/O，因此**只能用于可以睡眠的进程上下文**。`GFP_ATOMIC` 不允许直接回收，在内存紧张时更容易失败，但可以在硬中断、softirq 等原子上下文使用；`GFP_NOWAIT` 类似地避免等待，适合“失败就走备用路径”的分配。`GFP_NOIO`/`GFP_NOFS` 用于避免回收时递归进入 I/O 或文件系统，现代代码更倾向于用 `memalloc_noio_save()` 一类的范围接口。{{src:w3-memory-allocation}}

几个使用细节值得记住：`kzalloc()` 等价于 `kmalloc(..., GFP_KERNEL | __GFP_ZERO)` 的零初始化版本；`kvmalloc()` 先试 `kmalloc()`、失败再退回 `vmalloc()`，因此返回的缓冲不保证物理连续，也不能在原子上下文调用；`krealloc()` 可以调整 `kmalloc()` 家族缓冲的大小，但不能用来扩大 `vmalloc()` 缓冲。`GFP_DMA`/`GFP_DMA32` 是历史遗留的“把内存放在设备可达 zone”的做法，新驱动应优先用 `dma_alloc_coherent()` 等 DMA API 来表达寻址约束，而不是自己选 zone。{{src:w3-memory-allocation}}

实践规则很简单：**在 probe 或 open 里用 `GFP_KERNEL` 提前把长期缓冲准备好，在硬中断里尽量避免分配；必须分配时用 `GFP_ATOMIC`/`GFP_NOWAIT` 并写好失败分支。** 在硬中断里调用 `kzalloc(..., GFP_KERNEL)` 或 `kvmalloc()`，轻则触发 `BUG: sleeping function called from invalid context`，重则让系统在内存压力下进入不可预期的路径。

## ioremap 与 MMIO：寄存器不是内存

设备寄存器通常出现在设备的物理地址区间里，CPU 要通过页表映射才能访问。现代平台驱动用 `devm_platform_ioremap_resource(pdev, 0)` 把设备树 `reg` 资源映射成 `void __iomem *`，失败时用 `dev_err_probe()` 处理；映射由 devres 管理，不需要再手工 `iounmap()`。旧代码里的 `platform_get_resource()` + `devm_ioremap_resource()`，或者裸 `ioremap()`/`iounmap()`，仍会见到，但新驱动应优先用托管接口。{{src:kernel-device-io}}

访问 MMIO 要使用 `readl()`/`writel()`（以及 `readb()`/`readw()`/`readq()` 等按宽度选择的版本）和 `__iomem` 标注，而不是解引用普通指针或 `memcpy()`。`readl()`/`writel()` 按内核 I/O 访问器约定处理端序与必要的 I/O 屏障；`readl_relaxed()`/`writel_relaxed()` 去掉了那些屏障，只在能证明顺序无关或会显式补屏障时使用。需要轮询设备状态时，进程上下文可用 `readl_poll_timeout()`，原子上下文则用 `readl_poll_timeout_atomic()`；前者的睡眠轮询不能用在硬中断里。{{src:kernel-device-io}}

```c title="把寄存器资源映射进来并做一次受控轮询（假设寄存器定义）"
#include <linux/io.h>
#include <linux/iopoll.h>

static int es_map_and_enable(struct platform_device *pdev)
{
	struct es_dev *priv = platform_get_drvdata(pdev);
	u32 val;
	int ret;

	/* devres 托管：probe 失败或设备 detach 时自动 unmap */
	priv->base = devm_platform_ioremap_resource(pdev, 0);
	if (IS_ERR(priv->base))
		return dev_err_probe(&pdev->dev, PTR_ERR(priv->base), "map regs failed\n");

	/* readl/writel 负责 MMIO 访问约定；不要直接解引用 __iomem 指针 */
	val = readl(priv->base + ES_REG_CTRL);
	writel(val | ES_CTRL_ENABLE, priv->base + ES_REG_CTRL);

	/* 进程上下文：可睡眠轮询。若在硬中断里，改用 readl_poll_timeout_atomic() */
	ret = readl_poll_timeout(priv->base + ES_REG_STATUS, val,
				 val & ES_STATUS_READY, 100, 100000);
	if (ret)
		return dev_err_probe(&pdev->dev, ret, "device not ready\n");

	return 0;
}
```

MMIO 与 DMA 缓冲是两回事：设备寄存器不是 RAM 页，`ioremap()` 得到的 `__iomem` 指针不能作为 `dma_map_single()` 的 CPU 地址，也不应该用 `kfree()` 释放。反过来，DMA 缓冲是普通 RAM，CPU 必须用普通指针访问，设备必须用 DMA 地址访问；两者之间靠 DMA API 建立映射与所有权协议。想理解 MMIO 与普通内存访问在屏障上的差别，可以回看[第 9 章](#/chapter/09-concurrency) 中关于 I/O 访问器的说明。{{src:kernel-device-io}}

## DMA API：两种映射，一条所有权规则

### coherent：长期共享的内存

`dma_alloc_coherent(dev, size, &dma_handle, gfp)` 同时返回 CPU 侧指针与设备侧 DMA 地址，分配的缓冲对 CPU 与设备都是“一致的”：CPU 写入后设备能读到，设备写入后 CPU 能读到，不需要显式做 cache 同步。它适合描述符环、命令/状态块、需要双方频繁共同访问的小块内存；`dma_pool` 面向大量小块 coherent 分配（例如队列描述符），`dma_alloc_attrs()` 则用于少见的属性控制。{{src:kernel-dma-api}}

coherent 内存并不免费：它可能要占用非缓存或写合并的映射，某些平台的最小分配粒度是页，分配开销也比普通 `kmalloc()` 高。因此不要让几十 KB 的包数据都用 `dma_alloc_coherent()`；把大块数据留给 streaming 映射，只用 coherent 保存控制面。用 `dmam_alloc_coherent()` 分配、`dmam_free_coherent()` 释放可以让 devres 在设备 detach 时自动回收；`dma_alloc_coherent()` 本身只能在配对释放时手动归还。分配可传播 `GFP_KERNEL`（probe 中）或 `GFP_ATOMIC`（中断上下文，尽量避免），失败返回 `NULL`。{{src:kernel-dma-api}}

### streaming：每次传输的所有权交接

`dma_map_single(dev, cpu_ptr, size, dir)` 把一段 CPU 可访问的 DMA-able 内存映射给设备，返回 `dma_addr_t`；失败时返回错误值，必须用 `dma_mapping_error(dev, dma_addr)` 检查。方向必须尽量精确：`DMA_TO_DEVICE` 表示内存到设备，`DMA_FROM_DEVICE` 表示设备到内存，`DMA_BIDIRECTIONAL` 只在确实双向时使用。传输结束后用同样的大小和方向调用 `dma_unmap_single()`；要反复使用同一缓冲而不解除映射，就在每次交接时调用 `dma_sync_single_for_cpu()`/`dma_sync_single_for_device()`。这些接口与属性标志的 v6.18 声明可在 `include/linux/dma-mapping.h` 中核对。{{src:kernel-dma-howto}}{{src:w3-dma-mapping-h}}

真正需要建立的心智模型是**所有权**：映射期间，这块缓冲归设备所有，CPU 不应读写（除了明确的双向映射）；同步或解除映射把所有权交回 CPU；交给设备之前，CPU 不能再碰。方向与所有权决定了 cache 维护由谁、在什么时候执行：在非一致（non-coherent）平台上，映射/同步/解除映射会替你做必要的 cache 操作，所以少做、错序、漏做都会变成偶发的数据损坏。{{src:kernel-dma-howto}}

| 时点 | 缓冲归谁 | CPU 可以做什么 | 设备可以做什么 |
| --- | --- | --- | --- |
| 映射前 | CPU | 读、写、初始化 | 不应 DMA |
| `DMA_FROM_DEVICE` 映射后 | 设备 | 不读不写，等同步或解除映射 | 写缓冲 |
| `DMA_TO_DEVICE` 映射后 | 设备 | 不再写，避免设备读到变化中的数据 | 读缓冲 |
| `dma_sync_single_for_cpu()` 或 `dma_unmap_single()` 后 | CPU | 读、处理、拷走 | 不应 DMA |
| `dma_sync_single_for_device()` 后 | 设备 | 不再碰 | 按方向访问 |

### dma_mask、IOMMU 与 CMA

带寻址限制的设备要先声明自己能访问多大的 DMA 地址空间：`dma_set_mask_and_coherent(dev, DMA_BIT_MASK(32))`，或对同时支持 64 位流式/一致性寻址的设备使用 `DMA_BIT_MASK(64)`；如果只需要区分，也可以用 `dma_set_mask()` 与 `dma_set_coherent_mask()` 分别设置。返回值必须检查：失败说明该设备在当前平台上无法正常 DMA，驱动应当报错、回退到 PIO 或放弃该设备，而不是继续分配。设置应发生在任何 DMA 分配或映射之前。{{src:kernel-dma-howto}}

IOMMU 是 CPU 与设备之间的另一层页表：驱动交给设备的是 IOVA，IOMMU 把它翻译成物理地址。它带来三个直接后果：`dma_map_single()` 返回的地址与 `virt_to_phys()` 不再有固定关系；`dma_map_sg()` 可以把多个分散段合并成设备看到的连续区间（返回值是映射后的段数，可能小于输入段数）；每个设备被限制在自己的映射域里，有助于隔离错误寻址。没有 IOMMU 的平台，DMA API 仍然成立，只是地址翻译与保护能力较弱。{{src:kernel-dma-howto}}

CMA（Contiguous Memory Allocator）解决的是“启动后还要拿到大块连续物理内存”的问题。它划出一片只允许可迁移页的保留区域：平时页面可以被内核使用，设备驱动申请时再把它们迁移出去；`kernel/dma/contiguous.c` 把它接入 DMA 连续分配路径，默认区域大小可通过配置和 `cma=` 等参数设定。驱动通常不需要直接调用 `cma_alloc()`，而是通过 `dma_alloc_coherent()` 等 DMA API 间接受益；需要观察 CMA 区域时可看 debugfs 下的 `cma/<name>/`（`base_pfn`、`count`、`bitmap`、`alloc`、`free`）。{{src:w3-dma-contiguous}}{{src:w3-cma-debugfs}}

### cache 一致性与 dma_* 屏障

在 CPU 与设备共享 cache line 时，即使 DMA 地址正确，也可能出现“设备写的数据被 CPU 的脏 cache line 覆盖”或“CPU 写的相邻字段被设备写回覆盖”。对 streaming 缓冲，DMA API 的映射/同步会处理 cache；对 coherent 缓冲，缓存一致性由分配保证，但描述符字段的**顺序**仍要自己保证：先填好描述符数据，再用 `dma_wmb()`（或设备要求的屏障）保证它对设备可见，最后写 doorbell；设备写回状态后，CPU 在读取前用 `dma_rmb()`。`dma_wmb()`/`dma_rmb()` 只保证双方共享内存的可见顺序，不保证 MMIO 寄存器之间的顺序；寄存器访问仍依赖 `readl()`/`writel()` 与 I/O 屏障。{{src:w3-memory-barriers}}

还要记住 cache line 共享问题并不只发生在 non-coherent 平台：如果一个结构体里既有设备写的 DMA 字段，又有 CPU 频繁写入的锁或计数器，二者落在同一 cache line 上就可能在写回时互相干扰。把 DMA 缓冲按 cache line 对齐、与 CPU 专有字段分开，往往比事后加 `dma_sync` 更有效。{{src:kernel-dma-howto}}

## 示例：devm_* 与 DMA 收发缓冲

以下骨架假设设备只有一个 MMIO 区、一个中断、一个由设备写入的 coherent 状态块，以及一对 streaming 的 RX/TX 缓冲；寄存器偏移、状态块字段、是否 32 位寻址都是**假设**，需要按数据手册替换。示例仍省略完整 probe、时钟/电源管理与并发发送队列。

```c title="DMA 资源准备：先设 mask，再分配 coherent 与流式缓冲"
struct es_dma_status {
	u32 rx_len;		/* 设备写入：本次收到的字节数 */
	u32 tx_done;		/* 设备写入：发送完成标志 */
	u32 reserved[2];
};

struct es_dev {
	struct device *dev;
	void __iomem *base;
	int irq;
	struct es_dma_status *status;	/* coherent：CPU/设备共享的状态块 */
	dma_addr_t status_dma;
	void *rx_buf;			/* streaming：CPU 地址，映射后交给设备 */
	dma_addr_t rx_dma;
	bool rx_mapped;
	void *tx_buf;
};

static int es_dma_init(struct es_dev *priv)
{
	struct device *dev = priv->dev;
	int ret;

	/* 假设设备只有 32 位 DMA 寻址能力；必须在任何分配/映射之前设置 */
	ret = dma_set_mask_and_coherent(dev, DMA_BIT_MASK(32));
	if (ret)
		return dev_err_probe(dev, ret, "no usable 32-bit DMA mask\n");

	/* coherent 状态块：CPU 用 status，设备用 status_dma */
	priv->status = dmam_alloc_coherent(dev, sizeof(*priv->status),
					   &priv->status_dma, GFP_KERNEL);
	if (!priv->status)
		return -ENOMEM;

	/* 数据缓冲来自 kmalloc 家族，稍后用 streaming API 映射 */
	priv->rx_buf = devm_kmalloc(dev, ES_RX_LEN, GFP_KERNEL);
	priv->tx_buf = devm_kmalloc(dev, ES_TX_LEN, GFP_KERNEL);
	if (!priv->rx_buf || !priv->tx_buf)
		return -ENOMEM;	/* 失败时 devres 会释放 coherent 与已分配的缓冲 */

	/* 假设：把状态块地址写进设备寄存器，之后设备才能回写状态 */
	writel(lower_32_bits(priv->status_dma), priv->base + ES_REG_STAT_LO);
	writel(upper_32_bits(priv->status_dma), priv->base + ES_REG_STAT_HI);
	return 0;
}
```

```c title="RX：DMA_FROM_DEVICE，设备写完、同步后再读，最后解除映射"
static int es_rx_start(struct es_dev *priv)
{
	dma_addr_t dma;

	if (priv->rx_mapped)
		return -EBUSY;

	/* 设备写内存：DMA_FROM_DEVICE。映射前 CPU 不应写 rx_buf */
	dma = dma_map_single(priv->dev, priv->rx_buf, ES_RX_LEN, DMA_FROM_DEVICE);
	if (dma_mapping_error(priv->dev, dma))
		return -ENOMEM;	/* 映射失败：buffer 仍归 CPU，不能启动设备 */

	priv->status->rx_len = 0;
	dma_wmb();		/* 清状态先于门铃；只保证共享内存顺序，不替代 MMIO 顺序 */
	writel(lower_32_bits(dma), priv->base + ES_REG_RX_ADDR_LO);
	writel(upper_32_bits(dma), priv->base + ES_REG_RX_ADDR_HI);
	priv->rx_dma = dma;
	priv->rx_mapped = true;
	writel(ES_CTRL_RX_START, priv->base + ES_REG_CTRL);
	return 0;
}

/* 在 IRQ 线程（进程上下文）里调用；不能在硬中断里做同步/睡眠操作 */
static void es_rx_done(struct es_dev *priv)
{
	u32 len;

	if (!priv->rx_mapped)
		return;

	dma_rmb();		/* 读设备写入的 coherent 状态前先建立顺序 */
	len = priv->status->rx_len;
	if (len > ES_RX_LEN)
		len = ES_RX_LEN;	/* 设备/固件给出异常值时截断 */

	/* 取回所有权之后，CPU 才能读设备写进 rx_buf 的内容 */
	dma_sync_single_for_cpu(priv->dev, priv->rx_dma, ES_RX_LEN, DMA_FROM_DEVICE);
	es_process_rx(priv, priv->rx_buf, len);	/* 只读；若上层要长期持有，先拷走 */
	dma_unmap_single(priv->dev, priv->rx_dma, ES_RX_LEN, DMA_FROM_DEVICE);
	priv->rx_mapped = false;

	/* 重新布置下一轮接收；失败时保留 rx_mapped=false，由复位/重试路径处理 */
	if (es_rx_start(priv))
		dev_warn_ratelimited(priv->dev, "re-arm RX failed\n");
}
```

```c title="TX：DMA_TO_DEVICE，超时先停设备再 unmap"
static int es_tx_send(struct es_dev *priv, const void *data, size_t len)
{
	dma_addr_t dma;
	unsigned long timeout;

	if (!len || len > ES_TX_LEN)
		return -EINVAL;

	/* 设备读内存：先由 CPU 写完，再以 DMA_TO_DEVICE 映射 */
	memcpy(priv->tx_buf, data, len);
	dma = dma_map_single(priv->dev, priv->tx_buf, len, DMA_TO_DEVICE);
	if (dma_mapping_error(priv->dev, dma))
		return -ENOMEM;

	priv->status->tx_done = 0;
	dma_wmb();
	writel(lower_32_bits(dma), priv->base + ES_REG_TX_ADDR_LO);
	writel(upper_32_bits(dma), priv->base + ES_REG_TX_ADDR_HI);
	writel(len, priv->base + ES_REG_TX_LEN);
	writel(ES_CTRL_TX_START, priv->base + ES_REG_CTRL);

	timeout = jiffies + msecs_to_jiffies(ES_TX_TIMEOUT_MS);
	while (!READ_ONCE(priv->status->tx_done)) {
		if (time_after(jiffies, timeout)) {
			/* 必须先让设备停止访问内存，再在下面 unmap；顺序反了就是 UAF/损坏 */
			es_abort_tx(priv);
			break;
		}
		usleep_range(100, 200);	/* 教学简化；真实驱动用完成量/IRQ，不在原子上下文睡 */
	}

	/* 无论成功还是超时，只有设备不再访问后，才把所有权还给 CPU */
	dma_unmap_single(priv->dev, dma, len, DMA_TO_DEVICE);
	return READ_ONCE(priv->status->tx_done) ? 0 : -ETIMEDOUT;
}
```

```c title="remove：先让设备停，再解映射；devres 最后才释放内存"
static void es_remove(struct platform_device *pdev)
{
	struct es_dev *priv = platform_get_drvdata(pdev);

	/* 1. 停掉设备 DMA 与中断源；2. 等可能仍在运行的 IRQ 线程结束 */
	es_hw_quiesce(priv);
	devm_free_irq(&pdev->dev, priv->irq, priv);

	/* 3. 仍在映射中的 RX 缓冲要先 unmap；之后 devres 才释放 rx_buf */
	if (priv->rx_mapped) {
		dma_unmap_single(priv->dev, priv->rx_dma, ES_RX_LEN, DMA_FROM_DEVICE);
		priv->rx_mapped = false;
	}
	/* TX 的 unmap 在发送完成/超时路径完成；真实驱动须等所有在途 TX 结束 */
	/* status 由 dmam_alloc_coherent 托管，会在 detach 时自动释放 */
}
```

这段示例刻意把“谁拥有缓冲”落在每个函数上：`es_rx_start()` 映射成功后才写地址寄存器并启动，映射失败时缓冲仍归 CPU；`es_rx_done()` 先同步取回所有权再读，读完解除映射；`es_tx_send()` 的 CPU 写入发生在映射之前，超时路径先停设备再 unmap；`es_remove()` 先停硬件与中断，再解除 RX 映射，最后让 devres 释放内存。真实的 probe 还应遵守与[第 8 章](#/chapter/08-interrupts) 相同的顺序：拿到寄存器、设置 DMA mask、分配缓冲、注册中断，最后才启动 RX；若启动失败，按相反顺序回滚。

## 排障：偶发损坏、映射失败与泄漏

**偶发数据损坏或错位。** 先确认设备拿到的是 `dma_addr_t`，不是 CPU 虚拟地址；再确认方向与所有权：设备写（`DMA_FROM_DEVICE`）的缓冲是否在设备拥有期间被 CPU 改写？CPU 是否在没有 `dma_sync_single_for_cpu()`/unmap 的情况下读了设备刚写的数据？超时或取消路径是否在设备仍可能 DMA 时就 `dma_unmap_single()`/`kfree()`？`dma_alloc_coherent()` 的缓冲是否被误当成普通内存释放？如果这些都对，再查 cache line 共享：DMA 缓冲是否和 CPU 频繁写的字段落在同一 cache line？最后检查 `dma_wmb()`/`dma_rmb()` 是否用在了正确的门铃/状态位置。{{src:kernel-dma-api}}{{src:kernel-dma-howto}}

**DMA 映射失败或 `dma_alloc_coherent()` 返回 NULL。** 先看 `dma_set_mask_and_coherent()` 是否在分配前调用并检查了返回值；32 位设备却声明了 64 位 mask，或反过来，都可能让映射失败或得到不可用地址。再看内存压力与碎片：高阶页分配在运行久了以后可能失败；需要大块连续 DMA 时，是否配置了足够的 CMA，`cma=` 与 reserved-memory 是否符合板级需要？可以用 debugfs 的 `cma/<name>/` 查看 `count`、`bitmap` 与分配情况。`dma_map_single()` 的返回值一定要用 `dma_mapping_error()` 判断，不能只判 `NULL`（`dma_addr_t` 是整数）。{{src:w3-cma-debugfs}}

**映射泄漏与驱动调试。** 开了 `CONFIG_DMA_API_DEBUG` 的内核默认会在 debugfs 的 `dma-api/` 下提供 `error_count`、`dump`、`all_errors`、`num_errors`、`driver_filter` 等入口：`dump` 列出当前未解除的映射，`error_count` 统计重复 unmap、方向不一致、泄漏等错误，`driver_filter` 可以只关注某个驱动。默认只打印第一个错误以避免刷屏；需要看全量时再写 `all_errors`。启动参数 `dma_debug=off` 可关闭调试，`dma_debug_driver=` 可指定关注的驱动。这些检查会带来开销，适合在调试内核与压力测试里开启，而不是量产配置。{{src:kernel-dma-api}}

```bash title="DMA 与 CMA 的调试入口（需对应内核配置与 debugfs）"
# 需要 CONFIG_DMA_API_DEBUG；debugfs 通常挂在 /sys/kernel/debug
ls /sys/kernel/debug/dma-api/
cat /sys/kernel/debug/dma-api/error_count
cat /sys/kernel/debug/dma-api/dump

# 只看某个驱动（写入驱动名；启动时也可用 dma_debug_driver=<name>）
echo es_event > /sys/kernel/debug/dma-api/driver_filter

# CMA 区域名称取决于 reserved-memory / cma= 配置
ls /sys/kernel/debug/cma/
cat /sys/kernel/debug/cma/*/count
```

如果 `dma-api/dump` 显示某个映射始终没有解除，先回到驱动的错误路径检查：map 成功之后，哪些 `return` 绕过了 unmap？probe 中先启动 RX 再注册中断，注册失败时是否反而需要先停 RX？把“成功路径”和“失败路径”画成同一张图，通常就能找到泄漏点。

## 设计取舍：把 DMA 当所有权协议，而不是地址转换

coherent 与 streaming 的划分不是 API 风格问题，而是内存语义问题：coherent 缓冲适合双方共同读写、生命周期较长的控制面，省去 cache 同步但可能昂贵；streaming 缓冲适合数据面，映射/同步成本可以摊销在每次传输，换来缓存友好与更大的可用缓冲。不要为了省一次 `dma_map_single()` 就把包缓冲改成永久 coherent，也不要在描述符这种小块共享内存上反复 map/unmap。IOMMU 会改变 `dma_addr_t` 与物理地址的关系、可能合并 scatterlist 并增加隔离，但不应改变驱动对所有权与映射配对的写法；CMA 为大块连续分配提供了退路，却不是通用分配器，也不应被当作“内存不够就多留一点”的万能开关。

:::bridge[从 STM32 的 DMA 配置到 Linux DMA API]
裸机里你通常会：放一个静态/对齐缓冲，把它的地址写进 DMA 寄存器，按数据手册决定要不要 `SCB_CleanDCache_by_Addr()`/`InvalidateDCache_by_Addr()`，然后等完成标志。Linux 保留了这些物理事实：设备总要有地址、方向、cache 与所有权；但它把“地址转换、cache 维护、IOMMU 映射、映射合法性检查”收进 DMA API。你不再算地址，而是声明：这块缓冲是谁的、设备要读还是写、何时交还 CPU、何时释放。把这条所有权链写对，比记住某个 SoC 的 DMA 寄存器更有长期价值。
:::

:::insight[为什么 DMA API 要分清两种映射]
如果所有缓冲都靠“每次手动 flush/invalidate”，一个遗漏就会变成只在特定 cache 状态出现的偶发错误；如果所有缓冲都按 coherent 处理，数据面的内存与性能成本又太高。coherent 用长期一致的映射换简单，streaming 用明确的交接点换效率——映射、同步、解除映射都是所有权转移点，也是 cache 维护发生的位置。API 把这些点显式化，正是为了让“谁在什么时候可以访问”成为代码里能审查的事实。
:::

:::warning[把虚拟地址写进设备寄存器，是最常见也最难查的 DMA 错误]
`kmalloc()` 返回的是 CPU 虚拟地址；`vmalloc()` 的虚拟地址连物理连续都不保证；`ioremap()` 返回的是 MMIO 映射。设备寄存器需要的是 `dma_addr_t`，必须由 `dma_map_single()`/`dma_map_page()` 或 `dma_alloc_coherent()` 得到。另一个同样致命的错误是“unmap 太早”：设备还在写，CPU 已经 unmap 并复用/释放缓冲，结果是一次无法稳定复现的数据损坏或 IOMMU fault。检查 `dma_mapping_error()`，并且让每一次 map 都有且只有一条配对的 unmap 路径。
:::

:::takeaway[本章速记]
- CPU 虚拟地址、物理地址、DMA 地址是三件事：设备只认 `dma_addr_t`，它来自 DMA API，不是 `virt_to_phys()` 的别名。
- `kmalloc`/页分配器的小块内存要经 streaming DMA 映射；`vmalloc`、栈、模块镜像、`ioremap` 不能直接 DMA；大块连续需求考虑 `dma_alloc_coherent()` 与 CMA。
- GFP 标志表达“能不能睡、能不能等回收”：`GFP_KERNEL` 只能进程上下文，硬中断里用 `GFP_ATOMIC`/`GFP_NOWAIT` 或提前分配。
- coherent 用于共享描述符/状态；streaming 每次交接所有权：映射后设备拥有，同步/unmap 后 CPU 才可访问，方向与大小必须配对。
- 先设 `dma_mask` 并检查返回值；用 `dma_mapping_error()`、`dma_wmb()`/`dma_rmb()`、`CONFIG_DMA_API_DEBUG` 与 CMA debugfs 找问题。
- 下一章转向时间与电源：驱动何时被唤醒、如何延时、时钟与电源怎样按正确顺序开关，以及 runtime PM 的引用计数如何避免悬空访问。
:::
