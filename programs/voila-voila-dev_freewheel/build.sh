#!/usr/bin/env bash
source /recipes/common.sh
use_rust
build_rust -p bonding-receiver -p bonding-sender
install_binary target/release/bonding-receiver bin/bonding-receiver
install_binary target/release/bonding-sender bin/bonding-sender
