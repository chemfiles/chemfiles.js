cmake_minimum_required(VERSION 3.16)
project(chemfiles.js CXX)

if(NOT EMSCRIPTEN)
    message(FATAL_ERROR "This CMakeFiles.txt is intended for use with emscripten: run `emcmake cmake .`")
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

cmake_policy(VERSION 3.16)

message(STATUS "Compiling the C++ library to WASM, this can take a while")

if (${CMAKE_CURRENT_SOURCE_DIR} STREQUAL ${CMAKE_SOURCE_DIR})
    if("${CMAKE_BUILD_TYPE}" STREQUAL "" AND "${CMAKE_CONFIGURATION_TYPES}" STREQUAL "")
        message(STATUS "Setting build type to 'release' as none was specified.")
        set(CMAKE_BUILD_TYPE "release"
            CACHE STRING
            "Choose the type of build, options are: none(CMAKE_CXX_FLAGS or CMAKE_C_FLAGS used) debug release relwithdebinfo minsizerel."
        FORCE)
        set_property(CACHE CMAKE_BUILD_TYPE PROPERTY STRINGS release debug relwithdebuginfo minsizerel none)
    endif()
endif()

# The bundled msgpack-c (via mmtf-cpp) uses std::remove_volatile after including only
# <memory>/<tuple>, which the current emscripten libc++ no longer provides transitively.
set(CMAKE_CXX_FLAGS "-fexceptions -include type_traits")

# Debug-specific flags
set(CMAKE_CXX_FLAGS_DEBUG "-O0")
set(CMAKE_C_FLAGS_DEBUG "-O0")
set(CHEMFILES_LINKER_FLAGS_DEBUG "${CHEMFILES_LINKER_FLAGS_DEBUG} -s STACK_OVERFLOW_CHECK=1")
set(CHEMFILES_LINKER_FLAGS_DEBUG "${CHEMFILES_LINKER_FLAGS_DEBUG} -s SAFE_HEAP=1")

# Release-specific flags
set(CMAKE_CXX_FLAGS_RELEASE "-Oz -flto")
set(CMAKE_C_FLAGS_RELEASE "-Oz -flto")
set(CHEMFILES_LINKER_FLAGS_RELEASE "${CHEMFILES_LINKER_FLAGS_RELEASE} -s ASSERTIONS=0")
set(CHEMFILES_LINKER_FLAGS_RELEASE "${CHEMFILES_LINKER_FLAGS_RELEASE} -s EVAL_CTORS=1")

# Default flags
set(CHEMFILES_LINKER_FLAGS "-s ALLOW_MEMORY_GROWTH=1")
set(CHEMFILES_LINKER_FLAGS "${CHEMFILES_LINKER_FLAGS} -s ALLOW_TABLE_GROWTH=1")
set(CHEMFILES_LINKER_FLAGS "${CHEMFILES_LINKER_FLAGS} -s SINGLE_FILE=1")

set(CMAKE_EXE_LINKER_FLAGS "${CMAKE_EXE_LINKER_FLAGS} ${CHEMFILES_LINKER_FLAGS}")
set(CMAKE_EXE_LINKER_FLAGS_DEBUG "${CMAKE_EXE_LINKER_FLAGS_DEBUG} ${CHEMFILES_LINKER_FLAGS_DEBUG}")
set(CMAKE_EXE_LINKER_FLAGS_RELEASE "${CMAKE_EXE_LINKER_FLAGS_RELEASE} ${CHEMFILES_LINKER_FLAGS_RELEASE}")

# Setup chemfiles build
if(EXISTS "${PROJECT_SOURCE_DIR}/chemfiles/CMakeLists.txt")
    add_subdirectory(chemfiles)
else()
    message(FATAL_ERROR "Missing the chemfiles library. Please run `git submodule update --init`.")
endif()

# emscripten defines __unix__, which makes chemfiles use mmap for binary files
# (TRR, XTC, DCD, ...). Emscripten emulates mmap by allocating and syncing the
# whole 100MiB mapping, so use the stdio implementation instead.
target_compile_options(chemfiles_objects PRIVATE -U__unix__)

include(src/libchemfiles/exported.cmake)
add_executable(libchemfiles src/libchemfiles/main.cpp)
target_link_libraries(libchemfiles chemfiles)

set(LIBCHEMFILES_LINKER_FLAGS "${LIBCHEMFILES_LINKER_FLAGS} -s EXPORT_NAME='loadChemfiles'")
set(LIBCHEMFILES_LINKER_FLAGS "${LIBCHEMFILES_LINKER_FLAGS} -s NODERAWFS=1 -s MODULARIZE=1 -s EXIT_RUNTIME=1")
set(LIBCHEMFILES_LINKER_FLAGS "${LIBCHEMFILES_LINKER_FLAGS} -s WASM_BIGINT=0")
# use the same stack size as emscripten < 3.1.27 (the default is now 64KiB).
# Large result arrays (selection matches, bonds, ...) are allocated on the heap
# by the TypeScript code (see src/stack.ts)
set(LIBCHEMFILES_LINKER_FLAGS "${LIBCHEMFILES_LINKER_FLAGS} -s STACK_SIZE=5MB")
set(LIBCHEMFILES_LINKER_FLAGS "${LIBCHEMFILES_LINKER_FLAGS} --minify 0")

set(LIBCHEMFILES_LINKER_FLAGS "${LIBCHEMFILES_LINKER_FLAGS} -s EXPORTED_FUNCTIONS=\"[${EXPORTED_FUNCTIONS}]\"")
set(LIBCHEMFILES_LINKER_FLAGS "${LIBCHEMFILES_LINKER_FLAGS} -s EXPORTED_RUNTIME_METHODS=\"[${EXPORTED_RUNTIME_METHODS}]\"")

set_target_properties(libchemfiles PROPERTIES LINK_FLAGS "${LIBCHEMFILES_LINKER_FLAGS}")
# WORKERFS allows reading File/Blob objects without copying them in web workers
target_link_libraries(libchemfiles nodefs.js workerfs.js)

# Helper executable for getting size of chemfiles types
add_executable(sizeof src/libchemfiles/sizeof.cpp)
set_target_properties(sizeof
    PROPERTIES LINK_FLAGS "-s EXPORTED_FUNCTIONS=\"['_main']\""
)
target_link_libraries(sizeof chemfiles)
