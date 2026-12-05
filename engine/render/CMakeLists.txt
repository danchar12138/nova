add_library(nova_render STATIC
  src/fsr.cpp
  src/streamline.cpp)
nova_configure_target(nova_render)
target_include_directories(nova_render PUBLIC include)
target_link_libraries(nova_render PUBLIC nova_core nova_platform nova_rhi nova_gpu PRIVATE nova_streamline nova_fidelityfx)
