## 写一个传感器驱动，先分清“谁在控制谁”

裸机接一颗 I2C 温度传感器，你大概率会自己写起始条件、发 7 位地址、等 ACK、读两个字节，或者干脆用厂商的 GPIO 模拟时序。到了 Linux，传感器驱动里如果还在 `writel()` SoC 的 I2C 控制器寄存器，就说明层次放错了：控制器属于 SoC，可能同时挂着 EEPROM、触摸屏、PMIC、摄像头；它的复位、时钟、DMA、总线恢复和锁，都不该由某个传感器驱动重复实现。

Linux 把一条 I2C/SPI 总线上的软件分成两类驱动。**控制器驱动**（I2C 的 adapter driver、SPI 的 controller driver）只关心“怎么把消息发出去”；**外设驱动**（I2C client driver、SPI peripheral driver）只关心“这颗芯片的寄存器、协议和用户接口”，二者通过 core 提供的 `i2c_client`/`spi_device` 与传输 API 相连。本章沿着这条分工讲清 `i2c_transfer`、`i2c_smbus_*`、`spi_message`/`spi_transfer`，再用 regmap 把寄存器语义与总线类型解耦，最后落到一个可迁移的 I2C 传感器骨架。控制器怎么注册、设备模型怎么匹配，可以回看[第 7 章 设备模型](#/chapter/07-device-model)；设备树里的总线节点见[第 4 章](#/chapter/04-devicetree)。

## 一条总线，两类驱动

| 角色 | 绑定对象 | 核心结构 | 负责什么 | 不负责什么 |
| --- | --- | --- | --- | --- |
| I2C 控制器驱动 | SoC 的 I2C 控制器设备 | `i2c_adapter` + `i2c_algorithm` | 发 START/STOP、处理 ACK、时钟与总线恢复 | 不懂传感器寄存器含义 |
| I2C 外设驱动 | 挂在总线上的 `i2c_client` | `i2c_driver`、`i2c_client` | 发起 `i2c_msg`，实现芯片功能与用户接口 | 不碰控制器寄存器 |
| SPI 控制器驱动 | SoC 的 SPI 控制器设备 | `spi_controller` | 片选、移位、DMA、FIFO、模式 | 不懂外设协议 |
| SPI 外设驱动 | 某个片选上的 `spi_device` | `spi_driver`、`spi_device` | 组织 `spi_message`/`spi_transfer`，解析数据 | 不直接控制片选引脚 |

这张表的直观含义是：设备树里的 `&i2c1` 节点对应一个 `i2c_adapter`，它下面的每个子节点（例如 `temp-sensor@48`）会被内核实例化为 `i2c_client` 并尝试匹配 `i2c_driver`；SPI 则用 `&spi0` 下的子节点、`reg = <n>` 指定片选。控制器驱动完成 `i2c_add_adapter()` 或 `devm_i2c_add_adapter()` 后，I2C core 会依据设备树填充子设备；SPI 控制器则通过 `devm_spi_alloc_host()` 与 `devm_spi_register_controller()` 注册，再由 core 枚举子设备。{{src:kernel-i2c}}{{src:kernel-spi}}{{src:kernel-platform}}

:::diagram[从设备树到一条 I2C 消息]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>设备树</strong><span>`&i2c1` 是控制器；`temp-sensor@48` 是子设备，`reg` 给 7 位地址</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>控制器 probe</strong><span>注册 `i2c_adapter`；core 创建 `i2c_client` 并加入总线</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>外设 probe</strong><span>`i2c_driver` 匹配 `compatible`/`id_table`，拿到 `client`</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>消息传输</strong><span>驱动调用 `i2c_transfer()`，core 转给 `adapter->algo->xfer`</span></div>
</div>
:::

I2C 协议本身值得记住三点：START/STOP 界定一次事务，每个字节后跟 ACK/NACK，SDA 在 SCL 高电平期间必须稳定；总线是开漏的，支持多主仲裁和从机时钟拉伸。这些特性解释了为什么控制器驱动才是处理时序、ACK 与总线恢复的地方，而外设驱动只应描述消息序列。I2C 也是 SMBus 的基础：SMBus 收紧了电气与协议约束，并标准化了“读一个字节寄存器”“写一个字节寄存器”等常用事务。{{src:i2c-spec}}

## 消息而不是寄存器：i2c_transfer 与 SMBus

I2C 外设驱动最底层的通用接口是 `i2c_transfer()`：传入一个 `struct i2c_msg` 数组，每个消息有 `addr`、`flags`、`len`、`buf`。典型“先写寄存器地址、再读数据”的事务需要两个消息：第一个 `flags = 0` 写寄存器号，第二个 `flags = I2C_M_RD` 读数据；核心/控制器会在两个消息之间保持总线，产生重复起始（repeated START），而不是先 STOP 再 START。`i2c_transfer()` 成功时返回实际传输的消息个数（通常等于 `num`），失败返回负 errno；只检查“是否小于 0”而忽略“少于 num”的短传输，是常见的错误。{{src:kernel-i2c}}

```c title="drivers/misc/demo_i2c_raw.c（直接使用 i2c_transfer 读寄存器）"
#include <linux/i2c.h>

static int demo_read_regs(struct i2c_client *client, u8 reg, u8 *buf, u16 len)
{
	struct i2c_msg msgs[2] = {
		{
			.addr	= client->addr,
			.flags	= 0,		/* 写方向：发送寄存器地址 */
			.len	= 1,
			.buf	= &reg,
		},
		{
			.addr	= client->addr,
			.flags	= I2C_M_RD,	/* 读方向：接收数据 */
			.len	= len,
			.buf	= buf,
		},
	};
	int ret;

	ret = i2c_transfer(client->adapter, msgs, 2);
	if (ret < 0)
		return ret;		/* -ENXIO（无应答）、-EIO、-ETIMEDOUT 等 */
	return ret == 2 ? 0 : -EIO;	/* 短传输也按错误处理 */
}
```

常用的 `i2c_master_send()` 与 `i2c_master_recv()` 只是单消息的便捷封装；它们不适合“写寄存器号后立即重复起始读”的组合，除非设备正好接受先 STOP 再 START 的时序。`i2c_smbus_read_byte_data(client, reg)`、`i2c_smbus_write_byte_data()`、`i2c_smbus_read_word_data()` 等 SMBus 辅助函数更适合“一字节寄存器 + 一字节/两字节数据”的器件：返回值直接是数据（或负 errno），不必自己拼 `i2c_msg`。但并非每个 adapter 都原生支持 SMBus；若 `smbus_xfer` 未实现，I2C core 会尝试用 I2C 消息模拟，这要求相应的 I2C 能力。对时序或命令序列有严格要求的器件，仍要按数据手册选择最接近的事务形式，并用 `i2c_check_functionality()` 判断 adapter 是否支持所需能力（如 `I2C_FUNC_SMBUS_BYTE_DATA`、`I2C_FUNC_I2C`）。{{src:kernel-i2c}}

还有两个容易踩的边界。第一，**I2C 传输可能睡眠**：内核文档明确说明这些接口只在任务上下文可用；硬中断 handler 里不能直接 `i2c_transfer()` 或 `regmap_read()`，应使用线程化中断、工作队列，或把读取放到进程上下文。第二，**适配器算法在 v6.18 的命名变化**：`i2c_algorithm` 中 `master_xfer` 已标注为 deprecated，新控制器驱动应实现 `xfer`（原子上下文变体是 `xfer_atomic`）；`i2c_transfer()` 对上层消费者保持不变。{{src:kernel-i2c}}

:::warning[“i2c_transfer 返回 0 就算成功”是错的]
`i2c_transfer()` 的返回值是**传输的消息数量**，成功时等于传入的 `num`；负值才是错误。如果把 `ret` 当布尔使用，或只判断 `< 0`，就会把“只发出第一个消息、第二个读消息未执行”的短传输当成成功，随后读到未初始化的 buffer。正确写法是同时检查符号与数量，例如 `ret == 2 ? 0 : -EIO`。
:::

## SPI：消息队列、片选与模式

SPI 外设驱动使用另一套对象：`struct spi_message` 是一次原子事务（片选保持有效），里面挂一串 `struct spi_transfer`（每次传输可独立指定长度、收发 buffer、速率、位宽）。相比 I2C 的“消息”，SPI 的 transfer 没有内建的寄存器地址概念：芯片手册里的“写命令 + 读数据”必须由驱动自己拆成 transfer。片选通常由控制器在 message 开始时拉有效、结束时释放；`cs_change` 可以在 transfer 之间改变片选，`delay`/`cs_change_delay`（`struct spi_delay`，6.18 已不再是旧的 `delay_usecs` 字段）用于插入间隔。`spi_sync()` 同步等待完成，`spi_async()` 提交后立即返回，完成回调在 `spi_message.complete`。{{src:kernel-spi}}

```c title="drivers/misc/demo_spi_raw.c（用 spi_message 完成命令 + 读数据）"
#include <linux/spi/spi.h>

static int demo_spi_read(struct spi_device *spi, u8 cmd, u8 *buf, unsigned int len)
{
	struct spi_transfer xfers[2] = {
		{
			.tx_buf	= &cmd,
			.len	= 1,
		},
		{
			.rx_buf	= buf,
			.len	= len,
		},
	};
	struct spi_message msg;
	int ret;

	spi_message_init(&msg);
	spi_message_add_tail(&xfers[0], &msg);
	spi_message_add_tail(&xfers[1], &msg);
	ret = spi_sync(spi, &msg);	/* 同一 message 内片选保持有效 */
	return ret;			/* 成功为 0，失败为负 errno */
}
```

SPI 的“消息”与 I2C 的“消息”在语义上不同：I2C 的每个 `i2c_msg` 往往自带地址阶段，SPI 的地址/命令是数据字节；SPI 的片选、时钟极性/相位、位序由 `spi_device` 的模式决定。`spi_device` 的 `mode` 由 `SPI_MODE_0`…`SPI_MODE_3`（CPOL/CPHA 组合）以及 `SPI_CS_HIGH`、`SPI_LSB_FIRST` 等标志组成，`max_speed_hz`、`bits_per_word`、`chip_select` 也在其中；驱动可在 probe 中调用 `spi_setup()` 校验或调整。设备树里常用 `reg = <n>` 选择片选，`spi-max-frequency`、`spi-cpol`、`spi-cpha`、`spi-cs-high`、`spi-lsb-first`、`spi-rx-bus-width` 等属性描述板级连接，具体可用的属性取决于 controller 的 binding。模式或片选配错，现象通常是“读回全 0/全 1/整体右移一位”，而不是 probe 失败。{{src:kernel-spi}}{{src:kernel-dt-bindings}}

`spi_driver.remove` 在 v6.18 同样返回 `void`，`probe` 返回 `int`；与 I2C 一样，外设驱动只应持有 `spi_device *`，不要假设自己知道控制器寄存器。简单的“写命令再读”还可以用 `spi_write_then_read()` 包装；它内部仍构造 message，适合短小、无需全双工的读取。若器件要求全双工或消息间精确延时，直接构造 message 更可控。{{src:kernel-spi}}

## regmap：把寄存器语义从总线上拿下来

传感器驱动的大部分代码是寄存器访问：读 ID、改配置位、读数据。如果直接写 `i2c_transfer()`，每换一种总线（SPI 版本、I2C 版本、甚至 SMBus 版本）都要重写一遍；缓存、可访问性检查、位域更新也要自己实现。regmap 是内核的寄存器映射抽象：驱动只描述“寄存器位宽、值位宽、最大地址、哪些寄存器可变/易失”，具体的总线读写由 `regmap_config` 与 `devm_regmap_init_i2c()` 或 `devm_regmap_init_spi()` 决定。{{src:regmap-header}}

```c title="drivers/misc/demo_ts.c（regmap 配置，寄存器地址为教学假定）"
#include <linux/regmap.h>

/* 假定值：必须按数据手册与 binding 改写，不要照搬 */
#define DEMO_REG_ID		0x00
#define DEMO_REG_TEMP		0x01
#define DEMO_REG_STATUS		0x02
#define DEMO_REG_CONFIG		0x03
#define DEMO_REG_INT_STAT	0x0c

static bool demo_volatile_reg(struct device *dev, unsigned int reg)
{
	/* 硬件会自行更新的状态、中断与数据寄存器不能走缓存 */
	return reg == DEMO_REG_STATUS || reg == DEMO_REG_INT_STAT ||
	       (reg >= DEMO_REG_TEMP && reg <= DEMO_REG_TEMP + 1); /* 0x01..0x02 */
}

static const struct regmap_config demo_regmap_config = {
	.reg_bits	= 8,
	.val_bits	= 8,
	.reg_stride	= 1,
	.max_register	= 0x2f,		/* 示例，按实际寄存器空间填写 */
	.cache_type	= REGCACHE_RBTREE,
	.volatile_reg	= demo_volatile_reg,
};

/* probe 中： */
priv->map = devm_regmap_init_i2c(client, &demo_regmap_config);
if (IS_ERR(priv->map))
	return dev_err_probe(dev, PTR_ERR(priv->map), "regmap init failed\n");
```

几个配置项决定了正确性而非仅仅“方便”。`reg_bits`/`val_bits` 必须与总线上的帧格式一致；错一位，整片寄存器都会错位。`max_register` 与 `reg_stride` 用于合法性检查；`volatile_reg` 返回真的寄存器不进入缓存；`cache_type` 选择缓存实现（`REGCACHE_RBTREE`、`REGCACHE_MAPLE` 等，`REGCACHE_NONE` 关闭缓存）；`reg_defaults` 可在硬件复位后提供上电默认值；`use_single_read` 让批量读取退化为单次访问，适合不支持连续地址突发的器件。`regmap_read()`、`regmap_write()`、`regmap_update_bits()`（读-改-写）和 `regmap_bulk_read()` 是驱动最常用的入口。{{src:regmap-header}}

缓存语义是 regmap 最容易误用的地方。v6.18 的 `_regmap_read()` 在 `cache_bypass` 为假时先查缓存：如果该寄存器有缓存值，就直接返回而不访问总线；未命中时才真正读硬件，并把结果写回缓存。也就是说，被错误地当作“非易失”的传感器数据寄存器会一直返回旧值。反过来，所有由硬件异步更新、读后清零或状态性的寄存器都应通过 `volatile_reg` 或 `volatile_table` 标成易失，才能每次直达硬件。缓存带来的收益是减少总线访问、支持休眠恢复后的 `regcache_sync()`；代价是驱动必须准确描述寄存器语义，否则调试时会出现“用 i2cget 读是新的、驱动读总是旧的”这种诡异现象。{{src:w5-regmap-core}}{{src:regmap-header}}

regmap 的锁也值得说清：它保护单次寄存器访问与缓存的内部一致性，但**不会**把“读温度高字节、再读低字节”或“先检查状态、再清中断”变成原子操作。复合序列要由驱动自己的 mutex 保护；如果同一个锁既保护慢速总线访问，又被用于可能睡眠的等待，就要检查锁顺序，避免与中断线程或其他路径形成死锁。{{src:kernel-i2c}}{{src:kernel-locking}}

:::insight[regmap 是“寄存器语义”的适配层，不是万能总线抽象]
regmap 假设器件有一个线性的寄存器地址空间和固定的寄存器/值宽度。多数传感器、音频 codec、PMIC 符合这个假设，所以收益很大：同一套读改写代码可以同时支持 I2C 与 SPI 版本，缓存与可访问性检查集中在一处。但遇到分页地址、寄存器宽度混合、要求特殊突发字节序、或根本没有寄存器概念的流式器件时，强行套 regmap 会把简单问题复杂化；此时保留 `i2c_transfer()`/`spi_message` 的直接路径，或通过 `regmap_config` 的 `reg_read`/`reg_write` 回调定制访问，更诚实。{{src:regmap-header}}
:::

## 一个教学型 I2C 传感器驱动骨架

下面的设备树与代码都是教学示例：`acme,demo-ts` 不是内核既有 binding，寄存器地址 `0x00`、`0x01` 等以及换算系数都是假定值，真实产品必须按数据手册、原理图与已有 binding 规范重写。示例假设一条 100 kHz 的 I2C 总线，地址 `0x48` 只是占位示例，实际地址以原理图和 `i2cdetect` 为准。

下面的驱动骨架沿用上一节的 `demo_volatile_reg` 与 `demo_regmap_config`，寄存器地址表已统一：`DEMO_REG_TEMP = 0x01`，温度结果占 `0x01–0x02` 两个字节，因此两个字节都在 `volatile_reg` 的范围内，`regmap_bulk_read()` 每次都会直达硬件。两段代码里的宏定义值相同；合并成一个 `.c` 文件时只保留一份定义即可，不要同时保留两份 `demo_regmap_config`。

```dts title="板级 DTS 片段（教学示例，非真实 binding）"
&i2c1 {
	pinctrl-names = "default";
	pinctrl-0 = <&i2c1_pins_default>;	/* 由 SoC pinctrl 驱动定义 */
	clock-frequency = <100000>;		/* 按目标板与器件上限确定 */
	status = "okay";

	demo_ts: temp-sensor@48 {
		compatible = "acme,demo-ts";	/* 教学示例 */
		reg = <0x48>;			/* 7 位地址；示例值 */
	};
};
```

```c title="drivers/misc/demo_ts.c（教学型 I2C 传感器骨架，硬件值均为假定）"
// SPDX-License-Identifier: GPL-2.0
#include <linux/i2c.h>
#include <linux/mod_devicetable.h>
#include <linux/module.h>
#include <linux/mutex.h>
#include <linux/regmap.h>
#include <linux/sysfs.h>

#define DEMO_REG_ID		0x00
#define DEMO_ID_VALUE		0x5a
#define DEMO_REG_TEMP		0x01
#define DEMO_REG_CONFIG		0x03

struct demo_ts {
	struct i2c_client *client;
	struct regmap *map;
	struct mutex lock;	/* 保护多寄存器读取序列与校准状态 */
};

static int demo_read_temp_milli(struct demo_ts *ts, int *milli)
{
	u8 raw[2];
	s16 val;
	int ret;

	ret = regmap_bulk_read(ts->map, DEMO_REG_TEMP, raw, sizeof(raw));
	if (ret)
		return ret;

	/* 教学假定：16 位有符号、大端，1 LSB = 1/16 °C */
	val = (s16)((raw[0] << 8) | raw[1]);
	*milli = (int)val * 1000 / 16;
	return 0;
}

static ssize_t temp_input_show(struct device *dev,
			       struct device_attribute *attr, char *buf)
{
	struct demo_ts *ts = dev_get_drvdata(dev);
	int milli, ret;

	mutex_lock(&ts->lock);
	ret = demo_read_temp_milli(ts, &milli);
	mutex_unlock(&ts->lock);
	if (ret)
		return ret;
	return sysfs_emit(buf, "%d\n", milli);
}
static DEVICE_ATTR_RO(temp_input);

static struct attribute *demo_ts_attrs[] = {
	&dev_attr_temp_input.attr,
	NULL,
};
static const struct attribute_group demo_ts_group = {
	.attrs = demo_ts_attrs,
};

static int demo_ts_probe(struct i2c_client *client)
{
	struct device *dev = &client->dev;
	struct demo_ts *ts;
	unsigned int id;
	int ret;

	ts = devm_kzalloc(dev, sizeof(*ts), GFP_KERNEL);
	if (!ts)
		return -ENOMEM;
	ts->client = client;

	ts->map = devm_regmap_init_i2c(client, &demo_regmap_config);
	if (IS_ERR(ts->map))
		return dev_err_probe(dev, PTR_ERR(ts->map), "regmap init\n");

	ret = devm_mutex_init(dev, &ts->lock);
	if (ret)
		return ret;

	ret = regmap_read(ts->map, DEMO_REG_ID, &id);
	if (ret)
		return dev_err_probe(dev, ret, "read chip id\n");
	if ((id & 0xff) != DEMO_ID_VALUE)
		return dev_err_probe(dev, -ENODEV, "unexpected chip id 0x%02x\n", id);

	i2c_set_clientdata(client, ts);
	ret = devm_device_add_group(dev, &demo_ts_group);
	if (ret)
		return dev_err_probe(dev, ret, "add sysfs group\n");

	dev_info(dev, "demo sensor ready\n");
	return 0;
}

static void demo_ts_remove(struct i2c_client *client)
{
	/* 教学简化：无中断、无异步读者。正式驱动应先停掉事件源，
	 * 再让子系统撤销用户接口；注册到 IIO/hwmon/thermal 更合适。 */
	dev_dbg(&client->dev, "remove %s\n", dev_name(&client->dev));
}

static const struct of_device_id demo_ts_of_match[] = {
	{ .compatible = "acme,demo-ts" },	/* 教学示例 */
	{ }
};
MODULE_DEVICE_TABLE(of, demo_ts_of_match);

static const struct i2c_device_id demo_ts_id[] = {
	{ "demo-ts", 0 },
	{ }
};
MODULE_DEVICE_TABLE(i2c, demo_ts_id);

static struct i2c_driver demo_ts_driver = {
	.driver = {
		.name		= "demo-ts",
		.of_match_table	= demo_ts_of_match,
	},
	.probe	= demo_ts_probe,
	.remove	= demo_ts_remove,	/* v6.18 返回 void */
	.id_table	= demo_ts_id,
};
module_i2c_driver(demo_ts_driver);
MODULE_LICENSE("GPL");
```

这段骨架把几个现代约定固定下来。`i2c_set_clientdata()`/`i2c_get_clientdata()` 建立 `client` 与私有数据的双向关联；`devm_*` 负责释放，错误路径只需 `return dev_err_probe(...)`，不必手写逐层 goto；`remove` 在 v6.18 中返回 `void`，不应再写 `return 0`；所有寄存器访问走 `regmap`，每次读温度序列由 `ts->lock` 保护。`temp_input` 只是为了教学观察而设的只读属性，不是可提交的上游 ABI；正式驱动应把读数注册到[第 19 章](#/chapter/19-input-iio)讨论的 IIO、hwmon 或 thermal，由子系统管理并发、通知与用户接口。

错误路径也要按“谁分配、谁释放”来检查：`devm_kzalloc` 申请的结构体里包含 `mutex`，`devm_mutex_init` 必须检查返回值；`devm_regmap_init_i2c` 返回 `ERR_PTR` 而不是 `NULL`；`devm_device_add_group` 失败后，probe 返回错误，devres 会按逆序撤销已注册的资源。若驱动未来加入中断，`request_threaded_irq` 也必须使用 devm 版本，并在 remove 前确保中断线程不再访问已拆除的用户接口。{{src:kernel-devres}}

## 排障视角：无应答、读错值与“缓存陈旧”

| 现象 | 先怀疑什么 | 观测点与判据 |
| --- | --- | --- |
| `i2cdetect -y <bus>` 扫不到地址 | 供电/复位、上拉、pinmux、总线号或 7 位地址配错 | 原理图与数据手册；`i2cdetect -l`；`/sys/bus/i2c/devices/`；`dmesg` 的 probe 日志 |
| probe 返回 `-ENXIO` 或 `-EREMOTEIO` | 从机没有 ACK：地址不对、器件未出复位、总线被占 | 示波器/逻辑分析仪看 START 后第 9 个时钟；确认 `reg` 是 7 位地址而非左移后的 8 位值 |
| 传输超时或 `-EIO` | SCL 被拉低（时钟拉伸/死锁）、上拉不足、控制器异常 | 逻辑分析仪看 SDA/SCL；检查控制器恢复流程与超时；确认没有硬中断中发起传输 |
| `i2cget` 读到新值，驱动读到旧值 | `volatile_reg` 漏标，regmap 缓存命中 | 对比 `regmap_read()` 与直接 `i2c_transfer()`；检查 `volatile_reg`/`volatile_table` 与缓存类型 |
| SPI 读回整体移位或全 0 | CPOL/CPHA、位宽、LSB-first、片选极性不匹配 | 对照数据手册的 SPI 时序图与设备树属性；用逻辑分析仪核对模式；检查 `spi_setup()` 返回值 |
| `probe` 反复 `-EPROBE_DEFER` | 供电 regulator、时钟、pinctrl 或父总线尚未就绪 | `dev_err_probe()` 日志；确认 `vdd-supply`、`clocks`、pinctrl state 与供应商驱动已加载 |

调试 I2C 时，`i2c-tools` 提供了一个不经过驱动的“旁路”视角：如果 `i2cdetect`/`i2cget` 能正常访问，而驱动不行，优先怀疑驱动的消息格式或 regmap 配置；如果旁路工具也不行，问题在总线、硬件或控制器驱动，而不是传感器驱动。使用 `i2cdetect -y` 前要确认总线号与器件地址，避免误扫重要总线；某些设备被扫描时可能进入异常状态，应查阅其数据手册。{{src:kernel-i2c}}

## 设计取舍：薄控制器、专外设、诚实的 regmap

控制器驱动的职责边界应当尽量薄：实现 `i2c_algorithm.xfer`/`smbus_xfer` 或 SPI 的传输引擎，处理时钟、复位、DMA 与总线恢复，然后把 adapter/controller 注册给 core。不要把某个传感器的寄存器逻辑塞进控制器驱动；也不要在外设驱动里用 `phys_to_virt()` 或直接操作 SoC 的 I2C 寄存器来“绕过框架”，那样会把板级差异和并发问题带进每一颗传感器。{{src:kernel-i2c}}{{src:kernel-spi}}

外设驱动选择 API 的顺序可以概括为：寄存器语义清晰、需要缓存与可移植性时用 regmap；只有少量单次事务或时序特殊时用 `i2c_transfer()`/`spi_message`；只读一个字节寄存器且 adapter 支持时可优先用 SMBus helper。无论走哪条路，都要让设备树描述板级事实（总线、地址、片选、时钟、电源），不要把这些硬编码进驱动。regmap 并非“加上就自动正确”：`volatile_reg`、`max_register`、cache 类型与锁范围都要按器件真实行为设计；把不确定的寄存器语义在注释/文档里写清楚，比默认关闭缓存更值得。{{src:regmap-header}}{{src:kernel-dt-bindings}}

:::bridge[从裸机 I2C 时序到 Linux client 驱动]
裸机时你既是控制器也是外设驱动：拉 START、等 ACK、控制 SCL 拉伸，全部自己写。Linux 把控制器那半边交给 SoC 厂商的 adapter 驱动，你要写的只有“对这颗芯片发什么消息、读回的数据怎么解释、以什么用户接口暴露”。这就像把 STM32 HAL 里的 `HAL_I2C_Mem_Read()` 搬到了内核：你不再计算寄存器地址，但必须选对 `i2c_msg`/SMBus 事务、处理错误码、标注哪些寄存器可变，以及决定在什么上下文中发起传输。
:::

:::takeaway[本章速记]
- I2C/SPI 都分控制器驱动与外设驱动；前者注册 adapter/controller，后者通过 `i2c_client`/`spi_device` 发消息，不能互越边界。
- `i2c_transfer()` 返回消息数，成功等于 `num`；寄存器读通常由“写地址 + 读数据”两条 `i2c_msg` 组成；SMBus helper 适合标准一字节寄存器事务。
- SPI 用 `spi_message` 组织 `spi_transfer`，同一 message 保持片选；模式、片选极性、位宽由 `spi_device`/设备树决定。
- regmap 统一寄存器读写与缓存：`volatile_reg` 漏标会把新数据读成旧值；regmap 的锁不替代驱动自己的复合序列锁。
- 现代 `i2c_driver.remove`/`spi_driver.remove` 返回 `void`；probe 用 `devm_*` 与 `dev_err_probe()`，把读数接到正确的子系统而不是自造 ABI。

下一章就看“正确的子系统”有哪些：同样一颗温度传感器，input、IIO、hwmon、thermal 各自解决什么问题，以及怎样避免把同一个读数重复注册到多个接口。
:::
