`open("/etc/init.d/rcS")` 在应用看来只是一行 C 代码；在内核里，它先要在 dcache 里找到路径的每一段，跨过挂载点，再让具体文件系统按需从磁盘读入 inode，最后把一个 `struct file` 交给进程。ext4、squashfs、overlayfs、UBIFS、FUSE 都可以出现在同一条路径上，对 `read()` 的调用者来说它们没有区别，但它们的介质前提、一致性保证与失效模式完全不同。

“一切皆文件”统一的是**接口**，不是实现。这一章先看 VFS 用哪几个对象把“文件”抽象出来，再沿 `open()` 与 `read()`/`write()` 看 VFS 与具体文件系统的分工；随后比较 ext4、只读 squashfs、overlayfs、UBIFS/JFFS2 与 FUSE 的适用边界，最后把 `fsync` 与掉电一致性从应用到存储介质连成一条链。

## 五个对象：superblock、inode、dentry、file 与 mount

VFS（Virtual File System）是内核里的一层“文件系统抽象”：它定义对象和操作接口，具体文件系统实现这些接口。把这一层想成 C++ 的抽象基类——`read()` 调的是 `file->f_op->read_iter`，至于它最终读的是 eMMC 上的 ext4、NAND 上的 UBIFS，还是用户态 FUSE 守护进程返回的数据，由 `f_op` 指向谁决定{{src:kernel-vfs}}。

| 对象 | 是什么 | 关键字段 / 操作 | 生命周期与要点 |
| --- | --- | --- | --- |
| `super_block` | 一个已挂载文件系统实例的全局信息 | `s_type`、`s_op`（`super_operations`）、`s_root`、块大小、`s_fs_info` | 由具体文件系统 `fill_super` 建立；一个 FS 可被多次挂载，但共享同一个 superblock |
| `inode` | 一个文件对象在内存中的表示（元数据 + 指向数据的映射） | `i_ino`、`i_mode`、`i_size`、`i_op`（`inode_operations`）、`i_fop`、`i_mapping`、`i_sb` | 代表磁盘上的文件/目录/符号链接等；可被缓存，`iput()` 释放；硬链接共享同一 inode |
| `dentry` | 一个目录项：名字到 inode 的绑定，构成路径树 | `d_name`、`d_parent`、`d_inode`、`d_op`（`dentry_operations`） | 纯内存缓存，不在磁盘上；有正/负 dentry；可被回收；`d_revalidate()` 让网络/FUSE 等校验缓存{src:w4-fs-dcache-src} |
| `file` | 一次 `open()` 产生的“打开文件描述” | `f_path`（mount+dentry）、`f_inode`、`f_op`、`f_mode`、`f_flags`、`f_pos`、`f_mapping`、`private_data` | 每次 `open()` 新建；`dup()`/`fork` 共享同一 `file`（共享文件偏移）；同一 inode 可有多个 `file`{src:w4-fs-h} |
| mount / `vfsmount` | 把某个 superblock 的根挂到父路径的挂载点 | `mnt_root`、`mnt_sb`、挂载标志；`struct mount` 记录父挂载点与命名空间 | `path = {mnt, dentry}`；`/proc/self/mountinfo` 是观测入口；同一 superblock 可出现在多个挂载点 |

几个容易混淆的点：**inode 不等于文件路径**。硬链接让多个 dentry 指向同一 inode，`ls -li` 看到相同 inode 号；`rename()` 改的是 dentry 的名字/位置，不改变 inode 内容。**dentry 不等于目录项在磁盘上的存在**：它只是“名字→inode”的缓存，文件被删除后 dentry 仍可能以负缓存存在；内存紧张时 dentry/inode 缓存会被回收。**`struct file` 不等于 inode**：同一文件被 `open()` 两次会有两个 `file`、两个独立偏移；`dup()` 或 `fork()` 继承的 fd 共享同一个 `file` 与偏移。理解了这三组区别，`/proc/<pid>/fd`、`lsof`、`stat` 的输出就都能解释。

:::bridge[从裸机 FATFS 到 VFS]
裸机上用 FATFS 时，`f_open()`/`f_read()` 直接操作一个全局文件系统对象和扇区缓冲；换一种存储介质或文件系统，往往要换一套库。Linux 把“名字查找、inode、页缓存、挂载”抽成公共层，具体文件系统只填操作表，所以 ext4 与 UBIFS 对应用呈现同一套 `open/read/write`。代价是每一层都有自己的缓存与生命周期：路径在 dentry 缓存里，数据在 page cache 里，inode 在内存里——排障时必须先问“你看的是哪一层的状态”。
:::

