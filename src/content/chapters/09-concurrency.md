## 先问“谁可能同时碰它”

在 STM32 裸机程序里，并发通常只有两个来源：主循环和中断。关掉全局中断、设置一个 `volatile` 标志，往往就能把问题压住。进入 Linux 后，同一段代码可能被系统调用、硬中断、线程化中断、softirq、tasklet、workqueue，以及多个 CPU 同时执行；抢占还会在任意指令边界切换执行流。原先“关中断就行”的直觉，到了这里既不够，也常常不可用。

所以写并发代码的顺序应该反过来：**先列出所有可能访问这份数据的执行上下文，再问每个上下文能不能睡眠，最后才选锁。** 先选一个 `spinlock_t` 或 `mutex` 再补理由，很容易出现“在硬中断里拿了会睡眠的锁”或“进程上下文只关了抢占，却被中断插进来”的问题。本章围绕一个贯穿始终的案例——硬中断、IRQ 线程、ioctl、工作队列共享的环形缓冲——把上下文、竞态、原子操作、锁的选型、内存序与检测工具串起来。{{src:kernel-locktypes}}{{src:kernel-hacking-locking}}

## 一张表先立坐标：六类执行上下文

下面的表不是 API 清单，而是“能不能睡、被别人怎么打断”的约束表。选锁之前先把每个访问路径填进这张表；如果一个辅助函数被两类上下文调用，它就必须满足更严格的那一类。

| 执行体 | 抢占与打断 | 能睡眠吗 | 典型同步手段 |
| --- | --- | --- | --- |
| 进程上下文（系统调用、ioctl、read/write、缺页） | 可被抢占，也可被中断 | 能 | `mutex`、`rw_semaphore`、短临界区 `spinlock_t`、RCU 读侧、seqlock 读侧 |
| 线程化中断（`thread_fn`） | 内核线程，可被抢占 | 能 | `mutex`、`rw_semaphore`、短临界区 `spinlock_t` |
| 硬中断 handler（含硬中断模式的 hrtimer 回调） | 本 CPU 中断被屏蔽 | 不能 | `spinlock_t`（本 CPU 已关中断时常用 `spin_lock()`，进程侧配套 `_irqsave`）、`atomic`、RCU 读侧 |
| softirq / tasklet | 软中断上下文，可被硬中断打断 | 不能 | `spinlock_t` 配 `_bh()`/`_irqsave()`、`atomic`、RCU 读侧 |
| workqueue（kworker） | 进程上下文，可被抢占 | 能 | `mutex`、`rw_semaphore`、短临界区 `spinlock_t` |
| `timer_list` 回调 | softirq 上下文（`TIMER_SOFTIRQ`） | 不能 | `spinlock_t` 配 `_bh()`/`_irqsave()`、`atomic` |

这张表有两个容易忽视的推论。第一，**即使只有一个 CPU，中断和抢占也能造成并发**：进程上下文刚读完 `count`，硬中断就可能在同一条 CPU 上修改它。第二，**SMP 带来真正的并行**：两个 CPU 可以同时执行同一函数的两个副本，所以仅靠 `preempt_disable()`、`local_irq_save()` 或关抢占，并不足以保护会被其他 CPU 访问的数据；它们只对“每 CPU 数据”或“本 CPU 上不被中断打断”有意义。{{src:kernel-locktypes}}

线程化中断和 workqueue 都运行在进程上下文，因此可以拿 `mutex`；硬中断和 softirq 则不行。这一条比“中断上下文”这个笼统说法更精确：判断一个回调能不能睡眠，要看它最终由谁执行，而不是看它是否和中断有关。`hrtimer` 的回调默认在硬中断上下文运行，只有显式使用 soft 模式才落到软中断；`timer_list` 的回调则在 `TIMER_SOFTIRQ` 中运行——两者都不能睡眠。{{src:kernel-workqueue}}

## 竞态不是“同时写一个变量”那么简单

先看一段看似合理的环形缓冲入队代码。它把“检查有没有空间、写数据、更新头指针和计数”写在一起，在单线程里没有问题：

```c title="反例：没有同步的环形缓冲入队（不要照抄）"
/* 假设 head、tail、count 都是普通 u32；生产者可能来自多个上下文 */
if (priv->count < ES_RING_SIZE) {                    /* ① 检查 */
	priv->buf[priv->head] = sample;              /* ② 写数据 */
	priv->head = (priv->head + 1) % ES_RING_SIZE;/* ③ 移动 head */
	priv->count++;                               /* ④ 发布计数 */
}
```

