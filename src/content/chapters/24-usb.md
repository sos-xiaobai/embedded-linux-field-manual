插上 U 盘，`lsusb` 能看到设备，但 `/dev/sda` 不出现；或者把板子当 USB 设备接到 PC，PC 上什么也没枚举到。USB 是主从式总线：host 负责供电、调度与枚举，device 只能在 host 发起事务时响应；而在 Linux 内核里，“我是 host”和“我是 device”对应两套完全不同的框架。前者围绕 HCD、USB core、接口驱动与 `urb`，后者围绕 UDC、gadget driver、function 与 configfs。

本章按“插入 → 枚举 → 匹配驱动 → 传输 → 断开”的顺序走完 host 侧，再翻到 gadget 侧看同一根线的另一端：描述符、端点、枚举所用的控制传输、URB 的所有权与完成回调、gadget 的 UDC/function/configfs 复合设备，最后用 `lsusb`、`dmesg` 与 `usbmon` 建立观测点。USB 的 class 规范与厂商协议很多，本章只讲 Linux 通用机制；具体设备行为要以对应规范和数据手册为准。

## 一张图：同一条 USB 线，两套内核框架

Host 侧的路径是：应用通过某个 class 驱动（如 `usb-storage`、`cdc_acm`、`usbhid`）发起 I/O；class/interface 驱动构造 `urb` 交给 USB core；USB core 选择设备、端点与配置，把 URB 交给 HCD（Host Controller Driver）；HCD 操作 xHCI/EHCI 等控制器，在总线上调度传输，完成后通过中断/软中断回调驱动。Gadget 侧从下往上则是：UDC（USB Device Controller）驱动操作外设控制器硬件；gadget/composite 层处理枚举与配置；function（如 ACM、ECM）实现某一类 USB 功能；再向上接 tty、netdev、块设备等内核子系统。两侧的“请求对象”也不同：host 用 `struct urb`，gadget 用 `struct usb_request`。

:::diagram[USB host 与 gadget 的镜像结构]
<div class="flow">
  <div class="flow-node"><span class="flow-step">HOST 01</span><strong>class / interface 驱动</strong><span>usb-storage、cdc_acm、usbhid…</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">HOST 02</span><strong>USB core</strong><span>枚举、设备模型、URB 提交</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">HOST 03</span><strong>HCD</strong><span>xhci-hcd / ehci 等；调度与 DMA</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">HOST 04</span><strong>USB 总线</strong><span>host 发起事务</span></div>
</div>
<div class="flow">
  <div class="flow-node"><span class="flow-step">DEV 01</span><strong>tty / net / block</strong><span>上层消费者</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">DEV 02</span><strong>function</strong><span>acm、ecm、mass_storage…</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">DEV 03</span><strong>composite / gadget</strong><span>描述符、配置、生命周期</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">DEV 04</span><strong>UDC</strong><span>外设控制器驱动；响应 host</span></div>
</div>
:::

把两张图对齐，可以得到一张角色对照表。后文提到的 `usb_driver`、`usb_gadget_driver`、`usb_function`、`usb_ep` 等，都在这张表里有固定位置：

| 维度 | Host 侧 | Gadget 侧 |
| --- | --- | --- |
| 控制器驱动 | HCD（如 `xhci-hcd`） | UDC（如 SoC 的外设控制器驱动） |
| 中间层 | USB core（`usbcore`） | composite / gadget core（`libcomposite` 等） |
| 驱动模型 | `usb_driver`，绑定 `usb_interface` | `usb_gadget_driver` + `usb_function` |
| I/O 请求对象 | `struct urb` | `struct usb_request` |
| 端点抽象 | `usb_host_endpoint` / pipe | `usb_ep` |
| 典型入口 | `usb_register()` / `module_usb_driver()` | configfs 写 `UDC` 或 `usb_gadget_probe_driver()` |
| 触发时机 | 设备插入、枚举、`probe` | UDC 绑定、host 枚举、`set_config` |

有的 SoC 控制器支持双角色（host/device 可切换），但同一时刻通常只跑其中一套框架；先确认板级配置把控制器角色设成了什么，再决定看 HCD 还是 UDC 的代码与日志。

## USB 的公共语言：描述符、端点与传输类型

USB 2.0 与 USB 3.2 规范定义了总线的物理层、协议层与设备框架；USB 2.0 的 Chapter 9 是设备状态、描述符与标准请求的核心依据，USB 3.2 则引入 SuperSpeed 的双单工链路、新的能力描述符与端点配套描述符{{src:w6-usb2-spec}}{{src:w6-usb3-spec}}。无论主机控制器是 xHCI 还是 EHCI，驱动看到的“设备”首先是一组**描述符（descriptor）**：它们用固定格式告诉 host “我是什么、有哪些配置、每个接口需要哪些端点”。

| 描述符 | 关键字段 | 作用 |
| --- | --- | --- |
| Device | `idVendor`/`idProduct`、`bcdUSB`、`bDeviceClass`、`bMaxPacketSize0`、`bNumConfigurations` | 设备身份、USB 版本、厂商/产品 ID、默认控制端点 0 的最大包长 |
| Configuration | `wTotalLength`、`bNumInterfaces`、`bConfigurationValue`、`bmAttributes`、`bMaxPower` | 一组接口与端点；`wTotalLength` 是整组配置描述符的总长度 |
| Interface | `bInterfaceNumber`、`bAlternateSetting`、`bNumEndpoints`、`bInterfaceClass/SubClass/Protocol` | 一类功能；class 驱动通常按接口 class 匹配；同一接口可有多个 alternate setting |
| Endpoint | `bEndpointAddress`、`bmAttributes`、`wMaxPacketSize`、`bInterval` | 单向数据管道：方向与端点号、传输类型、最大包长、轮询间隔 |
| String | 语言 ID、UTF-16LE 字符串 | 厂商名、产品名、序列号等可读信息 |
| BOS / 端点配套（USB 3） | 能力位、`bMaxBurst`、`bmAttributes` 等 | SuperSpeed 能力与突发传输参数 |

