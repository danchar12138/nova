add_library(nova_platform STATIC
  src/adapter.cpp
  src/file_watch.cpp
  src/process.cpp
  src/system.cpp
  src/window.cpp)
nova_configure_target(nova_platform)
target_include_directories(nova_platform PUBLIC include)
target_link_libraries(nova_platform PUBLIC nova_core nova_agility d3d12 dxgi PRIVATE SDL3::SDL3-static efsw-static dbghelp)
