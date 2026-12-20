# Night Shift entry (WeMakeDevs x Sonar x Future AGI)

Deadline: 2026-12-23 23:59 IST = 2026-12-24 02:29 Beijing. Cash: $1,500 both tools / $1,000 Tirion / $1,000 Omega.
Official: https://www.wemakedevs.org/hackathons/nightshift

Chore (planned): overnight incident/tech-debt night crew — Omega agents watch a
repo's SonarQube issues + failing checks, hand safe fixes to Tirion, nothing
merges until the SonarQube quality gate passes; morning report at handover.

Qualify checklist:
- [ ] WeMakeDevs registration (new-password step needs vault card in main chat)
- [x] Public GitHub repo started during hackathon: https://github.com/waw666waw666/night-shift (created + pushed 2026-12-19, local scaffold 2026-12-18)
- [ ] SonarQube Cloud project + quality gate passing on main
      (signup route TBD: GitHub OAuth binding conflicts with standing red line)
- [ ] Built mainly with Tirion (model key TBD; free pools / Ollama)
- [ ] Omega agents >=6h unattended run log in runs/
- [ ] Pull-the-plug test in <=3min demo video
- [ ] Tirion/Omega feedback form

Verified 2026-12-18: Node v24.22.1; @future-agi/omega-core/sdk/memory 1.5.0
installed; ESM imports OK (agent/createOmega/defineHarness exported by sdk).

