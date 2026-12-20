`ip link set eth0 up` 成功，`ethtool eth0` 显示 `Link detected: yes`，但 `ping` 网关就是没有回音——这是嵌入式网络 bring-up 最常见的现场。裸机时代的排查习惯是直接翻 MAC 寄存器；在 Linux 里，同一个现象可能来自 PHY 没有协商、qdisc 把包挡住、NAPI 来不及收、`sk_buff` 所有权写错、DSA tag 不匹配，或者只是路由没配。要定位它，得先知道一个帧在 TX 和 RX 两条路径上分别经过谁，以及每个交界处谁拥有那个 `sk_buff`。

本章主线只有两条：一个以太网帧从 socket 发出，经 qdisc 进入 `ndo_start_xmit()`；另一个帧从 PHY 进入内存，经硬中断、NAPI 和 `netif_receive_skb()` 交给协议栈。围绕这两条路径，我们再看 `sk_buff` 的所有权规则、一个最小 `net_device` 的骨架、PHY/phylib 与 DSA 的分层，最后把观测点对到具体工具上。[第 23 章 Wi‑Fi 子系统](#/chapter/23-wifi)会把同样的框架延伸到无线。

## 一张图先建立坐标

Linux 用一个 `struct net_device` 表示每一个网络接口：物理网口、VLAN、bridge、tun、veth 都是。协议栈不直接调用硬件，它调用 `net_device` 上挂的 `net_device_ops`；驱动也不直接和 TCP/IP 对话，它把帧封装成 `sk_buff`，通过 NAPI、qdisc 和 `netif_receive_skb()` 与内核交换。`net_device` 与 `sk_buff` 就是这条边界上的两个核心对象{{src:kernel-net-kapi}}{{src:kernel-networking}}。

:::diagram[一个帧的 TX 与 RX：驱动只占路径中的两小段]
<div class="flow">
  <div class="flow-node"><span class="flow-step">TX 01</span><strong>socket</strong><span>sendmsg → TCP/UDP/IP 封包</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">TX 02</span><strong>qdisc</strong><span>入队、调度、限速、再出队</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">TX 03</span><strong>ndo_start_xmit</strong><span>驱动接管 skb，映射 DMA</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">TX 04</span><strong>MAC → PHY</strong><span>成帧、编码、上线缆</span></div>
</div>
<div class="flow">
  <div class="flow-node"><span class="flow-step">RX 01</span><strong>PHY → MAC</strong><span>帧写入 DMA 缓冲</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">RX 02</span><strong>硬中断</strong><span>只做遮蔽与 napi_schedule</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">RX 03</span><strong>NAPI poll</strong><span>budget 内收包、建 skb</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">RX 04</span><strong>netif_receive_skb</strong><span>协议栈分发、GRO 合并</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">RX 05</span><strong>socket 队列</strong><span>read/recvmsg 取走</span></div>
</div>
:::

把这张图按“谁实现”拆开，可以避免把驱动写成半套协议栈：

| 层次 | 主要对象或入口 | 驱动作者要做什么 |
| --- | --- | --- |
| 传输层与网络层 | `sock`、TCP/UDP、IP、邻居子系统 | 基本不用管，但别破坏 `skb->dev`、`skb->protocol` 等元数据 |
| qdisc | `Qdisc`、`netdev_queue` | 声明队列数与卸载特性，硬件满时正确停队列 |
| net_device | `net_device_ops` | 实现 `ndo_open`、`ndo_stop`、`ndo_start_xmit` 等回调 |
| NAPI 与 RX | `napi_struct`、poll 回调 | 硬中断只调度，poll 内建 skb 并交栈 |
| PHY | `phy_device`、`mii_bus` | 连接 PHY 并响应链路变化，或使用 phylink |
| 交换机 | `dsa_switch_ops` 与 tagger | 注册 DSA switch，实现端口操作与 tag 约定 |

注意表里没有“TCP 校验和”和“路由选择”这两行——它们属于协议栈。驱动把“包长什么样、何时能发、何时收完”讲清楚就够了。这也是后面排障时划分责任田的依据：一个 RX 丢包计数来自驱动，一个 TCP 重传来自网络层，两者不该混在一起猜。

## 发送路径：socket → qdisc → ndo_start_xmit

一个 `send()` 在 socket 层变成 `sk_buff`，经过 TCP/UDP 与 IP 层后，最终调用 `dev_queue_xmit()`，进入 `net/core/dev.c` 的 `__dev_queue_xmit()`。这个函数先按 `skb` 与设备选择发送队列（`netdev_queue`），取出该队列挂着的 qdisc；如果 qdisc 有 `enqueue`，就调用 `__dev_xmit_skb()`，让 `skb` 先在 qdisc 里排队，再由 `__qdisc_run()`、`dequeue_skb()` 和 `sch_direct_xmit()` 依次取出；如果设备是“无队列”类型，则直接进入 `dev_hard_start_xmit()`{{src:w6-net-dev-c}}{{src:w6-sch-generic-c}}。

这条路径说明了一件重要的事：**驱动入口不是 socket 的直接下游**。在 `ndo_start_xmit()` 之前，包可能已经在 qdisc 里等待过，也可能被 qdisc 限速、整形、重新排队或丢弃。`tc qdisc show dev eth0` 查看当前 qdisc，`tc -s qdisc show dev eth0` 查看 backlog、drops、requeues 等计数；`ip link` 输出里的 `qlen` 是该设备的队列长度。Linux 的默认 qdisc 取决于内核配置和发行版（常见的有 `fq_codel`、`mq` 等），不要在代码里假设它一定是某个固定算法{{src:man7-tc}}{{src:man7-ip}}。

发送侧最后一个交界是 `dev_hard_start_xmit()`：它把经过 `validate_xmit_skb()` 处理后的 `skb`（可能已做 GSO 分段、校验和或 VLAN 卸载）逐个交给 `netdev_start_xmit()`，后者调用驱动的 `ndo_start_xmit(skb, dev)`{{src:w6-net-dev-c}}。驱动此时通常处于关 BH 的上下文，不能睡眠，也不应做耗时拷贝；`skb->data` 指向链路层首部，需要 DMA 映射就调用 `dma_map_single()`，映射失败必须有明确的丢包与计数路径{{src:kernel-dma-api}}。

返回值只有两个在 v6.18 中仍然存在：`NETDEV_TX_OK` 表示“驱动已接管这个 `skb`”，`NETDEV_TX_BUSY` 表示“没有接管”。`NETDEV_TX_BUSY` 的语义很容易踩坑：协议栈会把 `skb` 留给自己重试，所以驱动既不能释放它，也不该在队列未停时轻易返回 BUSY；内核文档明确建议，返回 BUSY 之前应先停止队列{{src:w6-netdev-h}}。这与 RX 侧的 `netif_receive_skb()` 一样，是“所有权跨越函数边界”的典型约定。

:::warning[NETDEV_TX_OK 不等于“已经上线”]
`NETDEV_TX_OK` 只表示驱动接管了 `skb` 的释放责任。若 DMA 映射失败，驱动可以在释放 `skb` 后返回 `NETDEV_TX_OK`，并自行增加 `tx_dropped`；若返回 `NETDEV_TX_BUSY`，则绝不能释放 `skb`。另外，DMA 发送要等硬件完成才能释放缓冲区，不能因为 `ndo_start_xmit()` 返回了就立刻 `dev_kfree_skb_any()`。
:::

下面的骨架展示了一个 DMA 发送与完成回收的闭环。省略了寄存器、门铃、锁与环形队列回绕，保留的是所有权和错误路径；实际驱动要按数据手册补齐内存屏障与描述符格式。

```c title="drivers/net/ethernet/demo/demo_main.c（发送路径，简化）"
/* 假设 tx_ring / tx_skb 已分配，dma_dev 指向供 DMA 使用的 struct device */
static netdev_tx_t demo_start_xmit(struct sk_buff *skb, struct net_device *ndev)
{
	struct demo_priv *priv = netdev_priv(ndev);
	struct demo_tx_desc *desc;
	dma_addr_t dma;

	if (!priv->tx_free) {
		netif_stop_queue(ndev);          /* 先停队列，再告诉栈“我没接” */
		return NETDEV_TX_BUSY;
	}

	dma = dma_map_single(priv->dma_dev, skb->data, skb->len, DMA_TO_DEVICE);
	if (dma_mapping_error(priv->dma_dev, dma)) {
		ndev->stats.tx_dropped++;
		dev_kfree_skb_any(skb);          /* 已经接管，失败由驱动释放 */
		return NETDEV_TX_OK;
	}

	desc = &priv->tx_ring[priv->tx_head];
	desc->addr = dma;
	desc->len = skb->len;
	priv->tx_skb[priv->tx_head] = skb;   /* TX 完成前，skb 仍归驱动 */
	priv->tx_free--;
	dma_wmb();                           /* 先写描述符，再通知硬件（doorbell 省略） */
	demo_kick_tx(priv);

	if (!priv->tx_free)
		netif_stop_queue(ndev);
	return NETDEV_TX_OK;
}

/* 由 TX 完成中断或 NAPI poll 的清理分支调用；idx 是已完成描述符下标 */
static void demo_tx_complete_one(struct demo_priv *priv, unsigned int idx)
{
	struct sk_buff *skb = priv->tx_skb[idx];

	dma_unmap_single(priv->dma_dev, priv->tx_ring[idx].addr,
			 skb->len, DMA_TO_DEVICE);
	priv->tx_skb[idx] = NULL;
	priv->tx_free++;
	dev_consume_skb_any(skb);            /* 成功发送：consume 而非 drop */
	netif_wake_queue(priv->ndev);
}
```

这里有两个对称关系要记牢：`dma_map_single()` 与 `dma_unmap_single()` 成对，`netif_stop_queue()` 与 `netif_wake_queue()` 成对；`dev_consume_skb_any()` 用于“成功发送后回收”，`dev_kfree_skb_any()` 用于“丢包或失败”。两者都会释放 `skb`，区别在于 `consume` 不会把这次释放计成 drop，便于 `ip -s link` 与 `dropwatch` 一类工具给出可信的丢包数字{{src:w6-netdev-h}}。如果完成回收发生在 NAPI poll 里，还可以用 `napi_consume_skb(skb, budget)` 批量回收，减少每包开销{{src:w6-skbuff-h}}。

## 接收路径：硬中断只负责叫醒 NAPI

RX 的方向反过来：PHY 把线缆上的信号解成帧，MAC 把它写进驱动预先准备好的 DMA 缓冲，然后拉高中断。硬中断处理程序应该极短：它只做“屏蔽该队列中断、调度 NAPI”，真正收包在软中断的 NAPI poll 里完成。内核文档给出的惯用模式是先 `napi_schedule_prep()`，再屏蔽中断，最后 `__napi_schedule()`，避免“调度完成后又被新中断抢占”的竞态{{src:kernel-napi}}。

调用链是：硬中断 → `napi_schedule()` → `NET_RX_SOFTIRQ` 的 `net_rx_action()` → `napi_poll()` → `__napi_poll()` → 驱动的 `poll(napi, weight)`。在 v6.18 的 `__napi_poll()` 中，`weight` 就是 `napi->weight`；如果驱动返回的工作量达到 `weight`，NAPI 会继续被轮询而不必等待新中断；如果返回小于 `weight`，驱动应在 `poll()` 末尾调用 `napi_complete_done()` 归还所有权，再重新打开中断。默认权重 `NAPI_POLL_WEIGHT` 在 v6.18 中是 64，`netif_napi_add()` 用的就是这个默认值，需要不同的批量才用 `netif_napi_add_weight()`{{src:w6-netdev-h}}{{src:kernel-napi}}。

:::warning[预算耗尽的边界情形]
如果 `poll()` 恰好处理完所有包、工作量也正好等于 `budget`，驱动不能“既调用 `napi_complete_done()` 又让核心以为还有活”。文档要求此时要么不调用 `napi_complete_done()`，让 NAPI 再被轮询一次，要么返回 `budget - 1`。`budget` 还可能为 0（核心只想处理 TX 完成），此时不要调用 `napi_complete_done()`，也不要用 page pool 或 XDP 相关 API{{src:kernel-napi}}。
:::

`netif_napi_add()` 只是登记，NAPI 初始处于 disabled 状态；`napi_enable()`/`napi_disable()` 在 `ndo_open()`/`ndo_stop()` 中管理生命周期。它们不是幂等操作，重复 `napi_disable()` 可能永久等待所有权；禁用后的 NAPI 不能再被调度，而 `napi_disable()` 只等待所有权释放，并不等待 `poll()` 退出，所以 `poll()` 调用 `napi_complete_done()` 之后不要再访问设备私有数据{{src:kernel-napi}}。

在 `poll()` 内部，驱动从 RX 环取出描述符，确认状态与长度，分配 `skb`，把数据放入，再交给上层。常见路径是 `napi_alloc_skb()` 分配、`skb_put_data()` 填充、`eth_type_trans()` 设置 `skb->protocol` 并去掉以太网头，最后 `napi_gro_receive()` 进 GRO 与协议栈；`netif_receive_skb()` 则是绕过 GRO 的直接入口。无论走哪条，调用之后 `skb` 归协议栈所有，驱动不能再写它、也不能提前释放它{{src:kernel-skbuff}}{{src:w6-skbuff-h}}。

```c title="drivers/net/ethernet/demo/demo_main.c（RX 中断与 NAPI poll，简化）"
static irqreturn_t demo_irq(int irq, void *data)
{
	struct demo_priv *priv = data;

	if (napi_schedule_prep(&priv->napi)) {
		demo_mask_rx_irq(priv);          /* 先屏蔽，再调度 */
		__napi_schedule(&priv->napi);
	}
	return IRQ_HANDLED;
}

/* RX 环缓冲用 dma_alloc_coherent() 预分配；这里省略 page_pool 与重填失败处理 */
static int demo_poll(struct napi_struct *napi, int budget)
{
	struct demo_priv *priv = container_of(napi, struct demo_priv, napi);
	int work = 0;

	while (work < budget && demo_rx_ready(priv)) {
		unsigned int len = demo_rx_len(priv);
		struct sk_buff *skb;

		skb = napi_alloc_skb(napi, len);
		if (!skb) {
			priv->ndev->stats.rx_dropped++;
			demo_rx_rearm(priv);
			break;
		}
		skb_put_data(skb, priv->rx_buf, len);   /* 拷贝出帧数据 */
		priv->ndev->stats.rx_packets++;
		priv->ndev->stats.rx_bytes += len;
		skb->protocol = eth_type_trans(skb, priv->ndev);
		napi_gro_receive(napi, skb);            /* 交栈：此后不再属于驱动 */
		work++;
		demo_rx_rearm(priv);                    /* 重新让硬件拥有该缓冲 */
	}

	if (work < budget && napi_complete_done(napi, work))
		demo_enable_rx_irq(priv);
	return work;
}
```

这段代码里有三个容易忽略的细节。第一，`napi_alloc_skb()` 可以在 NAPI/软中断上下文使用，避免在原子上下文里走可能睡眠的分配路径；第二，`eth_type_trans()` 会 `skb_pull()` 掉以太网头，所以传给它的 `len` 必须包含完整帧（不含 FCS；若硬件不剥 FCS，驱动要先裁剪）；第三，如果驱动用流式 DMA 映射（`dma_map_single(..., DMA_FROM_DEVICE)`）而不是 coherent 缓冲，那么必须在 CPU 读数据前 `dma_unmap_single()`，否则会读到旧缓存或违反所有权约定{{src:kernel-dma-api}}。

:::bridge[从裸机“中断里收一包”到 NAPI 批量收包]
裸机上常见的写法是：中断来了，读一个描述符，处理一个包，清中断，返回。逻辑上 Linux 也读描述符、也清中断，但把“处理多少包”的控制权交给了 NAPI 的 budget：硬中断只负责把设备排进 polling 列表，软中断在预算内批量处理，并可在高负载时连续轮询。你要迁移的不是描述符格式，而是“中断要短、批量有上限、缓冲所有权要交出去”这三条纪律。
:::

## sk_buff：元数据与缓冲区分离，所有权必须唯一

`struct sk_buff` 本身不存包数据，它只保存元数据；真正的数据在 `skb->head` 指向的缓冲区里。缓冲区按 `headroom | data | tailroom | skb_shared_info` 切分：`skb_reserve()` 把 `data` 和 `tail` 往后推，为下层首部预留空间；`skb_put()` 从尾部扩展数据；`skb_push()` 在头部前插；`skb_pull()` 从头部移除。`skb_shared_info` 放在缓冲区末尾，记录 page frags、`frag_list` 与 `dataref`，因此 `skb_put()` 绝不能越过 `skb->end` 去覆盖它{{src:kernel-skbuff}}{{src:w6-skbuff-h}}。

`sk_buff` 的复制语义是网络栈性能设计的关键。`skb_clone()` 只复制一份 `struct sk_buff` 元数据，数据缓冲区共享，并增加 `skb_shared_info.dataref`；`pskb_copy()` 复制线性区（通常是各层首部），仍共享 page frags；`skb_copy()` 连数据带 frags 完整复制。改首部而载荷很大时用 `pskb_copy()`，多个消费者只读时用 `skb_clone()`，只有确实需要独立可写副本时才用 `skb_copy()`。判断“能不能直接改”的函数是 `skb_cloned()` 与 `skb_shared()`：前者看数据区是否被克隆，后者看 `skb->users` 是否大于 1。注意 `skb->users` 是 `sk_buff` 结构本身的引用计数，`dataref` 才是数据缓冲区的引用计数，两者不是一回事{{src:kernel-skbuff}}{{src:w6-skbuff-h}}。

| 操作 | 复制什么 | 共享什么 | 典型用途 |
| --- | --- | --- | --- |
| `skb_clone()` | 新 `sk_buff` 元数据 | 全部数据与 frags | 抓包、多播、只读旁路 |
| `pskb_copy()` | 线性区（首部） | page frags 载荷 | 需要改首部但不想拷载荷 |
| `skb_copy()` | 线性区与所有 frags | 无 | 需要独立可写副本 |
| `skb_reserve()` | 不复制，只移动指针 | 同一缓冲区 | 为 L2/L3 首部预留 headroom |

更关键的规则是**所有权**。RX 路径中，驱动分配 `skb` 并填好数据后，把 `skb` 交给 `netif_receive_skb()` 或 `napi_gro_receive()`，所有权就转移给协议栈；驱动此后既不能 `kfree_skb()`，也不能复用 `skb->data` 指向的空间。TX 路径中，协议栈把 `skb` 交给 `ndo_start_xmit()`：返回 `NETDEV_TX_OK` 后归驱动，返回 `NETDEV_TX_BUSY` 后仍归协议栈。若驱动把 `skb` 挂进自己的 TX 环，就要在硬件完成时再释放；常见错误是 `xmit` 返回 OK 后马上释放，或者 DMA 还在读时就把 `skb` 交给别的消费者。

释放 `skb` 还要看上下文。`kfree_skb()`/`consume_skb()` 不允许在硬中断或关中断的上下文调用；内核为此提供 `dev_kfree_skb_irq()`、`dev_consume_skb_irq()`、`dev_kfree_skb_any()`、`dev_consume_skb_any()` 四组 helper。NAPI 的 `poll()` 上下文可用 `napi_consume_skb()` 批量回收。把“成功发送”也走 `kfree_skb()` 会让 drop 计数虚高；把“丢包”走 `consume` 则会把丢包藏掉{{src:w6-netdev-h}}{{src:w6-skbuff-h}}。

:::insight[为什么 sk_buff 要拆成元数据与数据]
如果每次抓包、转发、多播都要复制整包，网络栈会在拷贝上耗尽 CPU。把 `sk_buff` 元数据与数据缓冲区分开，并用 `dataref` 管理共享，就能让多个消费者只读同一份载荷；代价是任何想改数据或首部的代码都必须先判断共享状态，必要时做 copy-on-write。这种“读时共享、写时复制”的取舍贯穿整个网络栈，也是 `skb_clone()` 与 `pskb_copy()` 存在的原因。
:::

最后提醒“保留字段”的边界：`skb->cb` 是每层都可以复用的控制缓冲区，除非某层明确约定，否则不要把驱动私有状态长期塞进去；`skb_shared_info` 在所有克隆之间共享，修改其字段要理解含义；`skb->dev`、`skb->protocol`、`skb->mac_header` 等元数据在协议栈里有既定语义，驱动不应在交栈后改写。把这些字段当成“别人家的寄存器”，能避开大量难以复现的丢包与内存破坏。

## 一个最小 net_device：注册、open 与 NAPI 生命周期

一个以太网驱动的最小骨架通常由 `alloc_etherdev()` 分配 `net_device` 与私有数据、`SET_NETDEV_DEV()` 绑定父设备、`netif_napi_add()` 登记 NAPI、`register_netdev()` 注册设备、`ndo_open()`/`ndo_stop()` 管理启停，最后在移除时 `unregister_netdev()` 并 `free_netdev()`。`alloc_etherdev()` 已经调用 `ether_setup()`，并把设备名设为 `eth%d`、MTU 设为以太网默认值，所以驱动只需要补齐自己的 ops、私有字段和硬件初始化{{src:w6-net-dev-c}}{{src:kernel-net-kapi}}。

:::diagram[net_device 与 NAPI 的生命周期]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>alloc_etherdev</strong><span>分配 net_device 与私有数据</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>netif_napi_add</strong><span>登记 poll；此时 NAPI 仍 disabled</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>register_netdev</strong><span>接口出现，等待 ip link set up</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>ndo_open</strong><span>napi_enable、request_irq、开队列</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>ndo_stop / remove</strong><span>停队列、napi_disable、释放</span></div>
</div>
:::

下面把 probe、open、stop、remove 串起来看。它是教学骨架：硬件初始化、时钟、复位、DMA 环分配都用 `demo_*()` 表示；错误路径只保留与 netdev/NAPI 生命周期相关的部分。写真实驱动时，`probe` 里的每一步都要能回滚，`ndo_open` 失败也必须回到“接口存在但未运行”的状态。

```c title="drivers/net/ethernet/demo/demo_main.c（生命周期，简化）"
static int demo_probe(struct platform_device *pdev)
{
	struct net_device *ndev;
	struct demo_priv *priv;
	int ret;

	ndev = alloc_etherdev(sizeof(*priv));       /* 名字由内核分配为 eth%d */
	if (!ndev)
		return -ENOMEM;
	SET_NETDEV_DEV(ndev, &pdev->dev);
	priv = netdev_priv(ndev);
	priv->ndev = ndev;
	priv->dma_dev = &pdev->dev;
	platform_set_drvdata(pdev, priv);

	ret = demo_hw_init(priv);                   /* 映射寄存器、读 MAC 等，略 */
	if (ret)
		goto err_free;

	netif_napi_add(ndev, &priv->napi, demo_poll);
	ndev->netdev_ops = &demo_netdev_ops;
	ndev->ethtool_ops = &demo_ethtool_ops;

	ret = register_netdev(ndev);
	if (ret)
		goto err_napi;
	return 0;

err_napi:
	netif_napi_del(&priv->napi);
err_free:
	free_netdev(ndev);
	return ret;
}

static int demo_open(struct net_device *ndev)
{
	struct demo_priv *priv = netdev_priv(ndev);
	int ret;

	ret = demo_hw_start(priv);                  /* 硬件就绪，此时中断仍屏蔽 */
	if (ret)
		return ret;
	napi_enable(&priv->napi);                   /* 先允许被调度，再登记中断 */
	ret = request_irq(priv->irq, demo_irq, 0, ndev->name, priv);
	if (ret) {
		napi_disable(&priv->napi);
		demo_hw_stop(priv);
		return ret;
	}
	netif_start_queue(ndev);
	return 0;
}

static int demo_stop(struct net_device *ndev)
{
	struct demo_priv *priv = netdev_priv(ndev);

	netif_stop_queue(ndev);                     /* 不再接收新的发送请求 */
	napi_disable(&priv->napi);                  /* 等当前 poll 让出所有权 */
	free_irq(priv->irq, priv);
	demo_hw_stop(priv);
	return 0;
}

static void demo_remove(struct platform_device *pdev)
{
	struct demo_priv *priv = platform_get_drvdata(pdev);
	struct net_device *ndev = priv->ndev;

	unregister_netdev(ndev);                    /* 若接口 up，会先调用 ndo_stop */
	netif_napi_del(&priv->napi);
	demo_hw_deinit(priv);
	free_netdev(ndev);
}
```

顺序上有几条硬约束。`netif_napi_add()` 必须在 `register_netdev()` 之前，因为注册后用户态随时可能把接口拉起，`ndo_open()` 会立即 `napi_enable()`；`napi_enable()` 之前不能让中断处理器调用 `napi_schedule()`，所以示例先让硬件就绪但保持 IRQ 屏蔽，再 enable NAPI、再 `request_irq()`；`ndo_stop()` 里先停发送队列，再 `napi_disable()`，然后释放 IRQ 和硬件。`napi_disable()` 会等待当前 NAPI 所有权释放，但不会等待 poll 函数返回，因此 `ndo_stop()` 之后不要再让 poll 访问已释放的资源{{src:kernel-napi}}{{src:w6-netdev-h}}。

`ethtool_ops` 不是必须塞满的“大表”。v6.18 中，现代驱动不必再实现 `get_drvinfo`，核心会用系统信息或其它回调补齐驱动名、版本、总线信息等字段；驱动只需实现自己真正能回答的问题，比如链路状态、统计、私有寄存器或 EEE 能力{{src:w6-ethtool-h}}。`register_netdev()` 只负责让接口可见，真正的 `ndo_open()` 要等 `ip link set eth0 up`（或等价 netlink 操作）才发生；`rtnetlink` 正是 `ip` 配置链路的底层协议族{{src:man7-rtnetlink}}。

## PHY、phylib 与 ethtool：链路在 MAC 之外

“网卡驱动”通常只覆盖 MAC：它管理 DMA 环、发送描述符、接收描述符与中断。链路有没有通、协商到多少速率、全双工还是半双工，由 PHY 完成；SoC 的 MAC 通过 MDIO 管理总线读写 PHY 寄存器。phylib 把 PHY 也当成设备：一个 `mii_bus` 提供 `read`/`write` 回调并调用 `mdiobus_register()` 注册，PHY 驱动通过 ID 匹配，通用 PHY 驱动能处理标准寄存器；MAC 驱动用 `phy_connect()` 把 `net_device` 与 PHY 绑定，并提供一个链路变化回调{{src:kernel-phy}}。

设备树里通常用 `phy-handle` 指向 PHY 节点、用 `phy-mode` 描述 MAC 与 PHY 之间的接口类型（MII、RGMII、SGMII 等）；`phy_connect()` 的最后一个参数就是 `phy_interface_t`。绑定之后，phylib 的状态机会在链路变化时调用回调；驱动在回调里读取 `phydev->link`、`speed`、`duplex`，更新 `netif_carrier_on()`/`netif_carrier_off()`，并配置 MAC 侧对应模式。`ndo_open()` 中调用 `phy_start()`，`ndo_stop()` 中调用 `phy_stop()`，移除时 `phy_disconnect()`。较新的驱动常用 phylink 管理更复杂的链路（SFP 模块、带内协商、多协议），但“MAC 负责帧、PHY 负责链路”的边界不变{{src:kernel-phy}}{{src:kernel-net-kapi}}。

```c title="drivers/net/ethernet/demo/demo_phy.c（phylib 接线，简化）"
static void demo_adjust_link(struct net_device *ndev)
{
	struct demo_priv *priv = netdev_priv(ndev);
	struct phy_device *phydev = priv->phydev;

	if (!phydev->link) {
		netif_carrier_off(ndev);
		return;
	}
	netif_carrier_on(ndev);
	/* 省略：按 SoC 手册设置 MAC 的速率/双工/流控寄存器 */
	dev_info(priv->dma_dev, "link up: %u Mbps, %s duplex\n",
		 phydev->speed,
		 phydev->duplex == DUPLEX_FULL ? "full" : "half");
}

/* probe 中连接；phy-mode 应从设备树读取，此处写死仅作示意 */
priv->phydev = phy_connect(ndev, "0:00", demo_adjust_link,
			   PHY_INTERFACE_MODE_RGMII_ID);
if (IS_ERR(priv->phydev)) {
	ret = PTR_ERR(priv->phydev);
	goto err_hw;
}
/* ndo_open(): phy_start(priv->phydev);  ndo_stop(): phy_stop(priv->phydev);
 * remove():   phy_disconnect(priv->phydev);
 */
```

`ethtool` 是这条链路的“仪表盘”。`ethtool eth0` 读链路设置（速度、双工、自协商、链路状态），`ethtool -i eth0` 看驱动与总线信息，`ethtool -S eth0` 看驱动/MAC/PHY 扩展统计（驱动定义统计可能混合软件与硬件计数，`ethtool -k` 看卸载特性及其当前开关）。需要区分“驱动信息”和“设备统计”的来源：驱动信息多由核心自动补全，统计则通常由驱动在 `ethtool_ops` 中提供；`ip -s -s link` 展示的 `rtnl_link_stats64` 又是另一套标准接口统计，二者不能简单互相当作证明{{src:man7-ethtool}}{{src:w6-net-statistics}}{{src:w6-ethtool-h}}。

RGMII 配置是嵌入式板子常见的“玄学丢包”来源。内核 PHY 文档指出，MAC 与 PHY 两侧的 RGMII 时钟延迟不匹配时，典型症状是时通时不通、偶发丢包、MAC 报告 FCS/CRC 错误，而降到 10/100M 后可能“自动好了”；根因是采样窗口不满足建立/保持时间，而不是驱动代码算错。遇到 `rx_crc_errors` 增长、抓包看到大量坏帧、换低速后恢复，应优先核对 `phy-mode` 与 PHY 的 `tx-delay`/`rx-delay` 配置、PCB 走线以及 PHY strap{{src:kernel-phy}}。

## DSA：交换机端口怎样变成 net_device

带交换机的嵌入式板子通常这样连接：SoC 的 MAC（例如 `eth0`）接到交换机的 CPU port，交换机的若干面板口分别接外设。Linux 的 DSA（Distributed Switch Architecture）把每个面板口注册成一个独立的 `net_device`（常见命名 `swp0`、`swp1`），把 SoC 的 MAC 称为 conduit，把交换机的管理口称为 CPU port。这样 `bridge`、`ip`、`tcpdump` 都能把每个交换机端口当成普通网口来用，而不必写一套私有配置工具{{src:kernel-dsa}}。

数据路径的关键是 tag。交换机收到面板口的帧后，会加上一段与厂商相关的 tag（或者在帧尾加 tag），告诉 CPU“这一帧来自哪个端口、为什么被送来”；CPU 发出的帧也要带 tag，交换机才知道从哪个口出。DSA 的 tagger（`net/dsa/tag_*.c` 中的 `struct dsa_device_ops`）负责在 TX 时补 tag、在 RX 时解析 tag 并把 `skb->dev` 改成对应的用户端口。接收路径在 conduit 驱动里看起来仍是一次普通收包：`eth_type_trans()` 发现 `dev->dsa_ptr` 非空，就把 `skb->protocol` 设为 `ETH_P_XDSA`；`netif_receive_skb()` 再交给 DSA 的 packet handler（`dsa_switch_rcv()`），由 tagger 解出真实端口后二次进入协议栈{{src:kernel-dsa}}。

DSA 驱动实现 `dsa_switch_ops`（setup、端口启停、统计、VLAN/FDB 等），在 probe 中调用 `dsa_register_switch()`。DSA 不会为 CPU port 或级联用的 DSA port 创建 netdev，因为 CPU port 与 conduit 是同一个物理通道，再创建一个接口只会重复；因此 `ip link` 只见 conduit 与用户口，而 CPU port 的统计可能不如用户口完整。多交换机级联时，所有交换机在同一个 switch tree 中共享 tagger；最后一个 switch 完成注册时才会触发整棵树的 `setup()`{{src:kernel-dsa}}。

```bash title="观察 DSA 端口、tagger 与带 tag 的帧"
# 接口名随驱动与设备树变化，这里以 eth0 为 conduit、swp1 为用户口
ip -br link show
ip -s link show dev swp1
cat /sys/class/net/eth0/dsa/tagging

# 在 conduit 上看到的是带交换机 tag 的帧；在用户口上看到的是普通以太网帧
tcpdump -i eth0 -e -n -c 20
tcpdump -i swp1 -e -n -c 20
```

排查 DSA 问题时，先在 conduit 上抓包：如果连普通 ping 的帧都看不到，问题在 MAC/PHY 或交换机初始化；如果 conduit 上能看到带 tag 的帧、但 `swp1` 上没有，重点查 tagger 与端口映射；如果 `swp1` 上能看到 ARP 但回包丢失，再查 bridge/FDB/VLAN 配置。`/sys/class/net/<conduit>/dsa/tagging` 显示当前 tagger，切换 tagger 需要 conduit 与所有用户口先 down，且硬件/驱动必须支持目标 tagger{{src:kernel-dsa}}。

## 观测与排障：先判断包在哪一层消失

网络问题难在“所有层都显示 UP”。有效的做法是按路径选观测点：先确认设备与链路，再看帧有没有发出、有没有收到，然后看队列与软中断计数，最后才看协议栈与 socket。下面这些命令足以覆盖大部分 Linux 以太网场景；`ethtool`、`ip`、`tc` 的输出字段都以本机版本为准{{src:man7-ip}}{{src:man7-ethtool}}{{src:man7-tc}}。

```bash title="以太网观测常用命令（需 root 的已标注）"
ip -br link                         # 接口、状态、MAC
ip -s -s link show dev eth0         # RX/TX 计数与细分错误
ethtool eth0                        # 链路速度、双工、自协商、Link detected
ethtool -i eth0                     # 驱动名、版本、bus-info
ethtool -S eth0                     # 驱动/MAC/PHY 扩展统计
ethtool -k eth0                     # 卸载特性及其实际开关
tc -s qdisc show dev eth0           # qdisc backlog、drops、requeues
cat /proc/net/dev                   # 所有接口的标准计数
cat /proc/net/softnet_stat          # 每 CPU 的 NAPI/软中断计数
cat /proc/interrupts                # 网卡 IRQ 在各 CPU 上的分布
ss -tnp                             # TCP 连接、队列与进程
tcpdump -i eth0 -e -n -c 20         # 需要 root/抓包权限；-e 显示链路层头
```

| 现象 | 优先观测 | 判读与下一步 |
| --- | --- | --- |
| `ip link` 显示 `NO-CARRIER` | `ethtool eth0`、`dmesg`、`ethtool -S eth0` | 先排除 PHY 未协商、线缆/对端、RGMII 延时；驱动 probe 失败要看 `dmesg` |
| 有链路但 `ping` 不通 | `ip addr`、`ip route`、`ss -tnp`、`tcpdump -i eth0 -e -n` | 没有出帧查路由/qdisc/邻居；有出帧无回包查对端或交换；有回包应用没收到查协议栈/socket |
| RX 丢包增长 | `ip -s -s link`、`/proc/net/dev`、`/proc/net/softnet_stat`、`/proc/interrupts` | 分清 `rx_dropped`、`rx_missed_errors`、`rx_crc_errors` 与 softnet 的 `dropped`/`time_squeeze` |
| TX 丢包或超时 | `tc -s qdisc show dev eth0`、`ip -s link`、`ethtool -S eth0` | qdisc drops/requeues 指数组没停队列；`tx_dropped` 或 ring 满看驱动回收与流控 |
| 速率低但无丢包 | `ethtool -k`、`ethtool -S`、`top`、`/proc/softirqs` | 检查 offload 是否被关、是否单队列单 NAPI 打满一核、是否有 TCP 重传 |
| 时通时不通、CRC 错误 | `ip -s -s link`、`ethtool -S eth0`、`ethtool eth0` | 核对 RGMII delay、线缆/连接器、PHY 自协商；低速变好是信号完整性线索 |

几个计数的含义值得单独说清。`/proc/net/dev` 的 RX `dropped` 列实际合并了 `rx_dropped + rx_missed_errors`，RX `frame` 列合并了 length/over/crc/frame 这几类错误；所以只看到一个非零数字时，应该用 `ip -s -s link` 的细分计数和 `ethtool -S` 的驱动/硬件扩展计数继续定位，而不是直接下结论{{src:w6-net-procfs-c}}{{src:w6-net-statistics}}。`/proc/net/softnet_stat` 每 CPU 一行，v6.18 中前几列依次是 `processed`、`dropped`、`time_squeeze`，后面的列含义随版本演进（包含收包队列长度、RPS 等）；`time_squeeze` 增长表示软中断的收包预算或时间片耗尽时仍有 NAPI 未处理完，不直接等同驱动丢包，但提示收包侧已经跟不上{{src:w6-net-procfs-c}}{{src:kernel-napi}}。

`tcpdump` 的观测点也要心里有数：TX 方向的抓包发生在包经 qdisc 出队、进入驱动之前，所以抓到发包不等于线上一定有；RX 方向则在驱动把包交给协议栈附近才能看到，抓不到时应先查 PHY、DMA 与描述符。`ss -tnp` 能把 socket 状态、收发队列和进程对上，对判断“包到了但应用不读”特别有效{{src:w6-ss-man}}。如果怀疑 skb 泄漏，可以观察 `/proc/slabinfo` 中 `skbuff_head_cache` 的增长趋势，但这只能作为线索，最终仍要回到驱动的释放路径逐条核对。

:::tip[用“每层计数对账”代替猜]
RX 丢包时，按“PHY 错误（CRC/FCS）→ MAC 收包（`rx_packets`）→ 驱动丢包（`rx_dropped`）→ 软中断丢包（softnet `dropped`/`time_squeeze`）→ socket 丢包（`ss` 的 Recv-Q/`RcvbufErrors`）→ 应用不读”的顺序对账。哪一层数字开始少，问题就在那一层的入口附近；这比反复改驱动参数快得多。
:::

## 设计取舍：驱动只做驱动该做的事

网络栈把复杂度分给了三个可替换的边界。qdisc 把“何时发、发多少”的策略从驱动里拿出来，代价是每个包多一次入队/出队；对于不需要队列的虚拟设备，内核提供了 noqueue 路径直接进入 `dev_hard_start_xmit()`{{src:w6-net-dev-c}}。NAPI 把“每包一中断”换成“批量 + 预算”，吞吐上去了，代价是软中断 CPU 占用与尾延迟；内核因此还提供 busy polling、threaded NAPI 等可选的调整手段，它们不是默认开启的{{src:kernel-napi}}。phylib/DSA 则把“链路”和“交换机”从单个 MAC 驱动里拆出来，用标准化的对象描述，代价是设备树、PHY 驱动与 tagger 必须配合正确{{src:kernel-phy}}{{src:kernel-dsa}}。

对驱动作者来说，最重要的判断是：这段逻辑是否依赖具体硬件？描述符格式、DMA 映射、中断清除、时钟与复位依赖硬件，应该留在驱动；校验和、分段、VLAN、路由、邻居发现由协议栈统一处理，应通过 `netdev->features`、`skb` 元数据与硬件卸载开关交给内核；包的排队策略交给 qdisc。把这些边界搞混，短时间能“跑通”，长期一定会在性能、统计和异常路径上付出代价。

:::takeaway[本章速记]
- TX 不是直达驱动：socket → 协议栈 → qdisc → `ndo_start_xmit()`；RX 不是中断里直接处理：硬中断 → NAPI → `poll()` → `netif_receive_skb()`/`napi_gro_receive()`。
- `sk_buff` 的 `users`、`dataref` 与 headroom/tailroom 共同描述“谁能读、谁能改、能放多少”；交栈之后不要再碰。
- `NETDEV_TX_OK` 表示驱动接管并负责释放；`NETDEV_TX_BUSY` 表示没接管、不能释放。DMA 完成前不能归还 skb。
- NAPI budget 默认 64，返回 `budget` 要续轮询、返回小于 `budget` 才 `napi_complete_done()`；`budget == 0` 时不要 complete。
- PHY 管链路，MAC 管帧；先看 `ethtool`/`ip -s -s link`，再看 qdisc 与 `/proc/net/softnet_stat`，最后才猜协议栈。
- DSA 把每个交换机面板口变成 netdev；CPU port 是 conduit 的管理口，不单独建接口；tagger 是排查重点。

下一章 [Wi‑Fi 子系统](#/chapter/23-wifi) 把同样的“分层 + 所有权”视角带到 802.11：从 BSS、认证与关联，到 cfg80211/mac80211、固件与 `mac80211_hwsim`。
:::
