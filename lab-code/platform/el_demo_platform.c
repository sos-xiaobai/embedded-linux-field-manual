// SPDX-License-Identifier: GPL-2.0
#define pr_fmt(fmt) KBUILD_MODNAME ": " fmt

#include <linux/init.h>
#include <linux/kernel.h>
#include <linux/mod_devicetable.h>
#include <linux/module.h>
#include <linux/platform_device.h>
#include <linux/property.h>
#include <linux/sysfs.h>

struct demo_priv {
	u32 magic;
	char *label;
};

static ssize_t magic_show(struct device *dev, struct device_attribute *attr,
			  char *buf)
{
	struct demo_priv *priv = dev_get_drvdata(dev);

	return sysfs_emit(buf, "0x%08x\n", priv->magic);
}
static DEVICE_ATTR_RO(magic);

static ssize_t label_show(struct device *dev, struct device_attribute *attr,
			  char *buf)
{
	struct demo_priv *priv = dev_get_drvdata(dev);

	return sysfs_emit(buf, "%s\n", priv->label);
}
static DEVICE_ATTR_RO(label);

static struct attribute *demo_attrs[] = {
	&dev_attr_magic.attr,
	&dev_attr_label.attr,
	NULL,
};
static const struct attribute_group demo_attr_group = {
	.attrs = demo_attrs,
};

static int demo_probe(struct platform_device *pdev)
{
	struct device *dev = &pdev->dev;
	struct demo_priv *priv;
	const char *label;
	u32 magic;
	int ret;

	priv = devm_kzalloc(dev, sizeof(*priv), GFP_KERNEL);
	if (!priv)
		return -ENOMEM;

	ret = device_property_read_string(dev, "label", &label);
	if (ret)
		return dev_err_probe(dev, ret, "missing 'label' property\n");
	priv->label = devm_kstrdup(dev, label, GFP_KERNEL);
	if (!priv->label)
		return -ENOMEM;

	ret = device_property_read_u32(dev, "magic", &magic);
	if (ret)
		return dev_err_probe(dev, ret, "missing 'magic' property\n");
	priv->magic = magic;

	platform_set_drvdata(pdev, priv);

	ret = devm_device_add_group(dev, &demo_attr_group);
	if (ret)
		return dev_err_probe(dev, ret, "cannot add sysfs attributes\n");

	dev_info(dev, "probe: label=%s magic=0x%08x\n", priv->label,
		 priv->magic);
	return 0;
}

static void demo_remove(struct platform_device *pdev)
{
	dev_info(&pdev->dev, "remove: devres will drop sysfs attributes\n");
}

static const struct of_device_id demo_of_match[] = {
	{ .compatible = "el,demo-platform" },
	{ }
};
MODULE_DEVICE_TABLE(of, demo_of_match);

static struct platform_driver demo_driver = {
	.probe  = demo_probe,
	.remove = demo_remove,
	.driver = {
		.name           = "el-demo-platform",
		.of_match_table = demo_of_match,
	},
};
module_platform_driver(demo_driver);

MODULE_LICENSE("GPL");
MODULE_AUTHOR("Embedded Linux Field Manual");
MODULE_DESCRIPTION("Minimal platform driver matched through a device-tree overlay");
MODULE_VERSION("1.0");
