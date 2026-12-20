#include <stdio.h>
#include <sys/utsname.h>

int main(void)
{
    struct utsname u;

    if (uname(&u) != 0) {
        perror("uname");
        return 1;
    }
    printf("hello from %s %s (%s)\n", u.sysname, u.release, u.machine);
    printf("built %s %s\n", __DATE__, __TIME__);
    return 0;
}