如果两个 CPU 上的执行流同时进入，可能都看到 `count == ES_RING_SIZE - 1`，于是都写入同一个 `buf[head]`，然后各自把 `head` 与 `count` 加一：一次丢失，一次覆盖，消费者还可能读到错误的数据。即使只有一个生产者，消费者也可能在 ② 和 ④ 之间读到“`count` 已经变了、数据还没写完”，或者在 ③ 完成、④ 未完成时看到头和计数不一致。更隐蔽的是编译器：它可以把 `count` 缓存在寄存器里、把两次访问合并或重排；CPU 也可以在没有同步的情况下让别的核先看到新指针、后看到指针指向的数据。

可以把竞态分成几类来审查：

- **检查后再行动（TOCTOU）**：`if (count < N)` 与后续写入之间失去互斥。
- **读改写（RMW）**：`count++`、`head = (head + 1) % N` 不是原子事务。
- **多字段一致性**：读者需要的是 `{head, count, data}` 的组合快照，而不是各个字段各自“看起来正确”。
- **发布顺序**：初始化完对象后设置 `ready`，另一个 CPU 可能先看到 `ready`，再看到未初始化的字段。
- **生命周期**：读者还持有指针时，写者已经把对象释放；这不是给指针加原子操作就能解决的，需要 RCU、引用计数或锁。
- **丢失唤醒**：检查条件与进入等待之间，另一个上下文修改了条件并调用了 `wake_up()`。

这些问题的共同点是：**共享状态上的“不变量”被破坏**。锁保护的从来不只是某几个变量，而是“当锁释放时，这些字段之间必须成立的关系”。数据竞争（data race）在 C 语言层面意味着两个执行流并发访问同一内存位置、至少一个是写、且没有同步；对普通非原子访问，编译器有权据此做各种优化，这正是不能靠“试试看”来写并发的原因。{{src:kernel-kcsan}}

## 原子操作与位操作：只保护“一个点”

当共享状态确实只有一个整数或一个标志位时，原子操作比锁更轻。`atomic_t`（32 位）与 `atomic64_t`（64 位）提供不可分割的读改写，例如 `atomic_inc()`、`atomic_add_return()`、`atomic_cmpxchg()`、`atomic_dec_and_test()`。它们适合计数器、状态位和无锁算法的单个步骤，但**不能**把两个原子变量变成一次事务：`atomic_inc(&a); atomic_inc(&b);` 之间其它执行流仍能看到两个变量不一致的状态。

引用计数是另一类语义。`refcount_t` 针对“对象被引用多少次”做了保护：从 0 增加引用、计数溢出等误用会被检测并告警，而 `atomic_t` 只是任意整数。{{src:w3-refcount-vs-atomic}} 对于通过查找获得的引用，常用 `refcount_inc_not_zero()`；放下引用时用 `refcount_dec_and_test()` 判断是否最后一个。这里的关键不在于“计数是原子的”，而在于**只有在最后一个引用释放后才允许释放对象**，否则就是 use-after-free。

```c title="单个计数器、引用计数与位标志的边界"
#include <linux/atomic.h>
#include <linux/refcount.h>

struct es_dev {
	atomic64_t events;	/* 仅做统计：每次事件独立累加，不与其他字段组成快照 */
	refcount_t refs;	/* 生命周期：最后一个引用释放后才释放对象 */
	unsigned long flags;	/* 位标志；复杂状态机仍应交给我下面介绍的锁 */
};

static void es_note_event(struct es_dev *priv)
{
	atomic64_inc(&priv->events);
}

static bool es_try_get(struct es_dev *priv)
{
	return refcount_inc_not_zero(&priv->refs);
}

static void es_put(struct es_dev *priv)
{
	if (refcount_dec_and_test(&priv->refs))
		es_free(priv);
}
```

位操作同样要区分“原子”和“有序”。按内核文档的规则：`test_bit()` 这类非 RMW 操作不保证顺序；`set_bit()`、`clear_bit()` 这类没有返回值的 RMW 操作也是无序的；而 `test_and_set_bit()`、`test_and_clear_bit()` 这类带返回值的 RMW，以及条件 RMW，具有完整顺序；`test_and_set_bit_lock()` 带 acquire 语义，`clear_bit_unlock()` 带 release 语义。{{src:w3-atomic-bitops}} 因此，拿 `set_bit()` 当“先把标志置上，数据自然也就可见了”的发布手段并不可靠；如果读侧可能在另一 CPU 上，应配合释放/获取语义，或者干脆用锁、RCU 的标准发布接口。

