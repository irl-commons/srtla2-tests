# SRTLA2 conformance tests

This suite checks observable sender and receiver behavior against the frozen SRTLA2 v5.3 rules. It starts a fresh process for each trial, uses IPv4 loopback, and sends synthetic SRT and SRTLA2 datagrams.

SRTLA was created by the [BELABOX project](https://github.com/BELABOX/srtla).

## Checks

Use the Node.js 26 version named in `.node-version`. The runner executes TypeScript directly with no runtime dependencies. Run `node --test` to run the fixture, mutation, and result checks. To run the static check, use `npm ci --ignore-scripts` followed by `npm run typecheck`. Run `node src/cli.ts list` to see case IDs, roles, and rule IDs.

The cases are grouped by protocol topic in `src/cases/`. Each of the 68 registry rows has a verdict, an observation, or a documented limit of what the packets can show. The part of the specification in this repository contains the packet registry, requirement registry, test vectors, and the original checksum manifest. The program IDs, roles, and source commits used in result rows come from `spec/program-ids.txt`.

See [Add a program to the tests](programs/README.md#add-a-program) for the recipe, the startup profiles, and the checks to run before you open a PR.

## Local trials

On Linux with iproute2 and util-linux, use `scripts/netns.sh` to start the runner in a fresh network namespace. By default it uses unprivileged user namespaces. Set `CONFORMANCE_NETNS_MODE=sudo` to use a named network namespace when user namespaces are restricted. This mode needs passwordless sudo and switches back to the invoking user before it starts Node. Both modes use the existing sysctl settings.

Set `profile` to your local startup profile JSON and `manifest` to the JSON startup manifest in the same directory. With both files in place, compute `manifest_sha` from the saved manifest as shown below. The profile includes `name`, `role`, `commit`, and the start command as an `argv` array. The manifest is an array whose entry for the profile contains `profile` (the profile filename), `binary` (the executable's absolute path), `sha256` (the executable digest), and `profile_sha256` (the profile digest).

```sh
scripts/netns.sh node scripts/namespace-probe.ts
profile=./profiles/sender.json
manifest=./profiles/manifest.json
manifest_sha=$(sha256sum "$manifest" | cut -d ' ' -f 1)
scripts/netns.sh node src/cli.ts run \
  --profile "$profile" --manifest "$manifest" --manifest-sha256 "$manifest_sha"
```

The runner starts the program with a fresh environment built from the startup settings. Add `--case` for a targeted trial or `--receipts` to keep local packet transcripts in a new private directory. The default runs every case for the role three times. Each REG_NGP and KEEPALIVE response trial also runs a fresh no-stimulus control. The REG1 registration-floor trials use a fresh immediate-data control.

To export a full run, add `--repository https://github.com/OWNER/REPOSITORY --output results.json`. The output includes the Git commit of the test checkout. The `tests.spec` field is the SHA-256 digest of `spec/registry/requirements.json`. The export also writes `results.json.sha256`, which contains the checksum of `results.json` in `sha256sum` format.

## Results

The result file contains one sorted row per program, role, and rule. Each row uses three counted trials per case. A case passes if all trials pass and fails if all fail. If the trials of a case disagree, or the evidence that the setup worked is missing, the case is inconclusive. A rule fails if any applicable verdict case fails, passes if every applicable verdict case passes, and is inconclusive otherwise. Each applicable formatting pair contributes one verdict. If trials within either arm disagree, the pair is inconclusive. If a failure concerns only one rule, the other rules in that case are inconclusive.

A missing row means the rule had no applicable verdict or its program has no verified result. The weekly artifact lists those programs under `not_run` in `reuse.json`. A trial marked `not testable` has no distinguishable wire signal for the condition under test. It leaves the rule inconclusive unless another case establishes a failure. The result file omits observations, trace bytes, receipts, and diagnostic text.

The weekly artifact includes `trials.json` and its checksum for the trials run in that workflow. It records each trial's status, an inconclusive reason code where applicable, the maximum event-loop delay in nanoseconds, and the last read step. A `null` delay means the runner collected no samples. For a trial that did not pass, `label` names the expectation that decided it and `detail` gives the outcome text, with paths removed and at most 400 characters. When a program exited during a trial, `exit_seconds` gives the exit time on the trial clock and `exit_step` the read step that was open then. Cases with a fresh control report the control separately. When a trial was run again, the file lists every attempt in order and marks the three that count toward the verdict with `counted`. It also states the re-run limits. The file names the SHA-256 digest of `results.json`. To inspect trials behind reused rows, use the artifact from the run that executed them if it is still available. Each shard also uploads the packet receipts of its trials as `conformance-receipts-<shard>-<attempt>`, kept for 14 days. The runner returns them with its report and the host writes them, so the program never gets a writable mount. The page can continue to read `results.json` as before.

## Coverage limits

- ACK-01 and ACK-05 cannot show how repeats are counted if the receiver sends no batch to inspect. Checking ordering requires more than one observed ACK entry.
- KA-02 attributes a same-link reply with the probe timestamp or a quiet no-stimulus control. Unsolicited traffic can make an untagged reply untestable. Silence without a reply deadline is inconclusive.
- TMO-01 and TMO-05 need a forwarding or link ACK witness to test membership after REG1 alone. A path observable only after REG2 makes the REG1-only case untestable. The TMO-05 cases cover the registration floor.
- TMO-03 looks up the group after a 16-second observation with KEEPALIVE refreshes. This covers a ten-second expiry with a five-second cleanup interval. Longer cleanup intervals can escape that window.
- OPS-02 exercises IPv4 payload sizes.
- ACK-04, EXT-03, KA-04, KA-05, REG-15, SEC-04, and SEC-05 have observation-only cases.

## Continuous integration

The push workflow runs the fixture checks and the sudo network namespace probe. The weekly workflow starts at 04:17 UTC on Tuesdays. You can also start it by hand.

The program package in `programs/` supplies the build entry point, start profiles, launcher, and build index. Build outputs remain on the runner.

The workflow runs each built program in its runtime image in an isolated Docker container with only loopback networking, read-only mounts, and a separate unprivileged UID for the program. Each of the two profiles that a shard runs at once gets its own CPU cores. There is no CPU quota, because a used-up quota pauses the whole container, including the runner's event loop, while a program starts.

The host runner receives the verified result rows over stdout and writes the result file outside the program container. The final job uploads the verified rows and their checksum even if a shard does not finish. The run stays unsuccessful while any program lacks a verified result. See [GitHub-hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#administrative-privileges) and [Docker's isolated network](https://docs.docker.com/engine/network/drivers/none/).

Start the weekly workflow by hand with `reuse_run_id` to keep matching rows from an earlier weekly artifact containing `reuse.json`. The reuse key hashes the program's pinned commit, the specification digest, and the runner, test cases, runtime image and program recipe files. Workflow and shard layout edits leave this key stable. Reused rows keep their original trial dates.

Allow more than 80 minutes for a weekly run on five hosted Linux runners. Each shard runs at most two profiles at once. The runner measures its event-loop delay during each trial. When the delay is over 50 ms, a trial that would pass, fail or be not testable is inconclusive instead, with the reason `event_loop_delay`, because the runner cannot vouch for its packet times. The runner runs a trial again only for that reason, or when its fresh control got that reason. It allows up to three extra attempts per case and 24 per profile. The verdict uses the first three trials without that reason. If fewer are left, the others fill the gap and the case stays inconclusive.
