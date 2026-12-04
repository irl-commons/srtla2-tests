#!/usr/bin/env bash
source /recipes/common.sh
use_rust
build_rust
install_binary target/release/srtla_rec bin/srtla_rec