`file_system_type` 把“文件系统类型”与挂载操作连起来（`mount`/`init_fs_context`/`kill_sb` 等）；挂载时内核创建或复用一个 `super_block`，再通过 `s_root` 得到根 dentry。v6.18 里既能用传统 `mount(2)`，也能用 `fsopen()`/`fsconfig()`/`fsmount()`/`move_mount()` 的新挂载 API；本文的命令以 `mount(8)` 为主，原理相同{{src:kernel-vfs}}。

## 一次 open 的路径解析：从 dentry 缓存到具体文件系统

`openat(AT_FDCWD, "/etc/init.d/rcS", O_RDONLY)` 的路径解析大致如下{{src:w4-fs-namei-src}}：

1. `do_sys_openat2()` → `do_filp_open()` → `path_openat()`；`path_init()` 以当前工作目录或根目录、或 `dirfd` 为起点。
2. `link_path_walk()` 逐个分量地解析路径，每个分量经 `walk_component()` 处理：先试 `lookup_fast()`（在 dcache 中查，可能走 RCU-walk），命中且无需重验证就直接拿到 dentry；否则 `lookup_slow()` 进入具体文件系统的 `i_op->lookup`，从磁盘（或网络/FUSE 守护进程）取回 inode，创建/填充 dentry。
3. 处理 `.`、`..`、挂载点跨越与符号链接（`step_into()`/`pick_link()`）；只有最后一个分量后，`open_last_lookups()` 与 `do_open()` 才决定是否创建（`O_CREAT`）、截断（`O_TRUNC`）或只打开已有对象。
4. `vfs_open()` → `do_dentry_open()`：分配/初始化 `struct file`（`f_path`、`f_op = inode->i_fop`、`f_mode` 等），调用 `f_op->open()`；若为 `O_CREAT`，则通过 `inode_operations->create()` 在父目录里新建 inode{{src:w4-fs-open-src}}{{src:kernel-vfs}}。

:::diagram[open() 的路径：从用户态路径字符串到一个 struct file]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>openat()</strong><span>do_sys_openat2 → do_filp_open → path_openat</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>路径遍历</strong><span>link_path_walk → walk_component；逐分量解析</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>dentry 查找</strong><span>lookup_fast（RCU-walk）→ lookup_slow → i_op->lookup</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>打开文件</strong><span>do_open → vfs_open → do_dentry_open</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>具体文件系统</strong><span>i_op->create / f_op->open；返回 struct file</span></div>
</div>
:::

dentry 缓存让绝大多数路径解析不必访问磁盘：一次 `stat`、一次 `open` 的父目录，通常都能在 dcache 中命中。路径解析先尝试 **RCU-walk**（不加引用计数、不拿锁，用序列号在事后验证一致性），遇到需要睡眠或验证的情况就退回 **REF-walk**（增加引用、按需加锁）{{src:w4-path-lookup-doc}}。网络文件系统、FUSE 等需要调用 `d_revalidate()` 来确认缓存仍然有效；若返回失效，就重新 `lookup`。dentry 的数量与回收情况可以在 `/proc/sys/fs/dentry-state` 看到（`nr_dentry`、`nr_unused`、`age_limit`、`want_pages`、`nr_negative` 等字段），更细的 slab 信息在 `/proc/slabinfo`{{src:w4-fs-dcache-src}}。

路径解析还有几个安全相关的约束：每个分量都要经过权限检查（`inode_permission` 与 LSM 钩子）；符号链接有嵌套上限（`MAXSYMLINKS` 为 40，避免自引用循环），路径总长也受 `PATH_MAX` 限制{{src:w4-path-lookup-doc}}；`..` 与挂载点的组合、`/proc/$PID/fd/N` 这类“魔法链接”都有专门处理。对需要把进程限制在某个目录内的场景（容器、沙箱、服务），`openat2()` 提供了 `RESOLVE_BENEATH`、`RESOLVE_IN_ROOT`、`RESOLVE_NO_SYMLINKS`、`RESOLVE_NO_XDEV` 等解析限制，把“路径不能逃出根目录”检查放在解析期间完成，避免用户态先 `realpath()` 再 `open()` 的 TOCTOU 窗口{{src:w4-path-lookup-doc}}：

