add_library(nova_core STATIC src/version.cpp)
nova_configure_target(nova_core)
target_include_directories(nova_core PUBLIC include)
