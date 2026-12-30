# SPDX-License-Identifier: AGPL-3.0-or-later
# ygopro-core with the patches of this folder: ocgbridge_patch_core(<source dir> <out var>) copies the
# files they change to the build folder, patches the copies and sets <out var> to that folder. The
# source is only read, so a second configure, a shared source folder and a checkout of your own
# (FETCHCONTENT_SOURCE_DIR_OCGCORE) are all the same to it. A patch that does not fit stops the configure.
set(OCGBRIDGE_CORE_PATCHES "${CMAKE_CURRENT_LIST_DIR}/lent-effects.patch")
set(OCGBRIDGE_CORE_PATCHED_FILES card.cpp field.cpp)

function(ocgbridge_patch_core source out)
    find_package(Git REQUIRED)
    set(work "${CMAKE_CURRENT_BINARY_DIR}/ygopro-core-patching")
    set(dest "${CMAKE_CURRENT_BINARY_DIR}/ygopro-core-patched")
    file(REMOVE_RECURSE "${work}")
    file(MAKE_DIRECTORY "${work}" "${dest}")
    foreach(name IN LISTS OCGBRIDGE_CORE_PATCHED_FILES)
        file(COPY "${source}/${name}" DESTINATION "${work}")
        set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${source}/${name}")
    endforeach()
    foreach(patch IN LISTS OCGBRIDGE_CORE_PATCHES)
        set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${patch}")
        # The ceiling keeps git from taking the build folder for a part of a repository around it: it
        # would then pass over every file and say nothing.
        get_filename_component(real "${work}" REALPATH)
        get_filename_component(above "${real}" DIRECTORY)
        execute_process(
            COMMAND "${CMAKE_COMMAND}" -E env --unset=GIT_DIR --unset=GIT_WORK_TREE "GIT_CEILING_DIRECTORIES=${above}"
                    "${GIT_EXECUTABLE}" apply --whitespace=nowarn "${patch}"
            WORKING_DIRECTORY "${real}" RESULT_VARIABLE failed ERROR_VARIABLE why)
        if(failed)
            message(FATAL_ERROR "ygopro-core at ${source}: ${patch} does not fit.\n${why}"
                "It is made for the commit pinned in CMakeLists.txt. -DOCGBRIDGE_PATCH_CORE=OFF builds the core as it is.")
        endif()
    endforeach()
    foreach(name IN LISTS OCGBRIDGE_CORE_PATCHED_FILES)
        file(SHA256 "${source}/${name}" before)
        file(SHA256 "${work}/${name}" after)
        if(before STREQUAL after)
            message(FATAL_ERROR "ygopro-core at ${source}: the patches left ${name} as it was")
        endif()
        # Written only when it differs: a second configure compiles nothing again.
        execute_process(COMMAND "${CMAKE_COMMAND}" -E copy_if_different "${work}/${name}" "${dest}/${name}" RESULT_VARIABLE failed)
        if(failed)
            message(FATAL_ERROR "ygopro-core: ${dest}/${name} could not be written")
        endif()
    endforeach()
    file(REMOVE_RECURSE "${work}")
    list(JOIN OCGBRIDGE_CORE_PATCHED_FILES ", " names)
    message(STATUS "ygopro-core: ${names} patched, from ${source}")
    set(${out} "${dest}" PARENT_SCOPE)
endfunction()
