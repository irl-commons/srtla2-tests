# Pinned SRTLA program builds

Use x86-64 Ubuntu 24.04 with Docker BuildKit and Node 26.13.1. The recipes use shell tools already present on the runner. Run the TypeScript files directly with Node.

```sh
node programs/build.ts all --out "$RUNNER_TEMP/program-builds"
node programs/build.ts BELABOX_srtla --key
node programs/heads.ts
```

## Builds and pins

Each build fetches a pinned public source commit in a fresh container and checks the profile's UDP binds. The Dockerfile pins the base images, toolchains and Ubuntu package snapshot. The build verifies the source lock files and uses the committed dependency locks. Each patch is under the licence of the program it changes.

## Local output

The build writes `<out>/index.json`. Its keys are program IDs. Each entry gives the commit, the artifact directory relative to the index, the matching runtime image ID and the recipe digest. The artifact directory contains `receipt.json` with timings, sizes and SHA-256 digests. The cache key combines the commit and a digest of the recipe and shared build inputs.

## Workflow check

On GitHub Actions, the builder checks the current build job before building. It rejects standard artifact upload, cache-save and image-push steps in that job. Run the check locally with `node programs/check-workflow.ts .github/workflows/build.yml build-job`. Build outputs stay on the runner.

## Start a profile

Read `artifact_dir` and `image_id` from the index. Mount the indicated artifact directory and the recipe directory read-only into the image, and give the process fresh writable scratch. Docker's `--network none` gives a loopback-only namespace. For a peer in the same loopback namespace, use `--network container:<namespace-holder>` in place of `--network none`.

```sh
docker run --rm --init --network none \
  --mount "type=bind,source=$programs_dir,target=/recipes,readonly" \
  --mount "type=bind,source=$artifact_dir,target=/out,readonly" \
  "$image_id" node /recipes/launch.ts /recipes/BELABOX_srtla/start.sender.json /out \
  --scratch /tmp/sender --set host=127.0.0.1 --set listen_port=5000 \
  --set input_port=5001 --set endpoint_port=6000 --set link_a=127.0.0.2 \
  --set link_b=127.0.0.3 --set links=2
```

The launcher passes stdout and stderr through and forwards termination to the program's process group. Set `links` to `1` or `2`. Set `endpoint_port` to the program's SRT listen port for an internal endpoint or the peer's port for an external endpoint. The yannismate bind check starts a local SRT peer using the image's pinned `srt-tools`.

## Check current heads

`heads.ts` prints each pin, the public default branch, its current head and the check time. Pin updates also need a review of the affected source locks and patches.
