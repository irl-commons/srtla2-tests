# SRTLA2 conformance tests

This suite checks observable sender and receiver behavior against the frozen SRTLA2 rules in `spec/`. Freeze v5.4 added the rules on probing before REG1, a limit per source address, the length of answers and KEEPALIVE of any length. Freeze v5.5 removes causes of inconclusive rows that lay with the harness. Freeze v5.6 compares bare and padded REG_ERR under FMT-03. The suite starts a fresh process for each trial, uses IPv4 loopback, and sends synthetic SRT and SRTLA2 datagrams.

The current suite freeze is v5.6. [MISMATCHES.md](MISMATCHES.md) lists every verdict change since the first freeze.

SRTLA was created by the [BELABOX project](https://github.com/BELABOX/srtla).

## Checks

Use the Node.js 26 version named in `.node-version`. The runner executes TypeScript directly with no runtime dependencies. Run `node --test` to run the fixture, mutation, and result checks. To run the static check, use `npm ci --ignore-scripts` followed by `npm run typecheck`. Run `node src/cli.ts list` to see case IDs, roles, and rule IDs.

The cases are grouped by protocol topic in `src/cases/`. Each of the 71 registry rows has a verdict, an observation, or a documented limit of what the packets can show. The part of the specification in this repository contains the packet registry, requirement registry, test vectors, and the original checksum manifest. The program IDs, roles, and source commits used in result rows come from `spec/program-ids.txt`.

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

The runner starts the program with a fresh environment built from the startup settings. Add `--case` for a targeted trial or `--receipts` to keep local packet transcripts in a new private directory. The default runs every case for the role three times. The REG-06 REG_NGP trial and each KEEPALIVE response trial also run a fresh no-stimulus control. The REG1 registration-floor trials use a fresh immediate-data control.

To export a full run, add `--repository https://github.com/OWNER/REPOSITORY --output results.json`. The output includes the Git commit of the test checkout. The `tests.spec` field is the SHA-256 digest of `spec/registry/requirements.json`. The export also writes `results.json.sha256`, which contains the checksum of `results.json` in `sha256sum` format.

On Windows and macOS there are no network namespaces. Set `CONFORMANCE_NETWORK=host` in place of `scripts/netns.sh` to use the loopback of a machine that runs nothing else. See [Programs that need Windows or macOS](programs/native.md).

## Results

The result file contains one sorted row per program, role, and rule. Each row uses three counted trials per case. A case passes if all trials pass and fails if all fail. If the trials of a case disagree, or the evidence that the setup worked is missing, the case is inconclusive. A rule fails if any applicable verdict case fails, passes if every applicable verdict case passes, and is inconclusive otherwise. Each applicable formatting pair contributes one verdict. If trials within either arm disagree, the pair is inconclusive. The REG_NGP pair for FMT-03 instead compares the arms trial by trial: each arm answers the first startup probe of a fresh sender with a bare or a padded REG_NGP and records the first REG1 after it. A trial pair passes when both arms sent REG1 within 0.5 seconds of each other's delay, or neither did, and fails otherwise. The REG_ERR pair also compares the arms trial by trial, but without delays: each arm refuses the first REG1 of a fresh sender with a bare or a padded REG_ERR, then records whether the sender sends REG1 again, whether it sends KEEPALIVE, and whether it accepts a valid REG2 after that. A trial pair passes when both arms give the same three answers. If a failure concerns only one rule, the other rules in that case are inconclusive.

A case is `not applicable` when the condition its rule speaks about never arose in the trial, for example a sender that never repeats a registration (ERR-03) or never changes its Sender ID (REG-02 `tx-attempt-new-id-late`). Such a case leaves the row to the other cases of the rule. If every case of a rule is `not applicable`, the row is inconclusive. A missing row means the rule's cases do not apply to the program's start profile or its program has no verified result. The weekly artifact lists those programs under `not_run` in `reuse.json`. A trial marked `not testable` has no distinguishable wire signal for the condition under test. It leaves the rule inconclusive unless another case establishes a failure. The result file omits observations, trace bytes, receipts, and diagnostic text. A measured observation gives its rule an inconclusive row there, and its counts go to `labels.json` (see `measured` below).

The weekly artifact includes `trials.json` and its checksum for the trials run in that workflow. It records each trial's status, an inconclusive reason code where applicable, the maximum event-loop delay in nanoseconds, and the last read step. A `null` delay means the runner collected no samples. For a trial that did not pass, `label` names the expectation that decided it and `detail` gives the outcome text, with paths removed and at most 400 characters. When a program exited during a trial, `exit_seconds` gives the exit time on the trial clock and `exit_step` the read step that was open then. Cases with a fresh control report the control separately. When a trial was run again, the file lists every attempt in order and marks the three that count toward the verdict with `counted`. It also states the re-run limits. The file names the SHA-256 digest of `results.json`. To inspect trials behind reused rows, use the artifact from the run that executed them if it is still available. Each shard also uploads the packet receipts of its trials as `conformance-receipts-<shard>-<attempt>`, kept for 14 days. The runner returns them with its report and the host writes them, so the program never gets a writable mount. The page can continue to read `results.json` as before.

The weekly artifact also includes `labels.json` and its checksum. It names the digest of `results.json` and gives a `label` for an inconclusive row when the trials show why the row could not be decided:

- `not observable`: every case of the row that did not pass is `not testable`. Everything that packets can show passed.
- `not exercised`: the condition never arose. The program exited, did not take the stimulus in the no-stimulus control, or every case was `not applicable`. When a program exited, `exits_after_seconds` gives the earliest exit on the trial clock.
- `blocked`: each open case lacks the packet it judges, and that packet depends on a rule the program failed. `blocked_by` names those rules. For example, a receiver that sends no ACK after ten packets (ACK-02) gives no ACK to check against ACK-01, ACK-05, ACK-06, ACK-07, FMT-05 and FMT-06. Likewise, a receiver that leaves KEEPALIVE unanswered (KA-02) gives no answer to check against KA-03 and FMT-07.
- `measured`: the row's only case is an observation that records counts and gives no verdict, as for SEC-06, whose limits are up to the receiver. `measurements` lists the counts of each trial: `sent` and `answered` REG2, `drops_from_second` (the first second in which answers fell short of the sends, or `null`), `answered_after_pause` and `slow_seconds` (seconds in which the suite sent below its rate). These rows count under their label, not as undecided. A trial in which the receiver exited keeps no counts, and `exits_after_seconds` gives the earliest exit. If no trial finished, the row is `not exercised`.

The verdict in `results.json` stays `inconclusive` for every labelled row. Rows without a label are inconclusive for a reason the trials do not settle. A weekly run started with `reuse_run_id` carries the labels of reused rows from the earlier artifact.

The weekly artifact also includes `runners.json` and its checksum. It names the digest of `results.json` and, under `runners`, each program in the results that ran on a Windows or macOS runner, with the runner label from its recipe. Every program it does not name ran in the Linux container. Read a row of a named program as a result on that runner image, where the program ran without the container, the closed network and the separate user. The rows in `results.json` have the same fields for every program.

## Coverage limits

- SEC-06 leaves the numbers of the limit to the receiver, so `rx-reg-burst` gives no verdict. It sends REG2 for unknown groups from 64 ports of one address, 250 per second for 8 seconds, and one more from the first port after a 15-second pause, and records how many got an answer. The rate is the burst the suite sends, not a limit it requires. IPv6 limits are not tested.
- ACK-01 and ACK-05 cannot show how repeats are counted if the receiver sends no batch to inspect. Such rows are labelled `blocked` when ACK-02 failed. Checking ordering requires more than one observed ACK entry.
- KA-02 attributes a same-link reply with the probe timestamp or a quiet no-stimulus control. Both windows carry SRT data on the link every half second, so that a receiver that sends KEEPALIVE only to quiet links stays quiet. Unsolicited traffic can make an untagged reply untestable. Silence fails KA-02 only when the receiver answered a same-link REG2, sent with the probe, with REG3 within 2 s. Without that control it stays inconclusive. REG-09 uses the same reading, with a stamped KEEPALIVE as the same-link control.
- TMO-01 and TMO-05 need a forwarding or link ACK witness to test membership after REG1 alone. A receiver that registers only at REG2 makes the REG1-only cases `not applicable`: data right after REG1 gets no witness, a KEEPALIVE with a time stamp there gets no answer, and data after REG2 is forwarded. A late witness for the data after REG1, or an answer to that KEEPALIVE, keeps them untestable. A receiver that registers the address of the REG1 but answers and forwards nothing from it until REG2 can't be told apart from one that registers at REG2. The TMO-05 cases cover the registration floor.
- TMO-03 looks up the group after a 16-second observation with KEEPALIVE refreshes. This covers a ten-second expiry with a five-second cleanup interval. Longer cleanup intervals can escape that window. A return datagram padded with zero bytes counts as a return path there; DATA-06 judges the padding.
- The TMO-01 sibling cases answer from the SRT endpoint after each sibling probe, so that a receiver that ends groups with a silent endpoint keeps its sibling link.
- TMO-05 also asks about the group: a REG2 for it 9.6 seconds after registration, answered with REG_NGP, fails the rule.
- REG-14 limits early moves. An unanswered REG1 that stays on its link for at least one second, while the other link shows traffic, passes, even if the program exits later.
- REG-12 needs a replacement socket. The sender case closes the harness socket for 1.5 seconds after confirmed data flows, so the sender's datagrams draw ICMP port unreachable, as when a path drops for a moment. A sender that keeps its socket leaves the case inconclusive.
- OPS-02 exercises IPv4 payload sizes.
- ACK-04, EXT-03, KA-04, KA-05, REG-15, SEC-04, and SEC-05 have observation-only cases.

## Continuous integration

The push workflow runs the fixture checks and the sudo network namespace probe. The weekly workflow starts at 04:17 UTC on Tuesdays. You can also start it by hand.

The program package in `programs/` supplies the build entry point, start profiles, launcher, and build index. Build outputs remain on the runner.

The Linux shards run each built program in its runtime image in an isolated Docker container with only loopback networking, read-only mounts, and a separate unprivileged UID for the program. Each of the two profiles that a shard runs at once gets its own CPU cores. There is no CPU quota, because a used-up quota pauses the whole container, including the runner's event loop, while a program starts.

The host runner receives the verified result rows over stdout and writes the result file outside the program container. The final job uploads the verified rows and their checksum even if a shard does not finish. The run stays unsuccessful while any program of a Linux shard lacks a verified result. See [GitHub-hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#administrative-privileges) and [Docker's isolated network](https://docs.docker.com/engine/network/drivers/none/).

A program that only exists for Windows or macOS names a GitHub-hosted runner in its recipe. The workflow gives each such program a shard of its own on that runner, builds it there with the compiler of the runner image, and runs its roles one after the other on the runner's loopback. These runners have no container, closed network or separate user for the program, so a program there has the rights of its job. It could change its own rows. The final job takes from a shard only the rows of that shard's programs, and it replaces a results artifact that an earlier job uploaded under its name. [Programs that need Windows or macOS](programs/native.md) says what such a job could still reach. The compiler changes with the runner image, so such a build can break without a change in this repository. The run then still succeeds, with that program's job shown as failed: `reuse.json` lists the program under `not_run`, the run summary and a warning name it, and `results.json` has no rows for it. If GitHub cannot assign a runner at all, it cancels the job and marks the run as failed. The final job still uploads the results of the other programs. See [Programs that need Windows or macOS](programs/native.md).

Start the weekly workflow by hand with `reuse_run_id` to keep matching rows from an earlier weekly artifact containing `reuse.json`. The source must be a completed weekly run on `main` whose final job uploaded the results in the run's last attempt. The reuse key hashes the program's pinned commit, the specification digest, and the runner, test cases, runtime image and program recipe files. Workflow and shard layout edits leave this key stable. For a program on a Windows or macOS runner, the key has the files that build and start it there in place of the runtime image. The compiler of the runner image is not part of the key, so only a run without `reuse_run_id`, such as the scheduled one, is sure to test it with the current compiler. Reused rows keep their original trial dates.

Allow more than 80 minutes for a weekly run on five hosted Linux runners and one Windows or macOS runner for each program that needs one. Each Linux shard runs at most two profiles at once. The runner measures its event-loop delay during each trial. When the delay is over 50 ms, a trial that would pass, fail or be not testable is inconclusive instead, with the reason `event_loop_delay`, because the runner cannot vouch for its packet times. The runner also runs a trial again when the harness itself fell behind or failed: a probe sent later than its case allows (`fixture_timing`) or a harness socket error (`transport_error`). It runs a trial again only for these reasons, or when its fresh control got one of them, whatever the trial showed. It allows up to three extra attempts per case and 24 per profile. The verdict uses the first three trials without such a reason. If fewer are left, the others fill the gap and the case stays inconclusive.
