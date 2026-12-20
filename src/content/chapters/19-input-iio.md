## 同一个读数，四种契约

一颗温度传感器读数，可以出现在 `/dev/input/eventX`、`/sys/bus/iio/devices/iio:deviceX/in_temp_raw`、`/sys/class/hwmon/hwmonX/temp1_input`，也可以成为 thermal zone 的一次触发源。它们不是“四个驱动各读一遍芯片”那么简单：每个入口背后对应一种用户态约定、一套并发模型和一类问题域。选错入口，功能也许能“显示出来”，但用户态工具、策略与生命周期都会别扭。

更有意思的是按键：按键是输入事件，不该为了“看电平”去挤进 IIO；而一颗带报警阈值的温度传感器，可能既需要被应用采样，又需要让内核在过热时降频，这时正确的做法是共享同一份读数与锁，而不是在四个子系统里各注册一个设备。本章先给四种契约的坐标系，再分别落到 input、IIO、hwmon、thermal 的结构与代码，最后回答“这颗传感器到底该接哪个”。设备模型与 probe 基础见[第 7 章](#/chapter/07-device-model)，总线访问与 regmap 见[第 18 章](#/chapter/18-i2c-spi-regmap)。

| 子系统 | 回答的核心问题 | 典型对象 | 用户态入口 | 事件/缓冲 |
| --- | --- | --- | --- | --- |
| input | 用户“做了什么动作” | `input_dev` | `/dev/input/eventX`（evdev） | 事件流，`EV_KEY`/`EV_REL`/`EV_ABS` 等 |
| IIO | “测到了什么量，怎么换算与采样” | `iio_dev` + `iio_chan_spec` | `/sys/bus/iio/devices/iio:deviceX/`，可选 `/dev/iio:deviceX` | 直接读或触发缓冲 |
| hwmon | “现在硬件健康指标是多少” | `hwmon_chip_info`/`hwmon_ops` | `/sys/class/hwmon/hwmonX/` | 主要是只读属性与报警位 |
| thermal | “温度超限时内核该采取什么动作” | `thermal_zone_device` + cooling device | `/sys/class/thermal/` | trip 点、governor 周期轮询与控制 |

:::diagram[从芯片读数到四种用户态契约]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>采样源</strong><span>按键 GPIO、I2C/SPI 传感器、SoC 片上温度通道</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>内核对象</strong><span>`input_dev` / `iio_dev` / hwmon 设备 / `thermal_zone_device`</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>用户态契约</strong><span>evdev 事件、IIO raw/scale、hwmon 属性、thermal trip 与 policy</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>消费方</strong><span>libinput、工业采样程序、`sensors`、thermal governor/用户策略</span></div>
</div>
:::

这四种契约的“颗粒度”不同：input 面向事件，IIO 面向通道与采样，hwmon 面向可读的属性，thermal 面向策略。理解了这一点，下面的 API 就不再是零散函数，而是各自契约的实现手段。{{src:kernel-input}}{{src:kernel-iio}}{{src:kernel-hwmon}}{{src:kernel-thermal}}

:::bridge[从裸机“读一个 ADC”到 Linux 的子系统入口]
裸机里读温度通常是 `adc_read()` 后自己乘系数、存全局变量；调用者直接拿这个变量。Linux 里，“乘系数”变成 ABI 规定的 `scale`/`offset`，“存在哪里”变成用户态能看到的 sysfs 或事件节点，“谁来保护”变成子系统的锁与生命周期。你要先决定读数以什么契约暴露（事件？通道？监控属性？策略 trip？），再选对应的注册 API；而不是先写一个全局 `last_temp`，再想办法把它塞给所有人。
:::

## input：把按键变成事件流

input 子系统的核心对象是 `struct input_dev`。驱动先分配设备（`devm_input_allocate_device()` 是受管版本，解绑时自动注销），设置 `name`、`phys`、`id` 等身份信息，再用 `input_set_capability()` 声明它会产生哪些事件：按键是 `EV_KEY` 加具体 `KEY_*` 码；相对位移是 `EV_REL`；触摸/摇杆轴是 `EV_ABS`，并通常需要 `input_set_abs_params()` 给出范围、分辨率与死区。能力位（`evbit`、`keybit`、`absbit` 等）是用户态和上层 handler 判断“这个设备能干什么”的依据，必须在 `input_register_device()` 之前设置好。{{src:kernel-input}}

事件上报遵循“先报告、再同步”：`input_report_key()`、`input_report_rel()`、`input_report_abs()` 只更新状态并压入事件；`input_sync()` 表示这一帧/这一批事件结束，evdev 才会把它们作为一组交给用户态。只调用 `input_report_key()` 而漏掉 `input_sync()`，常见现象就是“evtest 能看到设备但没有事件”或应用迟迟收不到。事件代码来自 `linux/input-event-codes.h`，一旦发布就是用户态 ABI，不能随驱动随意更改。{{src:kernel-input}}

输入设备通常由中断驱动。硬件 GPIO 按键可以使用 `gpio-keys`，它的设备树绑定非常成熟：每个按键有 `gpios`、`linux,code`、可选的 `debounce-interval`（默认 5 ms）与 `wakeup-source`；驱动负责把 GPIO 边沿变成 `EV_KEY` 事件。直接使用 `gpio-keys` 通常比自己写一个按键驱动更可靠，因为去抖、唤醒、开机重复键等边界已经在驱动里处理过。{{src:w5-gpio-keys-binding}}

```dts title="板级 DTS：用 gpio-keys 描述按键（示例引脚按板卡替换）"
#include <dt-bindings/gpio/gpio.h>
#include <dt-bindings/input/linux-event-codes.h>

gpio-keys {
	compatible = "gpio-keys";
	autorepeat;

	key-enter {
		label = "User Enter";
		linux,code = <KEY_ENTER>;
		gpios = <&gpio0 12 GPIO_ACTIVE_LOW>;
		debounce-interval = <20>;	/* 毫秒，按按键特性调整 */
		wakeup-source;
	};
};
```

去抖不是 input 核心的免费功能。`gpio-keys` 在 probe 时会对每个 GPIO 按键先尝试 `gpiod_set_debounce()` 请求控制器做硬件去抖；如果返回错误，才回退到定时器做软件去抖，并依据 `gpiod_cansleep()` 决定用 hrtimer 还是普通 timer。这个“先硬件、后软件”的顺序值得在自己的按键驱动里复用：如果控制器不支持硬件去抖又忽略返回值，按键抖动就会直接变成一串重复的按下/释放事件。{{src:w5-gpio-keys}}

下面是一个最小输入按键骨架，用线程化中断读 GPIO 并上报 `KEY_ENTER`。它故意展示手写 input 设备的全过程；真实产品若有标准 GPIO 按键，优先用 `gpio-keys`，只有需要特殊手势、组合键或非标准硬件时才自己写。示例假定引脚低有效，按下时拉低，因此中断需要双边沿才能同时捕获按下与释放：

```c title="drivers/input/keyboard/demo_key.c（最小 input 按键骨架）"
#include <linux/gpio/consumer.h>
#include <linux/input.h>
#include <linux/interrupt.h>
#include <linux/mod_devicetable.h>
#include <linux/platform_device.h>

struct demo_key {
	struct gpio_desc *gpio;
	struct input_dev *input;
};

static irqreturn_t demo_key_irq(int irq, void *data)
{
	struct demo_key *key = data;
	int pressed = gpiod_get_value_cansleep(key->gpio);

	input_report_key(key->input, KEY_ENTER, pressed);
	input_sync(key->input);		/* 一次事件批次在此提交 */
	return IRQ_HANDLED;
}

static int demo_key_probe(struct platform_device *pdev)
{
	struct device *dev = &pdev->dev;
	struct demo_key *key;
	int irq, ret;

	key = devm_kzalloc(dev, sizeof(*key), GFP_KERNEL);
	if (!key)
		return -ENOMEM;

	key->gpio = devm_gpiod_get(dev, "key", GPIOD_IN);
	if (IS_ERR(key->gpio))
		return dev_err_probe(dev, PTR_ERR(key->gpio), "get key gpio\n");

	key->input = devm_input_allocate_device(dev);
	if (!key->input)
		return -ENOMEM;
	key->input->name = "demo-key";
	key->input->phys = "demo-key/input0";
	key->input->id.bustype = BUS_HOST;
	input_set_capability(key->input, EV_KEY, KEY_ENTER);

	ret = input_register_device(key->input);
	if (ret)
		return dev_err_probe(dev, ret, "register input device\n");

	/* 硬件去抖可用就交给控制器；失败时生产代码应回退到 timer */
	ret = gpiod_set_debounce(key->gpio, 20000);
	if (ret)
		dev_info(dev, "software debounce required (%d)\n", ret);

	irq = gpiod_to_irq(key->gpio);
	if (irq < 0)
		return irq;

	/* 双边沿：按下与释放都要上报；具体触发方式按硬件与控制器能力调整 */
	ret = devm_request_threaded_irq(dev, irq, NULL, demo_key_irq,
					IRQF_TRIGGER_FALLING | IRQF_TRIGGER_RISING |
					IRQF_ONESHOT, dev_name(dev), key);
	if (ret)
		return dev_err_probe(dev, ret, "request key irq\n");

	platform_set_drvdata(pdev, key);
	return 0;
}

static void demo_key_remove(struct platform_device *pdev)
{
	/* devm 输入设备在解绑时自动注销并释放 */
}

static const struct of_device_id demo_key_of_match[] = {
	{ .compatible = "acme,demo-key" },	/* 教学示例 */
	{ }
};
MODULE_DEVICE_TABLE(of, demo_key_of_match);

static struct platform_driver demo_key_driver = {
	.probe = demo_key_probe,
	.remove = demo_key_remove,
	.driver = { .name = "demo-key", .of_match_table = demo_key_of_match },
};
module_platform_driver(demo_key_driver);
MODULE_LICENSE("GPL");
```

这段骨架里，`input_report_key()` 与 `input_sync()` 成对出现；中断线程里用 `gpiod_get_value_cansleep()` 读取逻辑电平（active-low 已折算，按下为 1）；`input_register_device()` 放在 request IRQ 之前，避免中断先于设备注册到达。对需要轮询的按键，可用 `input_setup_polling()` 与 `input_set_poll_interval()` 让 input 核心定期调用 poll 函数，但轮询的延迟与功耗要自己权衡；能用电平中断与硬件去抖时，通常不必轮询。{{src:kernel-input}}

## IIO：采样、换算与触发缓冲

IIO（Industrial I/O）面向“有通道、有量纲、可能需要连续采样”的传感器：ADC、加速度计、陀螺仪、光强、温湿度、压力等。核心对象是 `struct iio_dev` 与一组 `struct iio_chan_spec`：每个通道声明类型（`IIO_TEMP`、`IIO_VOLTAGE`、`IIO_ACCEL` 等）、通道号、可导出的信息位（`info_mask_separate`）以及扫描布局 `scan_index`/`scan_type`。驱动实现 `struct iio_info.read_raw()`，按 `mask` 返回 `IIO_CHAN_INFO_RAW`、`IIO_CHAN_INFO_SCALE`、`IIO_CHAN_INFO_OFFSET`、`IIO_CHAN_INFO_SAMP_FREQ` 等。{{src:kernel-iio}}

IIO 的用户态换算约定是理解 `scale`/`offset` 的关键：**raw 先加 offset，再乘 scale，得到标准单位**。对温度通道，ABI 规定换算后的单位是毫摄氏度；因此若教学传感器 1 LSB = 1/16 °C = 62.5 m°C，`scale` 就应返回 `125/2`（`IIO_VAL_FRACTIONAL`），而不是直接返回 `0.0625` 或 `16`。若 raw=0 对应 −40 °C，则 offset 需要填 −640（单位是 raw 码，640 × 62.5 m°C = 40 °C），公式为 `(raw + offset) × scale`。把单位与符号搞错，用户态会得到看似合理但偏差巨大的温度。{{src:w5-iio-abi}}

```c title="drivers/iio/temperature/demo_ts_iio.c（通道与 read_raw 片段）"
#include <linux/iio/iio.h>
#include <linux/iio/buffer.h>
#include <linux/iio/triggered_buffer.h>

/* 假定已有：demo_read_temp_raw(ts, &raw) 与 demo_read_temp_milli(ts, &milli)，
 * 二者需要调用者持有 ts->lock；见第 18 章的 regmap 读取与换算。 */

static int demo_read_raw(struct iio_dev *indio_dev,
			 struct iio_chan_spec const *chan,
			 int *val, int *val2, long mask)
{
	struct demo_ts *ts = iio_priv(indio_dev);
	int ret;

	switch (mask) {
	case IIO_CHAN_INFO_RAW:
		if (!iio_device_claim_direct(indio_dev))
			return -EBUSY;	/* 缓冲/trigger 正在使用，直接读被禁止 */
		mutex_lock(&ts->lock);
		ret = demo_read_temp_raw(ts, val);
		mutex_unlock(&ts->lock);
		iio_device_release_direct(indio_dev);
		return ret ? ret : IIO_VAL_INT;
	case IIO_CHAN_INFO_SCALE:
		*val = 125;		/* 1 LSB = 125/2 m°C = 62.5 m°C */
		*val2 = 2;
		return IIO_VAL_FRACTIONAL;
	case IIO_CHAN_INFO_OFFSET:
		*val = 0;		/* 若 raw=0 对应 -40 °C，应填 -640 */
		return IIO_VAL_INT;
	default:
		return -EINVAL;
	}
}

static const struct iio_info demo_iio_info = {
	.read_raw = demo_read_raw,
};

static const struct iio_chan_spec demo_channels[] = {
	{
		.type = IIO_TEMP,
		.info_mask_separate = BIT(IIO_CHAN_INFO_RAW) |
				      BIT(IIO_CHAN_INFO_SCALE) |
				      BIT(IIO_CHAN_INFO_OFFSET),
		.scan_index = 0,
		.scan_type = {
			.sign = 's',
			.realbits = 16,
			.storagebits = 16,
			.endianness = IIO_CPU,
		},
	},
};

/* probe 尾部（省略 regmap 与 mutex 初始化）： */
indio_dev = devm_iio_device_alloc(dev, sizeof(*ts));
if (!indio_dev)
	return -ENOMEM;
ts = iio_priv(indio_dev);
indio_dev->name = "demo-ts";
indio_dev->info = &demo_iio_info;
indio_dev->channels = demo_channels;
indio_dev->num_channels = ARRAY_SIZE(demo_channels);
indio_dev->modes = INDIO_DIRECT_MODE;
return devm_iio_device_register(dev, indio_dev);
```

直接模式对应 `/sys/bus/iio/devices/iio:deviceX/in_temp_raw`、`in_temp_scale`、`in_temp_offset` 等属性；`read_raw()` 每次被读时访问一次硬件。若需要连续采样与时间戳，就要使用 IIO 的触发缓冲：驱动用 `devm_iio_triggered_buffer_setup()` 建立缓冲区，在触发处理里按 `scan_type` 把样本填进结构体并调用 `iio_push_to_buffers_with_timestamp()`；通道的 `scan_index` 决定样本在缓冲中的顺序，`IIO_CHAN_SOFT_TIMESTAMP` 可添加时间戳通道。用户态通过 `/sys/bus/iio/devices/iio:deviceX/buffer/enable`、`buffer/length` 与 `trigger/current_trigger` 控制。直接读与缓冲读互斥：直接读路径要先 `iio_device_claim_direct()`（v6.18 返回 `bool`，成功为 `true`），失败说明缓冲正在使用，应返回 `-EBUSY` 而不是硬读；若需在缓冲能力上独占访问，则使用 `iio_device_claim_buffer_mode()` / `iio_device_release_buffer_mode()`。{{src:kernel-iio}}{{src:w5-iio-abi}}

## hwmon：给监控工具一个稳定接口

hwmon 的目标是“让 `sensors` 之类的监控工具稳定地读到硬件健康指标”。它不提供采样触发、缓冲区或事件流；核心是 `struct hwmon_chip_info`：一组通道类型与属性位（例如 `HWMON_CHANNEL_INFO(temp, HWMON_T_INPUT | HWMON_T_MAX | HWMON_T_ALARM)`），以及 `struct hwmon_ops` 的 `is_visible()` 与 `read()`/`write()`。驱动用 `devm_hwmon_device_register_with_info()` 注册，用户态看到 `/sys/class/hwmon/hwmonX/temp1_input`、`temp1_max`、`temp1_alarm` 等属性。{{src:kernel-hwmon}}

单位是 hwmon ABI 的一部分：温度是毫摄氏度，电压是毫伏，电流是毫安，功率是微瓦，风扇转速是 RPM；具体属性的符号与单位以 hwmon sysfs 接口文档为准。`read()` 回调的 `val` 直接按该单位返回，不做额外缩放。`is_visible()` 可以按通道与属性返回权限（例如只读 `0444`，或把可写阈值暴露为 `0644`）；把全部属性都暴露为可写，往往意味着驱动没有真正实现对应的写路径。{{src:w5-hwmon-sysfs}}

```c title="drivers/hwmon/demo_ts_hwmon.c（hwmon 属性与注册片段）"
#include <linux/hwmon.h>

static int demo_hwmon_read(struct device *dev, enum hwmon_sensor_types type,
			   u32 attr, int channel, long *val)
{
	struct demo_ts *ts = dev_get_drvdata(dev);
	int milli, ret;

	if (type != hwmon_temp || attr != hwmon_temp_input)
		return -EOPNOTSUPP;

	mutex_lock(&ts->lock);
	ret = demo_read_temp_milli(ts, &milli);	/* 第 18 章的换算助手 */
	mutex_unlock(&ts->lock);
	if (ret)
		return ret;

	*val = milli;		/* 毫摄氏度 */
	return 0;
}

static umode_t demo_hwmon_is_visible(const void *data,
				     enum hwmon_sensor_types type,
				     u32 attr, int channel)
{
	return type == hwmon_temp ? 0444 : 0;
}

static const struct hwmon_ops demo_hwmon_ops = {
	.is_visible = demo_hwmon_is_visible,
	.read = demo_hwmon_read,
};

static const struct hwmon_channel_info *const demo_hwmon_info[] = {
	HWMON_CHANNEL_INFO(temp, HWMON_T_INPUT),
	NULL,
};

static const struct hwmon_chip_info demo_hwmon_chip = {
	.ops = &demo_hwmon_ops,
	.info = demo_hwmon_info,
};

/* probe 尾部： */
struct device *hwmon_dev;

hwmon_dev = devm_hwmon_device_register_with_info(dev, "demo_ts", ts,
						 &demo_hwmon_chip, NULL);
if (IS_ERR(hwmon_dev))
	return dev_err_probe(dev, PTR_ERR(hwmon_dev), "register hwmon\n");
```

注意 `devm_hwmon_device_register_with_info()` 返回的是 `struct device *`（或 `ERR_PTR`），不是 `int`；把它当 errno 判断是最常见的笔误之一。hwmon 设备没有“每次打开”的 `open()`/`release()` 生命周期，也没有 input 那样的 event 节点；它适合“随时读一个当前值”的监控场景。并且，通过 `CONFIG_THERMAL_HWMON`，thermal 核心会为每个 thermal zone 类型创建 hwmon 接口（`tempN_input`、`tempN_critical` 等）；这意味着**如果同一颗传感器已经作为 thermal zone 注册，通常不需要再独立注册一个 hwmon 设备**，否则用户态会看到两个来源相同、命名与刷新语义不同的温度属性。{{src:kernel-hwmon}}{{src:w5-thermal-sysfs}}

## thermal：从读数到闭环

thermal 子系统关心的不是“读温度”，而是“温度越过阈值之后怎么办”。设备树里用 `thermal-zones` 描述一个或多个热区：`thermal-sensors = <&sensor 0>` 指向温度提供者；`trips` 里列出一组 `temperature`（毫摄氏度）、`hysteresis` 与 `type`（`active`、`passive`、`hot`、`critical`）；`cooling-maps` 把某个 trip 与 cooling device 绑定，并给出可用的冷却状态范围。`polling-delay` 与 `polling-delay-passive` 决定 thermal 核心轮询 `get_temp()` 的周期（毫秒）。{{src:w5-thermal-zones-binding}}{{src:kernel-thermal}}

传感器侧只需要提供 `struct thermal_zone_device_ops`，至少实现 `get_temp()`：把当前温度以毫摄氏度写入 `*temp`，成功返回 0。若驱动用设备树描述，推荐 `devm_thermal_of_zone_register(dev, id, data, ops)`：它按设备树中的 `thermal-sensors` phandle 与 `id` 找到对应 zone，并把 `data` 作为 `thermal_zone_device_priv()` 的返回值。这里的 API 在近几个内核版本里改过名字：旧资料常见的 `devm_thermal_zone_of_sensor_register()` 已不是 v6.18 的声明，写新驱动要以当前头文件为准。{{src:kernel-thermal}}

```dts title="板级 DTS：热区、trip 与 cooling-map（教学示例）"
#include <dt-bindings/thermal/thermal.h>

/* 传感器节点需声明：#thermal-sensor-cells = <1>;（若只有一个传感器也可用 0） */
thermal-zones {
	demo_thermal: demo-thermal {
		polling-delay-passive = <250>;
		polling-delay = <1000>;
		thermal-sensors = <&demo_ts 0>;

		trips {
			demo_alert: trip-point0 {
				temperature = <85000>;	/* 毫摄氏度 */
				hysteresis = <2000>;
				type = "passive";
			};
			demo_crit: trip-point1 {
				temperature = <105000>;
				hysteresis = <1000>;
				type = "critical";
			};
		};

		cooling-maps {
			map0 {
				trip = <&demo_alert>;
				/* 以板卡实际的 cooling device 与范围替换 */
				cooling-device = <&cpu0 THERMAL_NO_LIMIT THERMAL_NO_LIMIT>;
			};
		};
	};
};
```

```c title="drivers/thermal/demo_ts_thermal.c（thermal zone 注册片段）"
#include <linux/thermal.h>

static int demo_get_temp(struct thermal_zone_device *tz, int *temp)
{
	struct demo_ts *ts = thermal_zone_device_priv(tz);
	int milli, ret;

	mutex_lock(&ts->lock);
	ret = demo_read_temp_milli(ts, &milli);
	mutex_unlock(&ts->lock);
	if (ret)
		return ret;

	*temp = milli;		/* 毫摄氏度 */
	return 0;
}

static const struct thermal_zone_device_ops demo_tz_ops = {
	.get_temp = demo_get_temp,
};

/* probe 尾部： */
tz = devm_thermal_of_zone_register(dev, 0, ts, &demo_tz_ops);
if (IS_ERR(tz))
	return dev_err_probe(dev, PTR_ERR(tz), "register thermal zone\n");
```

注册成功后，`/sys/class/thermal/thermal_zoneX/` 下会出现 `type`、`temp`、`mode`、`policy`、`trip_point_0_temp`、`trip_point_0_type` 等属性；cooling device 则位于 `/sys/class/thermal/cooling_deviceX/`（`type`、`cur_state`、`max_state`）。governor（如 `step_wise`、`fair_share`、`power_allocator`）根据 trip 与 cooling map 决定把冷却状态推到哪一档。`critical` trip 到达时通常由 thermal 核心触发关机或紧急动作；`passive` 通常降频；`active` 控制风扇等主动冷却设备。具体 governor 选择与可调参数以系统实际暴露的 `available_policies` 为准。{{src:w5-thermal-sysfs}}{{src:kernel-thermal}}

thermal 也允许驱动在 `set_trips()` 里把“当前关注的最低/最高温度窗口”告诉硬件，让传感器在越界时才发中断，减少轮询；这是可选优化，需要硬件支持。`change_mode()` 可响应 `enabled`/`disabled` 切换。`get_temp()` 由 thermal 核心的更新路径在持锁、可睡眠的上下文中调用，通常来自轮询工作队列或驱动主动触发的更新；但如果驱动在硬中断里直接调用 `thermal_zone_device_update()`，内部互斥锁会立刻报错，正确做法是用线程化中断或工作队列触发更新。传感器接在 I2C 上时，`get_temp()` 里走 `regmap`/`i2c_transfer` 是常见做法，前提是调用上下文允许睡眠且不会与 IIO 路径形成锁顺序问题。{{src:kernel-thermal}}{{src:kernel-i2c}}

## 该选哪一个：决策表与“单一事实来源”

把前面的职责放到一张表里，就得到这份选型指南：

| 你的器件/需求 | 首选子系统 | 理由与用户态工具 |
| --- | --- | --- |
| 按键、开关、旋转编码器、触摸屏 | input | 事件语义、去抖/重复、evdev/libinput 生态 |
| ADC、IMU、光感、湿度、需要 scale/offset 与连续采样 | IIO | 通道模型、触发缓冲、标准换算与工业采样工具 |
| 机箱/板卡温度、风扇、电压、功率，主要给人看 | hwmon | `/sys/class/hwmon` 固定命名与 `sensors` 等工具 |
| 需要内核在高温时降频、关断或控制风扇 | thermal | trip/cooling/governor 闭环，能执行策略 |
| 既要做热保护，又要给应用读原始采样 | thermal + IIO，或 thermal + hwmon（由 thermal 提供） | 共享同一份读数与锁；不要重复注册两套温度设备 |

最后一行是本章的核心取舍。一颗温度传感器同时出现在 IIO 与 thermal 是合理的：IIO 给应用提供 raw/scale/offset、采样频率与触发缓冲；thermal 用同一份读数做保护策略。但**同时独立注册 hwmon 与 thermal 通常没有必要**：thermal 核心已经提供 hwmon 兼容接口，独立 hwmon 会重复暴露 `tempN_input` 并带来两套刷新语义。若只是做健康监控、不需要内核策略，选 hwmon 即可；若需要阈值事件与缓冲采样，选 IIO；若需要内核闭环，选 thermal，并视需要叠加 IIO。{{src:kernel-thermal}}{{src:w5-thermal-sysfs}}{{src:kernel-hwmon}}

:::warning[不要把“温度”同时硬塞进所有子系统]
“多注册几个接口总没坏处”在温度传感器上尤其危险：两份独立的 `tempN_input` 可能来自不同的缓存/轮询时刻；IIO 的缓冲模式与直接读会互斥；thermal 的 `get_temp()` 可能在不允许睡眠的上下文被调用，而它与 IIO `read_raw()` 共用同一把锁时还要避免上下文反转。先确定唯一的事实来源与锁，再决定暴露哪些契约；需要多入口时，让一个子系统做数据所有者，其他入口复用它，而不是各自去读芯片。
:::

## 排障视角：读数不对、事件不来、策略不触发

| 现象 | 先查什么 | 观测点与判据 |
| --- | --- | --- |
| `/dev/input/eventX` 没有事件 | 能力位是否设置、`input_sync()` 是否调用、IRQ 是否触发 | `evtest`；`/proc/bus/input/devices` 的能力位；确认 `input_report_key()` 与 `input_sync()` 成对 |
| 按键一次出现多次事件或粘连 | 去抖没做或 `gpiod_set_debounce()` 失败被忽略 | 逻辑分析仪看边沿；对照 `gpio-keys` 的硬件去抖→软件回退策略；检查 `debounce-interval` |
| IIO `in_temp_raw` 与预期不符 | scale/offset 单位、字节序、符号扩展、raw 未加 offset | 用 `iio_info`/sysfs 读 raw、scale、offset；按 `(raw+offset)*scale` 手算对照数据手册 |
| IIO 直接读返回 `-EBUSY` | 缓冲/trigger 正在使用，直接模式被禁止 | `/sys/bus/iio/devices/iio:deviceX/buffer/enable`；确认是否要 `iio_device_claim_direct()` 后再访问 |
| hwmon 值看似差 1000 倍 | 单位错误：把摄氏度当毫摄氏度返回，或电压未换算成毫伏 | 对照 `w5-hwmon-sysfs` 的单位约定；`sensors` 显示值与手算比对 |
| thermal 不降频 | zone 没绑定 sensor、trip 未触发、cooling map 没匹配、governor 未启用 | `thermal_zoneX/temp`、`trip_point_X_temp`、`cooling_deviceX/cur_state`、`policy` 与 `mode` |
| thermal 报 `get_temp` 失败/睡眠告警 | 在原子上下文访问 I2C 传感器，或锁被 IIO 路径长期占用 | 调用栈；确认读取路径上下文与 `ts->lock` 的持有者；必要时改为轮询/线程化读取 |

这些现象里，有一半不是“寄存器读错”，而是契约没对齐：单位、上下文、锁、能力位。排障时先确认子系统契约，再回到总线层用第 18 章的方法看传输，往往比反复改寄存器更快。

## 设计取舍：ABI 是承诺，不是实现细节

input 的事件码、IIO 的 `in_temp_raw`/scale、hwmon 的 `tempN_input`、thermal 的 trip 语义，都是与用户态之间的长期约定。驱动内部可以重构，用户态看到的名字、单位与行为却不能随意变。选择子系统，本质上是选择“我愿意承诺哪一种用户态行为”。input 承诺事件流与键码语义；IIO 承诺通道、量纲与采样模型；hwmon 承诺按标准命名的可读属性；thermal 承诺由内核根据 trip/governor 执行策略。{{src:kernel-input}}{{src:kernel-iio}}{{src:kernel-hwmon}}{{src:kernel-thermal}}

这也解释了为什么“先在 IIO 里读 raw，再让 thermal 自己调 I2C 读一遍”不是好设计：两份读数、两把锁、两个时序，最后会出现保护策略看到的温度与用户态看到的温度不一致。更稳妥的模式是：驱动持有一个采样函数与一把锁，IIO 的 `read_raw()`、thermal 的 `get_temp()`（以及可选的事件/阈值逻辑）都调用它；hwmon 接口若需要，就让 thermal 核心的 hwmon 扩展提供，或只保留一个入口。代价是要在驱动里明确上下文限制（谁能在原子上下文调用、谁必须在进程上下文），收益是策略与观测共享同一份事实。{{src:kernel-thermal}}

:::insight[子系统是“用户态契约”的实现，不是分类标签]
input、IIO、hwmon、thermal 的差异不只是数据结构，而是它们对用户态做的承诺：事件、通道样本、监控属性、策略动作。一个传感器驱动可以同时满足多种契约，但必须有一个读数的“事实来源”与清晰的锁/上下文规则。把子系统当标签贴满，只会得到互相矛盾的温度；把契约想清楚，再选一个主入口、按需复用，才是驱动架构的取舍。
:::

:::takeaway[本章速记]
- input 管事件：`input_set_capability()` 先声明能力，`input_report_*()` 与 `input_sync()` 成对；去抖优先硬件、失败再软件回退（参考 `gpio-keys`）。
- IIO 管采样：`iio_chan_spec` + `read_raw()`；raw、scale、offset 按 `(raw+offset)×scale` 换算，温度结果单位是毫摄氏度；缓冲模式用 trigger/buffer 与 `iio_push_to_buffers_with_timestamp()`。
- hwmon 管监控：`hwmon_chip_info` + `hwmon_ops`，按毫摄氏度/毫伏/毫安/微瓦/RPM 等标准单位提供只读属性；不提供事件流。
- thermal 管策略：`thermal-zones` + `trips` + `cooling-maps`；传感器实现 `get_temp()` 并通过 `devm_thermal_of_zone_register()` 注册，thermal 核心还能提供 hwmon 兼容接口。
- 先定唯一事实来源与锁，再决定暴露哪些契约；温度传感器不要同时硬塞进 hwmon、thermal、IIO 各自独立去读芯片。

下一章从“单个传感器”走到“多组件管线”：音频的 ASoC/ALSA 与显示的 DRM/KMS 都把时钟、格式、拓扑和缓冲拆给多个对象，任何一段没对齐，整条链路都不出声、不出图。
:::
