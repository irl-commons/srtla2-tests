# Suite changes after the freeze

The suite was frozen against the SRTLA2 v5.3 rules before its first program run. A change to a verdict after that point gets a new freeze name and an entry here. Each entry gives the reason, the frozen assertion and the revised one. The rules themselves are unchanged. Runs of earlier freezes keep their artifacts and their results.

## v5.3.1 · Rulings for conditions that never arose

The weekly run of `1e0413b` left 60 rows inconclusive. Its trial detail sorted them by cause. Many cases waited for a condition that the program never produced: a repeat, a move, a new Sender ID or a new socket. Others had only `not testable` clauses left, or lacked a packet that depends on a rule the program had already failed. This freeze makes those causes explicit in the trial detail and the row labels, and rules on the cases where absence decides the rule. Verdicts still come only from packets.

### v5.3.1-01 · Trial detail and receipts

- **Reason:** The runner computed the expectation that decided each trial and its outcome text, then dropped both. Without them, an inconclusive row cannot be traced to a cause.
- **Frozen:** `trials.json` held status, reason code and event-loop delay. Packet receipts stayed on the runner.
- **Revised:** `trials.json` adds `label`, `detail`, the last read `step`, and for an exited program `exit_seconds` and `exit_step`. Paths are removed and the text is bounded. Each shard uploads its packet receipts as a separate artifact, kept for 14 days. No verdict changes.

### v5.3.1-02 · Row labels

- **Reason:** "Inconclusive" covered rows that cannot be decided from packets at all, rows that wait on a failed prerequisite, and rows whose condition never arose.
- **Frozen:** One verdict per row: pass, fail or inconclusive.
- **Revised:** `results.json` is unchanged. A new `labels.json` labels each inconclusive row whose trials show why it is undecided: `not observable`, `not exercised` (with `exits_after_seconds` when the program exited) or `blocked` (with `blocked_by`). The receiver ACK and ACK-format cases name ACK-02 as the rule they need. The KEEPALIVE echo, clock and response-time cases (KA-03, FMT-07, TMO-07) name KA-02. Each such case also names the packets that the needed rule governs, such as the KEEPALIVE answer in TMO-07. A row is `blocked` only when every trial lacks one of those packets; a missing REG1 offer in TMO-07, say, is not explained by KA-02.

### v5.3.1-03 · ERR-03 · No repeat

- **Rule:** "A sender that repeats REG1 or REG2 on a link SHOULD do so at most once per second."
- **Frozen:** No repeat within the 14-second window left the case inconclusive (`a timer-driven repeat of the same unanswered registration on one link`).
- **Revised:** No repeat means the rule's condition never arose. The case is `not applicable`, and the other ERR-03 case decides the row. Like a pass, such a trial is set aside as inconclusive when the host's event loop lagged by more than 50 ms.

### v5.3.1-04 · REG-02 · No new Sender ID

- **Rule:** "A sender MUST ignore a REG2 from the receiver unless bytes 2 to 129 are a Sender ID that it sent for its current attempt to create a group …"
- **Frozen:** `tx-attempt-new-id-late` waited for a later REG1 with a different Sender ID and stayed inconclusive without one.
- **Revised:** If every REG1, and every REG2 from the first REG1 on, keeps the first Sender ID, there is no earlier attempt that a REG2 could refer to, and the case is `not applicable`. Probes before the first REG1 belong to the same attempt and may carry other IDs. Without any later REG1, the case stays inconclusive. The host timing check applies as in v5.3.1-03.

### v5.3.1-05 · REG-14 · No move

- **Rule:** "A sender SHOULD wait at least one second for an answer before it sends REG1 on another link."
- **Frozen:** The move-wait and phase cases needed a move of the unanswered REG1 to the other link (`a move of the unanswered REG1 to an observed second link`).
- **Revised:** The rule only limits early moves. An unanswered REG1 that stays on its link passes, provided that both of these hold:
  - the other link showed traffic, such as a startup probe;
  - the case watched the link for at least one second after the REG1, and the program was still running then.

  A later exit does not undo the pass. Without traffic on the other link, or with less than one second watched, the case stays inconclusive.

