add_library(nova_input STATIC src/replay.cpp)
nova_configure_target(nova_input)
target_include_directories(nova_input PUBLIC include)
target_link_libraries(nova_input PUBLIC nova_core nova_platform PRIVATE nova_json)
