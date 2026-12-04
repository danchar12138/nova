add_executable(nova src/main.cpp)
nova_configure_target(nova)
target_link_libraries(nova PRIVATE nova_core)
