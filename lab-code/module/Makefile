# Build an out-of-tree module against the *running target kernel's* build tree.
# Example:
#   make KDIR=$HOME/embedded-linux/buildroot-2026.11/output/build/linux-6.18.7 \
#        CROSS_COMPILE=$HOME/embedded-linux/buildroot-2026.11/output/host/bin/aarch64-buildroot-linux-gnu- \
#        ARCH=arm64
ifneq ($(KERNELRELEASE),)
obj-m += hello_mod.o
else
KDIR ?= /lib/modules/$(shell uname -r)/build
ARCH ?= arm64
CROSS_COMPILE ?= aarch64-linux-gnu-
PWD := $(shell pwd)

all:
	$(MAKE) -C $(KDIR) M=$(PWD) ARCH=$(ARCH) CROSS_COMPILE=$(CROSS_COMPILE) modules

modules_install:
	$(MAKE) -C $(KDIR) M=$(PWD) ARCH=$(ARCH) CROSS_COMPILE=$(CROSS_COMPILE) modules_install

clean:
	$(MAKE) -C $(KDIR) M=$(PWD) ARCH=$(ARCH) CROSS_COMPILE=$(CROSS_COMPILE) clean

.PHONY: all modules_install clean
endif
