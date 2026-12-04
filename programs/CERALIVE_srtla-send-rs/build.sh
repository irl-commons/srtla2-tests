#!/usr/bin/env bash
source /recipes/common.sh
use_rust
build_rust --bin srtla_send
install_binary target/release/srtla_send bin/srtla_send