Progress 2026-12-18 13:14: src/sonar-client.mjs live SonarQube Cloud
client (Basic auth, paginated issues search, gate status, backoff retry
on 429/5xx, fail-fast on 4xx, token never logged) feeding the
supervisor; suite 31/31.
Progress 2026-12-18 14:14: src/fixer.mjs patch applier — model only
proposes {file, find, replace}; applier enforces workspace containment
(incl. symlink escape), refuses sensitive paths (.env/keys/.git/CI/
lockfiles), requires exactly-one occurrence, caps patch size, verifies
post-write bytes and rolls back on failure. createPatchFixer adapts a
proposer to the runner/supervisor fixer(item) contract. Suite 42/42.
Progress 2026-12-18 14:44: src/proposer.mjs model layer — OpenAI-compatible
chat endpoint (Tirion/free pools/Ollama shape), strict-JSON patch proposal
or decline, file pinned to the issue's component, sensitive files never
shown to the model, 429/5xx backoff retry, 4xx fail-fast, key only in
Authorization header. Suite 47/47.
Progress 2026-12-18 15:14: src/main.mjs wiring closed — MODEL_BASE_URL/
MODEL_NAME (+optional MODEL_API_KEY, NIGHT_SHIFT_WORKSPACE) now build the
real fixer (proposer -> patch applier) instead of running fixer-less;
half-set model config is a hard error naming the missing var; no model
warns triage-only up front. Suite 51/51.
Progress 2026-12-18 15:44: wiring bug fixed — planNight dropped every
issue field except key, so the real fixer/proposer received no
component/message and every fix would have routed to human; plan now
carries the full issue, and parseSonarIssues strips the
"<projectKey>:" prefix from component and keeps line. Suite 53/53.
Progress 2026-12-18 16:14: src/verify.mjs post-patch verification — a
patch that merely writes is not a fix; NIGHT_SHIFT_CHECK_CMD (JSON argv
or space-split, never a shell) runs in the workspace after each patch,
failure restores the original bytes and routes the item to the human
list with the check tail; declining fixer never triggers the check;
model without a check command warns up front. Suite 58/58.
Progress 2026-12-18 16:44: src/preflight.mjs fail-fast probes before a
>=6h evidence run — log/handover dirs writable, workspace exists, model
endpoint answers /models and serves the configured model name, SonarQube
gate reachable; read-only, time-boxed, secrets never printed; wired as
`node src/main.mjs --preflight` (exit 1 on FAIL). Suite 64/64.
Progress 2026-12-18 17:14: graceful-stop layer — supervisor accepts an
AbortSignal (interruptible poll sleep, stops between polls, log still
gets shift-end with stopped=signal, settled items not redone on
restart); main wires first SIGINT/SIGTERM to abort and exits explicitly
(the interrupted poll timer otherwise holds the process open — caught
by a real SIGTERM dry-run smoke). test/stop.test.mjs 3 new tests.
Suite 67/67.
Progress 2026-12-18 17:44: src/lock.mjs single-instance lock — one shift
per evidence log (exclusive <log>.lock with pid+token; live owner refuses
a second run naming the pid, dead/corrupt lock is stolen so pull-the-plug
recovery is never blocked, release only removes its own token). Wired
into runNightShift with finally-release. test/lock.test.mjs 5 new tests.
Suite 72/72.
Progress 2026-12-18 18:14: src/omega.mjs Omega governed verification —
with NIGHT_SHIFT_OMEGA=1 every applied patch is seeded into a fresh
Omega harness sandbox (@future-agi/omega-sdk defineHarness,
sandbox:"local") and re-checked by a ground-truth command
(node --check for JS, existence/non-empty otherwise); the receipt id
lands in the fix detail/handover, a non-passing receipt or an
unavailable harness rolls the patch back to the human list.
Real-SDK smoke passed (receipt gtr_9fae1560-...). Suite 77/77.
Progress 2026-12-18 18:44: tamper-evident hash chain on the shift log —
every row carries seq/prev/hash (sha256 over prev + canonical row),
restart resumes the chain from disk, verifyChain pinpoints edited /
deleted / reordered rows, and the evidence verifier now fails a broken
chain (legacy unhashed logs still pass as legacy). test/chain.test.mjs
5 new tests. Suite 82/82.
Progress 2026-12-18 19:14: Sonar client request timeout — every
SonarQube Cloud request now carries AbortSignal.timeout (default 30s,
validated positive); a hung connection surfaces as a retryable
"timed out after Nms" poll failure (token never in the error) instead
of stalling the shift past the 30min evidence heartbeat limit, and a
timeout-then-success recovers inside the same poll. 3 new tests.
Suite 85/85.
Progress 2026-12-18 19:44: binary-file guard — a NUL byte means the
target is not text a model patch can round-trip through utf8 without
silently corrupting bytes outside the patch. readTextFile (fixer.mjs)
refuses binary targets before anything is written, the proposer never
shows binary content to the model (zero fetch calls), and a proposal
carrying a NUL in find/replace is rejected; all route to the human
list with the file byte-for-byte unchanged. 2 new tests. Suite 87/87.
Progress 2026-12-18 20:14: secret-content guard — the path fence stops
.env, but an ordinary source file can carry a hardcoded credential (often
the very Sonar issue being fixed) and the proposer sends the whole file to
the model. containsSecretLike() now scans file text for private-key
headers, known token shapes (AKIA/gh_/sk-/xox/Bearer) and
password/api_key/secret/token assignments with quoted literals; a hit
routes to the human list with zero fetch calls, while ordinary code
mentioning password as a variable or reading process.env still passes.
2 new tests. Suite 89/89.
Progress 2026-12-18 20:44: patch-introduced-secret guard — containsSecretLike
moved to fixer.mjs (proposer re-exports it); applyPatch now refuses a
replacement carrying a secret-looking literal (removing a hardcoded secret
with a clean replacement still passes, that is the fix itself), and a
secret-looking model summary is dropped before it can reach the log or
handover. 1 new test. Suite 90/90.
Progress 2026-12-18 21:14: per-item fixer deadline in the supervisor —
proposer/verify time out their own calls, but a hung fixer as a whole
would stall the poll loop past the 30min evidence heartbeat limit and
freeze the shift on one item. superviseShift now races each fixer call
against fixerTimeoutMs (default 10min, validated positive); on timeout
the item routes to the human list, the shift moves to the next item, and
the abandoned promise's late result is discarded. 2 new tests.
Suite 92/92.

Progress 2026-12-18 21:44: poll fetch timeout — fetchIssues/fetchGate race pollTimeoutMs (default 5min, validated positive); a hung issue fetch becomes a heartbeat poll failure with next-cycle retry instead of stalling past the 30min evidence gap limit, a hung gate fetch degrades to UNKNOWN without misreporting settled items as a failed poll. 3 new tests.
Suite 95/95.