一个 device 可以有一个或多个 configuration，但同一时刻只能选一个；一个 configuration 包含若干 interface；每个 interface 包含若干 endpoint（端点 0 是控制端点，双向，专门用于枚举与标准请求）。`bEndpointAddress` 的最高位是方向：从 host 视角，IN 表示 device→host，OUT 表示 host→device；低 4 位是端点号。**端点不是“一个队列”这么简单**：它还有传输类型、最大包长与轮询间隔，这些都由端点描述符声明，并由主机控制器按类型调度。

USB 定义了四种传输类型，Linux 用同一套 URB 机制表达它们，但调度与完成语义不同：

| 传输类型 | 方向与端点 | 关键特性 | 典型用途 |
| --- | --- | --- | --- |
| Control | 端点 0；host 发起 | Setup + Data + Status 三阶段；可靠；用于枚举与类请求 | 读描述符、`SET_CONFIGURATION`、设备控制命令 |
| Bulk | IN 或 OUT | 大块、可靠（有 CRC/重试），无固定带宽与延迟保证 | 大容量存储、USB 网卡、打印 |
| Interrupt | IN 或 OUT | 小包、周期性轮询，`bInterval` 决定间隔；延迟有界 | HID 键盘/鼠标、状态上报、轮询式传感器 |
| Isochronous | IN 或 OUT | 预留带宽、按帧调度；不重试，丢包由上层容忍 | 音频、视频、实时流 |

`bInterval` 的编码在高/超速与全/低速下不同：高/超速以 microframe 为单位，全/低速以帧（毫秒）为单位；`usb_fill_int_urb()` 会按设备速度做转换，但驱动仍要在端点描述符与 URB 之间保持一致{{src:w6-usb-h}}。Isochronous 传输还需要 `usb_iso_packet_descriptor` 数组逐帧报告 `status` 与 `actual_length`，它和 bulk 的“整段完成”模型不同，适用于对时延敏感、可以接受偶发丢帧的流{{src:kernel-usb-urb}}。

## 枚举：host 用控制传输“问”出设备

插入设备后，host 先检测端口、给总线复位；此时设备只响应默认地址 0。枚举的核心是一串控制传输（默认管道 `usb_sndctrlpipe()`/`usb_rcvctrlpipe()` 指向端点 0），大致顺序如下{{src:w6-usb2-spec}}{{src:w6-usb3-spec}}：

1. **读设备描述符的前 8 个字节**：在默认地址 0 上至少拿到 `bMaxPacketSize0`，从而知道端点 0 一次能收多少字节。
2. **`SET_ADDRESS`，然后读完整设备描述符**：给设备分配一个唯一地址；设备进入 Address 状态，之后的通信改用新地址，此时再读完整的 18 字节设备描述符。
3. **读配置描述符**：先读 9 字节的配置头，拿到 `wTotalLength`；再按该长度读回整组“配置 + 接口 + 端点 + 类特定描述符”。如果有多个配置，host 会决定选哪个；USB 3 还可能需要读 BOS 等能力描述符。
4. **读字符串描述符**：按 `iManufacturer`/`iProduct`/`iSerialNumber` 取可读信息（通常先读语言 ID，再读具体字符串）。
5. **`SET_CONFIGURATION`**：选中一个配置，设备进入 Configured 状态；接口与端点按该配置生效，USB core 随后为各 interface 匹配驱动并调用 `probe()`。

在 USB core 中，上面这套流程发生在设备枚举阶段，**不是**在某个接口驱动的 `probe()` 里。`probe()` 只会在“设备已配置、接口已存在”之后被调用。因此，看到 `lsusb` 能列出设备却没有驱动绑定，通常说明枚举成功但 `usb_device_id`/class 匹配没命中，或驱动模块未加载；而如果 `lsusb` 根本看不到设备，问题在更早的供电、信号、控制器或总线枚举阶段。用 `lsusb -t` 可以看到哪个接口绑定了哪个驱动，用 `lsusb -v -d <vid>:<pid>` 可以核对描述符字段（通常需要 root 权限）{{src:w6-usb2-spec}}。

:::bridge[从裸机 USB 外设到 Linux gadget]
裸机写 USB 外设时，你通常直接处理端点寄存器、SETUP 包和标准请求，在中断里手工回 `GET_DESCRIPTOR`、`SET_CONFIGURATION`。Linux 的 gadget 框架把这件事分层：UDC 驱动处理控制器硬件与端点；composite/gadget 层处理标准请求与描述符；function 只关心“我是 ACM/ECM/存储设备时怎么收发数据”。你已有的“枚举与端点”知识仍然有效，只是从一个大中断处理函数分散到了三层。
:::

## host 侧：HCD、USB core 与接口驱动

