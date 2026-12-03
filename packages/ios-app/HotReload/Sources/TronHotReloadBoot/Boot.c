extern void tron_hot_reload_start(void);

__attribute__((constructor)) static void boot(void) {
    tron_hot_reload_start();
}
