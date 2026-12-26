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
  generated/bindings.cpp)
nova_configure_target(nova_script)
target_include_directories(nova_script PUBLIC include)
target_link_libraries(nova_script PUBLIC nova_core nova_platform nova_gpu nova_v8 PRIVATE manifold nova_json nova_dstorage nova_asset nova_physics nova_nav nova_anim nova_ui nova_audio)
target_link_libraries(nova_script PRIVATE ws2_32 bcrypt)
