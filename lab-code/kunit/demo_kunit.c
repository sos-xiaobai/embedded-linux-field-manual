// SPDX-License-Identifier: GPL-2.0
/*
 * Teaching KUnit suite: a pure in-memory ring buffer.
 * The "driver logic" under test has no hardware dependency, so it can be
 * exercised in milliseconds and with deterministic inputs.
 */
#include <kunit/test.h>
#include <linux/errno.h>
#include <linux/minmax.h>
#include <linux/string.h>
#include <linux/types.h>

#define DEMO_RING_CAP 8

struct demo_ring {
	u8 data[DEMO_RING_CAP];
	unsigned int head;
	unsigned int tail;
	unsigned int count;
};

static void demo_ring_init(struct demo_ring *ring)
{
	memset(ring, 0, sizeof(*ring));
}

static int demo_ring_push(struct demo_ring *ring, u8 value)
{
	if (ring->count == DEMO_RING_CAP)
		return -ENOSPC;
	ring->data[ring->tail] = value;
	ring->tail = (ring->tail + 1) % DEMO_RING_CAP;
	ring->count++;
	return 0;
}

static int demo_ring_pop(struct demo_ring *ring, u8 *value)
{
	if (ring->count == 0)
		return -ENODATA;
	*value = ring->data[ring->head];
	ring->head = (ring->head + 1) % DEMO_RING_CAP;
	ring->count--;
	return 0;
}

/* Non-parameterized test: exercise order *and* wrap-around together. */
static void demo_ring_fifo_wrap_test(struct kunit *test)
{
	struct demo_ring ring;
	u8 value;
	unsigned int i;

	demo_ring_init(&ring);
	for (i = 1; i <= 6; i++)
		KUNIT_EXPECT_EQ(test, demo_ring_push(&ring, i), 0);
	for (i = 1; i <= 4; i++) {
		KUNIT_EXPECT_EQ(test, demo_ring_pop(&ring, &value), 0);
		KUNIT_EXPECT_EQ(test, value, i);
	}
	/* tail is at index 6, head is at index 4: these pushes wrap. */
	for (i = 7; i <= 10; i++)
		KUNIT_EXPECT_EQ(test, demo_ring_push(&ring, i), 0);
	for (i = 5; i <= 10; i++) {
		KUNIT_EXPECT_EQ(test, demo_ring_pop(&ring, &value), 0);
		KUNIT_EXPECT_EQ(test, value, i);
	}
	KUNIT_EXPECT_EQ(test, ring.count, 0U);
	KUNIT_EXPECT_EQ(test, demo_ring_pop(&ring, &value), -ENODATA);
}

/* Parameterized cases: different numbers of attempted pushes. */
struct demo_ring_param {
	unsigned int pushes;
};

static const struct demo_ring_param demo_ring_params[] = {
	{ .pushes = 0 },
	{ .pushes = 1 },
	{ .pushes = 7 },
	{ .pushes = 8 },
	{ .pushes = 9 },
	{ .pushes = 17 },
};

static void demo_ring_param_desc(const struct demo_ring_param *p, char *desc)
{
	snprintf(desc, KUNIT_PARAM_DESC_SIZE,
		 "attempt %u pushes into a %u-slot ring", p->pushes,
		 DEMO_RING_CAP);
}

KUNIT_ARRAY_PARAM(demo_ring_push_cases, demo_ring_params,
		  demo_ring_param_desc);

static void demo_ring_push_limit_test(struct kunit *test)
{
	const struct demo_ring_param *p = test->param_value;
	struct demo_ring ring;
	unsigned int i, stored = 0, rejected = 0;
	unsigned int expected_stored;
	u8 value;

	KUNIT_ASSERT_NOT_NULL(test, p);
	expected_stored = min(p->pushes, (unsigned int)DEMO_RING_CAP);
	demo_ring_init(&ring);

	for (i = 0; i < p->pushes; i++) {
		int ret = demo_ring_push(&ring, (u8)i);

		if (ret == 0) {
			stored++;
		} else {
			KUNIT_EXPECT_EQ(test, ret, -ENOSPC);
			rejected++;
		}
	}

	KUNIT_EXPECT_EQ(test, stored, expected_stored);
	KUNIT_EXPECT_EQ(test, rejected, p->pushes - expected_stored);
	KUNIT_EXPECT_EQ(test, ring.count, expected_stored);

	/* The accepted prefix must come back in FIFO order, intact. */
	for (i = 0; i < expected_stored; i++) {
		KUNIT_EXPECT_EQ(test, demo_ring_pop(&ring, &value), 0);
		KUNIT_EXPECT_EQ(test, value, (u8)i);
	}
	KUNIT_EXPECT_EQ(test, ring.count, 0U);
	KUNIT_EXPECT_EQ(test, demo_ring_pop(&ring, &value), -ENODATA);
}

static struct kunit_case demo_ring_test_cases[] = {
	KUNIT_CASE(demo_ring_fifo_wrap_test),
	KUNIT_CASE_PARAM(demo_ring_push_limit_test,
			 demo_ring_push_cases_gen_params),
	{}
};

static struct kunit_suite demo_ring_test_suite = {
	.name = "el-demo-ring",
	.test_cases = demo_ring_test_cases,
};
kunit_test_suites(&demo_ring_test_suite);

MODULE_DESCRIPTION("KUnit teaching example: ring buffer FIFO, wrap and error paths");
MODULE_LICENSE("GPL v2");
