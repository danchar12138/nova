add_library(nova_core STATIC
  src/clock.cpp
  src/fatal.cpp
  src/file_io.cpp
  src/image_io.cpp
  src/log.cpp
  src/pak.cpp
  src/tasks.cpp
  src/version.cpp)
nova_configure_target(nova_core)
set_property(SOURCE src/version.cpp APPEND PROPERTY COMPILE_DEFINITIONS NOVA_ENGINE_VERSION="${PROJECT_VERSION}")
target_include_directories(nova_core PUBLIC include)
# enkiTS is an implementation detail of tasks.cpp: its headers are not exposed to dependants.
target_include_directories(nova_core PRIVATE ${CMAKE_SOURCE_DIR}/third_party/src/enkits/src)
target_include_directories(nova_core SYSTEM PRIVATE ${CMAKE_SOURCE_DIR}/third_party/src/sdl/src/video)
target_link_libraries(nova_core PUBLIC nova_tracy PRIVATE enkiTS nova_stb)