```c title="用 openat2 的解析限制把路径锁在目录内（示意）"
#define _GNU_SOURCE
#include <linux/openat2.h>
#include <sys/syscall.h>
#include <fcntl.h>
#include <unistd.h>

int open_beneath(int dirfd, const char *path, int flags)
{
	struct open_how how = {
		.flags = flags,
		.resolve = RESOLVE_BENEATH,	/* 禁止通过 .. 或绝对符号链接逃出 dirfd */
	};
	return syscall(SYS_openat2, dirfd, path, &how, sizeof(how));
}
```

## 读写的分工：file_operations、address_space_operations 与具体文件系统

VFS 把“文件操作”和“页缓存操作”拆成了不同的操作表，这是阅读文件系统代码时最有用的一张地图：

| 操作表 | 在哪个对象上 | 负责什么 | 典型回调 |
| --- | --- | --- | --- |
| `file_operations` | `file->f_op` | 打开文件描述上的操作：读、写、`mmap`、`poll`、`ioctl`、`fsync`、`release` | `read_iter`、`write_iter`、`mmap`、`fsync`、`open` |
| `inode_operations` | `inode->i_op` | 命名空间与元数据：`lookup`、`create`、`mkdir`、`unlink`、`rename`、`getattr`、`setattr`、`permission` | `lookup`、`create`、`rename`、`getattr` |
| `address_space_operations` | `inode->i_mapping->a_ops` | page cache 页的读写与回写：从存储读页、把脏页写回、为写预留块 | `read_folio`、`writepages`、`write_begin`、`write_end`、`dirty_folio` |
| `super_operations` | `super_block->s_op` | 文件系统级操作：`alloc_inode`、`destroy_inode`、`write_inode`、`sync_fs`、`statfs`、`show_options` | `sync_fs`、`statfs`、`evict_inode` |

以 ext4 为例：`ext4_file_read_iter()` 在非 DAX/非 `O_DIRECT` 时调用 `generic_file_read_iter()`，进入 `filemap_read()`；缺页回读走 `ext4_aops.read_folio = ext4_read_folio()`；缓冲写走 `generic_perform_write()`，再调用 `ext4_da_aops.write_begin = ext4_da_write_begin()` 与 `write_end = ext4_da_write_end()`；回写由 `ext4_writepages()` 完成{{src:w4-fs-ext4-file}}{{src:w4-fs-ext4-inode}}。VFS 与通用 helper 承担了大部分“通用文件系统”的逻辑，ext4 主要负责把文件页映射到块、管理分配与日志。

这也解释了为什么“换一个文件系统”通常不需要改应用：`read()`/`write()` 的语义由 VFS 与通用页缓存路径统一；差异藏在 `inode_operations`、`address_space_operations` 与 `super_operations` 的具体实现里，以及它们对介质与一致性的假设里。

## ext4：日志、延迟分配与掉电一致性

ext4 是面向**块设备**（eMMC、SD、NVMe、loop 设备等）的日志文件系统。它的磁盘布局包括超级块、块组描述符、块位图、inode 位图、inode 表与数据块；文件数据通过 extent 树映射，目录项也存放在数据块中；日志（jbd2）通常是一个隐藏的 inode（常为 inode 8）{{src:kernel-ext4}}。

ext4 的默认模式是**元数据日志 + 数据有序**：`data=ordered` 会把数据块先写到最终位置，再提交引用这些数据的元数据事务；崩溃后挂载时重放已提交的日志事务，从而保证文件系统结构不处于“改了一半”的状态{{src:w4-ext4-journal}}。三种数据模式的安全边界不同：

| 挂载选项 | 数据是否进日志 | 崩溃后的保证 | 代价 |
| --- | --- | --- | --- |
| `data=ordered`（默认） | 否；数据先于元数据提交写出 | 元数据一致；已提交事务对应的数据通常已写；但未 `fsync` 的最近数据仍可能丢 | 默认平衡 |
| `data=journal` | 是（数据 + 元数据都进日志） | 最强的一致性；崩溃后数据也可恢复 | 更慢，且会禁用延迟分配与 `O_DIRECT` |
| `data=writeback` | 否；数据顺序不保证 | 元数据一致，但文件可能读到旧数据/垃圾 | 快，但风险更高 |

上面这张表的依据来自 ext4 内核文档：`data=ordered` 是默认值，`data=journal` 更安全但更慢并禁用延迟分配与 `O_DIRECT`，`data=writeback` 不保证数据顺序{{src:w4-ext4-admin}}{{src:w4-ext4-journal}}。另外两个默认参数必须知道：`commit=5` 表示运行中事务最长 5 秒提交一次（`commit=0` 等同于默认值）；`barrier=1` 默认开启，用写屏障保证日志提交顺序，若设备/IO 栈不支持则可能被禁用并告警{{src:w4-ext4-admin}}。

