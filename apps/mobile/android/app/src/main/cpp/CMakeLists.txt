cmake_minimum_required(VERSION 3.22.1)
project(axnpty C)

add_library(axnpty SHARED pty.c)

find_library(log-lib log)
target_link_libraries(axnpty ${log-lib})
