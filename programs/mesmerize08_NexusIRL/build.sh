#!/usr/bin/env bash
source /recipes/common.sh
java -version
cp /recipes/mesmerize08_NexusIRL/verification-metadata.xml gradle/
while IFS= read -r -d '' lock; do
    install -D -m 644 "$lock" "${lock#/recipes/mesmerize08_NexusIRL/locks/}"
done < <(find /recipes/mesmerize08_NexusIRL/locks -type f -name gradle.lockfile -print0)
bash /recipes/mesmerize08_NexusIRL/gradle-retry.sh --no-daemon --no-build-cache --max-workers "$JOBS" \
    -Dorg.gradle.parallel=false -Dorg.gradle.jvmargs=-Xmx1536m -Pkotlin.compiler.execution.strategy=in-process \
    :tools:srtla-receiver:installDist
cp -a tools/srtla-receiver/build/install/srtla-receiver /out/app