Progress 2026-12-18 22:14: timing config validation — durationMs/pollMs
must be finite positive numbers; a NaN duration would make the deadline
NaN, remainingMs would never compare <= 0, and sleep(NaN) resolving
immediately would busy-poll Sonar forever instead of ending the shift.
2 new tests. Suite 97/97.
Progress 2026-12-18 22:44: triage duplicate/keyless guard — paginated
Sonar fetches can return the same issue twice in one poll (one-shot
runner would fix/log it twice) and keyless rows collapsed onto
key=null so all but the first vanished from evidence; planNight now
dedupes by key (first wins, duplicates counted) and keyless issues
route to human with a stable synthetic malformed: key. Suite 99/99.
Progress 2026-12-18 23:14: malformed-payload guard — planNight rejects a non-array issues payload loudly (supervisor records a poll failure + retries instead of planning a silent empty night), parseSonarIssues survives null/non-object rows (keyless, routed to human), and the one-shot runner validates before opening the evidence log so a bad payload leaves no dangling shift-start row. 3 new tests. Suite 102/102.
Progress 2026-12-18 23:44: null-payload poll guard — supervisor no longer coerces a null/undefined fetchIssues result to an empty night via `?? []`; planNight throws, the poll heartbeats FAILED and retries next cycle, closing the loophole in the 23:14 malformed-payload guard. 2 new tests. Suite 104/104.
Progress 2026-12-19 00:14: clock/maxPolls guard — an invalid now() is the
same busy-poll trap as NaN durationMs (deadline/remaining NaN, sleep(NaN)
immediate) and crashed shiftlog stamp() with RangeError; supervisor now
rejects an invalid clock before opening the log, ends the shift with a
truthful heartbeat if the clock breaks mid-shift (checked after polls and
after sleep), shiftlog reuses the last valid stamp so evidence rows stay
writable, and maxPolls must be Infinity or a positive integer (NaN never
compared, 0/negative still ran one poll). 3 new tests. Suite 107/107.
Progress 2026-12-19 00:44: sleep-failure guard — a rejecting/throwing
sleep (timer subsystem error, injected clock fault) previously crashed
superviseShift between polls, leaving a dangling shift-start with no
shift-end row so evidence/handover could not close truthfully; the
supervisor now heartbeats "sleep failed: …; ending shift" and breaks
into the normal shift-end path, same as the invalid-clock guard.
1 new test. Suite 108/108.
Progress 2026-12-19 01:14: signal/gate shape guard — a malformed signal
(plain object/string) previously blew up inside sleepOrStop's
addEventListener and was misreported as a sleep failure ending the
shift; supervisor now rejects a non-AbortSignal before opening the
evidence log. A non-string fetchGate result (object/null/number/blank)
previously landed in the log as-is and heartbeated as [object Object],
corrupting quality-gate evidence; it now degrades to UNKNOWN, same as
a hung/failed gate fetch. 2 new tests. Suite 110/110.
Progress 2026-12-19 01:44: collaborator wiring guard — non-function
fetchIssues/fetchGate/fixer/now/sleep (or a missing logPath) previously
surfaced mid-shift as fake poll failures, fake fixer failures routing
every item to human, or a gate silently UNKNOWN forever; superviseShift
now rejects bad wiring before opening the evidence log (fixer stays
optional: undefined = dry-run). 1 new test. Suite 111/111.
Progress 2026-12-19 02:14: throwing-clock guard — a now() that throws
(not just returns an invalid Date) previously crashed stamp() on every
log append and superviseShift itself, leaving a dangling shift-start
with no shift-end row. The supervisor now reads the clock through
safeNowMs() (throw = invalid: rejected before opening the log at start,
truthful clock-invalid heartbeat + shift-end mid-shift) and shiftlog
stamp() catches a throwing clock and reuses the last valid stamp.
1 new test. Suite 112/112.
Progress 2026-12-19 02:44: evidence-threshold guard — verifyEvidence
previously judged against whatever bar it was handed: a negative
minHours or infinite maxGapMinutes would let a short/silent run report
QUALIFIES, and NaN failed every check with no hint why. Both thresholds
must now be finite positive numbers or the call throws naming the bad
one. 1 new test. Suite 113/113.
Progress 2026-12-19 03:14: non-object log-row guard — a stray valid-JSON
but non-event line (`null`, a number, a bare string) in the shift log
crashed replay, verifyChain and verifyEvidence outright, taking the
>=6h evidence check down with it. readShiftLog now skips non-object
lines like torn lines, replay ignores them, verifyChain reports them
as a broken chain instead of crashing, and evidence stamps tolerate
them. 2 new tests. Suite 115/115.
Progress 2026-12-19 03:44: handover non-object row guard — the 03:14
guard covered replay/verifyChain/verifyEvidence but handoverReport
still dereferenced r.kind directly, so one stray `null` line crashed
the morning page even though the evidence check survived. It now skips
non-object rows the same way. 1 new test. Suite 116/116.
Progress 2026-12-19 04:14: handover merge-decision guard — the morning
page said SAFE TO MERGE whenever the gate was OK and nothing was
pending, even mid-shift (crew still writing to the branch) or after
an empty night with nothing fixed. It now also requires the shift to
have ended and at least one item fixed, and names every blocker.
2 new tests. Suite 118/118.
Progress 2026-12-19 04:44: per-shift state reset — replay kept
ended=true and gate=OK from a finished shift after a new shift-start,
so a second shift still running (or ended without its own gate row)
inherited the first shift's verdict and handover/evidence could bless
a branch the crew was still writing to. shift-start now resets ended
and gate. 1 new test. Suite 119/119.
Progress 2026-12-19 05:14: last-settlement-wins in replay — an item
first done then routed to a human (rolled back) previously still
counted as fixed (handover listed it on both sides and could report
SAFE TO MERGE on a fix that no longer stands), and one first routed
to a human then fixed on retry still waited for a human. item-done
now clears human and item-human clears done. 1 new test. Suite 120/120.
Progress 2026-12-19 05:44: restart reopens settled items in replay —
an item-done/item-human item that got a fresh item-start (fix being
reworked, human-routed item retried) previously stayed in done/human,
so pending read empty and handover/evidence could bless a branch
still being written to. item-start now clears done/human until the
item settles anew. 1 new test. Suite 121/121.
Progress 2026-12-19 06:14: handover drops stale verdict text — a
reopened item re-settled without a detail/reason previously showed
the previous round's detail/reason on the morning page. item-start
now clears both texts and each verdict clears the opposite one.
1 new test. Suite 122/122.
Progress 2026-12-19 06:44: replay span from earliest/latest valid stamps —
first-to-last row math shrank or negated the span after a mid-shift clock
step backwards and turned spanHours NaN on one unparseable ts, while
verifyEvidence coverage already judges sorted valid stamps. Window and
span now use min/max parseable stamps. 1 new test. Suite 123/123.
Progress 2026-12-19 07:14: keyless item rows settle nothing in replay —
an item-done with a missing/blank/non-string key previously counted as
a fix (handover could report SAFE TO MERGE on a night where nothing
identifiable was fixed) and a keyless item-start parked an undefined
pending forever; handover text maps skip keyless rows too. 1 new test.
Suite 124/124.
Progress 2026-12-19 07:44: gate row without a usable status records no
verdict — a quality-gate row with a missing/blank/non-string status
previously left gate=undefined, which evidence counted as "gate
recorded" and handover printed raw; replay now falls back to UNKNOWN
(and a later bad row clears a stale OK). 1 new test. Suite 125/125.
Progress 2026-12-19 08:14: padded gate status trimmed at record time — a client returning " OK " previously landed verbatim in the log/heartbeat and the supervisor result, disagreeing with replay's trimmed verdict and triage's strict gate === "OK"; it is now trimmed before recording. 1 new test. Suite 126/126.
Progress 2026-12-19 08:44: runner/sonar gate normalization — the one-shot
runner logged a padded " OK " verbatim, so mergeDecision held the merge
while replay trimmed the logged row to OK and handover could report
SAFE TO MERGE against the runner's own NO; a blank gate logged no status.
Runner now normalizes once (trim, blank/non-string -> UNKNOWN) and
parseQualityGate trims at the source. 1 new test. Suite 127/127.
Progress 2026-12-19 09:14: blank/padded issue key normalization — a
whitespace-only key ("   ") previously passed triage as auto-fixable,
but replay() rejects blank keys, so it would never settle in the
evidence log and would be redone after every restart; a padded key
(" A ") planned as a different identity from "A". Triage now treats
blank as keyless (human) and planNight trims padded keys. 1 new test.
Suite 129/129.