Host 侧最底层是 **HCD**。它只与控制器硬件打交道：初始化 xHCI/EHCI 等控制器、维护根 hub、把 USB core 提交的 URB 转换成传输描述符（TRB 等）、管理 DMA 与完成中断。HCD 不关心设备是 U 盘还是键盘；它负责“把这个 URB 在这条总线上执行完”。USB core 位于 HCD 之上，负责设备枚举、hub 与端口管理、设备模型、配置选择、接口驱动匹配，并把驱动的 URB 交给 HCD；接口驱动则通过 `usb_driver` 注册，匹配的是 `usb_interface` 而不是整个设备{{src:kernel-usb}}{{src:kernel-usb-writing}}。

`usb_driver` 的关键字段是 `.name`、`.probe`、`.disconnect`、`.id_table` 以及可选的挂起/恢复回调。`id_table` 用 `USB_DEVICE(vid, pid)`、`USB_DEVICE_INTERFACE_CLASS(...)` 或 `USB_INTERFACE_INFO(...)` 这类宏描述；注册时用 `usb_register()`（或 `module_usb_driver()`），模块里配合 `MODULE_DEVICE_TABLE(usb, ...)` 让模块自动加载机制能识别它{{src:kernel-usb-writing}}。`probe(struct usb_interface *intf, const struct usb_device_id *id)` 返回 0 表示绑定成功，返回负 errno 表示失败；失败时 core 会解绑并释放后续匹配机会，所以资源必须在返回错误前回滚。

接口驱动拿到的 `intf` 代表一个 interface。`intf->cur_altsetting` 指向当前 alternate setting，里面包含该接口的端点描述符数组；驱动可以用 `usb_find_common_endpoints()` 一次找出 bulk IN/OUT、interrupt IN/OUT 等端点，再根据 `bEndpointAddress` 推导管道。`usb_endpoint_num()` 取端点号，`usb_endpoint_maxp()` 取最大包长，`usb_endpoint_xfer_bulk()` 等宏判断类型。若驱动需要访问整个设备（例如取序列号、做设备级控制请求），用 `interface_to_usbdev(intf)` 得到 `struct usb_device *`；接口绑定期间 USB core 保证设备存在，但若要把指针保存到断开之后，就要自己 `usb_get_dev()`/`usb_put_dev()` 管理引用{{src:w6-usb-h}}{{src:kernel-usb-writing}}。

USB 驱动也要考虑复合设备：一个 device 可能有多个 interface，每个 interface 可能由不同驱动绑定（例如音频控制与音频流、或 ACM + ECM 两个 function 组合）。因此接口驱动应只使用自己接口的端点、只保存自己接口的 `intfdata`（`usb_set_intfdata()`/`usb_get_intfdata()`），并在 `disconnect()` 时把 `intfdata` 清空。把“一个设备只有一个接口”当作默认假设，在复合设备上往往会出现一个驱动占了别人的端点、或断开时释放顺序错乱。

## URB：异步传输的所有权与生命周期

`struct urb`（USB Request Block）是 host 侧 I/O 的基本单元。`usb_alloc_urb(iso_packets, mem_flags)` 分配，`usb_fill_bulk_urb()`/`usb_fill_control_urb()`/`usb_fill_int_urb()` 填充，`usb_submit_urb(urb, mem_flags)` 提交，`usb_free_urb()` 释放。提交成功后，URB 的所有权转给 USB core 与 HCD：**从 `usb_submit_urb()` 返回到完成回调进入之前，驱动不应读写 URB 的字段**。内核文档说得很直接：成功提交后完成回调恰好被调用一次；在回调里，URB 的控制权才回到驱动，驱动可以立即重用或释放它{{src:w6-usb-urb-c}}{{src:kernel-usb-urb}}。`usb_submit_urb()` 返回 0 只表示“已排队”，不表示传输完成；在提交后检查 `urb->status` 也没有意义，那个值只在完成回调里有效。

完成回调可能在原子上下文（软中断/中断）中执行，内核文档与 `usb.h` 的注释都强调“不能睡眠”；在回调里重新提交 URB 要用 `GFP_ATOMIC`，不能做阻塞分配、拿 mutex 或调用会睡眠的函数{{src:w6-usb-h}}{{src:kernel-usb-urb}}。回调必须先看 `urb->status`：0 表示成功；负错误码中，`-ENOENT`/`-ECONNRESET`/`-ESHUTDOWN` 通常与取消、断开有关，`-EPIPE` 表示端点 stall，`-EOVERFLOW` 表示 babble，`-EREMOTEIO` 在设置了 `URB_SHORT_NOT_OK` 且短读时出现。即便状态是错误，`urb->actual_length` 也可能非零，因为传输可能已经完成了一部分；是否处理这部分数据取决于驱动协议与 `URB_SHORT_NOT_OK` 的选择。对 stall，可在非原子上下文用 `usb_clear_halt()` 清除；对断开，不应再重提交{{src:kernel-usb-urb}}{{src:w6-usb-urb-c}}。

“异步”不等于“提交一次就完事”。高吞吐的 bulk 驱动通常会保持多个 URB 在途，以隐藏往返延迟；接收侧在完成回调里重新填充并提交；interrupt 端点需要让 URB 始终在队列中，以维持轮询间隔；isochronous 传输则常用双缓冲并在回调中续提。内核文档也提醒：周期性传输只有在端点队列里始终有 URB 时才能保留带宽，队列变空后带宽预留会取消{{src:kernel-usb-urb}}。这类“提交—完成—重提交”的循环必须配合正确的取消与引用计数，否则断开时会留下悬挂的回调。

