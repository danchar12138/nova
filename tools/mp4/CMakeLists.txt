add_executable(nova_mp4 main.cpp)
nova_configure_target(nova_mp4)
target_link_libraries(nova_mp4 PRIVATE nova_core mfplat mfreadwrite mfuuid ole32 mf)