### v5.3.1-06 · FMT-03 · REG_NGP compared directly

- **Rule:** "A sender MUST treat a REG3, REG_ERR or REG_NGP … that is padded with zero bytes to 32 bytes like the one without padding …"
- **Frozen:** Both arms were the REG-06 trial with a no-stimulus control. A sender that sends REG1 without REG_NGP had no usable control, so both arms and the pair were inconclusive.
- **Revised:** The pair `tx-ngp-padding` compares two arms without a control: `tx-ngp-bare-reaction` and `tx-ngp-padded-reaction`. Each arm answers the latest registration packet of a fresh sender's first 1.5 seconds with REG_NGP: a REG2 probe if there is one, else REG1. It then records the first REG1 after it. A trial pair passes when both arms sent REG1 with delays within 0.5 s of each other, or neither did. Any other result fails. An arm that the host timing check set aside leaves its trial pair inconclusive. `tx-padded-ngp` is removed. `tx-bare-ngp` keeps judging REG-06.

### v5.3.1-07 · REG-06 and REG-14 · Senders that open with REG1

- **Rules:** REG-06: "A sender that has no registered link and no open REG1 SHOULD send REG1 on a link where REG_NGP answered its own REG2." REG-14, phase cases: REG_NGP answers the two startup probes at a chosen phase.
- **Frozen:** Both kinds of case need REG2 startup probes before any REG1. A sender that sends REG1 first, or sends REG1 in the no-stimulus control without any REG_NGP, left them inconclusive with a missing witness.
- **Revised:** Neither case can arise for such a sender. Its REG1 is not caused by a REG_NGP, and it has no probe for REG_NGP to answer. These trials keep the inconclusive verdict with the reason `not_exercised`, so the row reads `not exercised`. In the phase cases this includes a REG1 sent after the probes but before the chosen phase. A sender that neither probes nor sends REG1 still lacks a witness.

### v5.3.1-08 · REG-12 · A path that drops for a moment

- **Rule:** "A sender that knows its group ID SHOULD send REG2 on a link before it sends SRT datagrams there again, if it has opened a new socket for the link …"
- **Frozen:** `tx-replacement-socket-reg2-first` waited for the sender to open a new socket by itself.
- **Revised:** After confirmed SRT data flows, the harness closes its listening socket for 1.5 seconds and reopens it on the same port. The sender's datagrams draw ICMP port unreachable in that time, the usual cause for a replacement socket. Every SRT marker from the interruption on counts, including the one sent into it. A sender that keeps its socket leaves the case inconclusive, as before.

### v5.3.1-09 · Exits

- **Reason:** Some senders exit during a long unanswered or silent stretch. The suite judges the process as started. It does not model a supervisor that restarts it.
- **Revised:** Rows whose open cases all ended in an exit are labelled `not exercised`, with the earliest exit time. Their verdict stays inconclusive.

### v5.3.1-10 · KA-02 and REG-09 · Silence beside an answered control

- **Rules:** KA-02: "A receiver MUST answer a KEEPALIVE of 2, 10, 32 or 38 bytes that arrives on a registered link, on that link." REG-09: "A receiver SHOULD answer REG1 from a registered address with REG_ERR." TMO-07 adds: "A test can take an answer as missing if it has not come after one second and the time on the path."
- **Frozen:** Silence after the KEEPALIVE or REG1 left the case inconclusive, because the suite did not apply the TMO-07 sentence.
- **Revised:** The suite applies that sentence with a 2-second window and a control on the same link. Together with the KEEPALIVE probe it sends the group's REG2. Together with REG1 it sends a stamped KEEPALIVE. Silence fails the rule only if the control was answered on the same link within 2 seconds of sending it: REG3 for the REG2 (padded or not), the stamp echo for the KEEPALIVE. A reply that arrived before the control was sent does not count. The KA-02 no-stimulus control sends the same REG2, so traffic that the REG2 causes is not taken for an answer to the KEEPALIVE. An answer that comes later still counts. Without an answered control, silence stays inconclusive, since the link or the registration may have been lost. An unreadable KEEPALIVE on the link also keeps KA-02 inconclusive.

