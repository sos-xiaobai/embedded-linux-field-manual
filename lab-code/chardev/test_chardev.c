#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <unistd.h>

#include "demo_uapi.h"

static int failures;

static void check(int ok, const char *what)
{
    printf("  %s  %s\n", ok ? "PASS" : "FAIL", what);
    if (!ok)
        failures++;
}

int main(void)
{
    unsigned int size = 0;
    char in[] = "hello";
    char out[32];
    char *fill;
    int fd, flags, status;
    ssize_t n;
    pid_t pid;

    printf("== el_demo user-space test ==\n");
    fd = open("/dev/" DEMO_DEV_NAME, O_RDWR);
    if (fd < 0) {
        perror("open /dev/" DEMO_DEV_NAME);
        return 1;
    }

    if (ioctl(fd, DEMO_IOC_GET_SIZE, &size) == 0)
        printf("[1] DEMO_IOC_GET_SIZE -> %u\n", size);
    else
        perror("DEMO_IOC_GET_SIZE");
    check(size > 0, "ioctl(GET_SIZE) returns a non-zero buffer size");

    n = write(fd, in, 5);
    check(n == 5, "write('hello') returns 5");
    memset(out, 0, sizeof(out));
    n = read(fd, out, sizeof(out));
    check(n == 5 && memcmp(out, "hello", 5) == 0, "read() returns 'hello'");
    ioctl(fd, DEMO_IOC_RESET, 0);

    /* Two equal writes larger than half the buffer force the second one to wrap. */
    {
        size_t wrap_len = (size_t)size * 3 / 4;
        char *wbuf = malloc(wrap_len);
        char *rbuf = malloc(wrap_len);
        size_t i;
        int ok = 1;

        if (!wbuf || !rbuf) {
            perror("malloc");
            return 1;
        }
        memset(wbuf, 'W', wrap_len);
        n = write(fd, wbuf, wrap_len);
        if (n != (ssize_t)wrap_len)
            ok = 0;
        n = read(fd, rbuf, wrap_len);
        if (n != (ssize_t)wrap_len || memcmp(wbuf, rbuf, wrap_len) != 0)
            ok = 0;

        memset(wbuf, 'X', wrap_len);
        n = write(fd, wbuf, wrap_len);
        if (n != (ssize_t)wrap_len)
            ok = 0;
        memset(rbuf, 0, wrap_len);
        n = read(fd, rbuf, wrap_len);
        if (n != (ssize_t)wrap_len)
            ok = 0;
        for (i = 0; i < wrap_len; i++)
            if (rbuf[i] != 'X')
                ok = 0;
        check(ok, "large writes/reads keep FIFO order across ring wrap");
        free(wbuf);
        free(rbuf);
        ioctl(fd, DEMO_IOC_RESET, 0);
    }

    flags = fcntl(fd, F_GETFL, 0);
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    errno = 0;
    n = read(fd, out, 1);
    check(n == -1 && errno == EAGAIN,
          "empty non-blocking read returns -1/EAGAIN");

    fill = malloc(size);
    if (!fill) {
        perror("malloc");
        return 1;
    }
    memset(fill, 'A', size);
    n = write(fd, fill, size);
    check(n == (ssize_t)size, "write() fills the ring buffer");
    errno = 0;
    n = write(fd, "x", 1);
    check(n == -1 && errno == EAGAIN,
          "full non-blocking write returns -1/EAGAIN");
    free(fill);
    ioctl(fd, DEMO_IOC_RESET, 0);
    fcntl(fd, F_SETFL, flags);

    n = write(fd, "abc", 3);
    {
        struct pollfd pfd = { .fd = fd, .events = POLLIN, .revents = 0 };
        int pr = poll(&pfd, 1, 500);
        check(n == 3 && pr == 1 && (pfd.revents & POLLIN),
              "poll(POLLIN) reports readable data");
        memset(out, 0, sizeof(out));
        n = read(fd, out, sizeof(out));
        check(n == 3 && memcmp(out, "abc", 3) == 0,
              "read() consumes exactly the bytes poll reported");
    }
    ioctl(fd, DEMO_IOC_RESET, 0);

    /* Child blocks in read(); parent writes after 200 ms. */
    pid = fork();
    if (pid == 0) {
        char buf[8] = {0};
        ssize_t r = read(fd, buf, 4);
        _exit(r == 4 && memcmp(buf, "ping", 4) == 0 ? 0 : 2);
    } else if (pid > 0) {
        usleep(200000);
        n = write(fd, "ping", 4);
        waitpid(pid, &status, 0);
        check(n == 4 && WIFEXITED(status) && WEXITSTATUS(status) == 0,
              "blocking read wakes after a later write");
    } else {
        perror("fork");
        failures++;
    }

    ioctl(fd, DEMO_IOC_RESET, 0);
    close(fd);
    if (failures == 0) {
        printf("ALL CHECKS PASSED\n");
        return 0;
    }
    printf("%d CHECK(S) FAILED\n", failures);
    return 1;
}
