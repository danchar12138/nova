add_library(nova_audio STATIC
  src/audio.cpp)
nova_configure_target(nova_audio)
target_include_directories(nova_audio PUBLIC include)
target_link_libraries(nova_audio PUBLIC nova_core PRIVATE nova_miniaudio nova_stb)
