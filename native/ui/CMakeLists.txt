add_library(nova_ui STATIC
  src/ui.cpp)
nova_configure_target(nova_ui)
target_include_directories(nova_ui PUBLIC include)
target_link_libraries(nova_ui PUBLIC nova_core nova_asset PRIVATE nova_rmlui)
