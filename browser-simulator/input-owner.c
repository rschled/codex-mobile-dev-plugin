#include <notify.h>
#include <stdint.h>
#include <stdio.h>

int main(void) {
    int token;
    if (notify_register_check("com.apple.coredevice.dtuhidd.active", &token) != NOTIFY_STATUS_OK) {
        return 1;
    }

    // simctl forwards stdin and stdout. Each newline requests a fresh state read.
    int status = 0;
    while (getchar() == '\n') {
        uint64_t owner;
        if (notify_get_state(token, &owner) != NOTIFY_STATUS_OK || owner > 1) {
            status = 1;
            break;
        }
        if (puts(owner == 0 ? "0" : "1") == EOF || fflush(stdout) == EOF) {
            status = 1;
            break;
        }
    }
    notify_cancel(token);
    return status;
}