`fsync()` 在 ext4 上是 `ext4_sync_file()`：它把文件数据回写并等待完成，确保相关日志事务提交（`jbd2_complete_transaction()` 一类路径），必要时再对块设备发起 cache flush{{src:w4-fs-ext4-fsync}}。这也说明：`write()` 成功、甚至 `commit=5` 的正常提交，都不等于你写入的某一条数据已经安全——**需要持久化的点必须显式 `fsync()`**。反过来说，`fsync()` 也不是“免费”的：它可能触发回写、日志提交与设备 flush，对小块频繁写入逐个 `fsync` 会把吞吐拖垮；常见做法是批量写、合并事务，或者在应用层用 WAL 把随机小写变成顺序写。

要在目标板上检查 ext4 的状态与参数（需要 e2fsprogs，且尽量在未挂载或只读情况下运行 `e2fsck`）：

```bash title="检查 ext4 的挂载参数、特性与文件布局"
# 当前挂载来自哪里、用了哪些选项（只读挂载检查用 findmnt -T /path）
findmnt -T /data -o TARGET,SOURCE,FSTYPE,OPTIONS
dumpe2fs -h /dev/mmcblk0p2 2>/dev/null | grep -E 'Filesystem features|Default mount options|Journal|Block size|Inode count|Block count'
tune2fs -l /dev/mmcblk0p2 2>/dev/null | grep -E 'Filesystem state|Errors behavior|Mount count|Reserved block count'
e2fsck -fn /dev/mmcblk0p2 2>/dev/null | head -n 30   # 只读检查，勿在读写挂载时运行
debugfs -R 'stat /etc/fstab' /dev/mmcblk0p2 2>/dev/null
```

设备路径、`/data` 挂载点只是示例，请替换为目标板；`dumpe2fs`/`debugfs` 在部分精简 rootfs 中不存在，需要带 e2fsprogs 的调试镜像或主机侧对镜像执行。ext4 的 `errors=remount-ro` 等选项、`tune2fs` 设置的默认挂载选项都会影响掉电后的行为；出现 `EXT4-fs error` 时应先保住日志与现场，再在离线/只读条件下检查{{src:w4-ext4-admin}}。

## 只读 squashfs、overlayfs 与 A/B rootfs

**squashfs** 是压缩的只读文件系统：支持 zlib、lz4、lzo、xz、zstd 等压缩算法，块大小从 4 KiB 到 1 MiB（默认 128 KiB），对只读的根文件系统、固件与数据镜像非常合适{{src:kernel-squashfs}}。它没有写路径、没有日志，也不存在“运行中损坏”的问题；更新只能重新生成镜像并整体替换。`mksquashfs` 生成镜像，`unsquashfs` 解包查看，挂载示例：`mount -t squashfs -o loop,ro rootfs.squashfs /mnt/lower`。在 raw NAND 上还可以通过 UBI 的只读块设备（`ubiblock`）承载 squashfs，细节见下一节与第 16 章。

**overlayfs** 把只读的 lower 层与可写的 upper 层合成一个“合并视图”{{src:kernel-overlayfs}}：`lowerdir` 可以是只读的（例如 squashfs，甚至多层）；`upperdir` 必须可写，通常放在 ext4 或 UBIFS 分区上；`workdir` 必须是**与 upperdir 同一文件系统上的空目录**。写一个位于 lower 的文件时，overlayfs 先把它复制到 upper（copy-up，连同 metadata 与 xattrs），之后的操作直接落在 upper；删除 lower 中的文件会在 upper 写入 whiteout（字符设备 0/0 或带 `trusted.overlay.whiteout` xattr 的零长文件），删除目录则用 opaque 目录标记。文档还列出一串使用约束：upper 文件系统要支持 `trusted.*`/`user.*` xattr 与 readdir 的 `d_type`，否则某些特性不可用；挂载期间不能修改下层，离线修改 lower 也有条件；`redirect_dir`、`metacopy`、`nfs_export` 等特性各有兼容性限制{{src:kernel-overlayfs}}。

把这两者组合起来，就是嵌入式常见的 **只读 rootfs + 可写 overlay** 布局：A/B 两个槽各放一个 squashfs 根镜像，启动时由 bootloader 或启动脚本选择活动槽；一个独立的数据分区（ext4 或 UBIFS）提供 upper 与 work；overlay 合并后的根挂到 `/`。写入 `/etc` 等路径会触发 copy-up，改动只落在数据分区；**恢复出厂设置只需要清空 upper**；系统升级只需把新镜像写入非活动槽并切换启动选择，失败时切回旧槽。示意如下：

