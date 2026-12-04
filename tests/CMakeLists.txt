# Unit tests (doctest). Run with `nova test` or build/<config>/bin/nova_tests.exe.
add_executable(nova_tests
  unit/main.cpp
  unit/core_tests.cpp
  unit/image_tests.cpp
  unit/app_tests.cpp)
nova_configure_target(nova_tests)
target_include_directories(nova_tests PRIVATE ${CMAKE_SOURCE_DIR}/third_party/doctest)
target_link_libraries(nova_tests PRIVATE nova_core nova_platform nova_app_lib nova_json)
