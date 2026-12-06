# Programs that need Windows or macOS

The recipes in `programs/` build and run in a Linux container. A program that only exists for Windows or macOS cannot run there. The recipes in this directory build such a program on a GitHub-hosted Windows or macOS runner and run its trials on that runner.

| Program | Roles | Runner | What runs |
| --- | --- | --- | --- |
| `abdulkadirozyurt_srtla-windows` | sender, receiver | `windows-2025` | The project's two programs, built with the MinGW gcc of the runner image |
| `eerimoq_moblin` | receiver | `macos-26` | The SRTLA server sources of the app, compiled unchanged into a small command-line program |

## How these runs differ

- There is no network namespace and no container. The runner starts the trials with `CONFORMANCE_NETWORK=host` and uses the loopback of the virtual machine, which GitHub creates for the job and discards afterwards.
- The program runs as the same user as the test runner. The Linux workflow gives it a separate user, read-only mounts and no network.
- macOS answers only `127.0.0.1` on its loopback interface. `scripts/host-loopback.sh` adds the other addresses the suite binds. Windows needs no change.
- The runner finds a receiver's UDP port with `netstat`, where Linux reads `/proc/net/udp`.
- The results are not part of the weekly artifact. Each job uploads its report and its packet receipts as `native-<program>-<role>-<attempt>`.

Treat a result from here as a result for the program on that runner image. It does not replace a row from the Linux workflow.

## Run the trials

Start the `Native trials` workflow by hand. Leave `cases` empty for the full suite, or name cases for a short trial. On a Windows or macOS machine of your own, with Node from `.node-version`, bash and the compiler the recipe names:

```sh
export CONFORMANCE_NETWORK=host
scripts/host-loopback.sh   # macOS only
node scripts/namespace-probe.ts
node native/run.ts build abdulkadirozyurt_srtla-windows --out "$TMPDIR/native"
node native/run.ts trial abdulkadirozyurt_srtla-windows sender --out "$TMPDIR/native" \
  --repository https://github.com/OWNER/REPOSITORY
```

Use a machine that runs nothing else. The build runs the program's build with network access, and the trials run the program without a sandbox.

## Add a program

Create `native/<name>/` with the same files as a recipe in `programs/`: `program.json`, `build.sh` and one start profile per role. The program ID, roles and commit must match `spec/program-ids.txt`.

1. In `program.json`, name the `runner` label the recipe is written for in place of `image_target`.
2. `build.sh` runs in the checked-out source with the runner's own bash. It gets `RECIPE` (its directory), `WORK` (a scratch directory), `OUT` (the artifact directory), `SOURCE_COMMIT` and `JOBS`. Source `"$RECIPES/common.sh"` and use `install_binary <file> <path under OUT>`.
3. The start profiles use the placeholders of `programs/launch.ts`. The first `argv` entry must be `{artifact_dir}/` followed by the declared artifact.
4. Add the program, role and runner to the matrix in `.github/workflows/native.yml`.

## The Moblin recipe

Moblin is an iOS app. Its SRTLA server is a handful of Swift files that use Apple's Network framework, which macOS also has. The build compiles these files unchanged, together with the app's own timer, lock, logger and byte writer:

- `Moblin/Media/Srtla/Common/` and `Moblin/Media/Srtla/Server/` without `SrtServer.swift` and `SrtServerClient.swift`
- `Moblin/Various/SimpleTimer.swift`, `Moblin/Various/Logger.swift`
- `Moblin/Media/HaishinKit/Util/Atomic.swift`, `BitrateStats.swift`, `ByteWriter.swift` and `Extension/ExpressibleByIntegerLiteral+Extension.swift`

Two app-wide files hold the byte accessors the SRTLA code calls, and they need the whole app to compile. `extract.ts` copies the five functions out of them at build time, and `source_locks` pins both files.

`host/` is the part that is not Moblin: a settings object, a stand-in for the app's SRT server, and `main`. In the app the SRTLA server forwards to its own SRT server on the SRTLA port plus one. The stand-in forwards to the suite's SRT endpoint instead.

The sender is not covered yet. It opens one connection per network interface that the system reports as cellular, Wi-Fi or wired Ethernet, and the suite's two links are loopback addresses.