:::diagram[只读 A/B 槽 + overlay 可写层的最小布局]
<div class="flow">
  <div class="flow-node"><span class="flow-step">01</span><strong>启动选择</strong><span>bootloader / 启动脚本选中 slot A 或 B</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">02</span><strong>只读 lower</strong><span>活动槽 squashfs（ro）挂到 /mnt/lower</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">03</span><strong>overlay 合并</strong><span>lowerdir + upperdir + workdir → 合并后的 /</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">04</span><strong>可写 upper</strong><span>数据分区 /mnt/data/{upper,work}；写入触发 copy-up</span></div>
  <div class="flow-arrow" aria-hidden="true">→</div>
  <div class="flow-node"><span class="flow-step">05</span><strong>升级 / 复位</strong><span>写非活动槽后切 slot；清空 upper = 恢复出厂</span></div>
</div>
:::

```bash title="只读 squashfs + overlay 的挂载示意（initramfs/启动脚本中）"
mount -t squashfs -o ro /dev/mmcblk0p2 /mnt/lower
mount -t ext4 -o rw,noatime /dev/mmcblk0p4 /mnt/data
mkdir -p /mnt/data/upper /mnt/data/work
mount -t overlay overlay \
  -o lowerdir=/mnt/lower,upperdir=/mnt/data/upper,workdir=/mnt/data/work \
  /mnt/merged
# 真实系统还需要把 /proc、/sys、/dev、/tmp 等单独挂好，再 pivot_root/switch_root 到 /mnt/merged
```

这套方案省空间、升级可控，但有几条工程边界需要提前接受：

- **copy-up 是整文件复制**：修改一个 100 MB 的 lower 文件会先在 upper 里复制 100 MB；日志类应用应把数据目录直接放到独立可写分区，而不是经过 overlay。
- **inode 身份会随 copy-up 变化**：copy-up 后的文件在上层的 inode 是新的；依赖 `st_ino` 跨 copy-up 稳定的工具（部分备份、同步、`find` 语义）可能出问题。overlayfs 文档给出了不同层是否同文件系统、`xino` 设置下的 inode 属性表，部署前要对照{{src:kernel-overlayfs}}。
- **upper 与 work 的约束**：workdir 必须在 upper 同一个文件系统、空目录；upper 与 work 不能被其他 overlay 复用；挂载期间不要手工改 lower/upper 的目录结构。
- **掉电一致性仍靠 upper 的文件系统**：overlay 自身不提供日志；`fsync`/rename 的持久性最终由 upper 所在的 ext4/UBIFS 等保证，`fsync` 语义也会传递到 upper。overlay 的 `volatile` 选项会跳过 sync，只在数据可丢弃时考虑{{src:kernel-overlayfs}}。

## 闪存上的文件系统：UBIFS/UBI 与 JFFS2 的介质前提

UBIFS 与 JFFS2 是**面向 MTD 设备**的闪存文件系统，不能直接用在 eMMC/SD/NVMe 这类块设备上。它们与块文件系统最根本的差异来自介质：NAND/NOR 以擦除块（eraseblock）为单位，写之前要先擦除、不能原地覆盖；擦除块会磨损，NAND 还会产生坏块；擦除块通常比 512 字节的块设备扇区大得多{{src:kernel-ubifs}}。

- **UBIFS** 工作在 UBI（Unsorted Block Images）卷之上，不直接操作 MTD。UBI 负责卷管理、磨损均衡与坏块管理，把物理擦除块（PEB）映射成逻辑擦除块（LEB）；UBIFS 在其上实现日志式文件系统、片上索引、write-back 与压缩。由于索引在介质上，挂载时不需要像 JFFS2 那样全盘扫描；UBIFS 支持掉电/非正常重启后的日志重放，无需 fsck{{src:kernel-ubifs}}。
- **JFFS2** 直接工作在 MTD 上：没有片上索引，挂载时扫描整个设备建立索引；是 write-through 文件系统，写操作会同步落到闪存；同样支持压缩与掉电恢复。设备较小时它简单直接，设备变大后挂载时间与内存占用会变差；内核文档的对比里，UBIFS 在挂载速度与写性能上更有优势{{src:kernel-ubifs}}。
- **挂载与启动参数**：UBIFS 用 `ubi0:rootfs` 或 `ubi0_0` 语法，例如 `mount -t ubifs ubi0:rootfs /mnt`；内核命令行常见 `ubi.mtd=4 root=ubi0:rootfs rootfstype=ubifs`{{src:kernel-ubifs}}。JFFS2 则可以直接写 `mtd:name` 或 `mtdN`；旧式的 `/dev/mtdblockN` 挂载路径其实只是用来查 MTD 设备号，文件系统并不经过 mtdblock 的缓存，这一点在 `drivers/mtd/mtdsuper.c` 的 `get_tree_mtd()` 里看得很清楚{{src:w4-mtdsuper}}。

