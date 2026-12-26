add_library(nova_gpu STATIC
  src/gpu.cpp
  src/shader_cache.cpp
  src/dxil_layout.cpp
  src/shader_compiler.cpp)
nova_configure_target(nova_gpu)
target_include_directories(nova_gpu PUBLIC include)
target_include_directories(nova_gpu SYSTEM PRIVATE "${PROJECT_SOURCE_DIR}/third_party/_downloads/dxc/inc")
target_link_libraries(nova_gpu PUBLIC nova_core nova_platform nova_rhi nova_slang PRIVATE nova_json)
