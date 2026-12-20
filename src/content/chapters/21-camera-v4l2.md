## 一帧图像，要走多长的链路

在裸机上做摄像头采集，流程往往是一条直线：配置 Sensor 寄存器、配置 CSI/DCMI、启动 DMA、等帧中断、把 buffer 交给应用。到了 Linux，这条直线被拆成一条**media graph**：Sensor 是一个 V4L2 subdev，CSI 接收端是另一个 subdev，ISP 可能又拆成若干 subdev，最后才是一个暴露 `/dev/videoX` 的 capture 节点。用户态不直接“配置 CSI 寄存器”，而是通过 `/dev/mediaX` 查看和配置这条图，再通过 `/dev/videoX` 排队与取帧。

这条链路的故障也特别有层次：Sensor 没 probe、CSI 没绑定、link 没使能、pad 格式不匹配、VB2 没排队、DMA-BUF 没同步，任何一层出问题，用户态都只看到“没图”或“花屏”。本章按“图拓扑 → subdev/async → VB2 与缓冲 → 工具观测 → 排障”的顺序展开。设备树与 graph 基础见[第 4 章](#/chapter/04-devicetree)，I2C/regmap 见[第 18 章](#/chapter/18-i2c-spi-regmap)，DMA 与缓存一致性见[第 10 章](#/chapter/10-memory-dma)。

| 阶段 | 典型实体 | 控制/数据接口 | 关注点 |
| --- | --- | --- | --- |
| 感光与输出 | Sensor | I2C/CCI 控制 + MIPI CSI-2 数据 | 上电/时钟/复位、模式表、lane 数、link frequency |
| 接收 | CSI-2 receiver（D-PHY） | SoC 内部：CSI host + PHY | lane 映射、D-PHY 时序、错误计数、DMA 写出 |
| 处理 | ISP（可选，可能多级） | subdev 链（sink→source） | 格式/尺寸/裁剪、3A、统计、缩放 |
| 写内存 | capture / DMA 引擎 | VB2 队列 + `video_device` | 缓冲大小、地址、格式、帧率、DMA 同步 |
| 用户态 | `/dev/mediaX` + `/dev/videoX` | media-ctl / v4l2-ctl / libcamera 等 | 图配置、格式协商、取帧、零拷贝 |

:::diagram[从 Sensor 到用户态 buffer 的媒体管线]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>Sensor subdev</strong><span>I2C 控制；按模式输出 Bayer/RAW 数据</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>CSI-2 receiver</strong><span>D-PHY 接收，按 lane 拆包；sink pad 收、source pad 发</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>ISP（可选）</strong><span>Bayer→YUV、缩放、裁剪、统计；每级都有 sink/source pad</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>Capture / DMA</strong><span>VB2 队列把 buffer 给 DMA；每帧完成后 `vb2_buffer_done()`</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>video node / DMA-BUF</strong><span>`/dev/videoX` 出帧；可 mmap 或导出 dma-buf 给显示/GPU</span></div>
</div>
:::

## Media graph：entity、pad、link

Media Controller 把设备抽象成有向图：**entity** 是一个可独立配置的媒体对象（一个 subdev、一个 video node、一个 CSI 接收端），**pad** 是 entity 上的端口（`MEDIA_PAD_FL_SINK` 接收、`MEDIA_PAD_FL_SOURCE` 发送），**link** 把 source pad 连到 sink pad。应用通过 `media-ctl -p` 看到的，就是这些 entity、pad、当前格式与 link 是否启用。只有从某个 video node 的 sink pad 沿启用的 link 一路回溯到 Sensor source pad，一条可用的采集管线才成立。{{src:kernel-media-controller}}{{src:kernel-v4l2-subdev}}

Media graph 与设备树 graph 是两层描述：设备树用 `port`/`endpoint`/`remote-endpoint` 描述硬件连接（谁是传感器、谁是 CSI、走几条 lane）；内核启动后，驱动根据这些端点建立 media entity 与 pad link。设备树“连了线”不代表 media link 就会被自动启用；哪些 link 是 immutable、哪些允许用户态启用或禁用，由驱动创建 link 时的 flags 决定（`MEDIA_LNK_FL_ENABLED`、`MEDIA_LNK_FL_IMMUTABLE` 等）。media-ctl 修改格式时，必须保证整条路径上相邻 pad 的格式与尺寸能对上，否则取流时 CSI/ISP 会报错或直接超时。{{src:kernel-media-controller}}{{src:kernel-v4l2-async}}

对 subdev 而言，pad 配置通过 `struct v4l2_subdev_pad_ops` 暴露：`enum_mbus_code()` 枚举支持的媒体总线格式，`enum_frame_size()` 枚举尺寸，`get_fmt()`/`set_fmt()` 读写格式，`enable_streams()`/`disable_streams()` 控制流。`struct v4l2_subdev_format` 中 `which` 区分 `V4L2_SUBDEV_FORMAT_TRY`（试探，不改硬件）与 `V4L2_SUBDEV_FORMAT_ACTIVE`（生效）；`pad` 指定操作哪个 pad。v6.18 的 subdev 会为每个 pad 保存一份 `v4l2_subdev_state`，驱动通过 `v4l2_subdev_state_get_format()` 取得对应状态。{{src:kernel-v4l2-subdev}}

## subdev：把芯片控制面做成可组合的节点

Sensor 与 CSI/ISP 的驱动都以 `struct v4l2_subdev` 为核心：它包含 `entity`（media 图中的节点）、`pads`、`ops`（core/video/pad 等回调）、可选的 `ctrl_handler`。`struct v4l2_subdev_ops` 按操作类别分组：`pad` 负责格式与流控，`video` 负责过去常见的 `s_stream` 等，`core` 负责电源等。`v4l2_subdev_call(sd, pad, set_fmt, state, fmt)` 是统一的调用形式；直接调用 ops 指针容易漏掉包装层的兼容逻辑。{{src:kernel-v4l2-subdev}}

v6.18 对“启动/停止流”的约定有一个重要变化：`v4l2_subdev_video_ops.s_stream` 已标注为 DEPRECATED，新驱动应实现 `v4l2_subdev_pad_ops.enable_streams()` 与 `disable_streams()`，并把 `.s_stream` 指向 `v4l2_subdev_s_stream_helper` 以兼容旧调用方。调用方也应优先使用 `v4l2_subdev_enable_streams()`/`v4l2_subdev_disable_streams()` 而不是直接调 `.s_stream`。对于只有一个流的简单 Sensor，`streams_mask` 可以忽略；支持多路流的 subdev 需要设置 `V4L2_SUBDEV_FL_STREAMS` 并按 mask 校验。{{src:kernel-v4l2-subdev}}{{src:kernel-camera-sensor}}

Sensor 驱动还必须声明自己是 media graph 中的什么实体：设置 `sd.entity.function = MEDIA_ENT_F_CAM_SENSOR`，把所有 pad 标记为 source（`MEDIA_PAD_FL_SOURCE`），调用 `media_entity_pads_init()`；若还需要用户态可访问的 subdev 节点，则设置 `V4L2_SUBDEV_FL_HAS_DEVNODE`。Sensor 通常由 I2C 控制，所以用 `v4l2_i2c_subdev_init()` 初始化；`v4l2_subdev_init_finalize()` 分配并初始化 active state；注册则用 `v4l2_async_register_subdev_sensor()`，它会处理 sensor 的 fwnode 端点与异步匹配。{{src:kernel-camera-sensor}}{{src:kernel-v4l2-async}}

```c title="drivers/media/i2c/demo_sensor.c（V4L2 subdev 传感器骨架，硬件相关实现省略）"
// SPDX-License-Identifier: GPL-2.0
#include <linux/i2c.h>
#include <linux/mod_devicetable.h>
#include <linux/module.h>
#include <linux/mutex.h>
#include <linux/regmap.h>
#include <media/media-entity.h>
#include <media/v4l2-async.h>
#include <media/v4l2-common.h>
#include <media/v4l2-mediabus.h>
#include <media/v4l2-subdev.h>

#define DEMO_REG_STREAM	0x10	/* 教学假定，真实寄存器查数据手册 */

struct demo_sensor {
	struct v4l2_subdev sd;
	struct media_pad pad;
	struct mutex lock;
	struct regmap *map;	/* 第 18 章的寄存器访问 */
};

static inline struct demo_sensor *to_demo_sensor(struct v4l2_subdev *sd)
{
	return container_of(sd, struct demo_sensor, sd);
}

/* 省略：demo_apply_mode()/demo_write_reg() 按数据手册写寄存器 */
static int demo_set_fmt(struct v4l2_subdev *sd, struct v4l2_subdev_state *state,
			struct v4l2_subdev_format *format)
{
	struct v4l2_mbus_framefmt *fmt;

	if (format->pad != 0)
		return -EINVAL;
	fmt = v4l2_subdev_state_get_format(state, format->pad);
	*fmt = format->format;
	fmt->field = V4L2_FIELD_NONE;

	if (format->which == V4L2_SUBDEV_FORMAT_ACTIVE)
		return demo_apply_mode(to_demo_sensor(sd), fmt);
	return 0;
}

static int demo_init_state(struct v4l2_subdev *sd,
			   struct v4l2_subdev_state *state)
{
	struct v4l2_subdev_format fmt = {
		.which = V4L2_SUBDEV_FORMAT_TRY,
		.pad = 0,
		.format = {
			.code	= MEDIA_BUS_FMT_SRGGB10_1X10,
			.width	= 1280,		/* 示例模式 */
			.height	= 720,
			.field	= V4L2_FIELD_NONE,
		},
	};

	return demo_set_fmt(sd, state, &fmt);
}

static int demo_enable_streams(struct v4l2_subdev *sd,
			       struct v4l2_subdev_state *state,
			       u32 pad, u64 streams_mask)
{
	struct demo_sensor *sensor = to_demo_sensor(sd);
	int ret;

	mutex_lock(&sensor->lock);
	ret = demo_write_reg(sensor, DEMO_REG_STREAM, 1);
	mutex_unlock(&sensor->lock);
	return ret;
}

static int demo_disable_streams(struct v4l2_subdev *sd,
				struct v4l2_subdev_state *state,
				u32 pad, u64 streams_mask)
{
	struct demo_sensor *sensor = to_demo_sensor(sd);
	int ret;

	mutex_lock(&sensor->lock);
	ret = demo_write_reg(sensor, DEMO_REG_STREAM, 0);
	mutex_unlock(&sensor->lock);
	return ret;
}

static const struct v4l2_subdev_video_ops demo_video_ops = {
	.s_stream = v4l2_subdev_s_stream_helper,	/* 兼容旧调用方 */
};

static const struct v4l2_subdev_pad_ops demo_pad_ops = {
	.get_fmt	= v4l2_subdev_get_fmt,
	.set_fmt	= demo_set_fmt,
	.enable_streams	= demo_enable_streams,
	.disable_streams = demo_disable_streams,
};

static const struct v4l2_subdev_ops demo_subdev_ops = {
	.video = &demo_video_ops,
	.pad = &demo_pad_ops,
};

static const struct v4l2_subdev_internal_ops demo_internal_ops = {
	.init_state = demo_init_state,
};

static int demo_sensor_probe(struct i2c_client *client)
{
	struct device *dev = &client->dev;
	struct demo_sensor *sensor;
	int ret;

	sensor = devm_kzalloc(dev, sizeof(*sensor), GFP_KERNEL);
	if (!sensor)
		return -ENOMEM;
	ret = devm_mutex_init(dev, &sensor->lock);
	if (ret)
		return ret;

	v4l2_i2c_subdev_init(&sensor->sd, client, &demo_subdev_ops);
	sensor->sd.internal_ops = &demo_internal_ops;
	sensor->sd.flags |= V4L2_SUBDEV_FL_HAS_DEVNODE;
	sensor->sd.entity.function = MEDIA_ENT_F_CAM_SENSOR;
	sensor->pad.flags = MEDIA_PAD_FL_SOURCE;

	ret = media_entity_pads_init(&sensor->sd.entity, 1, &sensor->pad);
	if (ret)
		return dev_err_probe(dev, ret, "media pads init\n");

	ret = v4l2_subdev_init_finalize(&sensor->sd);
	if (ret) {
		media_entity_cleanup(&sensor->sd.entity);
		return dev_err_probe(dev, ret, "subdev init\n");
	}

	ret = v4l2_async_register_subdev_sensor(&sensor->sd);
	if (ret) {
		v4l2_subdev_cleanup(&sensor->sd);
		media_entity_cleanup(&sensor->sd.entity);
		return dev_err_probe(dev, ret, "async register\n");
	}
	return 0;
}

static void demo_sensor_remove(struct i2c_client *client)
{
	struct v4l2_subdev *sd = i2c_get_clientdata(client);

	v4l2_async_unregister_subdev(sd);
	v4l2_subdev_cleanup(sd);
	media_entity_cleanup(&sd->entity);
}

static const struct of_device_id demo_sensor_of_match[] = {
	{ .compatible = "acme,cam-sensor" },	/* 教学示例 */
	{ }
};
MODULE_DEVICE_TABLE(of, demo_sensor_of_match);

static struct i2c_driver demo_sensor_driver = {
	.driver = {
		.name		= "demo-sensor",
		.of_match_table	= demo_sensor_of_match,
	},
	.probe	= demo_sensor_probe,
	.remove	= demo_sensor_remove,		/* v6.18 返回 void */
};
module_i2c_driver(demo_sensor_driver);
MODULE_LICENSE("GPL");
```

Sensor 驱动常被忽略的还有控制面：曝光、增益、测试图案、翻转等应通过 `v4l2_ctrl_handler` 暴露为 V4L2 controls，而不是自造 ioctl；这样 `v4l2-ctl -C/-c` 与上层相机栈才能统一访问。对 MIPI CSI-2 Sensor，驱动通常还要解析 endpoint 的 `data-lanes`、`link-frequencies`，据此配置 PLL 与 lane 数；`link-frequencies` 的具体取值来自传感器数据手册与板级时钟，不能在代码里硬编码通用值。{{src:kernel-camera-sensor}}{{src:w5-video-interfaces}}

## async：probe 顺序不确定，拓扑确定

摄像头链路的 probe 顺序天然不确定：Sensor 挂在 I2C 上，可能在 CSI 主机之后或之前 probe；CSI 主机又可能依赖 PHY、时钟、电源。如果 CSI 驱动在 probe 时就假设 Sensor 已经就绪，就会遇到随机的 `-EPROBE_DEFER` 或空指针。V4L2 async 框架把“等待所有远端 subdev 出现”变成事件驱动：Sensor 注册为 async subdev；CSI 主机注册一个 notifier，列出它期望的远端端点；async 核心完成匹配后调用 notifier 的 `complete()`，由它建立 media link 并创建 `/dev/videoX`。{{src:kernel-v4l2-async}}

```c title="drivers/media/platform/demo_csi/demo_csi.c（async notifier 片段，media/video 注册省略）"
#include <linux/mod_devicetable.h>
#include <linux/platform_device.h>
#include <linux/property.h>
#include <media/v4l2-async.h>
#include <media/v4l2-device.h>

struct demo_csi {
	struct v4l2_device v4l2_dev;
	struct v4l2_async_notifier notifier;
	/* media_device、video_device、pads 等，省略 */
};

static int demo_csi_notifier_complete(struct v4l2_async_notifier *notifier)
{
	/* 所有远端 subdev 已绑定：创建 media link 并注册 /dev/videoX */
	return demo_csi_register_video(notifier);
}

static const struct v4l2_async_notifier_operations demo_csi_notifier_ops = {
	.complete = demo_csi_notifier_complete,
};

static int demo_csi_probe(struct platform_device *pdev)
{
	struct device *dev = &pdev->dev;
	struct demo_csi *csi;
	struct v4l2_async_connection *asc;
	struct fwnode_handle *ep;
	int ret;

	csi = devm_kzalloc(dev, sizeof(*csi), GFP_KERNEL);
	if (!csi)
		return -ENOMEM;

	ret = v4l2_device_register(dev, &csi->v4l2_dev);
	if (ret)
		return dev_err_probe(dev, ret, "v4l2 device register\n");

	/* 选择本地 sink 端点；真实驱动应按 port 号精确选取 */
	ep = fwnode_graph_get_next_endpoint(dev_fwnode(dev), NULL);
	if (!ep) {
		v4l2_device_unregister(&csi->v4l2_dev);
		return -ENODEV;
	}

	v4l2_async_nf_init(&csi->notifier, &csi->v4l2_dev);
	csi->notifier.ops = &demo_csi_notifier_ops;
	asc = v4l2_async_nf_add_fwnode_remote(&csi->notifier, ep,
					      struct v4l2_async_connection);
	fwnode_handle_put(ep);
	if (IS_ERR(asc)) {
		v4l2_async_nf_cleanup(&csi->notifier);
		v4l2_device_unregister(&csi->v4l2_dev);
		return dev_err_probe(dev, PTR_ERR(asc), "add async connection\n");
	}

	ret = v4l2_async_nf_register(&csi->notifier);
	if (ret) {
		v4l2_async_nf_cleanup(&csi->notifier);
		v4l2_device_unregister(&csi->v4l2_dev);
		return dev_err_probe(dev, ret, "register async notifier\n");
	}
	return 0;
}
```

实际驱动还应在 remove 中按相反顺序 `v4l2_async_nf_unregister()`、`v4l2_async_nf_cleanup()`、注销 video node/media device 与 `v4l2_device_unregister()`；代码片段把 media/video 的注册与这些清理省掉了。另一个常见任务是 `v4l2_device_register_subdev_nodes()`：当 subdev 带 `V4L2_SUBDEV_FL_HAS_DEVNODE` 时，为它们创建 `/dev/v4l-subdevX`，便于用 `v4l2-ctl -d /dev/v4l-subdevX -C ...` 调控件。{{src:kernel-v4l2-async}}{{src:w5-vimc}}

设备树用 graph 描述这条硬件连接。下面的节点、地址与 lane 数都是教学假定：`acme,csi-rx`、`acme,isp`、`acme,cam-capture` 不是内核在册 binding；真实产品必须按目标 SoC 与传感器 binding 写 endpoint 属性，并关注 `clock-lanes`、`data-lanes`、`link-frequencies` 的取值。{{src:w5-video-interfaces}}{{src:kernel-dt-bindings}}

```dts title="板级 DTS：Sensor → CSI → ISP → capture 的 graph 连接（教学示例）"
#include <dt-bindings/gpio/gpio.h>

&i2c1 {
	camera_sensor: camera-sensor@10 {
		compatible = "acme,cam-sensor";	/* 教学示例 */
		reg = <0x10>;
		clocks = <&cam_clk>;
		clock-names = "xclk";
		reset-gpios = <&gpio0 12 GPIO_ACTIVE_LOW>;
		port {
			sensor_out: endpoint {
				remote-endpoint = <&csi_in>;
				data-lanes = <1 2>;	/* 示例：按硬件 lane 数填写 */
			};
		};
	};
};

csi: csi@40000000 {
	compatible = "acme,csi-rx";		/* 教学示例，地址仅示意 */
	reg = <0x40000000 0x1000>;
	ports {
		#address-cells = <1>;
		#size-cells = <0>;
		port@0 {
			reg = <0>;
			csi_in: endpoint { remote-endpoint = <&sensor_out>; };
		};
		port@1 {
			reg = <1>;
			csi_out: endpoint { remote-endpoint = <&isp_in>; };
		};
	};
};

isp: isp@40001000 {
	compatible = "acme,isp";		/* 教学示例 */
	reg = <0x40001000 0x1000>;
	ports {
		#address-cells = <1>;
		#size-cells = <0>;
		port@0 {
			reg = <0>;
			isp_in: endpoint { remote-endpoint = <&csi_out>; };
		};
		port@1 {
			reg = <1>;
			isp_out: endpoint { remote-endpoint = <&capture_in>; };
		};
	};
};

capture: capture@40002000 {
	compatible = "acme,cam-capture";	/* 教学示例 */
	reg = <0x40002000 0x1000>;
	port {
		capture_in: endpoint { remote-endpoint = <&isp_out>; };
	};
};
```

## VB2 与缓冲所有权：mmap 与 DMA-BUF

V4L2 的采集节点通过 videobuf2（VB2）管理 buffer。驱动在 probe 中初始化 `struct vb2_queue`：指定 `type`（如 `V4L2_BUF_TYPE_VIDEO_CAPTURE`）、`io_modes`（`VB2_MMAP`、`VB2_DMABUF` 等）、`ops`、`mem_ops`、`buf_struct_size`、`timestamp_flags`、锁与最小排队数；`vb2_queue_init()` 之后，用户态的 `VIDIOC_REQBUFS`、`QUERYBUF`、`QBUF`、`DQBUF`、`STREAMON`/`STREAMOFF` 才能工作。v6.18 的字段名是 `min_queued_buffers`（旧资料中的 `min_buffers_needed` 已不再使用）。{{src:kernel-v4l2-vb2}}{{src:kernel-v4l2}}

`struct vb2_ops` 把 buffer 生命周期拆成几个钩子：`queue_setup()` 计算所需的 plane 数与每 plane 大小（`VIDIOC_REQBUFS`/`CREATE_BUFS` 时调用）；`buf_prepare()` 在每次 buffer 入队前校验/初始化；`buf_queue()` 把 buffer 交给驱动，驱动完成 DMA 后调用 `vb2_buffer_done(vb, VB2_BUF_STATE_DONE/ERROR)` 归还；`start_streaming()` 在 `STREAMON` 时启动硬件；`stop_streaming()` 必须停止 DMA 并把仍被驱动持有的 buffer 全部归还。`wait_prepare()`/`wait_finish()` 用于在等待 buffer 时释放/重取队列锁，`vb2_ops_wait_prepare()`/`vb2_ops_wait_finish()` 是标准辅助函数。{{src:kernel-v4l2-vb2}}

```c title="drivers/media/platform/demo_csi/demo_vb2.c（VB2 队列与 buffer 骨架）"
#include <media/videobuf2-v4l2.h>
#include <media/videobuf2-dma-sg.h>

struct demo_buf {
	struct vb2_v4l2_buffer vb;
	struct list_head list;
};

static inline struct demo_buf *to_demo_buf(struct vb2_buffer *vb)
{
	return container_of(vb, struct demo_buf, vb.vb2_buf);
}

static int demo_queue_setup(struct vb2_queue *q, unsigned int *num_buffers,
			    unsigned int *num_planes, unsigned int sizes[],
			    struct device *alloc_devs[])
{
	struct demo_dev *dev = vb2_get_drv_priv(q);
	unsigned int size = dev->fmt.fmt.pix.sizeimage;

	if (*num_planes) {
		if (*num_planes != 1 || sizes[0] < size)
			return -EINVAL;
		return 0;
	}
	*num_planes = 1;
	sizes[0] = size;
	return 0;
}

static int demo_buf_prepare(struct vb2_buffer *vb)
{
	struct demo_dev *dev = vb2_get_drv_priv(vb->vb2_queue);

	if (vb2_plane_size(vb, 0) < dev->fmt.fmt.pix.sizeimage)
		return -EINVAL;
	return 0;
}

static void demo_buf_queue(struct vb2_buffer *vb)
{
	struct demo_buf *buf = to_demo_buf(vb);
	struct demo_dev *dev = vb2_get_drv_priv(vb->vb2_queue);
	unsigned long flags;

	spin_lock_irqsave(&dev->qlock, flags);
	list_add_tail(&buf->list, &dev->pending);
	spin_unlock_irqrestore(&dev->qlock, flags);

	/* 启动/排队 DMA；一帧 DMA 完成后：
	 * vb2_buffer_done(&buf->vb.vb2_buf, VB2_BUF_STATE_DONE);
	 */
}

static int demo_start_streaming(struct vb2_queue *q, unsigned int count)
{
	/* 失败时必须把已入队的 buffer 以 VB2_BUF_STATE_QUEUED 归还 */
	return demo_hw_start(vb2_get_drv_priv(q));
}

static void demo_stop_streaming(struct vb2_queue *q)
{
	/* 同步停止 DMA，并把所有仍由驱动持有的 buffer 归还 */
	demo_hw_stop(vb2_get_drv_priv(q));
}

static const struct vb2_ops demo_vb2_ops = {
	.queue_setup	= demo_queue_setup,
	.buf_prepare	= demo_buf_prepare,
	.buf_queue	= demo_buf_queue,
	.start_streaming = demo_start_streaming,
	.stop_streaming	= demo_stop_streaming,
	.wait_prepare	= vb2_ops_wait_prepare,
	.wait_finish	= vb2_ops_wait_finish,
};

/* probe 中初始化队列： */
demo->q.type		= V4L2_BUF_TYPE_VIDEO_CAPTURE;
demo->q.io_modes	= VB2_MMAP | VB2_DMABUF;
demo->q.mem_ops		= &vb2_dma_sg_memops;	/* 或 dma-contig，取决于 DMA 约束 */
demo->q.drv_priv	= demo;
demo->q.buf_struct_size	= sizeof(struct demo_buf);
demo->q.timestamp_flags	= V4L2_BUF_FLAG_TIMESTAMP_MONOTONIC;
demo->q.min_queued_buffers = 2;		/* v6.18 字段名 */
demo->q.lock		= &demo->lock;
ret = vb2_queue_init(&demo->q);
if (ret)
	return ret;
```

`mem_ops` 的选择决定了 buffer 的内存模型：`vb2_dma_sg_memops` 用 scatter-gather 表，适合有 IOMMU 或不要求物理连续的 SoC；`vb2_dma_contig_memops` 要求物理连续，简单但容易受碎片影响；`vb2_vmalloc_memops` 只适合 CPU 访问的测试或小 buffer。无论哪种，`queue_setup()` 返回的 `sizes[]` 必须与 `buf_prepare()`、DMA 长度和用户态格式一致；尺寸算错会让 DMA 越界或用户态只拿到半帧。{{src:kernel-v4l2-vb2}}

所有权是 mmap 与 DMA-BUF 的核心差别：

| 方式 | 内存由谁分配 | 用户态拿到什么 | 释放/回收时机 | 关键约束 |
| --- | --- | --- | --- | --- |
| `V4L2_MEMORY_MMAP` | VB2 的 `mem_ops` 在内核分配 | `mmap()` 映射的虚拟地址 | `REQBUFS(0)`、关闭设备或解绑时释放 | 用户态不拥有物理页；不得访问已归还/已释放的 buffer |
| `V4L2_MEMORY_USERPTR` | 用户态分配并传入指针 | 自己的用户指针 | 应用管理，队列结束时解 pin | 需页对齐与长度校验；并非所有驱动都支持 |
| `V4L2_MEMORY_DMABUF`（导入） | 导出方（另一个驱动或用户态） | dma-buf fd | 引用计数；最后一个引用释放后才回收 | VB2 只 attach/map，不复制；同步通过 fence/CPU access |
| `VIDIOC_EXPBUF`（导出） | 本驱动的 VB2 buffer | dma-buf fd | 关闭 fd 后引用减少 | 需先 `REQBUFS`；多平面每 plane 一个 fd |

mmap 路径下，内核分配 buffer 并把它映射到应用地址空间；应用 `mmap()` 后只是获得访问权，buffer 的所有权仍属于 VB2 队列。应用必须按 `QUERYBUF` 返回的 `length`、`offset` 映射，`QBUF` 后不再访问，等 `DQBUF` 取回后才能读；`STREAMOFF` 后驱动必须归还所有持有的 buffer，但内存本身仍保留到 `REQBUFS(0)` 或关闭设备才释放。DMA-BUF 路径则把 buffer 变成可共享的 fd：`VIDIOC_EXPBUF` 把一个已分配的 V4L2 buffer 导出为 dma-buf（每个 plane 单独导出，关闭 fd 才会释放对内存的引用）；其他设备通过 `V4L2_MEMORY_DMABUF` 与 per-plane 的 `m.fd` 导入，VB2 通过 dma-buf 的 attach/map 机制直接使用同一块内存，不做拷贝。{{src:kernel-dma-buf}}{{src:w5-v4l2-expbuf}}{{src:w5-v4l2-dmabuf}}

零拷贝带来的新问题是同步：导出方（采集/ISP）写入 buffer，导入方（GPU/显示）读取，双方必须通过 dma-buf 的 fence/`dma_resv` 或 `V4L2_BUF_FLAG_*` 等机制约定先后顺序；CPU 若直接访问 dma-buf，需要 `dma_buf_begin_cpu_access()`/`dma_buf_end_cpu_access()` 处理缓存一致性。把 DMA-BUF 当“普通 fd”直接读写，轻则读到旧帧，重则出现撕裂或缓存同步错误。{{src:kernel-dma-buf}}

## 用 vimc/vivid 观测与验证

没有摄像头硬件时，内核提供了两个虚拟驱动：`vivid` 提供 V4L2 测试图、多种格式与流式 I/O；`vimc` 模拟 Media Controller 拓扑（Sensor、Debayer、Scaler、Capture），适合练习 media-ctl 与 v4l2-ctl 的配合。下面命令中的实体名、格式与设备节点来自 vimc 文档/工具默认值；不同内核版本或不同设备枚举顺序可能变化，执行前先用 `-p`/`--list-devices` 确认。{{src:kernel-vivid}}{{src:w5-vimc}}

```bash title="vimc：先看拓扑，再配置各 pad 格式与 crop（命令来自内核 vimc 文档）"
modprobe vimc

# 查看 media graph：实体、pad、link、当前格式
media-ctl -d platform:vimc -p

# vimc 默认拓扑的一组配置（实体名与格式按实际输出核对）
media-ctl -d platform:vimc -V '"Sensor A":0[fmt:SBGGR8_1X8/640x480]'
media-ctl -d platform:vimc -V '"Debayer A":0[fmt:SBGGR8_1X8/640x480]'
media-ctl -d platform:vimc -V '"Scaler":0[fmt:RGB888_1X24/640x480]'
media-ctl -d platform:vimc -V '"Scaler":0[crop:(100,50)/400x150]'
media-ctl -d platform:vimc -V '"Scaler":1[fmt:RGB888_1X24/300x700]'
v4l2-ctl -z platform:vimc -d "RGB/YUV Capture" -v width=300,height=700
```

```bash title="v4l2-ctl：节点枚举、格式设置与取流（节点名以实际输出为准）"
# vivid 会创建多个节点，不要假设 /dev/video0 一定是捕获节点
v4l2-ctl --list-devices

# 查看所选节点的全部信息：格式、控制、裁剪、选择等
v4l2-ctl -d /dev/video0 --all

# 用 -v 设置捕获格式；具体支持的格式以 --all 与驱动输出为准
v4l2-ctl -d /dev/video0 -v pixelformat=RGB24,width=640,height=480

# 连续取 10 帧到文件；对 vimc 可加 -z platform:vimc -d "RGB/YUV Capture" 选节点
v4l2-ctl -d /dev/video0 --stream-mmap --stream-count=10 --stream-to=/tmp/frame.raw
```

`media-ctl -p` 的典型用途是核对三件事：**entity/pad/link 是否存在且启用**、**每个 pad 的当前格式与尺寸**、**subdev 节点名**。`v4l2-ctl --all` 则给出 video node 的当前格式、裁剪、控制与 buffer 能力；`--stream-mmap` 会真正走一遍 REQBUFS → QBUF → STREAMON → DQBUF 流程。如果 `media-ctl -p` 正常而 `--stream-mmap` 超时，问题更可能在流控（`enable_streams`、sensor 上电/时钟）或 VB2 排队；如果 `-p` 里 pad 格式不一致，先把整条路径的格式对齐，再谈取流。{{src:w5-vimc}}{{src:w5-v4l2-ctl}}

:::warning[先核对实体名与格式，再套用示例命令]
`media-ctl`/`v4l2-ctl` 的示例依赖具体的驱动与拓扑：vimc 的 “Sensor A”“Scaler” 是默认实例名，vivid 的 `/dev/video0` 也可能不是捕获节点。直接复制命令而不先 `media-ctl -p`、`v4l2-ctl --list-devices`，最常见的结果是“找不到实体/节点”或把格式设到了错误 pad。真实板卡上还要确认 link 是否启用、sensor 是否真的被 async 绑定。
:::

## 无图像时的排查顺序

| 现象 | 先查什么 | 观测点与判据 |
| --- | --- | --- |
| `/dev/videoX` 不存在 | async notifier 未 complete、sensor/CSI probe 失败、video node 未注册 | `dmesg` 的 probe 错误；`media-ctl -p` 是否有对应实体；确认 `v4l2_async_register_subdev_sensor()` 与 notifier 的端点匹配 |
| 有 media 设备但 graph 断开 | 设备树 endpoint 的 `remote-endpoint` 写错、link 未启用 | `media-ctl -p` 看 pad/link；对照 `port`/`endpoint` 与驱动创建的 pad 数；检查 `MEDIA_LNK_FL_ENABLED` |
| `STREAMON` 失败或超时 | 某级 subdev 的 `enable_streams` 返回错误、sensor 未上电/时钟缺失、格式不匹配 | 各级驱动日志；`media-ctl -p` 的 pad 格式；时钟/regulator/复位 GPIO；用逻辑分析仪看 CSI 时钟与数据 |
| 能取到帧但全绿/花屏 | 像素格式、stride、Bayer 顺序或 media bus format 不一致 | `v4l2-ctl --all` 的 pixelformat/bytesperline；`media-ctl -p` 的 mbus code；对照 sensor 输出与 ISP/CSIC 配置 |
| `DQBUF` 一直阻塞 | 没排队足够 buffer、`buf_queue` 未启动 DMA、`vb2_buffer_done()` 漏调 | 应用是否 `QBUF` 了足够 buffer；`min_queued_buffers`；驱动中 `vb2_buffer_done()` 路径与错误状态 |
| 导出/导入 DMA-BUF 失败 | 不在 `REQBUFS` 之后、fd 不是 dma-buf、plane 数不对、同步缺失 | `VIDIOC_EXPBUF` 返回值；`/proc/self/fdinfo`；对照 `v4l2-ctl --stream-dmabuf` 的示例；检查 fence 与 CPU access |
| 偶发丢帧/撕裂 | DMA-BUF 同步或 buffer 回收过早、ISP 带宽不足 | 查看 fence 与 `dma_resv` 使用；确认导入方在读之前等待 fence；统计帧率与 DMA 错误 |

排障时可以按“从用户态往硬件走”的顺序：先用 `v4l2-ctl --list-devices`/`media-ctl -p` 确认图的形状与格式；再用 `--stream-mmap` 触发完整 VB2 路径；最后看 sensor/CSI/ISP 的寄存器与时钟。把“没图”笼统归因于 Sensor，通常会漏掉 CSI link 未启用、pad 格式不一致或 VB2 从未收到 `buf_queue` 这些更常见的原因。{{src:kernel-v4l2}}{{src:kernel-v4l2-vb2}}

:::bridge[从裸机 DCMI/CSI 到 media graph]
裸机采集里，你通常在一个初始化函数中把 Sensor、CSI、DMA 和中断全部配好，然后开始收帧。Linux 里这些步骤分属不同驱动与不同 probe 时机：Sensor 是 I2C subdev，CSI 是 platform subdev，ISP 是另一串 subdev，DMA/capture 是 video node；它们通过 async 绑定和 media link 连起来。你要做的不再是“按顺序写寄存器”，而是让每个实体正确描述自己的能力与 pad 格式，让图连对、格式对齐、buffer 按 VB2 规则流转。
:::

## 设计取舍：图拓扑是契约，buffer 所有权是边界

Media Controller 不是所有摄像头驱动的必选项：只有一条 Sensor→CSI→capture 的简单链路，可以用较少的实体；但只要涉及 ISP、多路 Sensor、可切换 MIPI lane 或需要用户态配置格式，media graph 的价值就体现出来——它把拓扑与格式协商暴露给用户态，让 libcamera 这类栈可以按图找路径、按 pad 配格式，而不需要为每种板卡写死用户态程序。代价是驱动要正确建模 entity/pad/link 与 async 绑定，出错时排查面更宽。{{src:kernel-media-controller}}{{src:kernel-v4l2-subdev}}

buffer 侧的设计取舍集中在三点：**分配策略**（dma-contig vs dma-sg vs vmalloc）、**内存共享**（mmap 还是 DMA-BUF）、**同步责任**（fence、缓存、CPU access）。零拷贝能省带宽与延迟，但把生命周期和同步责任交给多个驱动；如果只是内部处理或调试，普通 mmap 加一次拷贝往往更简单、更容易验证。无论选择哪条路径，都要保证“谁写、谁读、谁释放、何时同步”四个问题有明确答案。{{src:kernel-dma-buf}}{{src:kernel-v4l2-vb2}}

:::insight[控制面与数据面分离，所有权沿 fd 传递]
摄像头子系统把“控制”放进了 media graph 与 subdev（谁连谁、什么格式、开哪路流），把“数据”放进了 VB2 与 dma-buf（哪块内存、何时可读、由谁回收）。async 解决的是控制面的探测顺序，DMA-BUF 的 fd 与引用计数解决的是数据面的共享与生命周期。看懂这两条线，就能理解为什么“/dev/video0 没出图”可能是一个 media link 问题，而“零拷贝花屏”往往是一个 fence/所有权问题。
:::

:::takeaway[本章速记]
- 摄像头管线是 Sensor → CSI-2 receiver → ISP（可选）→ DMA/capture → `/dev/videoX`；控制面由 media entity/pad/link 组成，数据面由 VB2 buffer 组成。
- subdev 通过 pad ops 暴露 `enum_mbus_code`/`enum_frame_size`/`get_fmt`/`set_fmt`；v6.18 新驱动实现 `enable_streams`/`disable_streams`，`.s_stream` 仅用 `v4l2_subdev_s_stream_helper` 兼容旧调用方。
- async 绑定让 Sensor 与 CSI 的 probe 顺序解耦：Sensor 用 `v4l2_async_register_subdev_sensor()`，主机用 notifier 等待全部远端 subdev 后 `complete()` 创建 media link 与 video node。
- VB2 用 `queue_setup`/`buf_prepare`/`buf_queue`/`start_streaming`/`stop_streaming` 管理 buffer；mmap 的内存归内核所有，DMA-BUF 通过 fd 引用共享，导出用 `VIDIOC_EXPBUF`，导入用 `V4L2_MEMORY_DMABUF`，同步靠 fence/CPU access。
- 用 `media-ctl -p/-V` 与 `v4l2-ctl --list-devices/--all/--stream-mmap` 在 vimc/vivid 上先验证拓扑与格式，再排查真实硬件；实体名、节点号与格式始终以实际输出为准。

到这里，驱动子系统的第一部分（GPIO/pinctrl、I2C/SPI/regmap、input/IIO/hwmon/thermal、ASoC/DRM、V4L2）已经连成一条从“引脚与总线”到“多媒体管线”的路径；下一章进入网络设备与网络栈，看看另一类完全不同的并发与缓冲模型。
:::