Progress 2026-12-19 09:30 daily run: suite re-run 128/128; public repo created and pushed (38 files, main), .env.example + .gitignore added; official page re-verified (deadline Wed Dec 23 11:59 PM IST = Dec 24 02:29 Beijing; qualify = public repo + SonarQube gate passing + >=6h Omega run log + <=3min demo with pull-the-plug + feedback form). Still open: WeMakeDevs registration (password card), SonarQube Cloud project/gate (GitHub-OAuth route conflicts with standing red line, alternative route TBD), Tirion build evidence, 6h run, video, feedback form.

Progress 2026-12-19 09:44 watchdog: replay/handover now trim padded log keys to the identity triage settles on (a " A " start settled by "A" done no longer leaves a pending ghost). 1 new test, suite 129/129.

Progress 2026-12-19 10:14 watchdog: handover esc now collapses CR/CRLF
as well as LF — a bare \r in a detail/reason/key previously survived
and could inject a fake "Merge decision: SAFE TO MERGE" line into the
morning page. 1 new test, suite 130/130.

Progress 2026-12-19 10:44 watchdog: handover now escapes the quality-gate
status (and window timestamps) like item text — replay only trims the
status ends, so a status carrying a bare \r could inject a fake
"Merge decision: SAFE TO MERGE" line via the gate line/blockers list.
1 new test, suite 131/131.
Progress 2026-12-19 11:14 watchdog: handover esc now also collapses
Unicode line/paragraph separators (U+2028/U+2029) and NEL (U+0085),
which render as line breaks in browsers/viewers and previously survived
to inject a fake "Merge decision: SAFE TO MERGE" line via detail,
reason, or gate status. 1 new test, suite 132/132.

