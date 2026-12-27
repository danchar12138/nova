# Unit tests (doctest). Run with `nova test` or build/native/<config>/bin/nova_tests.exe.
add_executable(nova_tests
  ${CMAKE_SOURCE_DIR}/native/app/utf8.manifest
  unit/main.cpp
  unit/core_tests.cpp
  unit/asset_tests.cpp
  unit/vgeo_tests.cpp
  unit/image_tests.cpp
  unit/app_tests.cpp
  unit/window_dpi.cpp
  unit/ui_tests.cpp
  unit/script_tests.cpp
  unit/gpu_tests.cpp)
nova_configure_target(nova_tests)
target_include_directories(nova_tests PRIVATE ${CMAKE_SOURCE_DIR}/third_party/src/doctest)
target_link_libraries(nova_tests PRIVATE nova_core nova_asset nova_platform nova_app_lib nova_script nova_gpu nova_ui nova_json)
target_compile_definitions(nova_tests PRIVATE NOVA_TEST_DATA_DIR="${CMAKE_CURRENT_SOURCE_DIR}/data")
nova_copy_runtime_dlls(nova_tests)

# The AddressSanitizer runtime DLL sits next to cl.exe; the Asan configuration copies it beside the test executable.
if(CMAKE_BUILD_TYPE STREQUAL "Asan")
  get_filename_component(NOVA_CL_DIR "${CMAKE_CXX_COMPILER}" DIRECTORY)
  add_custom_command(TARGET nova_tests POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_if_different "${NOVA_CL_DIR}/clang_rt.asan_dynamic-x86_64.dll" "$<TARGET_FILE_DIR:nova_tests>")
endif()
