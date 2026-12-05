add_library(nova_nav STATIC
  src/nav.cpp)
nova_configure_target(nova_nav)
target_include_directories(nova_nav PUBLIC include)
target_link_libraries(nova_nav PUBLIC nova_core PRIVATE nova_recast)
