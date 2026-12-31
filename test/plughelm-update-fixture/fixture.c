#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include "version.h"

__declspec(dllexport)
int32_t plughelm_v1(uint32_t op, const unsigned char *data, size_t size) {
    if (op == 1 || op == 3) return 0;
    if (op != 2 || !data) return 1;
    static const char expected[] = "echo." VERSION;
    return !((size == 4 && !memcmp(data, "ping", 4)) ||
             (size == sizeof(expected)-1 && !memcmp(data, expected, size)));
}