Progress 2026-12-19 11:44 watchdog: handover esc now also neutralizes
raw HTML/entities (&, <, >) — a detail/reason/gate status carrying
"<br>Merge decision: SAFE TO MERGE" or a &#10; entity rendered as a
fresh line in Markdown viewers and could inject the same fake merge
line the newline collapsing exists to stop. 1 new test, suite 133/133.
Progress 2026-12-19 12:14 watchdog: handover esc now also escapes
Markdown link/image brackets and backticks — a detail/reason carrying
"[Merge decision: SAFE TO MERGE](url)" rendered as a prominent fake
verdict and "![badge](url)" loaded an external image in Markdown
viewers, the same injection the newline/HTML escaping exists to stop.
1 new test, suite 134/134.

Progress 2026-12-19 12:44 watchdog: handover esc now also escapes
Markdown emphasis markers (*, _, ~) — a detail/reason carrying
"**Merge decision: SAFE TO MERGE**" rendered as a bold fake verdict
standing out from the item line, the same prominence injection the
link/bracket escaping exists to stop. 1 new test, suite 135/135.

Progress 2026-12-19 13:14 watchdog: handover esc now strips invisible
Unicode (bidi overrides U+202A–U+202E/U+2066–U+2069/U+200E/U+200F and
zero-width/BOM U+200B–U+200D/U+FEFF) — a detail/reason/gate status
carrying them could visually reorder or hide text on the morning page,
the display-spoofing version of the injections esc exists to stop.
1 new test, suite 136/136.

Progress 2026-12-19 13:44 watchdog: handover esc now strips C0/C1
control characters (ESC/ANSI sequences, form feed, vertical tab,
backspace, DEL) — log text carrying them could recolor, erase, or
overwrite text in a terminal pager, the terminal version of the
display-spoofing injections esc exists to stop. Tab collapses to a
space. 1 new test, suite 137/137.

Progress 2026-12-19 14:14 watchdog: handover esc now breaks GFM
autolinks — a detail/reason carrying a bare https:// / www. / email
rendered as a live clickable link on the morning page. Scheme colon
and www dot become entities, @ is escaped; visible text unchanged.
1 new test, suite 138/138.

Progress 2026-12-19 14:44 watchdog: handover esc now escapes # — an
item key starting "# Merge decision: SAFE TO MERGE" rendered as an
<h1> inside its list item. Hash escape runs before the autolink
entities insert their own #, so &#58;/&#46; survive intact.
1 new test, suite 139/139.

Progress 2026-12-19 15:44 watchdog: handover esc now doubles
log-supplied backslashes first — a detail carrying "\**…**" paired
its backslash with the inserted escape and rendered a bold fake
verdict, undoing the emphasis guard. Ordinary paths render
unchanged. 1 new test, suite 140/140.
Progress 2026-12-19 16:14 watchdog: evidence verifier now requires a
shift-start — a log of heartbeats + gate + shift-end with no start row
previously qualified as a >=6h unattended run (starts=0). New `started`
check + report line. 1 new test, suite 141/141.

