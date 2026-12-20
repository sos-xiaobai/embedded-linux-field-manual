# Build the demo module + a static AArch64 test program.
# Example:
#   make KDIR=$HOME/embedded-linux/buildroot-2026.11/output/build/linux-6.18.7 \
#        CROSS_COMPILE=$HOME/embedded-linux/buildroot-2026.11/output/host/bin/aarch64-buildroot-linux-gnu-
ifneq ($(KERNELRELEASE),)
obj-m += demo_chardev.o
else
KDIR ?= /lib/modules/$(shell uname -r)/build
ARCH ?= arm64
CROSS_COMPILE ?= aarch64-linux-gnu-
CC_USER ?= $(CROSS_COMPILE)gcc
PWD := $(shell pwd)

all: modules test_chardev

modules:
	$(MAKE) -C $(KDIR) M=$(PWD) ARCH=$(ARCH) CROSS_COMPILE=$(CROSS_COMPILE) modules

test_chardev: test_chardev.c demo_uapi.h
	$(CC_USER) -O2 -Wall -Wextra -static -o $@ test_chardev.c

clean:
	$(MAKE) -C $(KDIR) M=$(PWD) ARCH=$(ARCH) CROSS_COMPILE=$(CROSS_COMPILE) clean
	rm -f test_chardev

.PHONY: all modules clean
endif
