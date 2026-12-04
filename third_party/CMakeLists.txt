# Third-party code (PLAN section 10). Everything here is built from the source submodules in this directory, with the
# warning flags of the dependency itself: only nova targets use /W4 /WX (see nova_configure_target).

# Dependencies with older cmake_minimum_required must still honour CMAKE_MSVC_RUNTIME_LIBRARY (static CRT).
set(CMAKE_POLICY_DEFAULT_CMP0091 NEW)

# --- SDL3 (static) ---------------------------------------------------------------------------------------------
block(SCOPE_FOR VARIABLES)
  set(SDL_SHARED OFF CACHE BOOL "" FORCE)
  set(SDL_STATIC ON CACHE BOOL "" FORCE)
  set(SDL_TESTS OFF CACHE BOOL "" FORCE)
  set(SDL_TEST_LIBRARY OFF CACHE BOOL "" FORCE)
  set(SDL_INSTALL OFF CACHE BOOL "" FORCE)
  set(SDL_DISABLE_INSTALL ON CACHE BOOL "" FORCE)
  add_subdirectory(sdl EXCLUDE_FROM_ALL)
endblock()

# --- enkiTS ------------------------------------------------------------------------------------------------------
block(SCOPE_FOR VARIABLES)
  set(ENKITS_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
  set(ENKITS_BUILD_C_INTERFACE OFF CACHE BOOL "" FORCE)
  set(ENKITS_BUILD_SHARED OFF CACHE BOOL "" FORCE)
  set(ENKITS_INSTALL OFF CACHE BOOL "" FORCE)
  add_subdirectory(enkits EXCLUDE_FROM_ALL)
endblock()

# --- efsw (static) -----------------------------------------------------------------------------------------------
block(SCOPE_FOR VARIABLES)
  set(BUILD_SHARED_LIBS OFF)
  set(BUILD_STATIC_LIBS ON CACHE BOOL "" FORCE)
  set(BUILD_AGENT OFF CACHE BOOL "" FORCE)
  set(EFSW_INSTALL OFF CACHE BOOL "" FORCE)
  add_subdirectory(efsw EXCLUDE_FROM_ALL)
endblock()

# --- DirectX-Headers and NVRHI (D3D12 backend only) -----------------------------------------------------------
# NVRHI would otherwise download DirectX-Headers at configure time; providing the targets keeps every dependency an
# explicit submodule (ADR 0003).
block(SCOPE_FOR VARIABLES)
  set(DXHEADERS_BUILD_TEST OFF CACHE BOOL "" FORCE)
  set(DXHEADERS_BUILD_GOOGLE_TEST OFF CACHE BOOL "" FORCE)
  set(DXHEADERS_INSTALL OFF CACHE BOOL "" FORCE)
  add_subdirectory(directx-headers EXCLUDE_FROM_ALL)
endblock()

block(SCOPE_FOR VARIABLES)
  set(NVRHI_WITH_VULKAN OFF CACHE BOOL "" FORCE)
  set(NVRHI_WITH_DX12 ON CACHE BOOL "" FORCE)
  set(NVRHI_WITH_VALIDATION ON CACHE BOOL "" FORCE)
  set(NVRHI_WITH_RTXMU OFF CACHE BOOL "" FORCE)
  set(NVRHI_WITH_AFTERMATH OFF CACHE BOOL "" FORCE)
  set(NVRHI_WITH_NVAPI OFF CACHE BOOL "" FORCE)
  set(NVRHI_FETCH_DIRECTX_HEADERS OFF CACHE BOOL "" FORCE)
  set(NVRHI_BUILD_SHARED OFF CACHE BOOL "" FORCE)
  set(NVRHI_INSTALL OFF CACHE BOOL "" FORCE)
  add_subdirectory(nvrhi EXCLUDE_FROM_ALL)
endblock()

# --- nlohmann/json (header only) ---------------------------------------------------------------------------------
add_library(nova_json INTERFACE)
target_include_directories(nova_json SYSTEM INTERFACE json/include)

# --- stb_image_write ---------------------------------------------------------------------------------------------
add_library(nova_stb STATIC glue/stb_impl.cpp)
target_include_directories(nova_stb PUBLIC stb)

# --- Tracy client (instrumentation is compiled in only for the Profile configuration) -------------------------
add_library(nova_tracy STATIC tracy/public/TracyClient.cpp)
target_include_directories(nova_tracy SYSTEM PUBLIC tracy/public)
target_compile_definitions(nova_tracy PUBLIC $<$<CONFIG:Profile>:TRACY_ENABLE>)
target_link_libraries(nova_tracy PUBLIC ws2_32 dbghelp)

# --- D3D12 Agility SDK (downloaded by `nova fetch`) -----------------------------------------------------------
set(NOVA_AGILITY_DIR "${CMAKE_CURRENT_SOURCE_DIR}/_downloads/agility/build/native")
if(NOT EXISTS "${NOVA_AGILITY_DIR}/include/d3d12.h")
  message(FATAL_ERROR "D3D12 Agility SDK not found in third_party/_downloads: run `nova fetch` first.")
endif()
add_library(nova_agility INTERFACE)
# Agility headers must win over the Windows SDK's d3d12.h (same include guard).
target_include_directories(nova_agility BEFORE INTERFACE "${NOVA_AGILITY_DIR}/include")
set(NOVA_AGILITY_BIN_DIR "${NOVA_AGILITY_DIR}/bin/x64" CACHE INTERNAL "")
set(NOVA_AGILITY_SDK_VERSION 621 CACHE INTERNAL "")
