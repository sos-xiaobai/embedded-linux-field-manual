/* Shared user/kernel ABI for the teaching character device.
 * Keep this header in sync between the module and the test program. */
#ifndef DEMO_UAPI_H
#define DEMO_UAPI_H

#define DEMO_IOC_MAGIC 'D'
#define DEMO_IOC_GET_SIZE _IOR(DEMO_IOC_MAGIC, 0x01, unsigned int)
#define DEMO_IOC_RESET    _IO(DEMO_IOC_MAGIC, 0x02)
#define DEMO_DEV_NAME     "el_demo"

#endif /* DEMO_UAPI_H */
