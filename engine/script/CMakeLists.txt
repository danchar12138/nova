# The prelude is embedded as chunked raw string literals (MSVC limits the size of one literal).
file(READ "${CMAKE_CURRENT_SOURCE_DIR}/src/prelude.js" NOVA_PRELUDE_TEXT)
set(NOVA_PRELUDE_GEN "${CMAKE_CURRENT_BINARY_DIR}/prelude_gen.cpp")
string(LENGTH "${NOVA_PRELUDE_TEXT}" NOVA_PRELUDE_LEN)
set(NOVA_PRELUDE_CPP "// Generated from src/prelude.js by CMake. Do not edit.\n#include <cstddef>\nnamespace nova::script {\nextern const char* const kPreludeChunks[];\nextern const size_t kPreludeChunkCount;\nconst char* const kPreludeChunks[] = {\n")
set(NOVA_CHUNK_COUNT 0)
set(NOVA_POS 0)
while(NOVA_POS LESS NOVA_PRELUDE_LEN)
  string(SUBSTRING "${NOVA_PRELUDE_TEXT}" ${NOVA_POS} 6000 NOVA_CHUNK)
  string(APPEND NOVA_PRELUDE_CPP "R\"NOVAJS(${NOVA_CHUNK})NOVAJS\",\n")
  math(EXPR NOVA_POS "${NOVA_POS} + 6000")
  math(EXPR NOVA_CHUNK_COUNT "${NOVA_CHUNK_COUNT} + 1")
endwhile()
string(APPEND NOVA_PRELUDE_CPP "};\nconst size_t kPreludeChunkCount = ${NOVA_CHUNK_COUNT};\n}\n")
file(GENERATE OUTPUT "${NOVA_PRELUDE_GEN}" CONTENT "${NOVA_PRELUDE_CPP}")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/src/prelude.js")

add_library(nova_script STATIC
  src/host.cpp
  src/api_gpu.cpp
  src/api_asset.cpp
  src/api_vgeo.cpp
  src/geometry_api.cpp
  src/vg_directstorage.cpp
  src/api_vtex.cpp
  src/vt_directstorage.cpp
  src/api_physics.cpp
  src/api_nav.cpp
  src/api_anim.cpp
  src/api_ui.cpp
  src/api_audio.cpp
  src/api_sim.cpp
  src/api_app.cpp
  src/inspector.cpp
  src/sourcemap.cpp
  generated/bindings.cpp
  "${NOVA_PRELUDE_GEN}")
nova_configure_target(nova_script)
target_include_directories(nova_script PUBLIC include)
target_link_libraries(nova_script PUBLIC nova_core nova_platform nova_gpu nova_v8 PRIVATE manifold nova_json nova_dstorage nova_asset nova_physics nova_nav nova_anim nova_ui nova_audio)
target_link_libraries(nova_script PRIVATE ws2_32 bcrypt)
