# Pinned SRTLA program builds

Use x86-64 Ubuntu 24.04 with Docker BuildKit and Node 26.13.1. The recipes use shell tools already present on the runner. Run the TypeScript files directly with Node.

A program that only exists for Windows or macOS builds and runs on such a runner. Its recipe is in this directory too. See [Programs that need Windows or macOS](native.md). `build.ts all` leaves those recipes out.

```sh
node programs/build.ts all --out "$RUNNER_TEMP/program-builds"
node programs/build.ts BELABOX_srtla --key
node programs/heads.ts
```

## Add a program

Use [the BELABOX recipe](BELABOX_srtla/) as an example. Create `programs/<name>/` and use the directory name as the program ID.

1. In `programs/<name>/program.json`, set the public Git `source`, full 40-character `commit`, licence, and `toolchain`. Choose an `image_target` defined in `programs/Dockerfile`. For a program that needs Windows or macOS, name a `runner` in its place and follow [native.md](native.md). List the supported roles in `role`. In `profiles`, map each role to its startup file and its artifact path under `/out`. Add the same ID, comma-separated roles, and commit to `spec/program-ids.txt`. The weekly planner (`scripts/ci-plan.ts`) finds your program through its `program.json`.
2. In `programs/<name>/build.sh`, build from the checked-out source and write the artifacts to the declared paths under `/out`. List patches as `{ "file": "name.patch" }` entries in `program.json` and keep them in the program directory. Before running `build.sh`, `programs/build-in-container.ts` checks the hashes in `source_locks` and any `submodules` pins, then applies the patches. Use `{}` when there are no source locks and `[]` when there are no patches.
3. Add `start.sender.json`, `start.receiver.json`, or both. Set `argv` and the expected `udp_bind` ports. Use the artifact, address, and port placeholders in `programs/launch.ts`. If the program needs environment variables or a generated config file at startup, put them in the profile. A receiver that ends SRT itself sets `srt_endpoint` to `internal`. If it also accepts SRT data only on a connection it accepted, set `srt_session` with a `streamid` it accepts, and the suite opens one SRT connection per group after REG3.

Run the build and trials from the repository root as a non-root user with Docker access. Set `program` to the new ID and `OWNER/REPOSITORY` to your GitHub test repository. `programs/build.ts` checks UDP binds and writes the build index. `scripts/ci-run.ts` then tests the listed roles from that index and writes a local result shard with a checksum.

```sh
program=YOUR_PROGRAM_ID
out=$(mktemp -d)
node programs/build.ts "$program" --out "$out/build"
GITHUB_REPOSITORY=OWNER/REPOSITORY node scripts/ci-run.ts \
  "$out/build/index.json" "$out/results" "$program"
(cd "$out/results" && sha256sum --check shard.json.sha256)
```

Run the checks from `.github/workflows/checks.yml` and the [workflow upload gate](#workflow-check).

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
node --test
CONFORMANCE_NETNS_MODE=sudo scripts/netns.sh node scripts/namespace-probe.ts
```

In the PR, give the source URL, the commit and the roles. Explain why each patch is needed, and briefly summarize your local build and trial. Include the recipe, the profiles, your line in `spec/program-ids.txt`, and any required locks. Do not commit generated binaries or raw receipts.

## Builds and pins

Each build fetches a pinned public source commit in a fresh container and checks the profile's UDP binds. The Dockerfile pins the base images, toolchains and Ubuntu package snapshot. The build verifies the source lock files and uses the committed dependency locks. Each patch is under the licence of the program it changes.

## Local output

The build writes `<out>/index.json`. Its keys are program IDs. Each entry gives the commit, the artifact directory relative to the index, the matching runtime image ID and the recipe digest. The artifact directory contains `receipt.json` with timings, sizes and SHA-256 digests. The cache key combines the commit and a digest of the recipe and shared build inputs.

## Workflow check

On GitHub Actions, the builder checks the current build job before building. It rejects standard artifact upload, cache-save and image-push steps in that job. The one exception is the exact step that uploads the packet receipts, which the host writes from the test runner's report. Run the check locally with `node programs/check-workflow.ts .github/workflows/weekly.yml conformance`. The job for Windows and macOS programs has the same check, with `native` as the job. Build outputs stay on the runner.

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
