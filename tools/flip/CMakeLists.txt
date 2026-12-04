add_executable(nova_flip main.cpp)
nova_configure_target(nova_flip)
target_link_libraries(nova_flip PRIVATE nova_core nova_flip_header)
