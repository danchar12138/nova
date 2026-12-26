add_library(nova_physics STATIC
  src/physics.cpp
  src/refit_mesh.cpp)
nova_configure_target(nova_physics)
target_include_directories(nova_physics PUBLIC include)
set_property(TARGET Jolt PROPERTY SYSTEM ON)
target_link_libraries(nova_physics PUBLIC nova_core PRIVATE Jolt)
