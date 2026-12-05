# Unit tests (doctest). Run with `nova test` or build/<config>/bin/nova_tests.exe.
add_executable(nova_tests
  unit/main.cpp
  unit/core_tests.cpp
  unit/asset_tests.cpp
  unit/vgeo_tests.cpp
  unit/image_tests.cpp
  unit/app_tests.cpp
  unit/script_tests.cpp
  unit/gpu_tests.cpp)
nova_configure_target(nova_tests)
target_include_directories(nova_tests PRIVATE ${CMAKE_SOURCE_DIR}/third_party/doctest)
target_link_libraries(nova_tests PRIVATE nova_core nova_asset nova_platform nova_app_lib nova_script nova_gpu nova_json)
target_compile_definitions(nova_tests PRIVATE NOVA_TEST_DATA_DIR="${CMAKE_CURRENT_SOURCE_DIR}/data")
nova_copy_runtime_dlls(nova_tests)