`atomic_t` 还有一个常见误解：`atomic_read()` 能保证读到的是一个完整的 32 位值，但不代表它和随后的另一个 `atomic_read()` 构成一致快照，也不代表它能阻止编译器围绕它做优化。如果你需要多个字段一致，要么用锁/seqcount/RCU，要么把它们压进一个可以一次读写的字里并接受相应的编码约束。

## 锁的选型：先问能不能睡，再问读多还是写多

把候选原语放进同一张表，会比背 API 更容易形成判断：

| 原语 | 睡眠与上下文 | 适合保护什么 | 主要代价或边界 |
| --- | --- | --- | --- |
| `atomic_t` / 位操作 | 不睡眠；任意上下文 | 单个计数、单个标志、无锁算法的一步 | 不能组成多字段事务；顺序语义要逐项核对 |
| `spinlock_t` | 不睡眠；进程、硬中断、softirq 都可用（按变体） | 极短临界区、被硬中断/softirq 共享的少量字段 | 持锁期间不能睡眠、不能做长活；中断变体用错会死锁 |
| `mutex` | 可睡眠；仅进程上下文（含 IRQ 线程、workqueue） | 较复杂状态、需要跨总线 I/O 的操作、串行化配置更新 | 不能在硬中断/softirq 使用；持锁过长阻塞其他任务 |
| `rw_semaphore` / `rwlock_t` | 前者可睡眠，后者自旋 | 读多写少，读侧需要较长时间持有 | 写者可能被读者拖慢；`rwlock_t` 在 PREEMPT_RT 下语义会变 |
| `seqlock_t` / `seqcount_t` | 读侧不睡眠、可重试；写侧串行 | 很少更新、很小、可拷贝的标量快照 | 不能保护指针；写侧不能睡眠；频繁写会让读者反复重试 |
| RCU | 读侧不睡眠、不加锁；写侧宽限期可睡眠 | 读多写少、以指针发布的配置/路由表 | 回收有延迟；读者不能阻塞；写者之间仍要自己串行化 |
| `local_lock` / 每 CPU 变量 | 依实现；只保护本 CPU | 每 CPU 计数器、每 CPU 缓冲 | 不跨 CPU；不能替代全局锁 |

### spinlock 及其变体

在非 PREEMPT_RT 内核上，`spinlock_t` 就是自旋锁：拿不到锁的 CPU 原地等待，持锁期间抢占被关闭，因此临界区必须短，且绝不能调用可能睡眠的函数。后缀决定它还关掉了什么：

- 普通 `spin_lock()`：只关抢占。不能保护会被硬中断或 softirq 打断的数据。
- `spin_lock_bh()`：额外关软中断，适合与 softirq/tasklet 共享的数据。
- `spin_lock_irq()`：关本 CPU 的硬中断；只有在你确定中断在加锁前是打开的时候才能用。
- `spin_lock_irqsave()`：保存并关本地中断，解锁时恢复。进程上下文中要保护“硬中断也会拿的锁”时，应默认用它；`flags` 用局部变量，不能跨函数乱传或复用。{{src:w3-spinlock-h}}

