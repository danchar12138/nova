add_library(nova_rhi STATIC
  src/device.cpp
  src/swapchain.cpp)
nova_configure_target(nova_rhi)
target_include_directories(nova_rhi PUBLIC include)
target_link_libraries(nova_rhi PUBLIC nova_core nova_platform nvrhi nvrhi_d3d12)
