#!/usr/bin/env bash
source /recipes/common.sh
use_rust
build_rust --lib
install_binary target/release/libgstsrtla.so lib/libgstsrtla.so