`usb_anchor` 就是为此准备的。把 URB 先 `usb_anchor_urb()` 到 `usb_anchor`，再提交；在 `disconnect()` 中调用 `usb_kill_anchored_urbs(&anchor)`，它会逐个 `usb_kill_urb()` 并等待完成回调结束，返回后保证不再有该 anchor 上的回调。注意一个很容易忽略的细节：USB core 在调用完成回调之前会先把 URB 从 anchor 上解绑（`usb_hcd_giveback_urb()` 中调用 `usb_unanchor_urb()`）；因此收到完成回调后，如果要再次提交并继续受 anchor 保护，必须在重新提交前再次 `usb_anchor_urb()`{{src:w6-usb-hcd-c}}{{src:w6-usb-urb-c}}。

DMA 与缓冲区所有权也要说清。`usb_fill_*_urb()` 的 `transfer_buffer` 必须是“适合 DMA”的内存；对大多数驱动，`kmalloc()` 分配即可，USB core 会在提交时做流式映射、在完成时解除映射。若驱动自己管理 DMA（例如反复小传输、IOMMU 映射开销大的场景），可以用 `usb_alloc_coherent()` 分配、`usb_free_coherent()` 释放，并设置 `URB_NO_TRANSFER_DMA_MAP` 让 HCD 使用 `urb->transfer_dma` 而不是重新映射。USB DMA 文档明确指出，大多数驱动**不应**使用 `usb_alloc_coherent()`，`kmalloc()` 就够用；也不要在 USB 接口上调用 `dma_set_mask()`，那可能破坏共享同一总线的其他设备{{src:w6-usb-dma}}{{src:kernel-dma-api}}；通用的 DMA 所有权规则见[第 10 章 内存与 DMA](#/chapter/10-memory-dma)。另外，URB 在途期间不能复用或释放 `transfer_buffer`；完成回调返回前，这块缓冲属于 HCD/设备。

对于简单的控制命令或少量同步读写，Linux 还提供 `usb_control_msg()`、`usb_bulk_msg()` 等同步 helper：它们内部创建临时 URB 并等待完成，只能在允许睡眠的进程上下文使用，不能在中断或完成回调里调用。流式数据、周期性端点与高吞吐场景应使用自己管理的异步 URB；`usb_kill_urb()` 会同步等待一个 URB 完成，`usb_unlink_urb()` 只是异步取消，因此在 `disconnect()` 中通常选择 kill 或 anchored kill{{src:kernel-usb-urb}}{{src:w6-usb-urb-c}}。

## 一个 host 驱动骨架：probe、提交与断开

下面是一个“bulk IN 轮询”的最小 host 驱动骨架：匹配一个示例设备 ID，`probe()` 找端点、分配缓冲与 URB、提交第一次接收；每次完成回调检查状态并重新提交；`disconnect()` 停止所有在途 URB 后释放资源。它省略了向用户态导出数据、锁、多个在途 URB、挂起/恢复与电源管理；`0x1d6b:0x0104` 是 Linux Foundation 的 Multifunction Composite Gadget 示例 ID，仅用于说明匹配表，真实驱动应换成目标设备的 VID/PID 或 class 匹配{{src:w6-usb-h}}{{src:kernel-usb-writing}}。

```c title="drivers/usb/demo/demo_usb.c（bulk IN 骨架，简化）"
#include <linux/module.h>
#include <linux/usb.h>
#include <linux/slab.h>

struct demo_dev {
	struct usb_device *udev;
	struct usb_interface *intf;
	struct usb_anchor rx_anchor;
	struct urb *rx_urb;
	void *rx_buf;
	size_t rx_len;
	u8 bulk_in;
};

static void demo_rx_complete(struct urb *urb)
{
	struct demo_dev *dev = urb->context;
	int ret;

	switch (urb->status) {
	case 0:
		/* 正常完成：把 urb->actual_length 字节交给上层（省略） */
		break;
	case -ECONNRESET:
	case -ENOENT:
	case -ESHUTDOWN:
		return;                 /* 取消/断开：不再重提 */
	default:
		dev_err(&dev->intf->dev, "rx urb status %d\n", urb->status);
		break;
	}

	usb_anchor_urb(urb, &dev->rx_anchor);
	ret = usb_submit_urb(urb, GFP_ATOMIC);   /* 完成回调里不能睡眠 */
	if (ret) {
		usb_unanchor_urb(urb);
		dev_err(&dev->intf->dev, "resubmit rx urb: %d\n", ret);
	}
}

static int demo_probe(struct usb_interface *intf,
		      const struct usb_device_id *id)
{
	struct usb_device *udev = interface_to_usbdev(intf);
	struct usb_endpoint_descriptor *ep_in;
	struct demo_dev *dev;
	int ret;

	ret = usb_find_common_endpoints(intf->cur_altsetting,
					&ep_in, NULL, NULL, NULL);
	if (ret)
		return ret;

	dev = kzalloc(sizeof(*dev), GFP_KERNEL);
	if (!dev)
		return -ENOMEM;
	dev->udev = udev;
	dev->intf = intf;
	dev->bulk_in = usb_endpoint_num(ep_in);
	dev->rx_len = usb_endpoint_maxp(ep_in);
	init_usb_anchor(&dev->rx_anchor);
	usb_set_intfdata(intf, dev);

	dev->rx_buf = kmalloc(dev->rx_len, GFP_KERNEL);
	if (!dev->rx_buf) {
		ret = -ENOMEM;
		goto err_free_dev;
	}
	dev->rx_urb = usb_alloc_urb(0, GFP_KERNEL);
	if (!dev->rx_urb) {
		ret = -ENOMEM;
		goto err_free_buf;
	}
	usb_fill_bulk_urb(dev->rx_urb, udev,
			  usb_rcvbulkpipe(udev, dev->bulk_in),
			  dev->rx_buf, dev->rx_len,
			  demo_rx_complete, dev);

	usb_anchor_urb(dev->rx_urb, &dev->rx_anchor);
	ret = usb_submit_urb(dev->rx_urb, GFP_KERNEL);
	if (ret) {
		usb_unanchor_urb(dev->rx_urb);
		goto err_free_urb;
	}
	return 0;

err_free_urb:
	usb_free_urb(dev->rx_urb);
err_free_buf:
	kfree(dev->rx_buf);
err_free_dev:
	kfree(dev);
	return ret;
}

static void demo_disconnect(struct usb_interface *intf)
{
	struct demo_dev *dev = usb_get_intfdata(intf);

	usb_set_intfdata(intf, NULL);
	usb_kill_anchored_urbs(&dev->rx_anchor);  /* 等所有回调退出 */
	usb_free_urb(dev->rx_urb);
	kfree(dev->rx_buf);
	kfree(dev);
}

static const struct usb_device_id demo_id_table[] = {
	{ USB_DEVICE(0x1d6b, 0x0104) },  /* 示例 ID：请替换为目标设备 */
	{ }
};
MODULE_DEVICE_TABLE(usb, demo_id_table);

static struct usb_driver demo_driver = {
	.name		= "demo-usb",
	.probe		= demo_probe,
	.disconnect	= demo_disconnect,
	.id_table	= demo_id_table,
};

module_usb_driver(demo_driver);
MODULE_LICENSE("GPL");
```

这段骨架里有几条可以对照前文检查的纪律：`rx_urb` 在 `disconnect()` 之前一直由 anchor 跟踪；`usb_kill_anchored_urbs()` 返回后才释放 `rx_buf`、`rx_urb` 与私有数据；完成回调中重提交使用 `GFP_ATOMIC`，并重新 `usb_anchor_urb()`；`probe()` 的每条失败路径都与成功路径对称。真实驱动还应处理 `urb->actual_length` 的短包/部分数据、错误重试策略、多个 URB 的流水线、并向某个上层接口（`read()`、网络栈或块层）交付数据。`rx_len` 只取一个最大包长是为了简化；实际吞吐通常需要更大的缓冲、多个在途 URB，甚至用 `usb_alloc_coherent()` 或 SG 列表{{src:w6-usb-dma}}{{src:kernel-usb-urb}}。

## gadget 侧：UDC、function 与 configfs 复合设备

Gadget 侧自下而上是三层：**UDC（USB Device Controller）驱动**直接操作外设控制器（寄存器、端点 FIFO、DMA、中断），是唯一接触硬件的一层；**gadget driver** 负责与 host 的枚举交互，包括响应 setup 请求、返回配置与字符串描述符、处理 `set_configuration`、管理端点启停以及 suspend/resume/disconnect；**function** 实现某一类 USB 功能，例如 ACM（串口）、ECM/NCM（以太网）、mass storage、HID，向上接入 tty、netdev 或块层。Composite 框架把多个 function 组合进一个 configuration，使一个设备对 host 呈现多个 interface；`libcomposite` + configfs 则让用户态在运行时拼装这个组合{{src:kernel-usb-gadget}}{{src:kernel-usb-configfs}}。

一个 UDC 同一时刻只能服务一个 gadget driver；UDC 的名字列在 `/sys/class/udc/` 下。Gadget 的 `UDC` 属性写入一个 UDC 名即完成绑定，写空字符串即解绑；绑定之后 host 才能枚举出设备。Configfs 里 `functions/<name>.<instance>` 目录对应一个 function 实例，配置目录 `configs/<name>.<number>` 下的符号链接决定这个 configuration 包含哪些 function；创建 function 目录时，composite 会通过 `request_module()` 自动加载对应的 function 模块，但拆除 gadget 时模块不会被自动卸载{{src:kernel-usb-configfs}}{{src:kernel-usb-gadget}}。

传统上也有 `g_serial`、`g_ether` 这类“预打包”的 gadget 模块：`modprobe g_serial` 会创建一个 ACM 功能，gadget 侧出现 `/dev/ttyGS0`，host 侧由 `cdc_acm` 驱动接管并出现 `/dev/ttyACM0`；加载为厂商自定义 bulk 设备时则走 `usbserial` 的 `/dev/ttyUSB0`。`g_ether` 提供 CDC ECM/RNDIS 以太网功能，host 侧出现网络接口。它们适合快速验证，但组合方式在编译期固定；需要多 function 或运行时配置时，configfs composite 更灵活{{src:w6-usb-gadget-serial}}{{src:kernel-usb-gadget}}。

下面用 configfs 创建一个单功能 ACM gadget。命令的顺序与 `gadget_configfs` 文档一致；`0x1d6b:0x0104`、厂商串等只是 Linux Foundation 测试示例，产品必须换用自己的 VID/PID 与字符串。执行前需要内核启用 `CONFIGFS_FS`，并加载 `libcomposite`；`/sys/kernel/config` 未挂载时先挂载 configfs{{src:kernel-usb-configfs}}。

```bash title="configfs：创建一个 CDC ACM gadget（示例）"
modprobe libcomposite
mount -t configfs none /sys/kernel/config 2>/dev/null || true   # 已挂载则忽略

cd /sys/kernel/config/usb_gadget
mkdir g1
cd g1

echo 0x1d6b > idVendor          # 示例：Linux Foundation 测试用 VID
echo 0x0104 > idProduct         # 示例：Multifunction Composite Gadget
echo 0x0100 > bcdDevice
echo 0x0200 > bcdUSB

mkdir -p strings/0x409
echo "0123456789abcdef" > strings/0x409/serialnumber
echo "Example Inc." > strings/0x409/manufacturer
echo "Demo ACM Gadget" > strings/0x409/product

mkdir -p configs/c.1/strings/0x409
echo "CDC ACM" > configs/c.1/strings/0x409/configuration

mkdir functions/acm.usb0
ln -s functions/acm.usb0 configs/c.1

UDC_NAME=$(ls /sys/class/udc | head -n 1)
echo "$UDC_NAME" > UDC          # 先确认变量非空；空串表示解绑
```

成功后，host 侧应当出现一个 CDC ACM 设备（Linux 上通常由 `cdc_acm` 绑定为 `/dev/ttyACM0`，名字取决于系统），gadget 侧提供 `/dev/ttyGS0`。如果 `/sys/class/udc` 为空，说明 UDC 驱动未加载、控制器没配置成外设模式或被设备树禁用；这时写 `UDC` 只会得到错误，和 function/configfs 无关。如果 UDC 已被别的 gadget 占用，本地绑定也会失败；先看 `cat UDC` 当前值以及 dmesg。拆除时按文档的逆序：先 `echo "" > UDC` 解绑，删除 configuration 中的 function 符号链接，再 `rmdir` 配置目录、function、字符串目录，最后删除 gadget；function 模块不会因此自动卸载{{src:kernel-usb-configfs}}。

**复合设备**只是在一个 gadget 里放多个 function、并让它们属于同一个 configuration。例如把 ACM 与 ECM 放在一起：host 会看到两个 interface（一个 CDC ACM、一个 CDC ECM），各自被对应 class 驱动接管；gadget 侧则同时有串口与网络功能。configfs 的优势在这里最明显：不需要写 C 代码、不需要重新编译，只要建目录和符号链接。

```bash title="configfs：ACM + ECM 复合 gadget（示例，接上文的 g1 不适用）"
cd /sys/kernel/config/usb_gadget
mkdir g2 && cd g2
echo 0x1d6b > idVendor
echo 0x0104 > idProduct
echo 0x0200 > bcdUSB

mkdir -p strings/0x409
echo "0123456789abcdef" > strings/0x409/serialnumber
echo "Example Inc." > strings/0x409/manufacturer
echo "Composite ACM+ECM" > strings/0x409/product

mkdir -p configs/c.1/strings/0x409
echo "ACM + ECM" > configs/c.1/strings/0x409/configuration

mkdir functions/acm.usb0
mkdir functions/ecm.usb0
ln -s functions/acm.usb0 configs/c.1
ln -s functions/ecm.usb0 configs/c.1

UDC_NAME=$(ls /sys/class/udc | head -n 1)
echo "$UDC_NAME" > UDC
```

复合设备的关键不只是“多几个 function”，还包括类驱动如何识别每个 interface、是否需要 Interface Association Descriptor（IAD）把多个 interface 归为一个功能、以及端点数量/带宽是否超出 UDC 能力。`lsusb -t` 能看出 host 上每个 interface 的 class 与绑定驱动；`lsusb -v -d <vid>:<pid>` 可以核对配置里的 interface 数量与端点描述符。如果 host 只识别出一个功能，先检查第二个 function 是否真的建好、符号链接是否在 `configs/c.1/` 下、以及 UDC 是否支持所需的端点组合{{src:kernel-usb-configfs}}。

## 观测台：lsusb、dmesg 与 usbmon

`lsusb` 是最快的枚举结果检查：它显示总线号、设备号、VID:PID 与厂商/产品字符串；`lsusb -t` 用树状图显示 hub、接口 class 与绑定的驱动；`lsusb -v -d <vid>:<pid>` 打印完整描述符（通常需要 root）。内核还通过 debugfs 提供 `/sys/kernel/debug/usb/devices`，其中 `T:`、`D:`、`P:`、`C:`、`I:`、`E:` 行分别描述拓扑、设备、产品、配置、接口与端点，和 `usbmon` 文档中查找总线号的方法一致{{src:w6-usbmon}}。

`dmesg` 记录枚举与驱动绑定过程：设备插入时通常会有“new … USB device”之类的行；描述符读取失败、供电不足、重置失败、驱动 probe 错误也会出现在这里。具体措辞随内核版本与 HCD 而变，不要依赖固定字符串；应关注错误码与设备号。例如看到 `device descriptor read/64, error -71`（`-EPROTO` 协议错误）通常意味着枚举阶段通信异常，问题在供电、信号、时钟、PHY 或 UDC 配置，而不是 class 驱动；这类问题应先解决枚举，再谈驱动{{src:w6-usb2-spec}}{{src:kernel-usb-writing}}。

`usbmon` 是 USB 的“抓包器”：它记录外设驱动提交给 HCD 的请求（URB）及其完成，而不是电气信号。它有两种接口：debugfs 下的文本接口（`/sys/kernel/debug/usb/usbmon/` 下的 `0u`、`1u` 等，旧文本 API 自 2.6.35 起标记为 deprecated 但仍可用）和 `/dev/usbmonN` 的二进制接口（ABI，供工具使用）。文本接口的使用步骤是：挂载 debugfs、加载 `usbmon` 模块、在 `/sys/kernel/debug/usb/devices` 或 `lsusb` 中找到目标设备所在总线号、`cat` 对应总线文件并重定向到日志、执行操作、再停止 `cat`；`0u` 捕获所有总线{{src:w6-usbmon}}。

```bash title="用 usbmon 文本接口抓取一条总线（按 usbmon 文档步骤）"
mount -t debugfs none /sys/kernel/debug      # 若尚未挂载
modprobe usbmon

ls /sys/kernel/debug/usb/usbmon              # 0u 1u 2u ... 与 0s 1s ...
cat /sys/kernel/debug/usb/devices            # 找 T: 行的 Bus=NN

# 假设目标设备在 bus 3；另开终端执行要观察的操作，例如插拔或读写
cat /sys/kernel/debug/usb/usbmon/3u > /tmp/usbmon.log
# 操作完成后 Ctrl-C 结束 cat；0u 则抓取所有总线
```

文本事件的字段依次包括：URB 标签、时间戳（微秒）、事件类型（`S` 提交、`C` 完成、`E` 提交错误）、地址字（类型与方向 + 总线 + 设备地址 + 端点，例如 `Ci:1:001:0` 表示控制 IN、bus 1、设备 1、端点 0）、状态字、控制请求的 setup 包（五个字段）、数据长度、数据标记与十六进制数据。`S` 行表示驱动提交请求，`C` 行表示完成与结果；连续看同一 URB 标签，就能重建“提交—完成”的对应关系。下面是 `usbmon` 文档中的示例（不是本机实测），它是一条读取端口状态的控制传输：`S Ci:1:001:0` 的 setup 为 `a3 00 0000 0003 0004`，`C` 行状态 0、实际长度 4、数据 `01050000`{{src:w6-usbmon}}。

```text title="usbmon 文本示例（摘自内核 usbmon 文档，非本机实测）"
d5ea89a0 3575914555 S Ci:1:001:0 s a3 00 0000 0003 0004 4 <
d5ea89a0 3575914560 C Ci:1:001:0 0 4 = 01050000
```

读 usbmon 时先问三个问题：有没有 `S`（驱动是否提交了请求）？有没有对应的 `C`（是否完成，状态是什么）？地址字的类型与端点是否符合预期（控制传输是否在 ep0、bulk IN 是否是 `Bi`、端点号是否正确）？只有 `S` 没有 `C`，说明请求还挂着或超时；`E` 表示提交阶段就被拒绝；`C` 的状态是 `-EPIPE`、`-ETIMEDOUT`、`-EOVERFLOW` 等，就能把问题定位到端点/协议层。`usbmon` 文档也提醒：它记录的是驱动对 HCD 的请求，如果 HCD 本身有 bug，trace 未必与总线实际事务完全一致；这和 `tcpdump` 的局限类似{{src:w6-usbmon}}。

gadget 侧没有 host 侧的 `lsusb` 可用时，主要看本机 `dmesg`、`/sys/class/udc/`、configfs 的 `UDC` 与目录结构，以及 host 机的 `lsusb`/`dmesg`。要把两边的时间对齐：先在 host 上开始 `dmesg -w` 或 usbmon，再在 gadget 上 `echo <udc> > UDC`，然后看 host 是否出现“new USB device”、是否读到描述符、是否绑定驱动。这样能很快区分“gadget 没绑上/UDC 没工作”和“host 已枚举但驱动不匹配”{{src:w6-usbmon}}{{src:kernel-usb-configfs}}。

## 排障矩阵与设计取舍

USB 的问题通常有一个很明确的“分水岭”：host 有没有枚举到设备。下表按现象列出优先观测点；它把 host 侧与 gadget 侧放在同一张表里，因为同一个“没有设备”现象，两端的原因完全不同。

| 现象 | 更可能在哪一侧 | 关键证据 | 下一步 |
| --- | --- | --- | --- |
| PC 完全看不到新设备，dmesg 也无枚举日志 | gadget/UDC 或硬件 | `ls /sys/class/udc`、`cat UDC`、gadget 侧 dmesg、VBUS/上拉/供电 | 确认 UDC 驱动与外设模式、configfs 绑定、线缆与供电；必要时用 host 机看 VBUS |
| host dmesg 有“new device”但后续枚举报错（如 `-EPROTO`/`-ETIMEDOUT`） | 硬件/信号或 UDC 枚举实现 | host dmesg、usbmon 的 ep0 控制传输、示波器/信号完整性 | 查供电、时钟、D+/D-、复位、上拉；确认 UDC 描述符与 SETUP 响应正确 |
| `lsusb` 能看到设备，但没有驱动绑定 | host 匹配/模块 | `lsusb -t`、`lsusb -v`、`dmesg`、`lsmod`、`/sys/bus/usb/drivers/` | 检查 `id_table` 的 VID/PID/class、模块是否加载、是否有其他驱动先绑定 |
| `probe()` 返回 `-ENODEV` 或找不到端点 | host 接口驱动 | dmesg、`lsusb -v` 的端点描述符、`usb_find_common_endpoints()` 返回值 | 核对 interface 的端点类型/方向/最大包长与驱动假设；复合设备要挑对 interface |
| URB 超时或 `-EPIPE` | 协议/端点/设备固件 | usbmon 的 S/C/E 行与状态、`urb->status`、设备端点协议 | 核对端点地址、传输类型、长度、`URB_SHORT_NOT_OK`；stall 时按协议清 halt；确认设备固件已就绪 |
| 断开时崩溃、KASAN 报 use-after-free | host 驱动生命周期 | KASAN 栈、dmesg、代码中的 anchor/kill 顺序 | `disconnect()` 先 kill anchored URBs，等回调结束再释放缓冲/私有数据；不要在回调里睡眠或拿错锁 |
| 主机能看到 ACM，但没有 `/dev/ttyACM0` | host class 驱动/设备节点 | `lsusb -t` 看是否绑定 `cdc_acm`、`dmesg`、`ls /dev/tty*` | 检查 `cdc_acm` 模块/内核配置、udev、接口 class 是否正确 |
| gadget 侧有 `/dev/ttyGS0`，host 没反应 | gadget 枚举/UDC | gadget `dmesg`、`UDC` 文件、host `lsusb` | 确认 UDC 名正确、configfs 链接完整、`acm` function 被加载；host 是否供电/线缆支持数据 |
| 复合设备只出现一个功能 | configfs/描述符 | `configs/c.1/` 符号链接、`lsusb -v` 的接口数量、gadget dmesg | 两个 function 都建好并链接；检查 UDC 端点能力与 IAD/class 配置 |

设计取舍也围绕“异步与生命周期”展开。同步的 `usb_bulk_msg()`/`usb_control_msg()` 写起来简单，适合 probe 阶段读一次固件版本、配置寄存器；但它会睡眠、无法在中断/完成回调中使用，也不适合持续流。异步 URB 需要自己管理队列、anchor、完成回调与重提交，换来高吞吐与更低的往返延迟；代价是生命周期复杂，`disconnect()` 与错误路径必须非常严谨{{src:kernel-usb-urb}}{{src:kernel-usb-writing}}。缓冲区方面，`kmalloc()` + USB core 自动映射是默认选择；只有在明确知道 IOMMU 映射成本或需要 DMA-aware 时才用 `usb_alloc_coherent()`，并正确处理 `URB_NO_TRANSFER_DMA_MAP`{{src:w6-usb-dma}}。

Gadget 侧的取舍是 legacy gadget 与 configfs composite。`g_serial`/`g_ether` 等模块一行 `modprobe` 就能用，适合固定组合与快速验证；configfs 把配置搬到运行时，能组合 ACM+ECM、多个串口、存储+串口等复合设备，更适合产品化。代价是用户态要负责目录与符号链接的创建顺序、UDC 绑定与拆除，错误时容易出现“配置目录建了一半、UDC 空着”的状态；把创建与清理写进启动脚本并做幂等检查，比手工敲命令可靠。真正需要自定义 class 行为或 USB 协议时，才需要实现 `usb_function` 或 gadget driver，这时 `usb_gadget_driver` 的 setup/绑定回调与 `usb_ep`/`usb_request` 的排队模型就与 host 侧 URB 形成镜像{{src:kernel-usb-gadget}}{{src:kernel-usb-configfs}}。

:::warning[完成回调里不能睡眠，`usb_submit_urb()` 返回 0 也不代表完成]
URB 的完成回调在原子上下文执行，不能 `msleep()`、拿 mutex 或做 `GFP_KERNEL` 分配；重新提交用 `GFP_ATOMIC`。`usb_submit_urb()` 返回 0 只是“已入队”，此时读写 URB 字段或复用 `transfer_buffer` 都会与 HCD 竞争；必须等完成回调把所有权还回来，或在 `disconnect()` 中用 `usb_kill_anchored_urbs()` 确认没有回调在跑。
:::

:::insight[host 与 gadget 的镜像，本质是同一个所有权问题]
把表格竖过来看：HCD 对应 UDC，USB core 对应 composite/gadget core，`usb_driver` 对应 function，`urb` 对应 `usb_request`，`usb_kill_anchored_urbs()` 对应解绑/清空端点队列。两侧都把“谁拥有缓冲区、谁负责在完成后释放或重用、断开时如何取消在途请求”作为核心纪律；理解了这一点，读 xHCI 与 UDC 驱动时就不容易被不同的函数名迷惑。
:::

:::takeaway[本章速记]
- 先分清 host 与 gadget：host 是 HCD → USB core → interface 驱动；gadget 是 UDC → gadget/composite → function。两者都围绕描述符与端点，但 API 完全不同。
- 枚举由 USB core 通过端点 0 的控制传输完成（GET_DESCRIPTOR、SET_ADDRESS、SET_CONFIGURATION），发生在接口驱动 `probe()` 之前。
- 描述符描述 device/configuration/interface/endpoint 的层级；端点有方向、类型、最大包长与轮询间隔，四种传输类型的语义不同。
- URB 提交即转移所有权；完成回调在原子上下文、不能睡眠；`usb_submit_urb()` 返回 0 不等于完成；错误看 `urb->status` 与 `actual_length`。
- `usb_anchor` + `usb_kill_anchored_urbs()` 是断开时的安全绳；完成回调前 URB 已被 unanchor，重提交要重新 anchor。
- Gadget 用 configfs 把 UDC、function 与 configuration 拼起来：先有 UDC 与 `libcomposite`，再建设备/配置/function、链接，最后写 `UDC` 绑定；复合设备就是多个 function 进入同一 configuration。
- 排障分水岭是“host 是否枚举到设备”：先看 `lsusb`/dmesg/usbmon 的 ep0 控制传输，再看驱动匹配、端点协议、URB 状态与 class 驱动。

下一章 [调试与追踪](#/chapter/25-debug-trace)：当这些分层都确认无误，下一步就是用 ftrace、tracepoint、perf 与 eBPF 把“猜”换成可复现的证据。
:::
