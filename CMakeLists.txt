cmake_minimum_required(VERSION 3.28)
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/VERSION")
file(READ "${CMAKE_CURRENT_SOURCE_DIR}/VERSION" NOVA_RELEASE_VERSION)
string(STRIP "${NOVA_RELEASE_VERSION}" NOVA_RELEASE_VERSION)
if(NOT NOVA_RELEASE_VERSION MATCHES "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$")
  message(FATAL_ERROR "VERSION must contain a numeric semantic version (major.minor.patch).")
endif()
project(nova VERSION ${NOVA_RELEASE_VERSION} LANGUAGES CXX)

if(NOT WIN32 OR NOT MSVC)
  message(FATAL_ERROR "nova supports Windows + MSVC only (PLAN section 2.1).")
endif()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")
# Static CRT so players need no VC++ redistributable (PLAN section 2.4).
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

# Build configurations (PLAN section 3.11). Single-config generator: CMAKE_BUILD_TYPE selects one.
set(NOVA_CONFIGS Debug Dev Profile Shipping Asan)
if(NOT CMAKE_BUILD_TYPE IN_LIST NOVA_CONFIGS)
  message(FATAL_ERROR "CMAKE_BUILD_TYPE must be one of ${NOVA_CONFIGS}; use `cmake --preset <debug|dev|profile|shipping|asan>`.")
endif()
set(CMAKE_CXX_FLAGS_DEBUG     "/Od /Zi")
set(CMAKE_CXX_FLAGS_DEV       "/O2 /Zi")
set(CMAKE_CXX_FLAGS_PROFILE   "/O2 /Zi")
set(CMAKE_CXX_FLAGS_SHIPPING  "/O2 /GL /Zi")
# Asan: a Dev build instrumented with AddressSanitizer (PLAN section 11.4); it builds the same code, nova_tests runs under it (build/asan/bin/nova_tests.exe).
set(CMAKE_CXX_FLAGS_ASAN      "/O1 /Zi /fsanitize=address")
set(CMAKE_C_FLAGS_ASAN        "/O1 /Zi /fsanitize=address")
set(CMAKE_EXE_LINKER_FLAGS_DEBUG     "/DEBUG")
set(CMAKE_EXE_LINKER_FLAGS_DEV       "/DEBUG")
set(CMAKE_EXE_LINKER_FLAGS_PROFILE   "/DEBUG")
set(CMAKE_EXE_LINKER_FLAGS_ASAN      "/DEBUG /INCREMENTAL:NO")
# The PDB is written for offline symbolization of crash reports (nova crash symbolize) and is never part of a package.
set(CMAKE_EXE_LINKER_FLAGS_SHIPPING  "/LTCG /DEBUG /OPT:REF /OPT:ICF")

string(TOUPPER "${CMAKE_BUILD_TYPE}" NOVA_CONFIG_UPPER)

# Applies engine-owned compile settings. Third-party code must NOT use this: only nova targets get /W4 /WX (PLAN section 13.1).
function(nova_configure_target target)
  target_compile_options(${target} PRIVATE /W4 /WX /permissive- /Zc:__cplusplus /utf-8 /MP)
  target_compile_definitions(${target} PRIVATE
    NOVA_CONFIG_${NOVA_CONFIG_UPPER}
    $<$<CONFIG:Asan>:NOVA_CONFIG_DEV>
    WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE _CRT_SECURE_NO_WARNINGS)
  target_link_options(${target} PRIVATE /WX)
endfunction()

# Sources are UTF-8 everywhere (the machine's ANSI code page is not).
add_compile_options(/utf-8)

add_subdirectory(third_party)

# Engine modules, in layer order, from the single source of truth engine/modules.json.
file(READ "${CMAKE_SOURCE_DIR}/engine/modules.json" NOVA_MODULES_JSON)
string(JSON NOVA_MODULE_COUNT LENGTH "${NOVA_MODULES_JSON}" modules)
math(EXPR NOVA_LAST "${NOVA_MODULE_COUNT} - 1")
foreach(i RANGE ${NOVA_LAST})
  string(JSON NOVA_MODULE GET "${NOVA_MODULES_JSON}" modules ${i} name)
  if(EXISTS "${CMAKE_SOURCE_DIR}/engine/${NOVA_MODULE}/CMakeLists.txt")
    add_subdirectory(engine/${NOVA_MODULE})
  endif()
endforeach()
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${CMAKE_SOURCE_DIR}/engine/modules.json")

add_subdirectory(tools/probe)
add_subdirectory(tools/flip)
add_subdirectory(tools/mp4)
add_subdirectory(tests)
