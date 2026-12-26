add_library(nova_anim STATIC
  src/anim.cpp)
nova_configure_target(nova_anim)
target_include_directories(nova_anim PUBLIC include)
target_link_libraries(nova_anim PUBLIC nova_core)
