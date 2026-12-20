把一块 Wi‑Fi 模组焊到板上、上电，`dmesg` 里出现了驱动 probe 日志，`iw dev` 也能看到 `wlan0`，但 `wpa_supplicant` 始终停在扫描或四次握手。Wi‑Fi 的失败通常跨越五层：802.11 协议、内核 cfg80211/mac80211、驱动、固件与总线、用户态 wpa_supplicant；再加上监管域和 rfkill，任何一层都能让“连接失败”。与[第 22 章 网络设备与 Linux 网络栈](#/chapter/22-networking)的有线 MAC 不同，无线链路在能发数据之前，要先完成发现、认证、关联和密钥协商。

本章按“一个 STA 如何加入 BSS”这条主线展开：先补 802.11 的 BSS、SSID、BSSID、信道、扫描、认证、关联与 4-way handshake；再看 Linux 的 cfg80211、nl80211、mac80211 如何分工，以及 FullMAC 与 SoftMAC 的差别；然后进入 SDIO/PCIe、固件加载与监管域；最后用 `mac80211_hwsim` 做无硬件联调，并给出一张分层排查矩阵。

## 一张图：Wi‑Fi 的五个角色

先建立坐标：用户态是 `wpa_supplicant`、`hostapd`、`iw` 与 NetworkManager 一类管理器；它们通过 generic netlink 上的 nl80211 与内核通信；cfg80211 是 802.11 的配置核心，向上提供 nl80211，向下管理每个 `wiphy` 与无线接口；SoftMAC 路径再经过 mac80211 才到驱动，FullMAC 路径由驱动直接对接 cfg80211；最底下是 SDIO/PCIe/USB 总线、固件和射频硬件。

:::diagram[Linux Wi‑Fi：用户态、cfg80211、mac80211、驱动与固件的分工]
<div class="flow-stack">
  <div class="flow-node"><span class="flow-step">01</span><strong>用户态</strong><span>wpa_supplicant（STA）/ hostapd（AP）/ iw / NetworkManager</span></div>
  <div class="flow-node"><span class="flow-step">02</span><strong>nl80211</strong><span>generic netlink 上的无线配置 API</span></div>
  <div class="flow-node"><span class="flow-step">03</span><strong>cfg80211</strong><span>wiphy / wireless_dev / cfg80211_ops；监管域执行</span></div>
  <div class="flow-node"><span class="flow-step">04</span><strong>SoftMAC：mac80211</strong><span>802.11 MLME、关联、聚合、速率控制；再向下调用 ieee80211_ops</span></div>
  <div class="flow-node"><span class="flow-step">04′</span><strong>FullMAC：驱动直接对 cfg80211</strong><span>固件完成 802.11 状态机；驱动实现 scan/connect 等 cfg80211_ops</span></div>
  <div class="flow-node"><span class="flow-step">05</span><strong>总线与固件</strong><span>SDIO / PCIe / USB → firmware → MAC/PHY → 空口</span></div>
</div>
:::

控制面与数据面要分开看。扫描、认证、关联、装密钥走 nl80211 控制路径；真正传输时，`wlan0` 仍然是一个 `net_device`，协议栈把 802.3 帧交给它，由 mac80211 或 FullMAC 驱动转成 802.11 帧，经过第 22 章所说的 qdisc 与 `ndo_start_xmit()` 进入驱动，再经总线交给固件和硬件。也就是说，Wi‑Fi 驱动既有一个 `net_device` 数据面，又有一个 `wiphy` 配置面，二者由 cfg80211 与 mac80211 串起来。

cfg80211 的头文件对自己的定位说得很清楚：它是 Linux 中 802.11 设备的配置 API，连接用户态与驱动；所有现代无线驱动都必须直接或经由 mac80211 使用 cfg80211，以便通过 nl80211 提供一致的接口；cfg80211 还负责执行监管频谱限制{{src:w6-cfg80211-h}}{{src:kernel-cfg80211}}。`wpa_supplicant` 的官方页面则说明：它是一个运行在后台的 WPA/WPA2/WPA3/IEEE 802.1X supplicant，负责与 AP 做密钥协商，并控制漫游以及 802.11 认证/关联{{src:wpa-supplicant}}。记住这两句话，后面各层的责任就不会混。

## 802.11 基础：BSS、SSID、BSSID 与信道

IEEE 802.11 是无线局域网的 MAC 与 PHY 规范，当前修订版是 IEEE 802.11-2024；它定义管理帧、控制帧、数据帧以及 STA 加入网络的基本过程{{src:ieee-80211}}。本章从 Linux 实现的角度解释这些概念，不冒充标准条文；帧格式与状态机的最终依据仍以标准为准。

在基础设施模式（infrastructure mode）下，一个 AP 和它关联的若干 STA 组成一个 **BSS（Basic Service Set，基本服务集）**。AP 周期性发送 **Beacon** 帧，宣告这个 BSS 的存在与能力；STA 也可以主动发送 **Probe Request**，AP 用 **Probe Response** 回应。**SSID** 是网络名字，通常显示为 `hwsim-lab` 这样的字符串（最长 32 字节）；**BSSID** 标识一个具体的 BSS，通常就是 AP 的 MAC 地址。多个 BSS 通过分布式系统连成一个 ESS，但在 STA 眼里，它选择的是某个具体的 BSSID，而不只是“一个 SSID”。同名 SSID 出现多个 BSSID 是很常见的，尤其在有多个 AP 或 2.4/5 GHz 双频的部署里。

**信道**也不是一个孤立的编号。一个 802.11 信道至少包含频段（2.4 GHz、5 GHz、6 GHz 等）、中心频率、信道宽度（20、40、80、160 MHz 等）和主信道（primary channel）的位置；HT/VHT/HE 等更宽的传输会把多个 20 MHz 子信道绑在一起。`iw list` 会按 band 列出设备支持的信道及其标志，`iw dev wlan0 info` 可以查看接口当前所在信道与类型；这些输出比“信道号”本身信息更完整{{src:wireless-iw}}。

**扫描（scan）**是连接的第一步。被动扫描是在各个信道上监听 Beacon；主动扫描是在信道上发送 Probe Request 并等待 Probe Response。扫描结果会包含 BSS 的 BSSID、SSID、频率、信号强度、能力信息以及 RSN/WPA 等安全元素。用户态可以执行 `iw dev wlan0 scan` 来触发扫描；`wpa_supplicant` 在选择网络时也会请求内核扫描并挑选 BSS{{src:wireless-iw}}{{src:wpa-supplicant}}。注意：扫描能看到 SSID，只说明“空口上存在这个 BSS”，并不能证明安全参数匹配、信道允许或关联一定能成功。

`iw dev wlan0 link` 用来查看“当前连到了哪个 BSS、频率、信号与速率”；未连接时会显示未连接。`iw dev wlan0 station dump` 查看的是对端 STA（在 AP 模式下）或 AP（在 STA 模式下）的统计与速率信息；`iw event -f` 可以监听 auth/assoc/deauth/disassoc 等事件，`iw event -t` 则附带时间信息，适合把一次连接过程的时序看清楚{{src:wireless-iw}}。这些工具都建立在 nl80211 上，所以它们看到的事件与内核 cfg80211 的状态是同一份，不需要靠猜日志。

## 从扫描到数据：认证、关联与四次握手

把连接过程拆成“扫描、802.11 认证、关联、四次握手、数据”五步，能避免把不同性质的失败混为一谈。下表以基础设施 BSS 的 STA 连接为例；最后一列是 Linux 中推动该步骤的组件（SoftMAC 与 FullMAC 的分工见下一节）。

| 阶段 | 做什么 | 典型帧或协议 | Linux 侧谁推动 | 失败时先看 |
| --- | --- | --- | --- | --- |
| 扫描 | 被动听 Beacon / 主动发 Probe | Beacon、Probe Request/Response | `wpa_supplicant` 请求，cfg80211 与驱动/固件执行 | `iw dev wlan0 scan`、`iw event`、信道与监管域 |
| 802.11 认证 | Open System，或 WPA3-Personal 的 SAE | Authentication 帧 | SoftMAC 由 mac80211 推进；FullMAC 由固件；用户态参与安全协商 | `iw event -f`、`wpa_supplicant -dd`、AP 日志 |
| 关联 | STA 请求加入 BSS，AP 回应并分配关联 | Association Request/Response | SoftMAC 由 mac80211；FullMAC 由固件 | `iw dev wlan0 link`、`iw event -f`、AP 日志 |
| WPA 四次握手 | EAPOL-Key 交换，派生/安装 PTK 与 GTK | EAPOL-Key（经 802.1X） | `wpa_supplicant` 与 AP 的 Authenticator；驱动/固件装密钥 | `wpa_supplicant -dd` 的 EAPOL 超时/重传、AP 日志 |
| 数据 | 加密后的 802.11 数据帧收发 | Data 帧 | mac80211/驱动/固件 | `iw dev wlan0 link`、抓包、`ip addr`/DHCP |

这里有两组经常被混为一谈的“认证”。**802.11 认证**是链路层的加入步骤：传统 WPA2-Personal 网络通常使用 Open System 认证，它本身不校验口令；**WPA/WPA2/WPA3 的认证与密钥协商**是 RSN 安全体系的一部分，WPA2-Personal 靠“知道同一个 PSK”来证明身份，WPA3-Personal 则使用 SAE。也就是说，在 WPA2-Personal 下，Open System 认证成功并不代表密码正确——密码错误通常要到四次握手的 MIC 校验或超时才会暴露；而在 WPA3-Personal 下，SAE 在认证阶段就会验证口令，失败得会更早{{src:wpa-supplicant}}{{src:w6-hostapd-conf}}{{src:ieee-80211}}。

**关联（association）**是 STA 与 AP 建立 802.11 关联的过程：STA 发送 Association Request，其中携带自己支持的能力与安全元素；AP 回应 Association Response，分配关联 ID，并确认双方共同的能力。关联成功后，双方在 802.11 意义上已经“连在一起”，但在 RSN 网络里，受控端口（controlled port）尚未打开，必须完成密钥协商后才能发送普通数据。WPA2-Personal 的典型顺序与 wpa_supplicant 文档描述一致：先扫描并选择 BSS，再请求关联；PSK 场景下用 PSK 作为主密钥；随后完成 4-Way Handshake 与 Group Key Handshake；最后配置单播/广播密钥，进入正常数据收发{{src:wpa-supplicant}}。

**四次握手（4-Way Handshake）**是 WPA/WPA2/WPA3 中由 EAPOL-Key 帧完成的密钥协商，不是“四个 802.11 管理帧”。AP 与 STA 交换随机数并校验双方持有的主密钥，派生用于单播数据的 PTK、下发用于组播/广播的 GTK，然后安装密钥。WPA2 把初始的 Group Key Handshake 合并进了四次握手；WPA 与 WPA2 的四次握手流程相同，区别在于主密钥的来源与所用加密算法。`wpa_supplicant` 页面特别指出：握手是否相同，与所选密钥管理机制无关，变的只是主会话密钥的生成方式{{src:wpa-supplicant}}。

口令到密钥的链路也值得说清。WPA2-Personal 的 ASCII 口令（8–63 个字符）先与 SSID 一起派生成 PSK；PSK 就是 PMK，四次握手中双方用 PMK、双方随机数和 MAC 地址派生 PTK。`hostapd.conf` 的注释明确说，`wpa_passphrase` 会“根据 SSID 转换为 PSK”，所以修改 SSID 会让同一个口令对应的 PSK 变化{{src:w6-hostapd-conf}}。WPA2-Enterprise 则先用 802.1X/EAP 完成身份认证并产生主密钥，再进入同样的四次握手；它的失败点通常在证书、RADIUS 或 EAP 方法，而不是 PSK。

**WPA3** 的差别主要在认证方式。WPA3-Personal 用 **SAE（Simultaneous Authentication of Equals，对等同时认证）** 替代 WPA2-Personal 的 PSK 握手：SAE 在认证阶段交换提交/确认信息并派生 PMK，随后仍然执行四次握手来安装 PTK/GTK。`hostapd.conf` 的注释给出了配置对应关系：WPA3 仍使用 RSN，因此 `wpa=2`；WPA3-Personal-only 模式写成 `ieee80211w=2`（PMF 强制）与 `wpa_key_mgmt=SAE`{{src:w6-hostapd-conf}}。WPA3 还要求管理帧保护（PMF，即 IEEE 802.11w）；`wpa_supplicant` 的支持列表里也包含 802.11w 与 WPA3{{src:wpa-supplicant}}。实际部署中常见“WPA2/WPA3 混合模式”，此时同一个 BSS 同时接受 `WPA-PSK` 与 `SAE`，排障时要看 AP 的安全配置与 STA 的 `key_mgmt` 是否一致，而不能只看 SSID。

:::bridge[从裸机 Wi‑Fi SDK 到 Linux 的状态机]
裸机工程里，厂商 SDK 往往提供一个 `wifi_connect(ssid, password)`，它内部把扫描、认证、关联、握手全包了；出问题时你只能看一个大函数的返回码。Linux 把这些阶段拆给不同组件：扫描/关联可能由 mac80211 或固件负责，四次握手由 `wpa_supplicant` 与 AP 完成，密钥最终装到驱动或固件。你从裸机迁移过来的不是某个 API，而是“知道状态机目前停在哪一段”的能力——`iw event -f` 与 `wpa_supplicant -dd` 就是你的示波器。
:::

## Linux 的分层：cfg80211、mac80211 与 FullMAC/SoftMAC

cfg80211 的核心对象是 `wiphy`：一个 `wiphy` 表示一个物理无线设备，可以有零个或多个虚拟接口；每个接口对应一个 `wireless_dev`，通常嵌在 `net_device` 的私有数据里，并通过 `net_device->ieee80211_ptr` 关联。驱动用 `wiphy_register()` 注册设备能力与 `cfg80211_ops`，其中的回调涵盖扫描、连接/认证/关联、断开、密钥安装、AP 启停等{{src:w6-cfg80211-h}}{{src:kernel-cfg80211}}。nl80211 则是 cfg80211 对用户态暴露的 generic netlink 接口；`iw`、`wpa_supplicant`、`hostapd` 都通过它与 cfg80211 对话，这也解释了为什么 `iw list` 里看到的能力就是 `wiphy` 的能力。

mac80211 是 SoftMAC 的公共 802.11 栈。它实现 802.11 的 MLME（认证、关联、去认证、省电、聚合、速率控制等），把 802.11 管理帧与数据帧的语义留在内核里；硬件驱动只实现 `ieee80211_ops`，通过 `ieee80211_alloc_hw()` 分配 `ieee80211_hw`、设置能力、调用 `ieee80211_register_hw()` 注册。收到帧时驱动调用 `ieee80211_rx()` 或 `ieee80211_rx_irqsafe()` 交上层；发包时 mac80211 调用驱动的 `.tx` 回调；发送完成后驱动用 `ieee80211_tx_status_irqsafe()` 之类的接口回报状态{{src:kernel-mac80211}}{{src:w6-mac80211-h}}。`ieee80211_ops` 还包含 `.start`/`.stop`、`.add_interface`/`.remove_interface`、`.config`、`.bss_info_changed` 等回调，接口形态随版本演进，写驱动时应直接对照 v6.18 的头文件。

下面这段注册骨架只展示“mac80211 驱动如何被 cfg80211 看见”，省略了硬件初始化、band/channel 能力、MAC 地址与所有回调函数体；它不是可编译的完整驱动，但回调签名与 v6.18 的 `ieee80211_ops` 对齐，可作为读 in-tree 驱动时的索引。

```c title="drivers/net/wireless/demo/demo_mac80211.c（注册骨架，函数体省略）"
static int demo_start(struct ieee80211_hw *hw);
static void demo_stop(struct ieee80211_hw *hw, bool suspend);
static int demo_add_interface(struct ieee80211_hw *hw,
			      struct ieee80211_vif *vif);
static void demo_remove_interface(struct ieee80211_hw *hw,
				  struct ieee80211_vif *vif);
static void demo_tx(struct ieee80211_hw *hw,
		    struct ieee80211_tx_control *control,
		    struct sk_buff *skb);

static const struct ieee80211_ops demo_ops = {
	.start			= demo_start,
	.stop			= demo_stop,
	.add_interface		= demo_add_interface,
	.remove_interface	= demo_remove_interface,
	.tx			= demo_tx,
};

static int demo_probe(struct platform_device *pdev)
{
	struct ieee80211_hw *hw;
	struct demo_priv *priv;
	int ret;

	hw = ieee80211_alloc_hw(sizeof(*priv), &demo_ops);
	if (!hw)
		return -ENOMEM;
	priv = hw->priv;
	priv->hw = hw;
	SET_IEEE80211_DEV(hw, &pdev->dev);
	hw->wiphy->interface_modes = BIT(NL80211_IFTYPE_STATION) |
				     BIT(NL80211_IFTYPE_AP);

	/* 省略：band/channel 能力、MAC 地址、硬件初始化、中断等 */
	ret = ieee80211_register_hw(hw);
	if (ret) {
		ieee80211_free_hw(hw);
		return ret;
	}
	return 0;
}
/* RX：中断里调用 ieee80211_rx_irqsafe(hw, skb)；
 * TX 完成：调用 ieee80211_tx_status_irqsafe(hw, skb) 回报状态。
 */
```

**FullMAC** 走另一条路线。这里的“Full”指 802.11 的 MLME（扫描、认证、关联、省电等）由固件完成，驱动不再经过 mac80211，而是直接实现 cfg80211 的 `cfg80211_ops`（常见的 `scan`、`connect`/`auth`/`assoc`、`disconnect`、`add_key` 等），把用户态请求翻译成固件命令。Linux 无线文档给出的现成对照是：`brcmsmac` 是基于 mac80211 的 SoftMAC 驱动，`brcmfmac` 是 FullMAC 驱动；后者还通过 SDIO、USB、PCIe 等总线层与固件通信{{src:w6-brcm80211}}。`mac80211_hwsim` 则明确以 mac80211 驱动的方式注册（源码使用 `ieee80211_alloc_hw_nm()` 与 `ieee80211_register_hw()`），因此它属于 SoftMAC 这一侧，适合验证 mac80211 与 cfg80211 的行为{{src:kernel-hwsim}}{{src:w6-hwsim-c}}。

| 维度 | SoftMAC（mac80211） | FullMAC |
| --- | --- | --- |
| 802.11 MLME（扫描/认证/关联等） | mac80211 实现，驱动提供帧收发与硬件操作 | 固件实现，驱动做命令与事件翻译 |
| 驱动注册对象 | `ieee80211_ops` → `ieee80211_register_hw()` | `cfg80211_ops` → `wiphy_register()` |
| 内核是否经过 mac80211 | 是 | 否（直接对接 cfg80211） |
| 典型实例 | `mac80211_hwsim`、`brcmsmac` | `brcmfmac` |
| 优点 | 复用成熟 MLME、可观测性好、易做监控与实验 | 固件卸载、CPU 占用低、功耗与实时性由固件保证 |
| 代价 | CPU 参与 802.11 状态机；特性受 mac80211 支持范围影响 | 固件是黑盒，版本/许可/调试工具依赖厂商 |

这张表是“状态机放在哪”的划分，不是能力高低的排名。mac80211 驱动也可以把扫描、加密、聚合卸载给硬件，mac80211 提供了相应的卸载接口；反过来，FullMAC 固件也要通过 cfg80211 的密钥安装接口与用户态协同。**FullMAC 不等于不需要 wpa_supplicant**：WPA2/WPA3 的密钥协商通常仍由 `wpa_supplicant` 发起并参与，只是具体哪些帧/步骤由固件代劳，取决于驱动与固件实现；所以排障时既要看 `wpa_supplicant` 的日志，也要看驱动/固件是否把密钥与状态机推进到了正确位置{{src:kernel-mac80211-adv}}{{src:w6-cfg80211-h}}。

## 总线与固件：SDIO/PCIe 之上还要加载什么

Wi‑Fi 模组通常不是挂在“Wi‑Fi 总线”上，而是通过 SDIO、PCIe 或 USB 与 SoC 相连。`brcmfmac` 的总线层就同时支持 SDIO、USB 与 PCIe；SDIO 常见于集成度较高的嵌入式模组，PCIe 常见于需要高吞吐的模组，USB 则常见于外插网卡{{src:w6-brcm80211}}。对驱动作者来说，总线层负责把“发一个 802.11 帧”翻译成总线事务与 DMA 描述符，Wi‑Fi 协议层不应直接操作 SDIO 命令或 PCIe BAR。

**SDIO** 是 SD 总线上的 I/O 扩展。Linux 的 MMC 子系统管理 SD/SDIO 主机控制器与卡枚举，SDIO 功能驱动通过 SDIO 核心注册；Wi‑Fi 驱动通常是一个 SDIO function driver：SoC 的 SDIO 控制器提供命令/数据通道与中断，驱动把固件命令与数据包通过 SDIO 传输送进模组。模组的复位、电源使能、中断引脚等板级细节通常由设备树与 pinctrl 描述，具体属性要查该模组的 binding；主机控制器是否支持所需的总线宽度、时钟与中断模式，是 bring-up 时先要确认的约束{{src:kernel-mmc}}。

**PCIe** 路径更接近常规 PCI 设备：驱动在 `probe` 中映射 BAR、申请中断（常见 MSI-X）、分配 DMA 环，通过寄存器与描述符环与硬件交互；TX/RX 数据由硬件 DMA 直接读写内存，驱动负责描述符回收与完成处理。PCIe Wi‑Fi 的固件通常由驱动在初始化阶段下载到设备内存，数据路径上的 DMA 缓冲区要满足 `dma_alloc_coherent()`/`dma_map_single()` 等 DMA API 的要求；这也是[第 10 章 内存与 DMA](#/chapter/10-memory-dma)的 DMA 知识在 Wi‑Fi 上的直接应用{{src:kernel-dma-api}}。

**固件加载**是 Wi‑Fi bring-up 的第一道坎。内核固件框架提供 `request_firmware()`（同步，进程上下文可睡眠）与 `request_firmware_nowait()`（异步回调）；驱动拿到 `struct firmware` 后把 `data`/`size` 写入设备，最后调用 `release_firmware()`。固件文件通常放在 `/lib/firmware` 或 initramfs 中，由固件名查找；若驱动在 `probe` 里同步请求而根文件系统尚未就绪，可能出现探测失败或 deferred probe，因此不少 Wi‑Fi 驱动使用异步请求，让 `wlan0` 晚一些出现{{src:w6-firmware-request}}{{src:kernel-firmware}}。

Wi‑Fi 往往不止一个“固件文件”。以 `brcmfmac` 的 SDIO 设备为例，无线文档说明除了固件 blob，还需要与板卡匹配的 NVRAM 文本文件，放在 `/lib/firmware/brcm`，具体文件名由内核日志提示；PCIe 设备可能从固件或 EFI 取得 NVRAM。不同芯片、不同总线的文件组合不同，不能凭记忆套用某个文件名，应该以所用驱动的文档、内核日志与 `linux-firmware` 的实际内容为准{{src:w6-brcm80211}}。固件版本与驱动版本之间的耦合也很强：升级内核或驱动后，应确认固件与板级数据同步更新；固件的可再发行性与许可同样要在产品化阶段确认。

```bash title="先确认总线枚举与固件加载，再看 wpa_supplicant"
# 设备节点与驱动名随硬件而变，以下以 SDIO 与 PCIe 两种常见形态为例
ls /sys/bus/sdio/devices/
lspci -nnk | grep -i -A3 -E 'network|wireless'
lsusb
dmesg | grep -i -E 'firmware|wlan|sdio|pcie|brcmfmac|iwlwifi|ath'
ls /lib/firmware

# 只有 wiphy/接口出现后，用户态工具才有东西可操作
iw dev
ip link show
```

如果 `iw dev` 里根本没有 `wlan0`，先不要怀疑 `wpa_supplicant` 的配置：优先检查总线枚举、驱动 probe、固件与 NVRAM 是否到位。如果接口存在但显示 `wlan0` down，检查 `ip link`、rfkill 与驱动状态；只有接口存在且 up，才轮到扫描与连接。固件缺失、版本不匹配或板级 NVRAM 不对，通常会在 `dmesg` 中留下 driver/firmware 相关错误；`wpa_supplicant` 这时甚至还没有机会参与{{src:w6-firmware-request}}{{src:kernel-firmware}}。

## 监管域：信道不是想用就能用

无线电频谱受国家/地区法规约束。cfg80211 在 wiphy 的信道表上维护标志：`DISABLED` 表示不可用，`NO_IR` 表示不得主动辐射（包括发送 Probe Request 或 Beacon），`RADAR` 表示需要雷达检测/DFS 等。驱动注册信道能力，cfg80211 再根据监管域规则与信道标志决定哪些信道能扫描、能发起连接、能启动 AP{{src:kernel-regulatory}}{{src:w6-cfg80211-h}}。这就是为什么同一块模组在不同国家、不同 `iw reg get` 结果下，能看到的 5 GHz 信道可能完全不同。

监管规则数据库由 `wireless-regdb` 提供，现代内核通过固件加载接口读取 `regulatory.db`，并可按配置校验 `regulatory.db.p7s` 签名；v6.18 的 `net/wireless/reg.c` 中可以看到 `request_firmware_nowait()` 对这两个文件的请求。若数据库缺失、未设置国家码或系统不认可该国家码，设备通常处于“世界监管域”，许多 5 GHz 信道会处于禁用或仅被动状态。旧文档中的 CRDA 方案仍可能在配置中保留，但当前主流做法是随系统提供 `regulatory.db`，由内核直接加载{{src:kernel-regulatory}}{{src:w6-reg-c}}。

用户态可以用 `iw reg get` 查看当前监管域（包括 global 与各 wiphy 的状态），用 `iw reg set <alpha2>` 请求切换国家码，用 `iw list` 查看每个信道的可用性与限制。AP 模式下，`hostapd.conf` 的 `country_code` 用于声明国家码并影响 Country IE 的广播；`ieee80211d`/`ieee80211h` 等选项与 Country IE、DFS 相关，是否可用取决于驱动与监管域{{src:wireless-iw}}{{src:w6-hostapd-conf}}。如果 AP 在某个 5 GHz 信道起不来，先看 `iw reg get` 与 `iw list` 的 `(disabled)`/`(no IR)`/`(radar)` 标志，而不是直接改驱动。

:::warning[不要把监管域当成“性能开关”]
`iw reg set` 只是请求内核采用某个国家码的规则，具体规则必须来自受信的 `regulatory.db`；随意把国家码改成监管宽松的地区，或修改驱动绕过信道标志，既可能让设备在非法信道/功率上发射，也会让认证与互操作测试失去意义。hwsim 测试会绕开真实监管限制——这是模拟器的便利，不是产品合规的依据{{src:kernel-hwsim}}。
:::

## 用 mac80211_hwsim 无硬件联调

`mac80211_hwsim` 是 mac80211 的软件 802.11 射频模拟器：它模拟 `radios` 个 802.11 radio（模块参数 `radios` 的默认值是 2），从 mac80211 的角度看它就是一个硬件驱动，因此不需要修改 mac80211 就能用来测试 mac80211、cfg80211、hostapd 与 wpa_supplicant。它记录每个虚拟 radio 的当前信道，把发送的帧复制给所有处于同一信道且已启用的 radio；帧在虚拟空口上会经过 mac80211 的软件加密，所以加密路径也能被实际测试。它还会创建一个独立于 mac80211 的全局监控 netdev（`hwsim#`，通常为 `hwsim0`），用来观察所有虚拟 radio 的发送帧{{src:kernel-hwsim}}{{src:w6-hwsim-c}}。

下面按 hwsim 文档的最小示例搭一个“一个 AP + 一个 STA”的场景：`wlan0` 给 hostapd，`wlan1` 给 wpa_supplicant。接口名由系统分配，先执行 `iw dev` 确认；若系统里有 NetworkManager 等管理器，先确保它们不会同时操纵这两个接口。配置文件都是 WPA2-Personal（WPA-PSK/CCMP）的最小示例，字段含义与 `hostapd.conf` 的官方注释一致{{src:w6-hostapd-conf}}。

```ini title="hostapd.conf（hwsim 实验，WPA2-PSK 最小示例）"
interface=wlan0
driver=nl80211
ssid=hwsim-lab
hw_mode=g
channel=1

wpa=2
wpa_key_mgmt=WPA-PSK
wpa_passphrase=hwsim-lab-passphrase
rsn_pairwise=CCMP
```

```ini title="wpa_supplicant.conf（hwsim 实验，STA 侧）"
ctrl_interface=/run/wpa_supplicant

network={
	ssid="hwsim-lab"
	psk="hwsim-lab-passphrase"
	key_mgmt=WPA-PSK
}
```

这两份配置中的 `ssid`、`psk` 必须一致；`wpa=2` 选择 RSN/WPA2，`wpa_key_mgmt=WPA-PSK` 表示个人模式 PSK，`rsn_pairwise=CCMP` 指定单播加密套件。`wpa_passphrase` 的约束是 8–63 个字符；如果改成 WPA3-Personal，可参考 `hostapd.conf` 的说明使用 `wpa_key_mgmt=SAE` 与 `ieee80211w=2`，但这不是本章的最小实验范围。`wpa_supplicant.conf` 中 `key_mgmt=WPA-PSK` 与 AP 不匹配时，扫描和关联可能仍然成功，四次握手会失败——这正是上一节“认证/关联”与“密钥协商”分离的实际后果。

```bash title="hwsim 无硬件联调：加载两个虚拟 radio 并启动 AP/STA"
modprobe mac80211_hwsim radios=2
iw dev                                  # 确认 wlan0、wlan1 与 hwsim0

ip link set wlan0 up
ip link set wlan1 up

hostapd -B hostapd.conf                # 终端中可加 -dd 看 AP 侧日志
wpa_supplicant -Dnl80211 -iwlan1 -c wpa_supplicant.conf -B

# 等待几秒后再观察；以下命令按 hwsim 文档的接口命名
iw dev wlan1 link
iw dev wlan0 station dump
iw dev wlan1 station dump
```

上面的命令与 hwsim 文档保持一致：`modprobe mac80211_hwsim`、`hostapd hostapd.conf`、`wpa_supplicant -Dnl80211 -iwlan1 -c wpa_supplicant.conf` 是文档给出的最小示例；这里只是补充了显式 `radios=2`、接口 up 与后台运行参数。成功时，`iw dev wlan1 link` 会显示已连接到 `hwsim-lab` 以及频率、信号与速率；具体输出随版本与配置而变，不要把它当作固定格式来解析脚本。要观察认证/关联/去认证帧的时序，可在另一个终端执行 `iw event -f` 或 `iw event -t`；要观察虚拟空口上的所有帧，可用 `tcpdump -i hwsim0 -e -n`。`hwsim0` 是独立监控 netdev，不受单个 radio 信道限制{{src:kernel-hwsim}}{{src:wireless-iw}}。

排查 hwsim 实验本身时，常见问题有：`wlan0`/`wlan1` 名字被系统改名或已被其他工具占用；`hostapd` 因配置字段缺失没起来；`wpa_supplicant` 启动早于 AP 就绪；`ctrl_interface` 目录不存在；或者 `key_mgmt`、`ssid`、`psk` 两边不一致。由于 hwsim 不经过真实固件与监管域，如果在这个环境里都连不上，问题通常就在 mac80211/cfg80211、用户态配置或两者的交互；反过来，hwsim 里能连上，也不能证明真实模组的固件、SDIO/PCIe 时序、RF 与监管配置没有问题。

## 连接失败：按层定位，不要先改驱动

一次“连不上”可能停在任意一层。最省时间的顺序是：**有没有接口 → 能不能扫到目标 BSS → 认证/关联是否完成 → 四次握手是否完成 → 是否拿到 IP**。每一步都有不同的观测点，不要一上来就翻驱动源码或改 `wpa_supplicant` 的扫描参数。

| 层次 | 典型现象 | 关键证据 | 下一步 |
| --- | --- | --- | --- |
| 硬件 / 总线 / 驱动 | `iw dev` 没有 wlan；`lspci`/`lsusb`/`/sys/bus/sdio/devices` 无设备或 probe 报错 | `dmesg`、`lspci -nnk`、`lsusb`、`ls /sys/bus/sdio/devices` | 查供电/时钟/复位/中断引脚、总线驱动、驱动是否加载与绑定 |
| 固件 / 板级数据 | 驱动 probe 报 firmware 请求失败，或接口迟迟不出现 | `dmesg` 中 firmware 相关行、`/lib/firmware` 内容、`iw dev` | 安装匹配的 `linux-firmware` 与 NVRAM；核对驱动/固件版本；确认异步 probe 是否完成 |
| 监管域 | 目标 5 GHz 信道 disabled/no IR；`iw list` 看不到期望信道；AP 启动失败 | `iw reg get`、`iw list`、`dmesg`、`hostapd` 日志 | 配置正确国家码与 `regulatory.db`；核对 AP 的 `country_code` 与信道；不要强开禁用信道 |
| rfkill / 接口配置 | `wlan0` 处于 down；rfkill soft/hard block；`iw dev` 有接口但不可用 | `ip link`、`iw dev`、`rfkill list`、`/sys/class/rfkill` | soft block 可由软件解除；hard block 需硬件开关/固件/平台处理{{src:w6-rfkill}} |
| 扫描 / 认证 / 关联 | 扫描为空或看不到目标 SSID；`wpa_supplicant` 反复重试 auth/assoc；`iw event -f` 出现 deauth | `iw dev wlan0 scan`、`iw event -f`、`wpa_supplicant -dd`、AP 日志 | 确认 SSID/信道/频段/安全模式；查信号强度、AP 的 ACL/最大 STA 数、SAE/PSK 配置 |
| 四次握手 / 密钥 | 关联成功但 `iw dev wlan0 link` 仍显示未连接；`wpa_supplicant -dd` 反复 EAPOL-Key 超时/重传 | `wpa_supplicant -dd`、AP 侧 hostapd 日志、`iw dev wlan0 link` | 核对口令、WPA2/WPA3/PMF 设置、`key_mgmt`；混合模式与兼容性 |
| IP 层 | `iw dev wlan0 link` 显示已连接，但 `ping`/路由不通 | `ip addr`、`ip route`、DHCP 客户端日志 | 这不是 Wi‑Fi 层：查 DHCP、静态地址、网关、DNS、防火墙 |

`rfkill` 值得单独说一句：内核文档把 radio block 分为 **hard block**（只读，软件无法覆盖）与 **soft block**（可由系统软件设置）；`rfkill list` 会显示各无线设备的 hard/soft 状态，soft block 可以解除，hard block 需要处理硬件开关、固件或平台侧的阻塞原因{{src:w6-rfkill}}。如果 `iw dev` 里接口存在但扫描没结果，先确认它没有被 rfkill 阻塞、没有处于 down、也没有被其他管理器占用。

`wpa_supplicant -dd` 是最有效的“状态机录音机”：它会打印状态迁移、扫描结果选择、认证/关联尝试与 EAPOL-Key 过程；`iw event -f` 则给出内核侧看到的 auth/assoc/deauth/disassoc 事件{{src:wireless-iw}}。只看到扫描结果、没有 auth/assoc 事件，问题多在扫描结果选择或配置；看到 auth/assoc 但没有四次握手的 EAPOL 交换，问题在安全参数或用户态与内核的交互；看到四次握手反复超时，优先核对 PSK/SAE、PMF 与 AP 的安全策略。`iw dev wlan0 link` 的“已连接”只到关联/密钥层面，是否拿到 IP 要另看 DHCP 与地址配置。

## 设计取舍：可观测性与固件黑盒

Wi‑Fi 的架构取舍集中体现在“状态机放在哪”。SoftMAC 把 802.11 MLME 留在 mac80211，driver 的职责相对窄，调试时可以用内核日志、`iw`、`wpa_supplicant` 和抓包看到较完整的行为；代价是 CPU 要参与更多 802.11 处理，功能也受 mac80211 的演进节奏影响。FullMAC 把这些交给固件，驱动只做命令/事件翻译，适合 CPU 弱、功耗敏感或需要实时卸载的产品；代价是固件成为黑盒，问题可能只能靠厂商日志与固件更新解决，驱动与固件的版本组合也更加敏感{{src:kernel-mac80211}}{{src:w6-brcm80211}}。

固件与监管域是产品化阶段最容易低估的两块。固件不只是“能加载就行”：驱动与固件之间的命令/事件 ABI、板级 NVRAM、射频校准数据、许可与可再发行性、升级策略都要在 BSP 中固化。监管域也不是测试时“随便设一个国家码”就结束：不同国家允许的信道、功率、DFS 要求不同，AP 还要正确广播 Country IE。用 hwsim 做功能验证很方便，但它不加载真实固件、不模拟 RF 与监管、也不覆盖 SDIO/PCIe 时序，所以它验证的是“mac80211/cfg80211/wpa_supplicant 的逻辑”，不是整机无线性能或合规性{{src:kernel-hwsim}}{{src:kernel-regulatory}}。

:::insight[“FullMAC”不是把 wpa_supplicant 也吞掉]
很多排障误判来自把“固件实现了 802.11 状态机”理解成“固件包办一切”。实际上，WPA2/WPA3 的密钥协商通常仍由用户态 `wpa_supplicant` 与 AP 的 Authenticator 完成，只是具体密钥安装、EAPOL 帧收发或部分认证流程可能由驱动/固件代劳；而扫描与关联是否在固件内完成，也取决于 `cfg80211_ops` 的实现方式。判断问题归属时，先看 nl80211 的交互与 `wpa_supplicant` 日志，再判断是驱动还是固件，而不是简单地说“这是 FullMAC，所以全找固件”。
:::

:::takeaway[本章速记]
- BSS 是 AP 与关联 STA 的集合；SSID 是网络名，BSSID 标识具体 BSS（通常是 AP 的 MAC）；信道是频段、带宽与主信道的组合。
- 连接顺序是 scan → 802.11 authentication → association → 4-way handshake → data；WPA2-PSK 下 Open System 认证成功不代表口令正确。
- WPA2-Personal：口令经 SSID 派生 PSK/PMK，4-way 派生 PTK 并下发 GTK；WPA3-Personal 用 SAE 取代 PSK 握手，之后仍有 4-way，且 WPA3-Personal-only 常配 `ieee80211w=2`。
- cfg80211 是配置核心与 nl80211 的提供者；mac80211 是 SoftMAC 的 MLME 实现；FullMAC 驱动直接实现 `cfg80211_ops`，由固件做 MLME。
- SDIO/PCIe 是总线层；固件（以及 SDIO 场景的 NVRAM）是接口出现之前必须先解决的问题；`regulatory.db` 决定哪些信道可用。
- `mac80211_hwsim` 用软件 radio 验证 mac80211/cfg80211/wpa_supplicant 逻辑；它绕过真实固件与监管，不能替代硬件验证。排查按“接口 → 扫描 → 认证/关联 → 四次握手 → IP”逐层收集证据。

下一章 [USB 子系统](#/chapter/24-usb) 同样有主机与设备两副面孔：一边是 HCD/USB core/URB，一边是 UDC/gadget/function 与 configfs。
:::
