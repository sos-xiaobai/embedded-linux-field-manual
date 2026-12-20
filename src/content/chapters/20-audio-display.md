## 两条多组件管线，一个共同难题

把一段 PCM 数据送到扬声器，和在屏幕上显示一帧图像，表面上毫不相干；但在 Linux 里，它们共享同一种结构：**数据通路**由多个硬件组件串联，**控制通路**由设备树或板级代码描述连接与时钟，**用户态**只看到框架暴露的一个设备节点。音频要经过应用、ALSA PCM、SoC 的 I2S/SAI 与 DMA、片外 Codec、DAPM 路由，最后到功放与喇叭；显示要经过 framebuffer、plane、CRTC、encoder、bridge、panel。任何一段的格式、时钟、拓扑没对齐，整条链路就“无声”或“黑屏”。

这也是为什么这类问题很难靠改某个寄存器解决：你以为是 Codec 没出声，实际是 DAI 格式或 bitclock master 配反；你以为是 panel 不亮，实际是 connector 没探测到或 CRTC 时序不匹配。本章分别走 ASoC/ALSA 与 DRM/KMS 两条管线，重点放在组件分工、时钟与 DAI 格式、PCM 的 period/XRUN，以及 fbdev 到 DRM 的迁移取舍。设备模型与 probe 见[第 7 章](#/chapter/07-device-model)，时钟与 runtime PM 见[第 11 章](#/chapter/11-time-pm)，I2C/regmap 见[第 18 章](#/chapter/18-i2c-spi-regmap)。

| 维度 | ASoC / ALSA | DRM / KMS |
| --- | --- | --- |
| 用户态入口 | `/dev/snd/pcmC0D0p` 等，经 ALSA-lib | `/dev/dri/card0`，经 libdrm 或 compositor |
| 数据对象 | PCM 环形 buffer（period/buffer） | GEM/framebuffer、plane 状态 |
| 硬件组件 | Platform（CPU DAI + DMA）、Codec、Machine | plane、CRTC、encoder、connector、bridge、panel |
| 连接描述 | 设备树 DAI link（simple-card / audio-graph-card）或 machine 驱动 | 设备树 graph（port/endpoint）与 bridge/panel 驱动 |
| 时钟 | MCLK/BCLK/LRCK，由 DAI 与 `set_sysclk`/`set_fmt` 协商 | pixel clock、lane rate、panel 时序，由模式与 PHY/bridge 约束 |
| 典型病症 | 无声、爆音、XRUN、音调不对 | 黑屏、模式被拒、撕裂/花屏、热插拔无响应 |

## ASoC：Machine、Platform 与 Codec 各管一段

ASoC（ALSA System on Chip）把一块声卡拆成三个角色，理解这三个词比背 API 更重要：

| 角色 | 代表对象 | 负责什么 | 典型位置 |
| --- | --- | --- | --- |
| Machine | `snd_soc_card`、`snd_soc_dai_link` | 板级连接：用哪个 CPU DAI、哪个 Codec DAI、什么格式、谁做时钟 master、板级路由与 quirk | `sound/soc/generic/simple-card.c` 或板级 machine 驱动 |
| Platform | `snd_soc_component_driver` + `snd_soc_dai_driver`，以及 DMA/PCM | SoC 侧：I2S/SAI 控制器、DMA、PCM 缓冲与硬件约束 | `sound/soc/<vendor>/...`，常配合 dmaengine PCM |
| Codec | `snd_soc_component_driver` + `snd_soc_dai_driver` | 音频芯片：寄存器（常经 I2C/SPI + regmap）、DAC/ADC、mixer、DAPM、DAI | `sound/soc/codecs/...` |

Platform 与 Codec 各自通过 `snd_soc_dai_driver` 描述自己支持的采样率、格式、声道数与 DAI 操作；`snd_soc_component_driver` 则把控件、DAPM widget/route、PCM 构造等挂到组件上。Machine 驱动把两边按 `snd_soc_dai_link` 连起来：`cpus`、`codecs`、`platforms` 三个 `snd_soc_dai_link_component` 数组分别指向 CPU DAI、Codec DAI 与 DMA/PCM 平台。`dai_fmt` 决定接口格式与时钟方向，`ops` 指向 machine 的 `hw_params`/`startup` 等回调。{{src:kernel-asoc}}{{src:kernel-sound-dai}}{{src:kernel-sound-codec}}

:::diagram[ASoC 声卡的数据路径与组件分工]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>应用 / ALSA-lib</strong><span>`writei()` 写入环形 buffer；按 period 唤醒与补充数据</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>ALSA PCM</strong><span>hw_params 约束、周期中断、XRUN 状态机</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>Platform：DMA + CPU DAI</strong><span>把内存中的样本经 I2S/SAI 发出；MCLK/BCLK/LRCK</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>DAI link ↔ Codec DAI</strong><span>格式、slot、时钟方向、采样率协商</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>Codec + DAPM</strong><span>DAC/ADC、mixer、功放/耳机上下电，最终到输出</span></div>
</div>
:::

这里没有单独画出 Machine，因为它不属于数据路径；它是“接线图”和板级策略，把 Platform 与 Codec 的 DAI 连成一条 link，并决定板级控件与路由。一个 SoC 的 I2S 驱动可以在多块板子上复用，差异就落在 Machine（或 simple-card 的设备树属性）与 Codec 配置上。{{src:kernel-asoc}}

## DAI link、时钟与 DAPM：让链路真的通

DAI（Digital Audio Interface）是组件之间的数字音频接口；DAI link 则是一次配对关系及它的参数。`dai_fmt` 至少回答三件事：**接口格式**（`SND_SOC_DAIFMT_I2S`、`LEFT_J`、`RIGHT_J`、`DSP_A`/`DSP_B` 等）、**位/帧时钟极性**（如 `SND_SOC_DAIFMT_NB_NF` 表示 normal bit clock、normal frame）、**谁提供时钟**。v6.18 里时钟提供者的命名是 `SND_SOC_DAIFMT_CBP_CFP`（Codec 提供 bit/frame clock）与 `SND_SOC_DAIFMT_CBC_CFC`（Codec 消费 bit/frame clock，也就是 CPU 提供）；旧资料里的 `CBM_CFM`/`CBS_CFS` 已被新命名替代。{{src:kernel-sound-dai}}

时钟是音频链路最容易“看起来接对、实际不响”的地方。Codec 通常需要 MCLK（主时钟），I2S 还需要 BCLK（位时钟）与 LRCK/FS（帧时钟）；MCLK 往往由 SoC 的时钟树或 Codec 内部 PLL 产生，倍率由 Codec 数据手册规定。设备树里的 `mclk-fs` 表达“MCLK = 采样率 × 倍数”的关系，simple-card 会在 `hw_params` 阶段据此调用 `set_sysclk`；machine 驱动也可以在 `hw_params` 里显式调用 `snd_soc_dai_set_sysclk()`，但**倍率不能拍脑袋**，必须来自 Codec 数据手册或已有 binding。时钟没有使能、倍率不对、或 master 角色配反，常见结果分别是完全无声、音调不对、或只有噪声。{{src:kernel-clk}}{{src:kernel-sound-dai}}{{src:w5-simple-card-binding}}

simple-audio-card 是内核自带的通用 Machine 驱动：设备树用 `simple-audio-card,cpu` 与 `simple-audio-card,codec` 两个子节点指定 `sound-dai`，再给出 `format`、`bitclock-master`、`frame-master`、`mclk-fs`、`widgets`、`routing`。下面示例让 SoC 的 I2S 做 bit/frame master（master phandle 指向 CPU 子节点），对应 machine 驱动里的 `CBC_CFC`；如果硬件实际是 Codec 做 master，就要把 phandle 指向 codec 子节点并改成 `CBP_CFP`。{{src:w5-simple-card-binding}}

```dts title="板级 DTS：simple-audio-card 声卡（示例名称与路由需按实际 Codec 替换）"
sound {
	compatible = "simple-audio-card";
	simple-audio-card,name = "acme-demo-sound";
	simple-audio-card,format = "i2s";
	simple-audio-card,bitclock-master = <&cpu_master>;
	simple-audio-card,frame-master = <&cpu_master>;
	simple-audio-card,mclk-fs = <256>;	/* 倍率示例，按 Codec 手册确定 */
	simple-audio-card,widgets =
		"Headphone", "Headphone Jack",
		"Microphone", "Mic Jack";
	simple-audio-card,routing =
		"Headphone Jack", "HP_OUT",
		"MIC_IN", "Mic Jack";

	cpu_master: simple-audio-card,cpu {
		sound-dai = <&i2s0>;
	};

	simple-audio-card,codec {
		sound-dai = <&codec0>;
		clocks = <&codec_mclk>;
	};
};
```

`widgets` 与 `routing` 里的名字直接对应 Codec 驱动注册的 DAPM widget；若 Codec 的引脚叫 `HP_OUT` 而你写成了 `HPOUT`，DAPM 不会报编译错误，只会让路径无法连通。`audio-graph-card` 是另一个通用 Machine 驱动：它通过 graph 的 `port`/`endpoint` 与 `remote-endpoint` 描述 DAI 连接，把 `dai-format`、`bitclock-master`、`frame-master`、`mclk-fs` 放在 endpoint 上。相比把所有参数塞进一个 `sound` 节点，audio-graph 更适合多个组件、可复用 IP 与复杂拓扑。{{src:w5-audio-graph-binding}}{{src:w5-simple-card-binding}}

```dts title="设备树：audio-graph-card 通过 endpoint 连接 CPU DAI 与 Codec"
sound {
	compatible = "audio-graph-card";
	dais = <&cpu_port0>;
};

i2s0: i2s@0 {
	port {
		cpu_port0: endpoint {
			remote-endpoint = <&codec_port0>;
			dai-format = "i2s";
			bitclock-master;
			frame-master;
			mclk-fs = <256>;
		};
	};
};

codec0: codec@0 {
	port {
		codec_port0: endpoint {
			remote-endpoint = <&cpu_port0>;
		};
	};
};
```

如果不使用 simple-card/audio-graph-card，就需要自己写 Machine 驱动。它的骨架通常只有一块 DAI link 和一个 card，但 `dai_fmt`、DAI 组件名与 `hw_params` 的时钟设置必须与 Platform/Codec 驱动完全一致。注意 `SND_SOC_DAILINK_DEFS()` 定义了组件数组，`SND_SOC_DAILINK_REG()` 把它们填进 link；组件名是平台设备名或 Codec 设备名，随内核配置与驱动命名变化，不能照抄示例。{{src:kernel-asoc}}{{src:kernel-sound-dai}}

```c title="sound/soc/demo/demo_machine.c（Machine 驱动骨架，组件名需按实际平台替换）"
#include <sound/soc.h>
#include <sound/pcm_params.h>

SND_SOC_DAILINK_DEFS(demo,
	DAILINK_COMP_ARRAY(COMP_CPU("i2s0")),
	DAILINK_COMP_ARRAY(COMP_CODEC("demo-codec", "demo-hifi")),
	DAILINK_COMP_ARRAY(COMP_PLATFORM("i2s0")));

static int demo_hw_params(struct snd_pcm_substream *substream,
			  struct snd_pcm_hw_params *params)
{
	struct snd_soc_pcm_runtime *rtd = snd_soc_substream_to_rtd(substream);
	struct snd_soc_dai *codec_dai = snd_soc_rtd_to_codec(rtd, 0);
	unsigned int fs = params_rate(params);

	/* 示例：让 Codec 从 MCLK 输入获得 fs*256；倍率按数据手册与 mclk-fs 约定 */
	return snd_soc_dai_set_sysclk(codec_dai, 0, fs * 256, SND_SOC_CLOCK_IN);
}

static const struct snd_soc_ops demo_ops = {
	.hw_params = demo_hw_params,
};

static struct snd_soc_dai_link demo_dai_link = {
	.name		= "demo-hifi",
	.stream_name	= "Demo HIFI",
	SND_SOC_DAILINK_REG(demo),
	.dai_fmt	= SND_SOC_DAIFMT_I2S | SND_SOC_DAIFMT_NB_NF |
			  SND_SOC_DAIFMT_CBC_CFC,	/* Codec 消费时钟，CPU 提供 */
	.ops		= &demo_ops,
};

static struct snd_soc_card demo_card = {
	.name		= "acme-demo-sound",
	.owner		= THIS_MODULE,
	.dai_link	= &demo_dai_link,
	.num_links	= 1,
};

/* probe 中：return devm_snd_soc_register_card(dev, &demo_card); */
```

DAPM（Dynamic Audio Power Management）解决的是“哪些 widget 现在该上电”。Codec 与板级驱动注册一组 widget（DAC、ADC、mixer、PGA、micbias、supply、jack 等）和 route（从输出到输入的有向连接）；当某个 PCM 流打开、某个输出被使用时，DAPM 沿 route 找出所有被使用的路径，只给路径上的 widget 上电，并在流关闭后按需下电。`amixer` 里看到的控件，大多来自 Codec 的 kcontrol 与 DAPM widget；音量能调但没声音，可能只是 DAPM 路径没通，而不是 DAC 没数据。{{src:w5-asoc-dapm}}{{src:kernel-sound-codec}}

## ALSA PCM：period、buffer 与 XRUN

走到 PCM 层，音频数据放在一个环形 buffer 里。`period_size` 是一次“半途唤醒”的块大小，`periods` 是 buffer 被切成多少块，`buffer_size = period_size × periods`（单位都是帧）。硬件在每个 period 边界产生中断，驱动调用 `snd_pcm_period_elapsed()`（或带锁变体），PCM 核心更新硬件位置、唤醒等待的应用，应用再补写下一段数据；`.pointer` 回调报告当前硬件位置。周期越小，延迟越低、中断越频繁；周期越大，越不容易被调度抖动打断，但延迟增加。{{src:w5-alsa-pcm-guide}}

驱动侧用 `struct snd_pcm_hardware` 声明能力与边界：支持的格式（`formats`）、采样率（`rates`、`rate_min/max`）、声道数、`buffer_bytes_max`、`period_bytes_min/max`、`periods_min/max`。`struct snd_pcm_ops` 实现 `open/close`、`hw_params/hw_free`、`prepare`、`trigger`、`pointer` 等。DMA 缓冲通常用 `snd_pcm_set_managed_buffer()`/`snd_pcm_set_managed_buffer_all()` 在创建 PCM 时配置（ASoC platform 组件通常在 `pcm_construct` 回调里按 substream 设置），生命周期由 ALSA 核心管理，驱动不必手写 `snd_pcm_lib_malloc_pages()`。{{src:w5-alsa-pcm-guide}}{{src:kernel-asoc}}

```c title="sound/soc/demo/demo_pcm.c（PCM 能力、位置与 XRUN 通知片段）"
#include <sound/pcm.h>
#include <sound/pcm_params.h>

/* 数值均为教学示例，必须按 DMA 与控制器能力调整 */
static const struct snd_pcm_hardware demo_pcm_hw = {
	.info			= SNDRV_PCM_INFO_MMAP | SNDRV_PCM_INFO_MMAP_VALID |
				  SNDRV_PCM_INFO_INTERLEAVED |
				  SNDRV_PCM_INFO_BLOCK_TRANSFER,
	.formats		= SNDRV_PCM_FMTBIT_S16_LE |
				  SNDRV_PCM_FMTBIT_S24_LE,
	.rates			= SNDRV_PCM_RATE_44100 | SNDRV_PCM_RATE_48000,
	.rate_min		= 44100,
	.rate_max		= 48000,
	.channels_min		= 2,
	.channels_max		= 2,
	.buffer_bytes_max	= 64 * 1024,
	.period_bytes_min	= 1024,
	.period_bytes_max	= 16 * 1024,
	.periods_min		= 2,
	.periods_max		= 16,
};

static snd_pcm_uframes_t demo_pcm_pointer(struct snd_pcm_substream *substream)
{
	struct demo_pcm *pcm = snd_pcm_substream_chip(substream);

	/* 若硬件报告本次传输发生 overrun/underrun，返回 XRUN 标记 */
	if (demo_hw_overrun(pcm))
		return SNDRV_PCM_POS_XRUN;
	return demo_hw_position(pcm);	/* 当前硬件位置，单位：帧 */
}

/* period 边界中断中调用；何时加锁、在何种上下文调用见 PCM 核心文档 */
static irqreturn_t demo_pcm_irq(int irq, void *data)
{
	struct demo_pcm *pcm = data;

	snd_pcm_period_elapsed(pcm->substream);
	return IRQ_HANDLED;
}

static const struct snd_pcm_ops demo_pcm_ops = {
	.open		= demo_pcm_open,
	.close		= demo_pcm_close,
	.hw_params	= demo_pcm_hw_params,
	.hw_free	= demo_pcm_hw_free,
	.prepare	= demo_pcm_prepare,
	.trigger	= demo_pcm_trigger,
	.pointer	= demo_pcm_pointer,
};
```

XRUN（buffer underrun/overrun）是音频驱动最常见的故障：播放时应用没及时补数据，硬件把 buffer 读空叫 underrun；录音时应用没及时取走数据，buffer 被写满叫 overrun。PCM 核心一旦判定 XRUN，会把状态置为 `SNDRV_PCM_STATE_XRUN`、唤醒等待者，并向应用返回 `-EPIPE`。驱动报告 XRUN 有两条路径：`.pointer` 返回 `SNDRV_PCM_POS_XRUN`，或检测到硬件异常后调用 `snd_pcm_stop_xrun()`（按文档应在不持 PCM stream lock 的上下文调用）。{{src:w5-alsa-pcm-lib}}{{src:w5-alsa-pcm-guide}}

XRUN 的根因通常不在“音频寄存器”：应用被调度延迟、系统长时间关中断、buffer/period 太小、采样率与时钟不匹配导致 FIFO 漂移、suspend/resume 时 DAPM 或时钟没恢复，都可能触发。排查时先在用户态确认硬件参数与实际运行状态，再用 `aplay` 的恢复行为区分“偶发调度抖动”和“配置错误”：aplay 默认会尝试从 XRUN 恢复（`--fatal-errors` 才会立即退出）。{{src:w5-aplay}}

```bash title="用 aplay 与 procfs 观测 PCM（设备号按实际替换）"
# 列出声卡与 PCM；确认 card/device 编号与方向（p 播放 / c 采集）
aplay -l

# 在播放任意合法 WAV 前打印设备支持的格式、速率、period/buffer 能力
aplay -D hw:0,0 --dump-hw-params /tmp/test.wav

# 播放并显示 PCM 设置、周期/缓冲和 xrun 相关状态
aplay -D hw:0,0 -v /tmp/test.wav

# 若系统提供 ALSA proc 接口，可运行时查看协商后的 hw_params 与状态
cat /proc/asound/card0/pcm0p/sub0/hw_params
cat /proc/asound/card0/pcm0p/sub0/status
```

:::warning[把 period 调得越小并不“更实时”]
更小的 period 确实降低单次缓冲延迟，但会让中断更密、应用被唤醒更频繁；在 CPU 负载高、关中断时间长或调度延迟大的系统上，反而更容易 XRUN。嵌入式产品通常先用 `--dump-hw-params` 确认真实硬件能力，再在延迟、抖动与 CPU 占用之间选 period；`mclk-fs`、采样率与 DAI 格式不匹配时，先修时钟与格式，而不是靠调大 buffer 掩盖。
:::

## DRM/KMS：plane、CRTC、encoder、connector

DRM/KMS 把显示输出拆成一串对象，每个对象有自己的状态与属性，这种建模是理解 modeset 与 atomic 提交的基础：

| 对象 | 回答的问题 | 关键点 |
| --- | --- | --- |
| Framebuffer / GEM | 像素数据在哪、格式与尺寸是什么 | GEM 管理显存/系统内存对象；framebuffer 引用它并描述格式、pitch、modifier |
| Plane | 从哪个 framebuffer 取哪一块、放到 CRTC 的哪个位置 | primary/cursor/overlay；支持缩放、裁剪、zpos、alpha 等属性 |
| CRTC | 以什么模式与时序扫描输出 | 模式、像素时钟、vblank、gamma；把若干 plane 合成后送往 encoder |
| Encoder | 把像素流转成哪种接口信号 | MIPI DSI、HDMI、DPI 等；常连接 bridge |
| Connector | 物理输出口是谁，支持什么模式 | EDID、热插拔检测、DPMS、连接状态；通过 encoder 连到 CRTC |
| Bridge / Panel | 接口转换或面板本身 | bridge 串在 encoder 与 connector/panel 之间；panel 提供上下电、背光、时序 |

:::diagram[DRM/KMS 对象管线与 atomic 状态]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>Framebuffer / GEM</strong><span>像素数据与格式、pitch；plane 引用它</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>Plane</strong><span>取哪块 FB、缩放/裁剪、zpos；primary / cursor / overlay</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>CRTC</strong><span>模式/时序、扫描输出、vblank，把多个 plane 合成</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>Encoder + Bridge</strong><span>把像素流转成 DSI/HDMI/DPI 信号，串接桥接芯片</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>Connector / Panel</strong><span>物理输出口、EDID/热插拔、面板时序与背光</span></div>
</div>
:::

DRM 驱动在 probe 中分配 `struct drm_device`、初始化 mode config，然后创建并连接 plane、CRTC、encoder、connector（以及 bridge/panel）。v6.18 中推荐用 `devm_drm_dev_alloc()` 分配设备，配合 `drmm_mode_config_init()` 与 `drmm_crtc_init_with_planes()`、`drmm_encoder_init()`、`drmm_connector_init()` 等受管 helper，让对象的清理走 `drmm_*` 资源；初始化完成后调用 `drm_mode_config_reset()` 与 `drm_dev_register()`，remove 时 `drm_dev_unregister()`。对象创建顺序、`possible_crtcs` 位图、connector 类型与 encoder 类型由硬件管线决定。{{src:kernel-drm-internals}}{{src:w5-drm-kms-helpers}}

Atomic 提交把“改一个属性”变成“提交一组对象的状态”。用户态通过 atomic ioctl 提交一个包含 plane/CRTC/connector 属性变化的请求；内核构建 `struct drm_atomic_state`，先调用 `atomic_check()` 检查模式、带宽、格式、缩放与对象依赖，再调用 `atomic_commit()` 应用。`drm_mode_config_funcs` 的 `atomic_check`/`atomic_commit` 通常直接指向 `drm_atomic_helper_check()` 与 `drm_atomic_helper_commit()`；helper 把提交拆成 modeset disable/enable、plane 更新、vblank 等待等步骤，驱动只需实现对象回调（如 plane 的 `atomic_check`/`atomic_update`、CRTC 的 `atomic_enable`/`atomic_disable`）。`drm_atomic_helper_check_plane_state()` 等 helper 还能帮驱动检查缩放与格式约束。{{src:kernel-drm-kms}}{{src:w5-drm-kms-helpers}}

```c title="drivers/gpu/drm/demo/demo_drm.c（KMS 初始化与 atomic 接线示意，硬件实现省略）"
#include <drm/drm_atomic_helper.h>
#include <drm/drm_drv.h>
#include <drm/drm_mode_config.h>

/* 驱动实现 fb_create；至少还需要 plane/crtc/connector 的具体 funcs */
static const struct drm_mode_config_funcs demo_mode_config_funcs = {
	.fb_create	= demo_fb_create,
	.atomic_check	= drm_atomic_helper_check,
	.atomic_commit	= drm_atomic_helper_commit,
};

static int demo_drm_probe(struct platform_device *pdev)
{
	struct device *dev = &pdev->dev;
	struct demo_drm *priv;
	int ret;

	priv = devm_drm_dev_alloc(dev, &demo_drm_driver, struct demo_drm, drm);
	if (IS_ERR(priv))
		return PTR_ERR(priv);

	ret = drmm_mode_config_init(&priv->drm);
	if (ret)
		return ret;
	priv->drm.mode_config.funcs = &demo_mode_config_funcs;

	/*
	 * 依次创建并连接 KMS 对象（具体类型/回调按硬件）：
	 * 1) plane: drm_universal_plane_init() 或 drmm_* 分配
	 * 2) crtc:  drmm_crtc_init_with_planes(&priv->drm, &priv->crtc, primary, ...)
	 * 3) encoder: drmm_encoder_init(&priv->drm, &priv->encoder, ...)
	 * 4) connector: drmm_connector_init(&priv->drm, &priv->connector, ...,
	 *                                    DRM_MODE_CONNECTOR_DSI, NULL)
	 * 5) drm_connector_attach_encoder(&priv->connector, &priv->encoder)
	 * 6) bridge/panel: drm_bridge_attach() / drm_panel_attach 按实际管线
	 */
	drm_mode_config_reset(&priv->drm);
	ret = drm_dev_register(&priv->drm, 0);
	if (ret)
		return ret;
	return 0;
}
```

这段代码只示意“对象 + atomic 接线”的形状，`demo_fb_create`、plane/CRTC/connector 的 `funcs` 与硬件寄存器实现都被省略；真实驱动还要处理 `DRM_IOCTL_MODE_*` 的权限、热插拔、DPMS、runtime PM 与 remove 顺序。设备树里的显示链通常用 graph 的 `port`/`endpoint`/`remote-endpoint` 描述 SoC 显示控制器、bridge 与 panel 的连接，具体 endpoint 属性（如 data-lanes）由对应 binding 决定；读写 graph 的 helper 与 bridge/panel 框架配合，可以把板级差异留在设备树和 bridge 驱动里。{{src:kernel-drm-kms}}{{src:w5-video-interfaces}}{{src:kernel-dt-bindings}}

## fbdev 与迁移取舍

fbdev 是更早的 framebuffer 接口：`/dev/fb0` 加上 `fb_info`/`fb_ops`，用户态通过 `FBIOGET_VSCREENINFO`、`FBIOPAN_DISPLAY` 与 `mmap` 操作一个 framebuffer。它简单直接，适合“一块固定分辨率的屏、只画一帧、没有多平面与热插拔”的场景；但它模型里基本只有“一个 framebuffer + 一个固定模式”，难以表达 plane/overlay、原子提交、多显示、EDID 与复杂电源管理。{{src:kernel-fb}}

| 维度 | fbdev | DRM/KMS |
| --- | --- | --- |
| 模型 | framebuffer + 固定模式 | 对象图：plane/CRTC/encoder/connector + 属性/状态 |
| 多平面/叠加 | 基本不支持（或依赖私有扩展） | primary/cursor/overlay，可原子提交 |
| 热插拔/EDID/多显示 | 能力弱 | connector 检测、EDID、多 CRTC |
| 用户态生态 | 老应用、简单控制台、早期启动画面 | compositor、GPU、KMS 工具、现代图形栈 |
| 新驱动方向 | 维护模式，不再作为新 SoC 显示驱动首选 | 主流显示框架 |

现实产品里 fbdev 并未立刻消失：很多启动画面、老 Qt/控制台程序仍然打开 `/dev/fb0`。DRM 提供 fbdev 仿真（`CONFIG_DRM_FBDEV_EMULATION`），在 DRM/KMS 之上模拟一个 `/dev/fb0`，让这些程序可用；它只是兼容层，不应被当作“用 DRM 实现 fbdev 驱动”的理由。迁移的取舍是：如果产品只需要简单单屏显示，保留 fbdev 仿真并让主驱动走 DRM/KMS；如果要做多平面、热插拔、原子提交、GPU 合成或复杂显示链，就应直接使用 DRM/KMS 与 libdrm，而不是在 fbdev 上叠私有 ioctl。{{src:kernel-fb}}{{src:kernel-drm-internals}}

:::bridge[从裸机 LCD 初始化到 DRM/KMS]
裸机点屏通常是“按手册写一排 panel 初始化命令、配置 timing、开背光、往显存写像素”；这些步骤在 Linux 里被拆成 panel/bridge 驱动（初始化、时序、背光）、CRTC（时序与扫描）、plane（像素格式与位置）、connector（连接状态与模式）与 atomic 状态机。你仍然要读数据手册，但不再自己计算“什么时候把哪一位写进哪个寄存器”：你描述对象与约束，框架负责在正确的提交阶段调用正确的回调。
:::

## 排障视角：无声、爆音、黑屏与模式被拒

| 现象 | 优先怀疑 | 观测点与判据 |
| --- | --- | --- |
| 声卡已注册但完全无声 | DAPM 路径未通、DAI 格式/时钟 master 不匹配、MCLK 未使能 | `aplay -l`、`amixer` 控件与 DAPM 状态、`/proc/asound/cardX/pcmYp/subZ/hw_params`；对照 DAI 的 `dai_fmt` 与设备树 `format`/`bitclock-master` |
| 有声音但音调不对 | MCLK 倍率、采样率或 BCLK 比例错 | 用信号发生器/逻辑分析仪看 BCLK/LRCK；对照 `mclk-fs` 与 Codec 手册；用 `aplay -D hw:... --dump-hw-params` 核对支持速率 |
| 偶发爆音或播放中断 | XRUN：period 太小、调度延迟、buffer 不足 | `aplay -v` 与源码中 `-EPIPE` 恢复日志；检查 `period_size/buffer_size`、系统负载与中断延迟 |
| 无 `/dev/fb0` 但 DRM 已工作 | fbdev 仿真未开启或驱动未调用 fbdev 初始化 | 内核配置 `CONFIG_DRM_FBDEV_EMULATION`；`/dev/dri/card0` 与 `drm_info`/`modetest`；再查 `/dev/fb0` |
| connector 已存在但无图 | CRTC 未绑定、plane 未提交或时序不被接受 | `modetest` 查 connector/CRTC/plane 拓扑与模式；`dmesg` 中的 atomic check 失败原因 |
| 显示链 probe 失败或 hotplug 无响应 | bridge/panel 驱动缺、graph endpoint 未连、供电/复位 GPIO 未就绪 | `dmesg`、`/sys/kernel/debug/dri/`、设备树 `port/endpoint/remote-endpoint`；确认 bridge/panel 驱动已加载 |

音频与显示的共同点是：**先看拓扑与约束，再看数据**。音频先确认 DAI link、格式、时钟与 DAPM 路径，显示先确认 connector/CRTC/plane 与模式是否被接受；跳过这些直接怀疑 DMA 或寄存器，往往会把时间花在错误的方向上。

## 设计取舍：把“连接”交给框架，把“差异”留在板级

ASoC 的三层划分与 DRM 的对象模型，都是在把“可复用的通用逻辑”和“板级差异”分开：I2S 控制器、Codec 寄存器序列、DMA 引擎、显示扫描与 PHY 逻辑属于平台/芯片驱动；DAI link、时钟倍率、DAPM 路由、显示链 bridge/panel 组合属于板级描述。simple-card/audio-graph-card 与 device tree graph 的价值，正是让同一套 Platform/Codec 或 CRTC/encoder 驱动服务多块板卡。{{src:kernel-asoc}}{{src:kernel-drm-kms}}

代价是“链路长、对象多”：音频问题要同时看 ALSA PCM、ASoC DAI/DAPM 与时钟树；显示问题要同时看 plane/CRTC/encoder/connector 与 bridge/panel。这要求驱动作者按角色放代码：不要把所有逻辑塞进一个“大 machine 驱动”，不要把 panel 初始化写进 CRTC 驱动，也不要在 Codec 驱动里硬编码板级时钟。每多一层抽象，就多一个观测点，但也多一份可复用性与可测试性。{{src:kernel-drm-internals}}{{src:kernel-sound-codec}}

:::insight[音频与显示都是“声明式连接 + 分阶段提交”]
ASoC 用 DAI link 声明连接，DRM 用对象图与 atomic state 声明连接；二者都把“板级事实”与“硬件操作”分开，把“何时上电/切换”交给框架的阶段回调。理解这一点后，API 的名字就不再需要死记：读 DAI link 就知道谁和谁相连、用什么格式与时钟；读 mode config 与 atomic 提交路径就知道一帧何时真正上屏、谁在什么时候被 enable/disable。
:::

:::takeaway[本章速记]
- ASoC 分 Machine/Platform/Codec：Machine 管 DAI link 与板级路由，Platform 管 CPU DAI + DMA，Codec 管芯片寄存器、DAPM 与 DAIs；simple-card/audio-graph-card 是通用 Machine。
- DAI link 要同时对齐 `format`、bit/frame 时钟方向（`CBP_CFP` vs `CBC_CFC`）、MCLK/BCLK/LRCK 与采样率；DAPM 只给被使用的 route 上电，widget/route 名字必须与 Codec 一致。
- ALSA PCM 用 period 中断推进，`buffer_size = period_size × periods`；`.pointer` 返回 `SNDRV_PCM_POS_XRUN` 或 `snd_pcm_stop_xrun()` 会进入 XRUN 并向用户返回 `-EPIPE`；用 `aplay --dump-hw-params`、`aplay -v` 与 procfs 观测。
- DRM/KMS 的管线是 FB → plane → CRTC → encoder → bridge/panel → connector；atomic 提交经 `atomic_check`/`atomic_commit`（常用 `drm_atomic_helper_check/commit`），对象由 `drmm_*` 受管 helper 管理。
- fbdev 只适合简单兼容场景，新驱动应走 DRM/KMS；需要 `/dev/fb0` 时优先使用 DRM 的 fbdev 仿真，而不是把新硬件写成 fbdev 驱动。

下一章把“多组件管线”推进到摄像头：Sensor、CSI、ISP、video node 之间不仅有时钟与格式，还有 media entity/pad/link 的图拓扑、async probe 顺序与 VB2/DMA-BUF 的缓冲所有权。
:::