### v5.3.1-11 · TMO-03 · A padded return datagram

- **Rule:** DATA-06: "A receiver SHOULD NOT change the bytes of an SRT datagram from the SRT endpoint … It is only a recommendation because a receiver in use pads short ones with zero bytes."
- **Frozen:** The group-endpoint cases first check that a datagram from the endpoint comes back on the link. They required the same bytes. A receiver that pads short datagrams with zero bytes never showed a return path, so the TMO-03 cases stayed inconclusive.
- **Revised:** The setup check also accepts the datagram followed by zero bytes. Padding is judged under DATA-06, not here.

### v5.3.1-12 · TMO-01 · A live SRT endpoint beside the sibling link

- **Reason:** The sibling cases kept both links active and let the SRT endpoint stay silent. A real SRT endpoint answers while data flows. A receiver whose receive from the endpoint times out may count the endpoint as lost and end the group, which the rules leave to the receiver ("Loss of the SRT endpoint"). The case then lost its working sibling and stayed inconclusive, although nothing in it concerned the link timers.
- **Frozen:** The endpoint sent nothing during the sibling cases.
- **Revised:** Once a sibling probe has been forwarded, the endpoint sends one SRT datagram back to the socket that forwarded it, after each sibling probe. The rest of the case is unchanged.

## v5.3.2 · A group removed within 10 seconds

### v5.3.2-01 · TMO-05 · REG_NGP before the 10-second floor

- **Rule:** TMO-05: "A receiver SHOULD NOT remove a link for silence while … in the first 10 seconds after the link was registered." The draft adds: "The end of a group is also the end of its links, so rule TMO-05 speaks against removing a group for silence in that time too. A group can still end for another reason, such as the loss of the SRT endpoint."
- **Reason:** In `rx-new-reg2-10s`, data sent 9.6 seconds after registration was neither forwarded nor acknowledged, and a REG2 for the group then got REG_NGP. That REG2 left almost 11 seconds after registration, when the rule no longer protects the group, so the case stayed inconclusive.
- **Frozen:** No case asked about the group itself inside the 10 seconds.
- **Revised:** The new case `rx-group-reg2-10s` registers a link with REG2, stays silent, and sends REG2 for the group 9.6 seconds after registration, before 9.8 seconds at the latest. REG_NGP to it fails TMO-05 if it arrives before the floor: the group was gone by then. A REG_NGP after 10 seconds may answer a REG2 that the receiver handled after removing the group lawfully, so it leaves the case inconclusive. Nothing had been sent to the SRT endpoint, so its loss cannot explain the removal. An endpoint that has not been used yet is not lost. Ruling 12 is about an endpoint that was in use. REG3 passes the case. No answer, or both answers, leaves it inconclusive.

### v5.3.2-02 · Trials that the harness spoiled

- **Reason:** A trial can be spoiled by the test side: a harness step that came too late for the case, such as a probe after 9.8 seconds in a 10-second case, or a harness socket error. Such a trial says nothing about the program, but only an event-loop stall led to a new attempt. The others stayed inconclusive.
- **Frozen:** Only `event_loop_delay` led to a new attempt.
- **Revised:** `fixture_timing` and `transport_error` lead to a new attempt too, within the same limits: up to three extra attempts per case and 24 per profile, whatever the trial showed. A case stays inconclusive for these reasons only if the limits run out. An observation spoiled in this way is inconclusive with its reason, so that it is run again too.

## v5.4 · Rules from the protocol design

### v5.4-01 · SEC-04 and SEC-05 · One source address per added link

- **Rule:** SEC-06: "A receiver MUST limit, for each source IP address, how many REG1 and REG2 it handles in a given time." It can drop the others without an answer. Rules that ask for an answer to a REG1 or REG2 apply only within this limit.
- **Reason:** The receiver starts fresh for each trial, and every other receiver case sends at most four REG1 or REG2 per second from one address. The two limit observations sent 17 of them in about 1.4 seconds from 127.0.0.1. A receiver's limit per source address could then stand in for its limit on groups or links.
- **Frozen:** The added links of `rx-unused-group-limit` and `rx-group-link-limit` used ports on 127.0.0.1.
- **Revised:** Each added link has its own address, 127.0.0.20 to 127.0.0.36. Both cases stay observations without a verdict.