UBI 不是文件系统，而是“卷管理层 + 磨损均衡层”：它把坏块替换、擦除计数和 LEB 重映射藏起来，并支持多个卷（例如 rootfs 与 data 卷）。UBI 的配置项还透露了若干工程细节：`MTD_UBI_WL_THRESHOLD` 控制磨损均衡触发的擦除计数差（默认 4096，对 MLC NAND 这类寿命较短的介质应调低）；`MTD_UBI_BEB_LIMIT` 按每 1024 个 PEB 预留坏块（默认 20，约 1.9%）；`MTD_UBI_BLOCK` 提供**只读**块设备（`ubiblock`），适合 squashfs 等只读文件系统；`gluebi` 用于兼容仍想跑 JFFS2 的旧软件{{src:w4-ubi-kconfig}}。后文的工具与排障会继续展开 UBI 的 PEB/LEB、坏块与磨损观测。

:::warning[介质前提搞反，文件系统“看起来能挂”也会出事]
UBIFS/JFFS2 不能放在 SD/eMMC/NVMe 的块设备上；ext4 也不能直接放在 raw NAND 的 MTD 设备上（哪怕 `/dev/mtdblockN` 看起来像块设备，它没有磨损均衡、没有坏块替换，内核会警告“NAND 上请考虑 UBI”——见第 16 章）。选文件系统前先确认：介质是块设备还是 MTD？是否已经经过 UBI 抽象？是否需要可写、是否要求掉电一致、是否有 A/B 槽？这四问决定了候选集合。
:::

## FUSE：把文件系统搬回用户态

FUSE（Filesystem in Userspace）把“文件系统实现”从内核搬到了用户态：内核模块 `fuse.ko` 通过 `/dev/fuse` 与用户态守护进程（libfuse 或直接实现协议）通信；VFS 把 `lookup`、`getattr`、`open`、`read`、`write`、`readdir`、`fsync` 等操作变成请求发给守护进程，守护进程处理后回包{{src:kernel-fuse}}。挂载通常由 `fusermount`（setuid 工具）以 `fuse` 类型完成；非特权挂载默认会加上 `nosuid`、`nodev` 等保护，`allow_other` 等选项需要显式授权{{src:kernel-fuse}}。

FUSE 的 I/O 模式直接影响性能与一致性{{src:w4-fuse-io}}：

- **direct-io**：`FUSE_OPEN` 回复中带 `FOPEN_DIRECT_IO`，读写绕过 page cache，不做预读；适合数据库/自管缓存类应用，但共享 `mmap` 默认不可用（除非额外协商）。
- **cached + write-through**（默认）：读可命中 page cache、可预读；每次写立即转成 `WRITE` 请求并同步到用户态；不自动读回未缓存页。
- **cached + writeback-cache**：守护进程在 `FUSE_INIT` 中声明 `FUSE_WRITEBACK_CACHE`，写只进 page cache，脏页由回写/`fsync`/`close`/`munmap` 触发写回；语义更接近本地文件系统，但要求所有修改都经过该 FUSE 挂载，通常不适合网络文件系统。

FUSE 适合控制面/配置型文件系统、远程文件系统、原型验证与用户态“虚拟文件”接口；每一次元数据或读写操作都要经过用户态调度与上下文切换，高吞吐本地存储通常不适合。守护进程异常或卡住会让相关系统调用挂起，可借助 `/sys/fs/fuse/connections/<id>/` 下的控制文件（`abort`、`waiting` 等）与 `umount -f`/`fusermount -u` 处理{{src:kernel-fuse}}。把 FUSE 与 overlayfs、UBIFS 并排放在同一章，是因为它们回答的是同一个问题：**“这里的文件操作由谁负责、在什么上下文、以什么一致性语义完成”**。

## fsync 与掉电一致性：从应用走到介质

