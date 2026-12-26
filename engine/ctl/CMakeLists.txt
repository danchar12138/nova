add_library(nova_ctl STATIC src/server.cpp)
nova_configure_target(nova_ctl)
target_include_directories(nova_ctl PUBLIC include)
target_link_libraries(nova_ctl PUBLIC nova_core PRIVATE nova_json)