### v5.4-02 · REG-19 · REG1 only after REG_NGP on that link

- **Rule:** "A sender SHOULD NOT send REG1 on a link unless REG_NGP has come back on that link, to the same socket, in answer to a REG2 that the sender sent from that socket."
- **Frozen:** No rule; a sender did not have to start with a probe.
- **Revised:** The new case `tx-reg1-after-ngp` leaves the startup probes unanswered for 3 seconds, then answers the latest probe on link a with REG_NGP. Link b gets no answer, and no REG1 is answered. A REG1 on any socket (address and port) without an earlier REG_NGP of the harness there fails: a sender that opens with REG1, one that falls back to REG1 while its probes go unanswered, and one that sends REG1 on link b. One REG_NGP on a socket counts for every later REG1 there. A pass needs a probe on link b and two seconds watched after the first REG1, read to the end even when the first REG1 comes late in the window. A sender that sends no REG1 reads `not exercised`.

### v5.4-03 · SEC-06 · A burst from one address, recorded without a verdict

- **Rule:** "A receiver MUST limit, for each source IP address, how many REG1 and REG2 it handles in a given time." It can drop the others without an answer. The numbers are up to the receiver.
- **Frozen:** No rule.
- **Revised:** The new observation `rx-reg-burst` sends REG2 for unknown groups from 64 ports of 127.0.0.40, 250 per second for 8 seconds, then one more from the first port after a 15-second pause. It records the answers per second, the second in which answers first fell short of the sends, whether the REG2 after the pause was answered on its port once it was out, and any second in which the harness sent less than 90 % of the rate. The rate is the burst the suite sends, not a limit it requires. The case gives no verdict, since the rule names no number; the recorded counts let each row be decided later from the same data.
- **Results:** Each receiver gets an inconclusive SEC-06 row in `results.json`, whose format is unchanged. Its entry in `labels.json` carries the label `measured` and the counts of each trial: REG2 sent and answered, the second in which drops started (or none), whether the REG2 after the pause was answered, and any slow second. A trial in which the receiver exited keeps no counts, since they would look like those of a strict limit. The entry then also gives the earliest exit, and if no trial finished, the row is labelled `not exercised`. Other observations still get no row.

### v5.4-04 · SEC-07 · No answer longer than its request

- **Rule:** "A receiver SHOULD NOT send an answer that is longer than the packet it answers." It covers the answers to REG1, REG2 and KEEPALIVE, padding included. ACKs and datagrams from the SRT endpoint are not answers in this sense.
- **Frozen:** No rule; a 32-byte answer to a 2-byte KEEPALIVE was accepted.
- **Revised:** The new case `rx-answer-length` sends KEEPALIVEs of 2, 3, 10, 11, 32, 38, 100 and 1400 bytes on a registered link, shortest first, then a REG2 for the group and a REG1 from the registered address. After a pause as long as the answer window it sends the 2- and 3-byte KEEPALIVE once more. A quiet window of 5 seconds comes before the requests and another after them. Each KEEPALIVE of 10 bytes or more carries a time stamp of its own, 30 seconds in the past so that no KEEPALIVE stamped with the receiver's clock has it. An answer that keeps it is judged against that request, wherever it arrives. Answers to REG1 and REG2 are judged against the longest request of their kind on their link in the 2 seconds before them, so a doubtful pairing never makes an answer look too long. A receiver may send KEEPALIVE on its own, which is not an answer. If it sent none in either quiet window, a KEEPALIVE without the stamp of any request, in the window of the 2- or 3-byte KEEPALIVE, counts as its answer, and a longer one fails only if it came both times the request was sent. If it sent one, the 2- and 3-byte KEEPALIVE are not judged. A longer answer fails. A pass needs an answer to the 10-byte KEEPALIVE and, from a receiver that sends no KEEPALIVE on its own, to the 2-byte one.