`fsync(fd)` 的完整链路大致是：VFS 的 `vfs_fsync_range()` 调用 `file->f_op->fsync()`；ext4 的 `ext4_sync_file()` 先回写该文件的脏数据并等待完成，再确保相关日志事务提交，必要时调用 `blkdev_issue_flush()` 让块设备把写缓存刷到非易失介质{{src:w4-fs-ext4-fsync}}。块层用 `REQ_PREFLUSH`/`REQ_FUA` 表达“先刷缓存”和“写完成即持久”的要求；设备驱动只有在声明支持写缓存（`BLK_FEAT_WRITE_CACHE`）时才需要处理这些标志，否则块层会剥离或代为 flush{{src:w4-blk-writeback-cache}}。如果设备（或其固件）不真正执行 cache flush，文件系统再怎么 `fsync` 也无法保证掉电不丢——这是选型 eMMC/SD 时必须向供应商确认的能力。

对应用而言，一个可移植的“持久化替换”流程通常长这样：写临时文件 → `fsync(tmp)` → `close(tmp)` → `rename(tmp, target)` → `fsync(dir)`；其中 `fsync(dir)` 保证目录项/重命名本身落盘，`fsync(tmp)` 保证数据先于 rename 持久。ext4 的 `auto_da_alloc`（默认开启）会在“截断/覆盖写后 rename”时尽量把数据先写回，减少空文件窗口，但它不是 `fsync` 的替代品{{src:w4-ext4-admin}}。`fdatasync()` 只保证数据与必要元数据；`O_SYNC`/`O_DSYNC` 让每次写都带同步语义，代价更高；`sync()` 刷全系统，但错误回报不如逐文件 `fsync()` 精确。`mmap` 的写入需要 `msync(MS_SYNC)` 或后续 `fsync(fd)` 才能保证落盘（`MAP_SHARED` 写的是 page cache）。

也要理解不同文件系统“掉电一致”承诺的范围：ext4 的日志保证的是元数据一致性与 `data=ordered` 下的数据顺序，不是“任意时刻断电都会保留你最近一次 `write()`”；squashfs 只读，不存在写一致性；UBIFS 的日志与恢复保证文件系统结构可恢复，但同样只有 `fsync` 过的数据才应被视为已提交；overlayfs 把持久性交给 upper；FUSE 的 `fsync` 由守护进程实现，若守护进程只是把数据放进自己的内存就返回，所谓“持久”取决于它。**接口的成功返回值只是链路中的一环**，真正的持久性要看整条链（文件系统 → 块层 → 设备缓存 → 介质）是否都兑现了承诺。

:::insight[“文件”是内核定义的契约，不是某种磁盘结构]
VFS 把名字查找、打开文件描述、缓存页、持久化与具体文件系统解耦：同一套 `open/read/write/fsync` 可以落在 ext4、只读 squashfs、overlay 合并层、UBIFS 卷或 FUSE 守护进程上。代价是：每个环节都能改变语义与失败模式——“写成功”不等于“持久”，“rename 成功”不等于“目录项已落盘”，“挂载成功”不等于介质满足前提。排查文件系统问题，要先画出“请求经过哪些层、每层保证什么”，再决定在哪一层取证据。
:::

## 排障与设计取舍

文件系统问题的第一手证据是**挂载关系、文件系统类型与 inode**，然后才是日志。下面的命令用于快速建立现场（工具是否齐全取决于 rootfs）：

```bash title="文件系统排障的最小命令集"
findmnt -T /etc -o TARGET,SOURCE,FSTYPE,OPTIONS   # 这个路径到底在哪个挂载上
cat /proc/self/mountinfo | grep -E 'overlay|squashfs|ubifs|ext4'
stat -f -c '%T %b %f %c %d' /data                 # 文件系统类型、块/inode 统计
ls -li /etc/init.d/rcS; stat /etc/init.d/rcS      # inode 号、大小、时间
df -h /; df -i /                                  # 空间与 inode，两者都可能耗尽
cat /proc/sys/fs/dentry-state; grep -E 'dentry|inode' /proc/slabinfo 2>/dev/null | head
dmesg | grep -i -E 'ext4|ubifs|ubi|squashfs|overlay|fuse'
```

