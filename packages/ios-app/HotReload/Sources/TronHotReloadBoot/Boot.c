#include "Boot.h"

__attribute__((constructor)) static void boot(void) {
    tron_hot_reload_start();
}
