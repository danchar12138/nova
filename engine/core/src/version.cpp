#include "nova/core/version.h"

namespace nova {

const char* versionString() {
    return NOVA_ENGINE_VERSION;
}

const char* buildConfigName() {
#if defined(NOVA_CONFIG_DEBUG)
    return "debug";
#elif defined(NOVA_CONFIG_DEV)
    return "dev";
#elif defined(NOVA_CONFIG_PROFILE)
    return "profile";
#elif defined(NOVA_CONFIG_SHIPPING)
    return "shipping";
#else
#error "No NOVA_CONFIG_* defined: build through CMakePresets.json"
#endif
}

}  // namespace nova
