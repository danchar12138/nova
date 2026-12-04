#include <cstdio>

#include "nova/core/version.h"

// P0 placeholder entry point. The real command line and main loop arrive in P1.
int main() {
    std::printf("{\"nova\":\"version\",\"result\":\"ok\",\"exit\":0,\"version\":\"%s\",\"config\":\"%s\"}\n",
                nova::versionString(), nova::buildConfigName());
    return 0;
}