### v5.4-05 · KA-02, KA-03, KA-04, KA-06, TMO-01, DATA-05 · KEEPALIVE of any length

- **Rules:** A KEEPALIVE is its type and a payload of any length. KA-02: "A receiver MUST answer each KEEPALIVE that arrives on a registered link, on that link." KA-03: "The answer to a KEEPALIVE SHOULD start with all bytes of that KEEPALIVE." KA-04: "A sender MUST recognize a KEEPALIVE of any length as a KEEPALIVE."
- **Frozen:** The suite took a KEEPALIVE of 2, 10 or 38 bytes, or 32 bytes of zero padding, as a KEEPALIVE. `rx-keepalive-echo` compared the first ten bytes.
- **Revised:** Any datagram of at least 2 bytes with the KEEPALIVE type is a KEEPALIVE. The specification's vectors cover the forms in use, so the suite builds KEEPALIVEs of 3, 11, 100 and 1400 bytes: the type, a time stamp where there is room, then a fixed pattern. They run in new cases beside the existing forms: `rx-ka-keepalive-len3`, `-len11`, `-len100` and `-len1400` (KA-02), `tx-keepalive-len3`, `-len11`, `-len100` and `-len1400` (KA-04, observation), and the 3, 100 and 1400-byte forms in `rx-sibling-keepalive-len*` (TMO-01), `tx-live-keepalive-len*` (KA-06) and `tx-filter-keepalive-len*` (DATA-05). KA-02 takes a KEEPALIVE with any payload as an answer, so a 38-byte answer without the statistics' magic number counts too. `rx-keepalive-echo` now asks for all bytes of the KEEPALIVE at the start of the answer, and the new case `rx-keepalive-payload` asks the same for 11, 100 and 1400 bytes. Each form with a time stamp carries one of its own, as in `rx-answer-length`, and a KEEPALIVE that keeps it answers that request, wherever it arrives. Forms without a time stamp go out twice. Both cases listen in a quiet window of 3 seconds before the requests and another after them. If the receiver sent KEEPALIVE in neither, a KEEPALIVE without the stamp of any request, in the window of a request, also counts as its answer: for a stamped form only if no answer kept its stamp. Such a wrong answer fails only when it is confirmed, by both sends of a form without a time stamp, or by a second stamped form with only such answers. Otherwise it counts as no answer. If the receiver sends KEEPALIVE on its own, forms without a time stamp are not judged. The 3-byte form has no time stamp, so KA-03 judges it nowhere. Bytes after the copy are judged under SEC-07.

## v5.5 · Rows that the harness left open

The weekly run of `ee25807` left rows inconclusive for reasons that lay with the harness rather than the programs. Some receivers send KEEPALIVE of their own on a quiet link, some senders give up some time after all their links failed, and most receivers register a link only at REG2. This freeze removes those causes. Verdicts still come only from packets.

### v5.5-01 · TMO-01 and TMO-05 · A receiver that registers at REG2

- **Rules:** TMO-01: "A receiver MUST NOT remove a link for silence while … in the first 4 seconds after the link was registered." TMO-05 is the same with 10 seconds. A receiver registers a link when it accepts REG2 on it, and can already register the address that a REG1 came from. The draft says the TMO rules begin when a link is registered.
- **Reason:** The REG1-only cases `rx-new-reg1-4s` and `rx-new-reg1-10s` apply only to a receiver that registers the address of the REG1. For every receiver that registers at REG2, they were `not testable`, so TMO-01 and TMO-05 read `not observable` although every other case of the rules passed.
- **Frozen:** The control sent data right after REG1, then REG2 and more data. Data that got a witness only after REG2 made the case `not testable`.
- **Revised:** Between the data after REG1 and the REG2, the control sends a KEEPALIVE with a time stamp of its own on the address of the REG1 and listens for 1 second. If that data got no witness, the KEEPALIVE got no answer that kept its stamp, and the data after REG2 was forwarded or acknowledged, the receiver did not register the address of the REG1, and the case is `not applicable`. The other cases of the rule then decide the row. The case stays `not testable` if the KEEPALIVE was answered, or if any of the data sent right after REG1 shows up late, in either window after it. A receiver that registers the address of the REG1 but answers and forwards nothing from it until REG2 is not told apart by this control. Such a receiver would break DATA-02 and KA-02 for that link.

