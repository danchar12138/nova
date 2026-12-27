add_library(nova_app_lib STATIC
  src/cook_command.cpp
  src/frame_renderer.cpp
  src/options.cpp
  src/upscaling.cpp
  src/run.cpp)
nova_configure_target(nova_app_lib)
target_include_directories(nova_app_lib PUBLIC include)
target_link_libraries(nova_app_lib PUBLIC nova_core nova_asset nova_platform nova_rhi nova_gpu nova_render nova_script nova_input nova_ctl PRIVATE nova_json psapi)

add_executable(nova src/main.cpp utf8.manifest)
nova_configure_target(nova)
# Shipping receives only the game's resources during packaging.
if(NOT CMAKE_BUILD_TYPE STREQUAL "Shipping")
  enable_language(RC)
  configure_file(nova.rc.in nova.rc @ONLY)
  set_source_files_properties("${CMAKE_CURRENT_BINARY_DIR}/nova.rc" PROPERTIES
    INCLUDE_DIRECTORIES "${CMAKE_CURRENT_SOURCE_DIR}" OBJECT_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/nova.ico")
  target_sources(nova PRIVATE "${CMAKE_CURRENT_BINARY_DIR}/nova.rc")
endif()
target_link_libraries(nova PRIVATE nova_app_lib)
nova_copy_streamline(nova)
nova_copy_fidelityfx(nova)
nova_copy_runtime_dlls(nova)
# The Slang compiler is only needed when shaders are compiled: a packaged game reads precompiled shaders from its archive and ships without slang*.dll.
target_link_options(nova PRIVATE /DELAYLOAD:slang.dll)
target_link_libraries(nova PRIVATE delayimp)

# Agility SDK runtime next to the executable (see D3D12SDKPath in main.cpp). The debug layer DLL is not shipped in
# Shipping builds.
# DirectStorage runtime (optional at run time: without it virtual geometry pages are read through the CPU).
add_custom_command(TARGET nova POST_BUILD
  COMMAND ${CMAKE_COMMAND} -E copy_if_different "${NOVA_DSTORAGE_BIN_DIR}/dstorage.dll" "$<TARGET_FILE_DIR:nova>/dstorage.dll"
  COMMAND ${CMAKE_COMMAND} -E copy_if_different "${NOVA_DSTORAGE_BIN_DIR}/dstoragecore.dll" "$<TARGET_FILE_DIR:nova>/dstoragecore.dll")

add_custom_command(TARGET nova POST_BUILD
  COMMAND ${CMAKE_COMMAND} -E make_directory "$<TARGET_FILE_DIR:nova>/D3D12"
  COMMAND ${CMAKE_COMMAND} -E copy_if_different "${NOVA_AGILITY_BIN_DIR}/D3D12Core.dll" "$<TARGET_FILE_DIR:nova>/D3D12/D3D12Core.dll"
  COMMAND $<$<NOT:$<CONFIG:Shipping>>:${CMAKE_COMMAND}> $<$<NOT:$<CONFIG:Shipping>>:-E> $<$<NOT:$<CONFIG:Shipping>>:copy_if_different>
          $<$<NOT:$<CONFIG:Shipping>>:${NOVA_AGILITY_BIN_DIR}/d3d12SDKLayers.dll>
          $<$<NOT:$<CONFIG:Shipping>>:$<TARGET_FILE_DIR:nova>/D3D12/d3d12SDKLayers.dll>
  COMMAND_EXPAND_LISTS)