硬中断本身运行在“本 CPU 已关中断”的上下文中，所以硬中断路径可以只调用 `spin_lock()`；但同一把锁在进程上下文里必须用 `spin_lock_irqsave()`。如果进程侧图省事用了 `spin_lock()`，本 CPU 的硬中断可能在持锁时打断它并尝试同一把锁，形成自锁死锁。这正是[第 8 章 中断子系统](#/chapter/08-interrupts)反复强调的上下文约束在锁上的直接后果。

PREEMPT_RT 下，`spinlock_t` 被映射为基于 rtmutex 的可睡眠锁，`_irqsave` 也不再真正关闭硬中断；`raw_spinlock_t` 在 RT 与非 RT 上都是严格自旋锁，只用于底层中断等必须关抢占/关中断的极短区域。嵌套规则是：睡眠锁不能嵌在自旋锁里，自旋锁可以嵌在睡眠锁里；锁顺序仍须统一。{{src:kernel-locktypes}} 更多内容见[第 27 章 实时 Linux](#/chapter/27-realtime)。

### mutex、读写锁与 seqlock

`mutex` 是驱动里最常用的可睡眠锁：有明确所有者，只有加锁任务能解锁；不能在硬中断、softirq、tasklet 中使用，但线程化中断和 workqueue 可以。用户触发、可能被信号打断的路径可用 `mutex_lock_interruptible()`，失败返回 `-ERESTARTSYS`；持锁时可以 `GFP_KERNEL` 分配、等 I/O，但不要把锁跨整个流式生命周期。`mutex_destroy()` 用于收尾，`devm_mutex_init()` 可交给 devres 管理。

`rw_semaphore` 读侧并发、写侧独占，适合读多写少且读侧可能较长的场景；`rwlock_t` 是自旋版，适合极短读临界区。公平性、写者饥饿与 RT 语义各不相同，选择前要看实际读侧持有时长。对指针替换型配置表，RCU 往往比读写锁更合适；对极少更新的标量快照，seqlock 可让读侧完全无锁。

`seqlock_t` 的写侧用 `write_seqlock()` 串行化并递增序号，读侧用 `read_seqbegin()`/`read_seqretry()` 组成重试循环：读前后序号不变且为偶数，数据才一致。它有三个硬边界：**读侧在临界区里不能睡眠**；写侧不能睡眠，并且不能被读侧打断；被保护的数据不能包含会被写者释放的指针，因为读者可能已经解引用了旧指针。如果读侧可能出现在硬中断或 softirq，写侧要使用 `write_seqlock_irqsave()` 或 `write_seqlock_bh()` 等变体，否则读侧可能一直自旋等待被打断的写者。{{src:w3-seqlock}}

```c title="seqlock：写者串行更新、读者拷贝后重试（仅限纯标量快照）"
struct es_snap {
	u32 rx;
	u32 errors;
};

static void es_update_snapshot(struct es_dev *priv, u32 rx, u32 errors)
{
	write_seqlock(&priv->snap_lock);	/* 持锁期间不能睡眠；writer 间由此串行 */
	priv->snap.rx = rx;
	priv->snap.errors = errors;
	write_sequnlock(&priv->snap_lock);
}

static void es_read_snapshot(struct es_dev *priv, struct es_snap *out)
{
	unsigned int seq;

	do {
		seq = read_seqbegin(&priv->snap_lock);
		*out = priv->snap;	/* 在临界区内拷贝；不能是指针租借 */
	} while (read_seqretry(&priv->snap_lock, seq));
}
```

### RCU：读多写少时把“等”从读者挪给写者

RCU（Read-Copy-Update）的读侧临界区只有 `rcu_read_lock()`/`rcu_read_unlock()`，读者之间不互斥，写者也不等待读者离开；写者先构造新对象、替换指针，再等一个宽限期（grace period），确认替换前已经进入读侧临界区的读者全都离开，之后才能释放旧对象。核心 API 只有五个：`rcu_read_lock()`、`rcu_read_unlock()`、`synchronize_rcu()`/`call_rcu()`、`rcu_assign_pointer()`、`rcu_dereference()`。{{src:w3-rcu-whatis}}

RCU 的代价同样明确：普通 RCU 读侧不能睡眠；写者之间仍需自己的互斥锁串行化；`synchronize_rcu()` 可睡眠，不能在硬中断里调用；`call_rcu()` 回调在软中断上下文，也不能睡眠。它适合读远多于写、以指针访问某个版本的数据结构，如配置表或操作表；不适合强一致的多字段更新或频繁写入。LWN 的经典解释强调“延迟释放”：读者无锁访问旧版本，代价是内存回收被推后。{{src:lwn-rcu}}

## 内存屏障与 acquire/release：锁替你做了什么

即使每个共享字段都用了原子操作，初始化好的数据也可能在“另一个核看到指针”之后才变得可见。原因有两层：编译器可以重排不相关的内存访问；CPU 在弱内存序架构（AArch64 就属于这一类）上可以让访存以不同于程序顺序的次序被其他核观察到。内核提供两类工具：`barrier()` 只约束编译器，`smp_mb()`、`smp_rmb()`、`smp_wmb()` 等约束 CPU 与编译器；`smp_store_release()` 与 `smp_load_acquire()` 提供单向的发布/获取语义。{{src:w3-memory-barriers}}

锁已经提供了 acquire/release 语义：`spin_lock()`/`mutex_lock()` 是 acquire，解锁是 release。它们保证临界区内的访问不会跑到加锁之前或解锁之后，因此**只要所有访问者都按同一把锁的规则进入，临界区里的普通读写就是有序的**。RCU 的 `rcu_assign_pointer()` 带有 release 语义，`rcu_dereference()` 带有获取/依赖顺序；这正是 RCU 能在无锁读侧安全看到完整初始化的前提。不要用 `volatile` 来“顺便”获得这些保证。

```c title="发布一份新配置：先填好，再发布，等宽限期，最后释放"
/* 写者之间由 cfg_lock 串行化；读侧在 rcu_read_lock() 内取指针 */
static int es_replace_cfg(struct es_dev *priv, const struct es_cfg *src)
{
	struct es_cfg *new_cfg, *old_cfg;

	new_cfg = kmalloc(sizeof(*new_cfg), GFP_KERNEL);
	if (!new_cfg)
		return -ENOMEM;
	es_fill_cfg(new_cfg, src);		/* 先把所有字段初始化完 */

	mutex_lock(&priv->cfg_lock);
	old_cfg = rcu_dereference_protected(priv->cfg,
					    lockdep_is_held(&priv->cfg_lock));
	rcu_assign_pointer(priv->cfg, new_cfg);	/* release：new_cfg 的内容先于指针可见 */
	mutex_unlock(&priv->cfg_lock);

	synchronize_rcu();			/* 可睡眠；等旧读者离开读侧临界区 */
	kfree(old_cfg);
	return 0;
}

/* 不使用 RCU 的简单标志发布，同样要成对使用 release/acquire */
WRITE_ONCE(priv->sample, sample);
smp_store_release(&priv->ready, 1);

if (smp_load_acquire(&priv->ready))
	value = READ_ONCE(priv->sample);
```

`READ_ONCE()`/`WRITE_ONCE()` 的作用是阻止编译器把一次访问拆开、合并或删除，并附带必要的依赖顺序；它们不是原子读改写，也不提供互斥。把“标志”写成 `volatile` 一样不会让多字段初始化有序，不会让 `count++` 变成原子操作，更不会阻止两个 CPU 同时进入临界区。再看原子位操作的顺序规则：无返回值的 RMW 是无序的，有返回值和条件 RMW 才有完整顺序。拿不准时，优先用锁或标准的 release/acquire 接口，而不是自己拼 `smp_mb()`。{{src:w3-memory-barriers}}{{src:w3-atomic-bitops}}

无锁环形缓冲也是同一套发布/获取语义的应用：单个生产者填好槽位后用 `smp_store_release()` 发布 `head`，单个消费者用 `smp_load_acquire()` 读取 `head` 后再读槽位，可以省掉锁。但它只适用于单生产者、单消费者、索引单调且负载不需要复杂生命周期管理的场景；本章案例的生产者与消费者都不止一个，不能用这种写法。{{src:w3-circular-buffers}}

:::warning[volatile 不是锁，也不是内存屏障]
`volatile` 只告诉编译器“这个访问不要优化掉”，它不保证对整型以外对象的原子性，不阻止 CPU 重排，也不让“先检查再写”变成互斥操作。内核里需要明确标记无锁访问时用 `READ_ONCE()`/`WRITE_ONCE()`，需要顺序时用 `smp_store_release()`/`smp_load_acquire()` 或锁/RCU 的发布接口；需要互斥时用真正的锁。用 `volatile` 掩盖竞态，通常只是把问题变成更难复现的偶发错误。
:::

## 案例：中断、ioctl 与工作队列共享的环形缓冲

现在把前面的规则放进一个具体驱动。假设一个事件采集设备：硬中断只读取状态、清中断并把事件位记到一个 `pending` 位图；专用 IRQ 线程在进程上下文做慢速采样，把样本推进环形缓冲；用户态通过 ioctl 读取统计并触发复位；复位这种慢操作交给工作队列。下面的“访问者地图”提醒我们：这四条路径共享同一组字段，那么所有路径都必须遵守同一把锁的规则。

:::diagram[同一份环形缓冲的访问者与锁的覆盖域]
<div class="compare-grid">
  <div class="compare-card"><span class="tag">硬中断</span><strong>es_hardirq</strong><p>只读状态、清中断、在锁内置 <code>pending</code> 位；本 CPU 已关中断，用 <code>spin_lock()</code>。</p></div>
  <div class="compare-card"><span class="tag">IRQ 线程</span><strong>es_thread</strong><p>取走 pending、慢速采样在锁外、入队在 <code>spin_lock_irqsave()</code> 内。</p></div>
  <div class="compare-card"><span class="tag">进程上下文</span><strong>es_ioctl</strong><p>锁内拷贝统计快照；<code>copy_to_user()</code> 与 <code>schedule_work()</code> 都在锁外。</p></div>
  <div class="compare-card"><span class="tag">工作队列</span><strong>es_reset_work</strong><p>与硬中断共享同一把锁，因此也用 <code>_irqsave</code>；重量级硬件复位在锁外。</p></div>
</div>
:::

```c title="共享环形缓冲（一）：字段、硬中断与 IRQ 线程"
#define ES_RING_SIZE 256

struct es_ring {
	spinlock_t lock;		/* 保护本结构体的全部字段；硬中断也取它 */
	u8 buf[ES_RING_SIZE];
	u32 head, tail, count;
	u32 pending;			/* 硬中断置位；IRQ 线程在锁内取走并清零 */
	u64 produced, overruns;
	wait_queue_head_t wq;
};

struct es_dev {
	struct device *dev;
	void __iomem *base;
	int irq;
	struct es_ring ring;
	struct work_struct reset_work;
};

static irqreturn_t es_hardirq(int irq, void *data)
{
	struct es_dev *priv = data;
	u32 st = readl(priv->base + ES_REG_STATUS);

	if (!(st & ES_STATUS_EVENT))
		return IRQ_NONE;		/* 不是我的中断，或共享线上的别家 */

	writel(st, priv->base + ES_REG_STATUS);	/* 假设：W1C */

	/* 硬中断上下文，本 CPU 已关本地中断，因此用普通 spin_lock */
	spin_lock(&priv->ring.lock);
	priv->ring.pending |= st;
	spin_unlock(&priv->ring.lock);

	return IRQ_WAKE_THREAD;
}

static irqreturn_t es_thread(int irq, void *data)
{
	struct es_dev *priv = data;
	unsigned long flags;
	u32 pending;
	u8 sample;
	bool pushed = false;

	spin_lock_irqsave(&priv->ring.lock, flags);
	pending = priv->ring.pending;
	priv->ring.pending = 0;
	spin_unlock_irqrestore(&priv->ring.lock, flags);

	if (!pending)
		return IRQ_NONE;

	/* 慢活在锁外：可以睡眠、走总线；失败时不在 IRQ 线程里死等 */
	if (es_read_sample(priv, pending, &sample)) {
		schedule_work(&priv->reset_work);
		return IRQ_HANDLED;
	}

	spin_lock_irqsave(&priv->ring.lock, flags);
	if (priv->ring.count == ES_RING_SIZE) {
		priv->ring.overruns++;		/* 满：记录溢出，不覆盖未读数据 */
	} else {
		priv->ring.buf[priv->ring.head] = sample;
		priv->ring.head = (priv->ring.head + 1) % ES_RING_SIZE;
		priv->ring.count++;
		priv->ring.produced++;
		pushed = true;
	}
	spin_unlock_irqrestore(&priv->ring.lock, flags);

	if (pushed)
		wake_up_interruptible(&priv->ring.wq);	/* 唤醒放在锁外 */
	return IRQ_HANDLED;
}
```

这里有几个刻意的选择。所有可能和硬中断并发的进程上下文路径都使用 `spin_lock_irqsave()`：这样即使本 CPU 正在临界区里被硬中断打断，硬中断尝试 `spin_lock()` 时也不会自锁（本 CPU 的 IRQ 已被屏蔽）；另一 CPU 上的硬中断则会自旋等待。慢速的 `es_read_sample()`、`wake_up_interruptible()` 都放在锁外；`pending` 的“读并清零”在锁内完成，避免两个上下文重复处理同一位。IRQ 线程在 `es_read_sample()` 期间虽然有 `IRQF_ONESHOT` 压住同一根线，但仍不假设它一定是唯一访问者。

```c title="共享环形缓冲（二）：ioctl、复位工作与收尾"
struct es_stats {
	u64 produced;
	u64 overruns;
	u32 count;
};

static long es_ioctl(struct file *filp, unsigned int cmd, unsigned long arg)
{
	struct es_dev *priv = filp->private_data;
	struct es_stats st;
	unsigned long flags;

	switch (cmd) {
	case ES_IOC_GET_STATS:
		spin_lock_irqsave(&priv->ring.lock, flags);
		st.produced = priv->ring.produced;
		st.overruns = priv->ring.overruns;
		st.count = priv->ring.count;
		spin_unlock_irqrestore(&priv->ring.lock, flags);
		/* copy_to_user 可能缺页、睡眠：必须在解锁之后 */
		if (copy_to_user((void __user *)arg, &st, sizeof(st)))
			return -EFAULT;
		return 0;

	case ES_IOC_RESET:
		/* 重量级复位交给 kworker；不要在自旋锁里等硬件或睡眠 */
		schedule_work(&priv->reset_work);
		return 0;

	default:
		return -ENOTTY;
	}
}

static void es_reset_work(struct work_struct *work)
{
	struct es_dev *priv = container_of(work, struct es_dev, reset_work);
	unsigned long flags;

	es_hw_reset(priv);		/* 进程上下文：可以睡眠；此处不持锁 */

	spin_lock_irqsave(&priv->ring.lock, flags);
	priv->ring.head = priv->ring.tail = priv->ring.count = 0;
	priv->ring.pending = 0;
	priv->ring.overruns = 0;
	spin_unlock_irqrestore(&priv->ring.lock, flags);
}

static void es_remove(struct platform_device *pdev)
{
	struct es_dev *priv = platform_get_drvdata(pdev);

	/* 先切断新工作来源，再等已排队的工作结束；最后才允许释放资源 */
	devm_free_irq(&pdev->dev, priv->irq, priv);
	cancel_work_sync(&priv->reset_work);
}
```

probe 中需要按依赖顺序完成 `spin_lock_init()`、`INIT_WORK()`、`init_waitqueue_head()`，最后用 `devm_request_threaded_irq(dev, irq, es_hardirq, es_thread, IRQF_ONESHOT, dev_name(dev), priv)` 注册中断。如果这条线是共享的，再加 `IRQF_SHARED`；若设备只允许中断且不需要线程，则删掉对应分支。`es_thread()` 返回 `IRQ_NONE` 表示这次唤醒没有对应事件，不是错误；但主处理 `es_hardirq()` 返回 `IRQ_NONE` 时必须已经确认过设备状态。

如果后续给驱动再加一把 `config_lock`（比如用 mutex 保护工作模式），锁顺序必须固定为 **`config_lock` → `ring.lock`**：进程上下文先拿 mutex，再进自旋锁取快照；硬中断路径绝不能拿 `config_lock`。`es_read_sample()` 需要 mutex 时也要在进入 `ring.lock` 之前拿；`cancel_work_sync()` 不能放在 `ring.lock` 内，因为 `es_reset_work()` 自己会拿 `ring.lock`，会形成互相等待。错误路径同样要遵守这些规则：`es_thread()` 在 `es_read_sample()` 失败时已经释放了锁，`es_ioctl()` 的 `copy_to_user()` 失败时也早已解锁；如果函数中途返回，务必检查是否存在“带着锁 `return`”的路径。阻塞读的等待条件要与 `wake_up_interruptible()` 配对，否则会丢唤醒；若使用 `wait_event_interruptible_lock_irq()`，注意它要求进入时已经持有并关中断，宏会在睡眠时释放锁并在返回前重新获取。另外，`es_reset_work()` 里的 `es_hw_reset()` 与 IRQ 线程的 `es_read_sample()` 是并发的硬件访问；真实驱动要在锁内维护 `resetting` 状态，或先停掉 IRQ 线程再复位，本例为突出锁域暂时省略。

:::insight[锁保护的是不变量，不是一个变量]
这份缓冲真正需要维持的不变量是：“`count` 等于 `head` 与 `tail` 之间的有效元素个数；`pending` 中置位的位至多被一个线程取走；`overruns` 只在缓冲满时增加。”只要有一处访问没有遵守同一把锁，某个不变量就可能被破坏。把字段写进注释、把锁顺序写进设计文档、在 helper 里用 `lockdep_assert_held()` 断言，比“多写几个 `volatile`”有用得多。锁的粒度也不是越细越好：先用一把粗锁把正确性建立起来，再用测量证明热点，才有依据拆分。
:::

## lockdep 与 KCSAN：工具给出证据，不给出证明

并发错误难以复现，因此需要工具把“没走到的路”变成更可能被发现的路。`lockdep` 是运行时的锁正确性验证器：它给每个锁类建立依赖图，检查可能的循环加锁（ABBA）、自旋锁与中断上下文的不一致（例如进程上下文拿锁时不关中断，硬中断路径也拿同一把锁）、在原子上下文睡眠等。典型报告是 `possible circular locking dependency detected`，下面会给出两条加锁路径的调用栈，正确读法是找到“哪两个锁的顺序相反”，而不是只看最后一行。`CONFIG_PROVE_LOCKING`、`CONFIG_DEBUG_LOCK_ALLOC` 是常见开关；`lockdep_assert_held()`、`lockdep_assert_irqs_disabled()` 等断言可以把“调用者应当持锁”写成可检查的契约。{{src:kernel-lockdep}}

要理解 lockdep 的边界：它检查的是**被执行的锁使用路径**，而不是代码里所有可能路径，更不会直接发现“某个共享变量漏了锁”。如果一条路径没有被跑到，它无法凭代码推断出来；同一个锁类在不同实例上以不同顺序使用，也可能带来需要 `lockdep_set_class()` 区分的误报。因此 lockdep 干净只是“已走的路径没有暴露出锁依赖问题”，不是正确性证明。

KCSAN（Kernel Concurrency Sanitizer）从另一个角度补位：它用编译期插桩和基于观察点的采样来检测数据竞争，报错里通常会给出两个执行流的调用栈、读/写位置和值的变化，例如 “data-race in es_thread / es_ioctl”。启用 KCSAN 需要 `CONFIG_KCSAN=y`；它只对普通（未标记）内存访问设置观察点，采样意味着可能漏报；对缺失内存屏障的检测也只是建模了有限的“缓冲/延迟”语义，`CONFIG_KCSAN_STRICT=y` 才会更贴近 LKMM（Linux 内核内存一致性模型）。`/sys/kernel/debug/kcsan` 可以在运行时开关或按函数过滤。{{src:kernel-kcsan}}

两者的配合方式是：lockdep 帮你发现锁顺序、上下文与锁类型的规则问题；KCSAN 帮你发现没有同步的普通访存；KASAN（见[第 26 章 可靠性与安全](#/chapter/26-security-reliability)）负责内存越界和释放后使用。它们都应在调试内核和压力测试下使用，不能代替代码审查。审查时最有效的问题仍然是那四个：**谁可能同时访问？它能不能睡眠？它拿什么锁？锁的覆盖域和释放路径是否完整？**

## 设计取舍与常见误区

并发设计没有“既最简单又最快”的答案。粗锁容易证明正确，却会串行化无关操作；细锁提高并行度，却让锁顺序、错误路径和生命周期管理成倍复杂。RCU 把成本从读侧转到写侧与回收，seqlock 用读者重试换写者无阻塞，spinlock 用忙等换低延迟但不可睡眠，mutex 用睡眠换长临界区的可用性。把这些代价写进设计说明，比在代码里堆 `smp_mb()` 更有用。

实用的工作法是：先用一把锁守住不变量，并在注释里写清它保护哪些字段、在哪些上下文获取；确认持锁时没有睡眠调用；跑 lockdep 与 KCSAN；最后根据测量决定是否拆锁。拆锁前先问“这些字段真的能独立变化吗”，拆完后重新检查锁顺序、错误路径、唤醒配对与释放顺序。任何并发修改都要同时复查初始化、发布、生命周期和硬中断路径上的锁变体。

:::bridge[从“关中断”到“锁的协议”]
裸机里，`__disable_irq()` 经常是唯一需要的同步：它既阻止中断，也阻止主循环被打断。Linux 里，关本地中断只影响本 CPU，既挡不住另一个 CPU，也挡不住抢占；能睡眠的临界区根本不能用关中断来解决。把“临界区”从一段代码提升为一份契约：哪些字段受哪把锁保护、谁可以拿它、拿锁时能不能睡、锁顺序是什么。这份契约写清楚了，锁的选型和审查才有依据。
:::

:::takeaway[本章速记]
- 先列执行上下文，再选锁：硬中断与 softirq 不能睡眠，线程化中断与 workqueue 可以，进程上下文受抢占与中断双重打断。
- 共享一个整数用 atomic/位操作；对象生命周期用 `refcount_t`；多字段一致性、长临界区用 `mutex`；被硬中断共享的短临界区用 `spinlock_t`，进程侧默认 `_irqsave`。
- seqlock 读侧重试、写侧串行，只适合可拷贝的标量；RCU 读侧无锁、写侧等宽限期，适合指针发布的读多写少数据。
- 锁的 acquire/release 已提供临界区排序；跨临界区发布数据要用 `smp_store_release()`/`smp_load_acquire()` 或 `rcu_assign_pointer()`；`volatile` 不是锁也不是屏障。
- 锁保护的是不变量：检查所有错误路径、锁顺序、唤醒配对和生命周期；用 lockdep 查锁使用，用 KCSAN 查数据竞争，但都没有“证明一切”的能力。
- 下一章转向 CPU 与外设之间的另一条边界：虚拟地址、物理页与 DMA 总线地址不是一回事，DMA 缓冲的所有权交接同样需要严格的顺序与配对。
:::
