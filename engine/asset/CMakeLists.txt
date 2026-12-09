add_library(nova_asset STATIC
  src/image.cpp
  src/bcn.cpp
  src/texture_cook.cpp
  src/cook_gltf.cpp
  src/vgeo_build.cpp
  src/vgeo_file.cpp
  src/vgeo_codec.cpp
  src/vgeo_procedural.cpp
  src/vtex_file.cpp
  src/vtex_procedural.cpp)
nova_configure_target(nova_asset)
target_include_directories(nova_asset PUBLIC include)
target_link_libraries(nova_asset PUBLIC nova_core PRIVATE nova_json nova_meshopt nova_dstorage)
# stb_image with every format (the one in nova_core only reads PNG); static so the two implementations do not clash.
target_include_directories(nova_asset PRIVATE ${CMAKE_SOURCE_DIR}/third_party/stb)
