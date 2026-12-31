#include <stddef.h>
#include <stdint.h>

#ifdef _WIN32
__declspec(dllexport)
#endif
int32_t plughelm_v1(uint32_t op, const unsigned char *data, size_t size) {
    (void)data;
    (void)size;
    return op == 1 || op == 2 || op == 3 ? 0 : 1;
}