| 现象 | 优先怀疑 | 观测点 / 判断依据 |
| --- | --- | --- |
| `No space left on device` 但 `df` 显示还有空间 | inode 耗尽、ext4 保留块、overlay upper 满、UBI 卷空间不足 | `df -i`；`tune2fs -l` 的 reserved block；overlay 的 upper 用量；`ubinfo -a` 的可用 LEB |
| 文件系统变只读或报 `EXT4-fs error` | 文件系统错误触发 `errors=remount-ro`，或介质 I/O 错误 | `dmesg` 的 ext4 错误；`/proc/mounts` 的 `ro`；离线 `e2fsck -fn`；eMMC 健康状态（第 16 章） |
| overlay 下修改后重启丢失 | 写到了 tmpfs/其他挂载；upper 未正确挂载或写失败 | `findmnt -T <path>` 看是否真的在 overlay 上；`/proc/mounts`；upper 目录是否持久分区 |
| overlay `rename` 返回 `EXDEV` 或目录行为异常 | `redirect_dir` 未启用、lower/upper 层跨文件系统、whiteout/xattr 不被支持 | overlay 挂载选项；`dmesg`；upper 文件系统是否支持 xattr/d_type |
| UBIFS 挂载失败：`UBI device not found` 等 | MTD 分区/`ubi.mtd=` 不匹配；UBI 未 attach；卷名不存在；未格式化 | `cat /proc/mtd`、`mtdinfo -a`、`ubinfo -a`；`dmesg` 的 UBI 日志；启动参数 |
| FUSE 目录卡住/`Transport endpoint is not connected` | 守护进程死掉、阻塞或连接被 abort | `ps` 看守护进程；`/sys/fs/fuse/connections/`；`dmesg`；`fusermount -u` / 强制卸载 |
| 掉电后文件变成空/旧数据 | 未 `fsync`（文件或目录）；写缓存未 flush；`data=writeback`；rename 未配目录 fsync | 复核写-同步-rename 流程；挂载选项 `data=`/`barrier=`；设备 cache flush 能力；`fsync` 返回值 |

设计取舍可以归纳成四问。第一，**介质是什么**：eMMC/SD/NVMe 这类有 FTL（闪存转换层）的块设备用 ext4/squashfs/overlay；raw NAND/NOR 走 MTD，选 UBIFS+UBI 或 JFFS2，只读场景可用 squashfs+ubiblock。第二，**要不要可写**：只读 rootfs 用 squashfs 最省心；需要少量持久化就叠加 overlay 与独立 data 分区；需要大量可写数据则直接用 ext4/UBIFS 数据分区，不要让所有写都过 overlay 的 copy-up。第三，**掉电一致性要求到哪一级**：可丢的缓存/日志可以批量写；关键配置用“写临时文件 + fsync + rename + fsync(dir)”；对整机升级用 A/B 槽 + 校验与回滚，避免在活动系统里原地修改只读镜像。第四，**可维护性**：工具链（e2fsprogs、squashfs-tools、mtd-utils、fuse）是否在目标镜像里可用？没有工具时，至少要保留 `/proc/mounts`、`dmesg` 与串口日志的观测路径。把这些写进设计文档，比事后在 OOM/挂载失败现场猜要便宜得多。

:::takeaway[本章速记]
- VFS 用 superblock（一个挂载实例）、inode（文件对象）、dentry（名字→inode 缓存）、file（一次 open 的描述）与 mount 把不同文件系统统一到同一接口；`dentry` 不在磁盘上，`file` 与 inode 不是一对一。
- `open()` 从 `path_openat` → `link_path_walk` → `lookup_fast/lookup_slow` → `do_open` → `vfs_open`；RCU-walk 是快路径，`d_revalidate` 负责缓存有效性，`openat2` 可加解析限制。
- `file_operations`、`inode_operations`、`address_space_operations`、`super_operations` 分工不同；ext4 用 page cache + `ext4_aops` + jbd2。
- ext4 默认 `data=ordered`、`commit=5`、`barrier=1`；`fsync` 走 `ext4_sync_file`（回写 + 日志提交 + cache flush）；`write()` 成功≠落盘。
- squashfs 只读压缩；overlayfs = lower + upper + work，写入触发整文件 copy-up、whiteout/opaque，inode 会变；A/B 槽 + upper 数据分区 + 清空 upper 复位是常见组合。
- UBIFS 依赖 UBI、工作在 MTD 上；JFFS2 直接工作在 MTD 上、挂载时全盘扫描；ext4/squashfs 面向块设备。介质前提不能混。
- FUSE 把文件系统操作转给用户态守护进程；direct-io、write-through、writeback-cache 三种 I/O 模式决定性能与一致性边界。

下一章往下走一层：文件系统的数据最终怎样经过 page cache、bio、request 与 blk-mq 落到 eMMC 或 NAND 上？
:::
