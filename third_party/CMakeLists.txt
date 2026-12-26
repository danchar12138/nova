# Build from the locked local source archive. Only Nova targets use /W4 /WX.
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
  add_subdirectory(src/sdl EXCLUDE_FROM_ALL)
endblock()

# --- enkiTS ------------------------------------------------------------------------------------------------------
block(SCOPE_FOR VARIABLES)
  set(ENKITS_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
  set(ENKITS_BUILD_C_INTERFACE OFF CACHE BOOL "" FORCE)
  set(ENKITS_BUILD_SHARED OFF CACHE BOOL "" FORCE)
  set(ENKITS_INSTALL OFF CACHE BOOL "" FORCE)
  add_subdirectory(src/enkits EXCLUDE_FROM_ALL)
endblock()

# --- efsw (static) -----------------------------------------------------------------------------------------------
block(SCOPE_FOR VARIABLES)
  set(BUILD_SHARED_LIBS OFF)
  set(BUILD_STATIC_LIBS ON CACHE BOOL "" FORCE)
  set(BUILD_AGENT OFF CACHE BOOL "" FORCE)
  set(EFSW_INSTALL OFF CACHE BOOL "" FORCE)
  add_subdirectory(src/efsw EXCLUDE_FROM_ALL)
endblock()

# --- DirectX-Headers and NVRHI (D3D12 backend only) -----------------------------------------------------------
# Supply DirectX-Headers before NVRHI to prevent upstream downloads.
block(SCOPE_FOR VARIABLES)
  set(DXHEADERS_BUILD_TEST OFF CACHE BOOL "" FORCE)
  set(DXHEADERS_BUILD_GOOGLE_TEST OFF CACHE BOOL "" FORCE)
  set(DXHEADERS_INSTALL OFF CACHE BOOL "" FORCE)
  add_subdirectory(src/directx-headers EXCLUDE_FROM_ALL)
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
  add_subdirectory(src/nvrhi EXCLUDE_FROM_ALL)
endblock()

# --- Jolt Physics (static; ADR 0009) ------------------------------------------------------------------------------
# Cross-platform deterministic floating point, no compute shaders, the debug renderer in every configuration (physics
# visualization is a P6 deliverable), no object streams, no assert/profile build variants.
block(SCOPE_FOR VARIABLES)
  set(CROSS_PLATFORM_DETERMINISTIC ON CACHE BOOL "" FORCE)
  set(INTERPROCEDURAL_OPTIMIZATION OFF CACHE BOOL "" FORCE)
  set(ENABLE_ALL_WARNINGS OFF CACHE BOOL "" FORCE)
  set(ENABLE_INSTALL OFF CACHE BOOL "" FORCE)
  set(ENABLE_OBJECT_STREAM OFF CACHE BOOL "" FORCE)
  set(DEBUG_RENDERER_IN_DISTRIBUTION ON CACHE BOOL "" FORCE)
  set(PROFILER_IN_DEBUG_AND_RELEASE OFF CACHE BOOL "" FORCE)
  set(FLOATING_POINT_EXCEPTIONS_ENABLED OFF CACHE BOOL "" FORCE)
  set(JPH_USE_DX12 OFF CACHE BOOL "" FORCE)
  set(JPH_USE_VK OFF CACHE BOOL "" FORCE)
  set(JPH_USE_MTL OFF CACHE BOOL "" FORCE)
  set(JPH_USE_CPU_COMPUTE OFF CACHE BOOL "" FORCE)
  add_subdirectory(src/jolt/Build EXCLUDE_FROM_ALL)
  # Jolt projects surface velocity onto friction tangents only. Nova submits the mesh at each
  # substep's END pose, so the previous separation is -penetration - normal_surface * dt.
  # Keep the pinned checkout intact and fail configuration if the solver changes underneath us.
  set(contact_file "${CMAKE_CURRENT_SOURCE_DIR}/src/jolt/Jolt/Physics/Constraints/ContactConstraintManager.cpp")
  set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${contact_file}")
  file(READ "${contact_file}" contact_src)
  function(nova_contact_replace before after)
    string(FIND "${contact_src}" "${before}" anchor)
    string(FIND "${contact_src}" "${before}" last REVERSE)
    if(anchor EQUAL -1 OR NOT anchor EQUAL last)
      message(FATAL_ERROR "Recheck Jolt normal surface velocity integration: ${before}")
    endif()
    string(REPLACE "${before}" "${after}" updated "${contact_src}")
    set(contact_src "${updated}" PARENT_SCOPE)
  endfunction()
  nova_contact_replace("float normal_velocity = relative_velocity.Dot(inWorldSpaceNormal);"
    "const float surface = inSettings.mRelativeLinearSurfaceVelocity.Dot(inWorldSpaceNormal);
    float normal_velocity = relative_velocity.Dot(inWorldSpaceNormal) + surface;")
  nova_contact_replace("max(0.0f, -inPenetration / inDeltaTime);" "max(0.0f, -inPenetration / inDeltaTime - surface);")
  nova_contact_replace("inWorldSpaceNormal, normal_velocity_bias);" "inWorldSpaceNormal, normal_velocity_bias + surface);")
  file(CONFIGURE OUTPUT NovaContactConstraintManager.cpp CONTENT "${contact_src}" @ONLY)
  get_target_property(jolt_sources Jolt SOURCES)
  list(FILTER jolt_sources EXCLUDE REGEX "/ContactConstraintManager[.]cpp$")
  set_property(TARGET Jolt PROPERTY SOURCES "${jolt_sources};${CMAKE_CURRENT_BINARY_DIR}/NovaContactConstraintManager.cpp")
endblock()

# --- Recast / Detour / DetourCrowd (static, built from the sources; ADR 0009) ----------------------------------------
file(GLOB NOVA_RECAST_SRC CONFIGURE_DEPENDS src/recast/Recast/Source/*.cpp src/recast/Detour/Source/*.cpp src/recast/DetourCrowd/Source/*.cpp)
add_library(nova_recast STATIC ${NOVA_RECAST_SRC})
target_include_directories(nova_recast SYSTEM PUBLIC src/recast/Recast/Include src/recast/Detour/Include src/recast/DetourCrowd/Include)

# --- FreeType (static, no optional codecs) and RmlUi core with its default FreeType font engine (ADR 0009) ------------------
block(SCOPE_FOR VARIABLES)
  set(FT_DISABLE_ZLIB ON CACHE BOOL "" FORCE)
  set(FT_DISABLE_BZIP2 ON CACHE BOOL "" FORCE)
  set(FT_DISABLE_PNG ON CACHE BOOL "" FORCE)
  set(FT_DISABLE_HARFBUZZ ON CACHE BOOL "" FORCE)
  set(FT_DISABLE_BROTLI ON CACHE BOOL "" FORCE)
  set(BUILD_SHARED_LIBS OFF)
  add_subdirectory(src/freetype EXCLUDE_FROM_ALL)
endblock()
file(GLOB NOVA_RMLUI_SRC CONFIGURE_DEPENDS src/rmlui/Source/Core/*.cpp src/rmlui/Source/Core/Elements/*.cpp src/rmlui/Source/Core/Layout/*.cpp src/rmlui/Source/Core/FontEngineDefault/*.cpp)
# Match Nova's raster samples and half-open scissor edges. Keep the pinned upstream checkout untouched.
set(rml_context "${CMAKE_CURRENT_SOURCE_DIR}/src/rmlui/Source/Core/Context.cpp")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${rml_context}")
file(READ "${rml_context}" context_src)
set(pointer_sample "const Vector2f position(mouse_position);")
set(clip_test "clip_region.Contains(Vector2i(point))")
foreach(anchor IN ITEMS "${pointer_sample}" "${clip_test}")
  string(FIND "${context_src}" "${anchor}" pos)
  if(pos EQUAL -1)
    message(FATAL_ERROR "RmlUi hit testing changed; recheck pixel centers and scissor coverage before building")
  endif()
endforeach()
string(REPLACE "${pointer_sample}" "const Vector2f position = Vector2f(mouse_position) + Vector2f(0.5f, 0.5f);" context_src "${context_src}")
string(REPLACE "${clip_test}" "point.x >= clip_region.Left() && point.x < clip_region.Right() && point.y >= clip_region.Top() && point.y < clip_region.Bottom()" context_src "${context_src}")
file(CONFIGURE OUTPUT NovaRmlContext.cpp CONTENT "${context_src}" @ONLY)
list(REMOVE_ITEM NOVA_RMLUI_SRC "${rml_context}")
add_library(nova_rmlui STATIC ${NOVA_RMLUI_SRC} "${CMAKE_CURRENT_BINARY_DIR}/NovaRmlContext.cpp")
target_include_directories(nova_rmlui SYSTEM PUBLIC src/rmlui/Include)
target_include_directories(nova_rmlui PRIVATE src/rmlui/Source/Core)
target_compile_definitions(nova_rmlui PUBLIC RMLUI_STATIC_LIB PRIVATE RMLUI_FONT_ENGINE_FREETYPE)
target_link_libraries(nova_rmlui PRIVATE freetype)
if(MSVC)
  target_compile_options(nova_rmlui PRIVATE /w)
endif()

# --- meshoptimizer (static; cluster LOD baking, P8) -------------------------------------------------------------------
file(GLOB NOVA_MESHOPT_SRC CONFIGURE_DEPENDS src/meshoptimizer/src/*.cpp)
add_library(nova_meshopt STATIC ${NOVA_MESHOPT_SRC})
target_include_directories(nova_meshopt SYSTEM PUBLIC src/meshoptimizer/src)
if(MSVC)
  target_compile_options(nova_meshopt PRIVATE /w)
endif()

# --- miniaudio (single header; the implementation is compiled here without /WX) ---------------------------------------
add_library(nova_miniaudio STATIC glue/miniaudio_impl.cpp)
target_include_directories(nova_miniaudio SYSTEM PUBLIC src/miniaudio)

# --- nlohmann/json (header only) ---------------------------------------------------------------------------------
add_library(nova_json INTERFACE)
target_include_directories(nova_json SYSTEM INTERFACE src/json/include)

# --- stb_image_write ---------------------------------------------------------------------------------------------
add_library(nova_stb STATIC glue/stb_impl.cpp glue/stb_vorbis_impl.cpp)
target_include_directories(nova_stb PUBLIC src/stb)

# --- Tracy client (instrumentation is compiled in only for the Profile configuration) -------------------------
add_library(nova_tracy STATIC src/tracy/public/TracyClient.cpp)
target_include_directories(nova_tracy SYSTEM PUBLIC src/tracy/public)
target_compile_definitions(nova_tracy PUBLIC $<$<CONFIG:Profile>:TRACY_ENABLE>)
target_link_libraries(nova_tracy PUBLIC ws2_32 dbghelp)

# --- D3D12 Agility SDK (downloaded by `nova fetch`) -----------------------------------------------------------
set(NOVA_AGILITY_DIR "${CMAKE_SOURCE_DIR}/build/dependencies/agility/build/native")
if(NOT EXISTS "${NOVA_AGILITY_DIR}/include/d3d12.h")
  message(FATAL_ERROR "D3D12 Agility SDK not found in build/dependencies: run `nova fetch` first.")
endif()
add_library(nova_agility INTERFACE)
# Agility headers must win over the Windows SDK's d3d12.h (same include guard).
target_include_directories(nova_agility BEFORE INTERFACE "${NOVA_AGILITY_DIR}/include")
set(NOVA_AGILITY_BIN_DIR "${NOVA_AGILITY_DIR}/bin/x64" CACHE INTERNAL "")
set(NOVA_AGILITY_SDK_VERSION 621 CACHE INTERNAL "")

# --- DirectStorage (downloaded by `nova fetch`): headers only; dstorage.dll is loaded at run time and optional ----------------
set(NOVA_DSTORAGE_DIR "${CMAKE_SOURCE_DIR}/build/dependencies/directstorage/native")
if(NOT EXISTS "${NOVA_DSTORAGE_DIR}/include/dstorage.h")
  message(FATAL_ERROR "DirectStorage not found in build/dependencies: run `nova fetch` first.")
endif()
add_library(nova_dstorage INTERFACE)
target_include_directories(nova_dstorage SYSTEM INTERFACE "${NOVA_DSTORAGE_DIR}/include")
target_link_libraries(nova_dstorage INTERFACE nova_agility)
set(NOVA_DSTORAGE_BIN_DIR "${NOVA_DSTORAGE_DIR}/bin/x64" CACHE INTERNAL "")

# --- V8 (prebuilt MSVC v143 component build, downloaded by `nova fetch`) ----------------------------------------
# The package is built with pointer compression and the V8 sandbox: the embedder must define the same macros.
# The V8 DLLs use the dynamic CRT while the engine uses the static one; no CRT-owned object crosses the boundary.
set(NOVA_V8_DIR "${CMAKE_SOURCE_DIR}/build/dependencies/v8")
set(NOVA_V8_REDIST_DIR "${CMAKE_SOURCE_DIR}/build/dependencies/v8-redist/lib/Release")
if(NOT EXISTS "${NOVA_V8_DIR}/include/v8.h")
  message(FATAL_ERROR "V8 not found in build/dependencies: run `nova fetch` first.")
endif()
add_library(nova_v8 INTERFACE)
target_include_directories(nova_v8 SYSTEM INTERFACE "${NOVA_V8_DIR}/include")
target_compile_definitions(nova_v8 INTERFACE V8_31BIT_SMIS_ON_64BIT_ARCH V8_COMPRESS_POINTERS V8_ENABLE_SANDBOX)
target_link_directories(nova_v8 INTERFACE "${NOVA_V8_DIR}/lib/Release")
target_link_libraries(nova_v8 INTERFACE v8.dll.lib v8_libbase.dll.lib v8_libplatform.dll.lib dbghelp winmm shlwapi)

# --- Slang (shader compiler, prebuilt) and DXC (DXIL backend used by Slang) -----------------------------------
set(NOVA_SLANG_DIR "${CMAKE_SOURCE_DIR}/build/dependencies/slang")
set(NOVA_DXC_DIR "${CMAKE_SOURCE_DIR}/build/dependencies/dxc/bin/x64")
if(NOT EXISTS "${NOVA_SLANG_DIR}/include/slang.h" OR NOT EXISTS "${NOVA_DXC_DIR}/dxcompiler.dll")
  message(FATAL_ERROR "Slang or DXC not found in build/dependencies: run `nova fetch` first.")
endif()
add_library(nova_slang INTERFACE)
target_include_directories(nova_slang SYSTEM INTERFACE "${NOVA_SLANG_DIR}/include")
target_link_directories(nova_slang INTERFACE "${NOVA_SLANG_DIR}/lib")
target_link_libraries(nova_slang INTERFACE slang.lib)

# --- NVIDIA Streamline (DLSS, frame generation, Reflex): SDK subset copied into build/dependencies/streamline (ADR 0008) ------------
# Headers for the typed API; the interposer DLL is loaded at run time (native/render). The development DLL set is used for every
# configuration except Shipping, which gets the signed production set.
set(NOVA_STREAMLINE_DIR "${CMAKE_SOURCE_DIR}/build/dependencies/streamline" CACHE INTERNAL "")
if(NOT EXISTS "${NOVA_STREAMLINE_DIR}/include/sl.h")
  message(FATAL_ERROR "Streamline SDK not found in build/dependencies/streamline: run `nova fetch`.")
endif()
add_library(nova_streamline INTERFACE)
target_include_directories(nova_streamline SYSTEM INTERFACE "${NOVA_STREAMLINE_DIR}/include")
function(nova_copy_streamline target)
  add_custom_command(TARGET ${target} POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_directory "${NOVA_STREAMLINE_DIR}/bin/$<IF:$<CONFIG:Shipping>,production,development>" "$<TARGET_FILE_DIR:${target}>"
    # The development DLSS model draws a "do not distribute" watermark into the image: always use the production NGX DLLs.
    COMMAND ${CMAKE_COMMAND} -E copy_if_different "${NOVA_STREAMLINE_DIR}/bin/production/nvngx_dlss.dll" "${NOVA_STREAMLINE_DIR}/bin/production/nvngx_dlssg.dll" "${NOVA_STREAMLINE_DIR}/bin/production/nvngx_dlssd.dll" "$<TARGET_FILE_DIR:${target}>")
endfunction()

# --- AMD FidelityFX ffx-api (FSR 3.1 super resolution for GPUs without DLSS): headers and the two signed DLLs in build/dependencies/fidelityfx (ADR 0008) ---
set(NOVA_FIDELITYFX_DIR "${CMAKE_SOURCE_DIR}/build/dependencies/fidelityfx" CACHE INTERNAL "")
if(NOT EXISTS "${NOVA_FIDELITYFX_DIR}/Kits/FidelityFX/api/include/ffx_api.h")
  message(FATAL_ERROR "FidelityFX ffx-api not found in build/dependencies/fidelityfx: run `nova fetch`.")
endif()
add_library(nova_fidelityfx INTERFACE)
target_include_directories(nova_fidelityfx SYSTEM INTERFACE "${NOVA_FIDELITYFX_DIR}/Kits/FidelityFX/api/include" "${NOVA_FIDELITYFX_DIR}/Kits/FidelityFX/upscalers/include")
function(nova_copy_fidelityfx target)
  add_custom_command(TARGET ${target} POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_if_different "${NOVA_FIDELITYFX_DIR}/bin/amd_fidelityfx_loader_dx12.dll" "${NOVA_FIDELITYFX_DIR}/bin/amd_fidelityfx_upscaler_dx12.dll" "$<TARGET_FILE_DIR:${target}>")
endfunction()

# Runtime DLLs that must sit next to nova.exe / test executables.
set(NOVA_RUNTIME_DLLS_LIST
  "${CMAKE_SOURCE_DIR}/build/dependencies/crt/msvcp140.dll"
  "${CMAKE_SOURCE_DIR}/build/dependencies/crt/msvcp140_atomic_wait.dll"
  "${CMAKE_SOURCE_DIR}/build/dependencies/crt/vcruntime140.dll"
  "${CMAKE_SOURCE_DIR}/build/dependencies/crt/vcruntime140_1.dll"
  "${NOVA_V8_REDIST_DIR}/v8.dll" "${NOVA_V8_REDIST_DIR}/v8_libbase.dll" "${NOVA_V8_REDIST_DIR}/v8_libplatform.dll"
  "${NOVA_V8_REDIST_DIR}/icuuc.dll" "${NOVA_V8_REDIST_DIR}/third_party_icu_icui18n.dll"
  "${NOVA_V8_REDIST_DIR}/third_party_abseil-cpp_absl.dll" "${NOVA_V8_REDIST_DIR}/third_party_zlib.dll"
  "${NOVA_V8_REDIST_DIR}/icudtl.dat"
  "${NOVA_SLANG_DIR}/bin/slang-compiler.dll" "${NOVA_SLANG_DIR}/bin/slang-rt.dll" "${NOVA_SLANG_DIR}/bin/slang.dll"
  "${NOVA_SLANG_DIR}/bin/slang-glsl-module.dll" "${NOVA_SLANG_DIR}/bin/slang-glslang.dll"
  "${NOVA_DXC_DIR}/dxcompiler.dll" "${NOVA_DXC_DIR}/dxil.dll")
set(NOVA_RUNTIME_DLLS "${NOVA_RUNTIME_DLLS_LIST}" CACHE INTERNAL "")
set(NOVA_SLANG_STD_MODULE_DIR "${NOVA_SLANG_DIR}/bin/slang-standard-module-2026.23.1" CACHE INTERNAL "")
function(nova_copy_runtime_dlls target)
  foreach(file IN LISTS NOVA_RUNTIME_DLLS)
    add_custom_command(TARGET ${target} POST_BUILD
      COMMAND ${CMAKE_COMMAND} -E copy_if_different "${file}" "$<TARGET_FILE_DIR:${target}>")
  endforeach()
  add_custom_command(TARGET ${target} POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_directory "${NOVA_SLANG_STD_MODULE_DIR}" "$<TARGET_FILE_DIR:${target}>/slang-standard-module-2026.23.1")
endfunction()

# --- NVIDIA FLIP (BSD-3, single header, vendored: see components.json) -------------------------------------------------
add_library(nova_flip_header INTERFACE)
target_include_directories(nova_flip_header SYSTEM INTERFACE src/flip)

# --- NRD (static, DXIL shaders only; ADR 0012) --------------------------------------------------------------------------
# NRD compiles its HLSL with local ShaderMake and DXC.
block(SCOPE_FOR VARIABLES)
  set(SHADERMAKE_FIND_COMPILERS OFF CACHE BOOL "" FORCE)
  set(SHADERMAKE_FIND_DXC OFF CACHE BOOL "" FORCE)
  set(SHADERMAKE_FIND_DXC_VK OFF CACHE BOOL "" FORCE)
  set(SHADERMAKE_FIND_FXC OFF CACHE BOOL "" FORCE)
  set(SHADERMAKE_TOOL ON CACHE BOOL "" FORCE)
  add_subdirectory(src/shadermake EXCLUDE_FROM_ALL)
  add_subdirectory(src/mathlib EXCLUDE_FROM_ALL)
  set(DXC_PATH "${CMAKE_SOURCE_DIR}/build/dependencies/dxc/bin/x64/dxc.exe" CACHE FILEPATH "" FORCE)
  set(SHADERMAKE_DXC_PATH "${DXC_PATH}" CACHE INTERNAL "" FORCE)
  set(NRD_STATIC_LIBRARY ON CACHE BOOL "" FORCE)
  set(NRD_NORMAL_ENCODING "2" CACHE STRING "" FORCE)      # R10_G10_B10_A2: octahedral normal + roughness (nova/hybrid.slang packs it)
  set(NRD_ROUGHNESS_ENCODING "1" CACHE STRING "" FORCE)   # linear (perceptual) roughness
  set(NRD_EMBEDS_SPIRV_SHADERS OFF CACHE BOOL "" FORCE)
  set(NRD_EMBEDS_DXBC_SHADERS OFF CACHE BOOL "" FORCE)
  set(NRD_EMBEDS_DXIL_SHADERS ON CACHE BOOL "" FORCE)
  set(NRD_SHADERS_PATH "${CMAKE_CURRENT_BINARY_DIR}/nrd_shaders" CACHE STRING "" FORCE)
  add_subdirectory(src/nrd EXCLUDE_FROM_ALL)
endblock()

# --- Manifold (MIT, v3.5.5; ADR 0156) -------------------------------------------------------------------------
block(SCOPE_FOR VARIABLES)
  set(MANIFOLD_CROSS_SECTION OFF CACHE BOOL "" FORCE)
  set(MANIFOLD_TEST OFF CACHE BOOL "" FORCE)
  set(MANIFOLD_PYBIND OFF CACHE BOOL "" FORCE)
  set(MANIFOLD_PAR OFF CACHE BOOL "" FORCE)
  set(MANIFOLD_DOWNLOADS OFF CACHE BOOL "" FORCE)
  set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
  set(MANIFOLD_OPTIMIZED ON CACHE BOOL "" FORCE)
  add_subdirectory(src/manifold EXCLUDE_FROM_ALL)
  set_property(TARGET manifold PROPERTY INTERFACE_INCLUDE_DIRECTORIES "")
  target_include_directories(manifold SYSTEM PUBLIC
    $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/src/manifold/include>
    $<BUILD_INTERFACE:${CMAKE_CURRENT_BINARY_DIR}/src/manifold/include>
    $<INSTALL_INTERFACE:${CMAKE_INSTALL_INCLUDEDIR}>)
endblock()
