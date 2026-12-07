# Programs that need Windows or macOS

Most recipes in this directory build and run in a Linux container. A program that only exists for Windows or macOS cannot run there. Its recipe names a GitHub-hosted `runner` in place of an `image_target`, and the weekly workflow builds and runs the program on that runner.

| Program | Roles | Runner | What runs |
| --- | --- | --- | --- |
| `abdulkadirozyurt_srtla-windows` | sender, receiver | `windows-2025` | The project's two programs, built with the MinGW gcc of the runner image |
| `eerimoq_moblin` | sender, receiver | `macos-26` | The SRTLA client and server sources of the app, compiled unchanged into two small command-line programs. The sender's links are relay links |

## How these runs differ

- There is no network namespace and no container. The runner starts the trials with `CONFORMANCE_NETWORK=host` and uses the loopback of the virtual machine, which GitHub creates for the job and discards afterwards.
- The program runs as the same user as the test runner, with network access. The Linux shards give it a separate user, read-only mounts and no network. A program here has the rights of its job. It could change its own result. Each such program has a job of its own, and the final job takes from a job only the rows of that job's program. The final job also replaces a results artifact that an earlier job uploaded under its name, so take results only from a run whose final job uploaded them. A run with `reuse_run_id` checks that for its source.
- The job could still write to the other artifacts of the run and to the Actions cache, which holds the GStreamer runtime image of the Linux shards. These jobs start only after a lookup has found that image in the cache, and an entry that exists cannot be replaced. Without the image there, they do not start and their programs are listed as not run. That leaves an entry under a key that does not exist yet, which a later change to the image files would use. Read what a commit builds and runs before you pin it for one of these runners.
- The compiler comes with the runner image and is not pinned. `receipt.json` in the build output names the image and the compiler version. A new image can change a result or break the build without a change in this repository.
- When the build or the trials of such a program fail, the weekly run still succeeds. Its job is shown as failed in the run's list of jobs. The program is listed under `not_run` in `reuse.json` and in the run summary, and its rows are missing from `results.json`. A missing result in a Linux shard fails the run.
- When GitHub cannot assign a runner, it cancels the job after about 15 minutes and marks the whole run as failed. The final job still uploads the results of the other programs and lists the program as not run.
- The two roles of a program share the loopback of the runner, so they run one after the other. Allow about 80 minutes for a program with both roles.
- macOS answers only `127.0.0.1` on its loopback interface. `scripts/host-loopback.sh` adds the other addresses the suite binds. Windows needs no change.
- The runner finds a receiver's UDP port with `netstat`, where Linux reads `/proc/net/udp`.
- The macOS runner stalls the test runner now and then. The suite discards an attempt with such a stall and runs it again, as it does in the Linux shards. It happens more often here, and not at all in the Windows runs so far.

The weekly artifact has `runners.json` next to `results.json`. It names every program in the results that ran this way, with its runner. Treat a row of such a program as a result for the program on that runner image.

## Run the trials

On a Windows or macOS machine of your own, with Node from `.node-version`, bash and the compiler the recipe names:

```sh
export CONFORMANCE_NETWORK=host
scripts/host-loopback.sh   # macOS only
node scripts/namespace-probe.ts
node programs/native.ts build abdulkadirozyurt_srtla-windows --out "$TMPDIR/build"
node programs/native.ts trial abdulkadirozyurt_srtla-windows sender --out "$TMPDIR/build" \
  --repository https://github.com/OWNER/REPOSITORY
```

Add `--case NAME` to `trial` for a short run of named cases. The packet receipts of a run go to `receipts-<role>` in the build folder, and those of a later run with the same build to `receipts-<role>-2` and so on. Use a machine that runs nothing else. The build runs the program's build with network access, and the trials run the program without a sandbox.

The weekly workflow runs both roles and writes the result shard that the final job merges:

```sh
GITHUB_REPOSITORY=OWNER/REPOSITORY node scripts/ci-run-native.ts \
  "$TMPDIR/build" "$TMPDIR/results" abdulkadirozyurt_srtla-windows
```

Without such a machine, start the weekly workflow by hand in your fork. With `reuse_run_id` it runs only the programs whose inputs changed.

## Add a program

Follow [Add a program](README.md#add-a-program), with these differences:

1. In `program.json`, name the `runner` in place of `image_target`. Only a GitHub-hosted Windows or macOS label is accepted, such as `windows-2025` or `macos-26`. Set `toolchain_version` to the command that prints the compiler's version, as an array.
2. `build.sh` runs in the checked-out source with the runner's own bash. It gets `RECIPE` (its directory), `WORK` (a scratch directory), `OUT` (the artifact directory), `SOURCE_COMMIT` and `JOBS`. Source `"$RECIPES/native.sh"` and use `install_binary <file> <path under OUT>`.
3. In each start profile, the first `argv` entry must be `{artifact_dir}/` followed by the declared artifact.
4. The weekly planner gives the program a shard of its own after the Linux shards. `.github/workflows/weekly.yml` names the shards 6 to 9 for these programs. For one more, add a `shard_N` line to the `native` job and a `SHARD_N` line to the `results` job. `node --test` fails until both are there.

## The Moblin recipe

Moblin is an iOS app. Its SRTLA client and server are a handful of Swift files that use Apple's Network framework, which macOS also has. The build compiles these files unchanged, together with the app's own timer, lock, logger and byte writer:

- `Moblin/Media/Srtla/Common/`
- for the receiver, `Moblin/Media/Srtla/Server/` without `SrtServer.swift` and `SrtServerClient.swift`, and `Moblin/Media/HaishinKit/Util/Atomic.swift`, `BitrateStats.swift`, `ByteWriter.swift` and `Extension/ExpressibleByIntegerLiteral+Extension.swift`
- for the sender, `Moblin/Media/Srtla/Client/` and `Moblin/Various/Network/DnsLookup.swift`
- `Moblin/Various/SimpleTimer.swift`, `Moblin/Various/Logger.swift`

Three app-wide files hold small helpers the SRTLA code calls, such as the byte accessors of `Data`, and they need the whole app to compile. `extract.ts` copies the named helpers out of them at build time, and `source_locks` pins the three files. `build.sh` lists every helper it takes.

`host/` is the part that is not Moblin.

### Receiver

`ServerApp.swift` and `Server.swift` hold a settings object, a stand-in for the app's SRT server, and `main`. In the app the SRTLA server forwards to its own SRT server on the SRTLA port plus one. The stand-in forwards to the suite's SRT endpoint instead.

### Sender

`ClientApp.swift` holds the settings types the client is created with. `Client.swift` creates the client with the settings of a new SRTLA stream in the app, hands it the suite's SRT packets where the app has its own SRT sender, and starts it again five seconds after it reports an error, as the app does.

The client opens one link on every network interface that the system reports as cellular, Wi-Fi or wired Ethernet, and it binds each link to its interface. On the runner that is one Ethernet interface, and a link bound to it cannot reach a loopback address. So that link never connects and never sends, and the suite sees nothing from it.

The links the suite sees are relay links. In the app a relay is a second device running Moblin in relay mode (Moblink): the streamer asks it for a tunnel, the relay answers with a UDP port, and the client adds that port as one more link. `Relay.swift` stands in for the relays. It opens one tunnel per link address of the suite, forwards every datagram unchanged between the tunnel port and the destination, and sends from the link address. The client code that registers a link, sends keepalives, chooses a link for a packet and tracks its window is the same for a relay link and an interface link. Two things differ: a relay link has no interface, and when it times out the client asks for a new tunnel where an interface link reconnects by itself. `Client.swift` answers that request the way the app's relay code does, by removing the link and adding a new tunnel.

Read a sender result as a result for Moblin's SRTLA client over relay links.