Progress 2026-12-19 16:44 watchdog: evidence window is now the current
shift only — span/coverage run from shift-start to shift-end, so
pre-shift heartbeats (or a previous ended shift in the same log) no
longer pad a minutes-old shift into a >=6h QUALIFIES; a recovery
start without an intervening end keeps the original window.
1 new test, suite 142/142.

Progress 2026-12-19 17:14 watchdog: evidence window now closes at the
first shift-end — a stray second shift-end (no new start between)
previously re-extended it, so post-end heartbeats padded a 62-minute
shift into a 6.53h QUALIFIES. Suite 143/143.

Progress 2026-12-19 17:44 watchdog: evidence gate/settled/ended/starts
now come from the current shift segment only — a quality-gate or
item-done appended after shift-end previously satisfied those checks
for a shift that ended with no gate and an item still pending.
1 new test, suite 144/144.
Progress 2026-12-19 18:14 watchdog: evidence coverage stamps now come
from the current shift segment only — heartbeats appended after
shift-end but backdated into a silent gap previously filled that gap
and qualified a shift nobody was awake for (reproduced before fixing).
1 new test, suite 145/145.
Progress 2026-12-19 19:14 watchdog: evidence coverage stamps now
count only in file order as the segment clock advances — heartbeats
backfilled inside the segment (appended before shift-end, timestamps
hours behind the rows above them) previously filled a silent gap
because stamps were sorted (reproduced QUALIFIES before fixing).
A small NTP step backwards still qualifies. 1 new test, suite 146/146.
Progress 2026-12-20 00:44: sonar-project.properties added for the manual
SonarQube Cloud route (Bitbucket/Azure DevOps/GitLab OAuth signup, Create >
Manually, token from My Account > Security, local sonar-scanner analysis;
official route re-verified 2026-12-20 against Sonar's getting-started guide).
Organization/projectKey stay commented placeholders until the account exists;
the token is env/CLI only, never committed. Account creation itself is still
pending (GitLab signup blocked by Arkose; Bitbucket/Azure route next).
Progress 2026-12-20 01:14 watchdog: evidence verifier now requires a
PASSING quality gate — a gate row with status ERROR previously satisfied
the gateRecorded check, so a clean 6h run whose gate failed reported
QUALIFIES. Check renamed gatePassing (status === "OK"), report line
updated. 1 new test, suite 147/147.
Progress 2026-12-20 01:44 watchdog: evidence span check now judges the
raw duration, not the rounded display value — a 359.7-minute run
displayed as 6.00h and previously reported QUALIFIES 18 seconds short
of six hours (reproduced before fixing). Exactly 6h still qualifies.
1 new test, suite 148/148.
Progress 2026-12-20 05:44 watchdog: lock publishing is now atomic — the
body is written to a unique temp file and hard-linked into place, so the
lock never appears empty. Previously a second shift starting between the
exclusive create and the write read an empty/corrupt lock, stole it, and
ran concurrently (reproduced before fixing). 1 new test, suite 157/157.
Progress 2026-12-20 07:44 watchdog: createPatchFixer no longer spreads the
untrusted proposal into applyPatch — a proposal carrying its own
`workspace` previously wrote outside the fence entirely, and a huge
`maxPatchBytes` defeated the size cap (both reproduced before fixing).
Only file/find/replace are picked now. 1 new test, suite 161/161.
Progress 2026-12-20 08:14 watchdog: verified-fixer restore re-runs the
workspace path fence — the check command runs arbitrary project code
between snapshot and restore, and a file swapped for an escaping
symlink during the check previously made the restore overwrite the
outside target while reporting "patch reverted" (reproduced before
fixing). Restore now refuses and reports NOT reverted for human
review. 1 new test, suite 162/162.
Progress 2026-12-20 08:44 watchdog: verified-fixer no longer claims
"patch reverted" when no pre-patch snapshot exists — if the item's
component/file was missing or unresolvable before the fixer ran, a
failed check previously reported a revert while the broken patch stayed
in the tree (reproduced before fixing). It now reports NOT reverted for
human review. 1 new test, suite 163/163.