### v5.5-02 · KA-02 · Traffic beside the probe

- **Rule:** "A receiver MUST answer each KEEPALIVE that arrives on a registered link, on that link."
- **Reason:** Some receivers send a KEEPALIVE of their own on a link from which nothing has arrived for about a second. In the 3-second windows of the KA-02 cases, such a KEEPALIVE can't be told apart from an answer without a time stamp, so the forms without one were `not testable` for those receivers.
- **Frozen:** The no-stimulus control and the probe window left the link quiet apart from the REG2 of the same-link control.
- **Revised:** In both windows, the harness sends an SRT data packet on the link at the start and every half second after it. A receiver that sends KEEPALIVE only to quiet links then sends none, and a KEEPALIVE without a time stamp in the probe window answers the probe as before. A receiver that still sends KEEPALIVE of its own in the control leaves those forms `not testable`, as before.

### v5.5-03 · REG-18 · Evidence before an exit

- **Rule:** "A sender whose links are all dead SHOULD send REG2 with its group ID before it sends REG1."
- **Reason:** `tx-recovery-reg2-first` judged the first registration attempt after all links went silent, but read for 16 seconds. A sender that gives up 10 seconds after its last link failed exited inside that window, and the case was set aside as `not exercised`, after the attempt it judges had arrived.
- **Frozen:** No KEEPALIVE in the whole window after the first attempt, and a program exit anywhere in the window made the case inconclusive.
- **Revised:** The evidence is the first attempt and the 4 seconds after it, in which no KEEPALIVE may come. A program exit after those 4 seconds no longer undoes the verdict.

### v5.5-04 · REG-02 · The offer before a sender gives up

- **Rule:** "A sender MUST ignore a REG2 from the receiver unless bytes 2 to 129 are a Sender ID that it sent for its current attempt to create a group …"
- **Reason:** `tx-confirmed-attempt-never-sent` kept all links silent for 12 seconds before it offered a REG2 with a Sender ID the sender never sent. A sender that gives up 10 seconds after its last link failed exited before the offer could be judged.
- **Frozen:** The offer went out after 12 seconds of silence.
- **Revised:** The offer goes out one second after the first REG2 with the stored group, and after 12 seconds at the latest. The rest of the case is unchanged. The observation `tx-confirmed-attempt-current-id` (REG-15) shares the case and changes the same way.

## v5.6 · REG_ERR in the padding pairs

### v5.6-01 · FMT-03 · Padded REG_ERR compared directly

- **Rule:** "A sender MUST treat a REG3, REG_ERR or REG_NGP … that is padded with zero bytes to 32 bytes the same as the packet without padding, in everything that concerns registration and whether a link is alive."
- **Reason:** The FMT-03 row came from four pairs: REG3, REG_NGP and two forms of KEEPALIVE. REG_ERR ran only in the observations `tx-regerr-bare` and `tx-regerr-padded`, which give no verdict. A sender that recognizes REG_ERR only at 2 bytes passed the row.
- **Frozen:** No pair for REG_ERR.
- **Revised:** The new pair `tx-regerr-padding` compares two arms without a control: `tx-regerr-bare-reaction` and `tx-regerr-padded-reaction`. Each arm uses one link and answers the first REG1 of a fresh sender with REG_ERR, bare or padded to 32 bytes. For 2.5 seconds it records whether the sender sends REG1 again and whether it sends KEEPALIVE, which shows that the sender counts the link as alive. Then it answers the latest REG1 with a valid REG2 and records whether the sender accepts it, which shows whether the registration is still open. A trial pair passes when both arms give the same three answers, and fails otherwise. The arms do not compare delays: the timers of a sender can run on a tick of one second, so the same sender can send its next packet a whole second later. An arm that the host timing check set aside, or whose program exited, leaves its trial pair inconclusive. The pair does not ask what a sender should do after REG_ERR, which the rules leave to the sender. Both observations stay.
