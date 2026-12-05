add_library(nova_asset STATIC
  src/image.cpp
  src/cook_gltf.cpp)
nova_configure_target(nova_asset)
target_include_directories(nova_asset PUBLIC include)
target_link_libraries(nova_asset PUBLIC nova_core PRIVATE nova_json)
# stb_image with every format (the one in nova_core only reads PNG); static so the two implementations do not clash.
target_include_directories(nova_asset PRIVATE ${CMAKE_SOURCE_DIR}/third_party/stb)
