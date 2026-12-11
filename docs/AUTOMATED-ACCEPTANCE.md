# Run the synthetic acceptance suites

Use the isolated QA worktree. Dependencies: Bun, Go, FFmpeg/FFprobe, and
Playwright Chromium or an installed Chrome. Build the compiled app once before
running the QA suites. No production DB path or base URL is configurable in
these suites.

```sh
bun install --frozen-lockfile
bun run build
bunx playwright install chromium             # when Playwright Chromium is missing
bun run qa:browser                          # one worker; use QA_CHROME_CHANNEL=chrome for system Chrome
bun run qa:recovery
bun run qa:load
bun run qa:inventory
uv run --directory workers/vision --offline --locked python fetch_models.py  # first setup
NSL_WORKER_E2E=1 bun run test                # contract, typecheck, Go, vet, web
uv run --directory workers/vision --offline --locked pytest
```

The model setup fetches public assets into the ignored worker model directory.
If the models cannot be fetched, run `bun run test` for the default suite and
record the worker integration and model-dependent tests as unexecuted.

Run the larger suites sequentially. Each case starts the compiled Go binary on
a new loopback port and passes explicit `--db`, `--data`, and `--web` paths.
Synthetic video is generated locally. The default fixture explicitly disables
the on-demand vision worker and registers generated feature rows where activity
and landmark slicing need them. The live fake camera uses Chromium-generated
media. Browser routing rejects other HTTP origins for the test page. Tests close
the server and remove the test storage tree. For fault tests SQL changes only a
newly created synthetic database. Never substitute real recordings for fixtures.

## Browser coverage

The viewport capture iterates **1280×800, 1440×900, 1512×982, 1024×768**. It saves
PNG screenshots and element/viewport/scroll/focus measurements in
`dev-artifacts/qa/screenshots/`; failure screenshots are in
`dev-artifacts/qa/playwright/`. The test changes only the viewport dimensions,
so it does not simulate physical display pixel density or real viewing distance.
Long Nepali and English strings in the first vocabulary entry exercise wrapping.
The reviewed screenshot evidence and untested paths are recorded in
[PENDING-FIXES.md](PENDING-FIXES.md) and [QA-AUDIT.md](QA-AUDIT.md).

The browser tests separate the layout matrix, recording, editor and export
workflows so one detected defect does not hide unrelated coverage. Editor
fixtures run explicit Repair boundaries before exercising comparison and bulk
trim; a separate recovery characterization demonstrates why fresh automatic
proposals need that workaround at this baseline. Mutating tests read back the
session, timeline, sample or export from the API and check the specific change.

The Playwright drag tests specify the desired behavior and can fail on the
audited baseline. Recovery tests with “Characterization” comments assert the
current defect; flip those assertions to the intended behavior when integrating
the corresponding fix. A passed characterization does not mean the feature passed.

### Executed browser results

Chrome 158.0.8127.108 with Playwright 1.65.2: **10 passed, 4 failed, 0 skipped**.
The 76 captures cover 19 states at four sizes. The matrix ran in headless Chrome,
and its PNGs under `dev-artifacts/qa/screenshots/` were inspected along with the
matching layout metrics. `contact-<width>x<height>.png` in `dev-artifacts/qa/`
collects each viewport's captures.

| Passing scenario | Checked result |
| --- | --- |
| Viewport matrix | Collect, populated Vocabulary and Recordings, camera prep, volunteer presentation and recording, Review and its four tools, Explorer, Exports and Settings; action-bar geometry and visible Collect keyboard focus recorded. |
| Fake camera keyboard | Enter dismisses presentation; D toggles diagnostics; V and P pause/resume; B persists a retry event; Space persists an accepted repetition; E exposes finish confirmation. Durable media is readable by a ranged request. |
| Editor playback/modes | Sample-based seek, all three modes, Space play/pause, L loop, both frame arrows and both Shift arrows, I/O draft marks, Esc draft reset and J/K sample navigation. |
| Editor autosave/history | Persisted start and note, Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z, reset to proposal, corrected sign, A approval with advancement, R setting invalid. |
| Bulk editing | Two selected samples, a no-write preview, first and second operations with different absolute offsets, reload, undo/redo, and unselected bounds unchanged. |
| Manual negative | Mark in/out at the user-seeked playhead, select the class, then check exact recorded range, manual provenance and proposed state. Negative class correction has no UI entry point on this baseline. |
| Export and Explorer | Approve, explicitly process via API, create and validate through Exports; check manifest membership/annotation version, decode an Explorer snapshot clip, and verify the linked landmark preview contains `sourceTMs`. |
| Explorer loading/error | Delayed list response, synthetic 503, actionable retry state; captured at all four sizes. |
| Recording page interruption | Reload retains the acknowledged prefix, presents the intro, and the API can finalize retained footage. |
| Browser heap | Twelve alternating Review session loads and sample selections, with positive Chromium CDP JS heap measurements. |

The four failing browser cases are the **start handle**, **end handle**,
**whole interval drag** and **processing a fresh approval through its panel**.
For each drag, the response succeeded and incremented the revision, but the
requested boundary did not persist ([QA-07](PENDING-FIXES.md)). The processing
panel reported one approved sample but its button stayed disabled; the separate
API-to-browser export test covers the downstream flow ([QA-14](PENDING-FIXES.md)).
The export landmark browser step checks the linked preview response; it does
not assert an interactive landmark renderer.

Review did not horizontally or vertically scroll the document at any tested
size. The action bar sits at the viewport bottom and the center video element is
339–579 px high. The inspector scrolls independently when its content runs out
of space; the short fixture does not stress a long sample list in the browser.
Tab focus on Collect's input had a visible 2 px outline. The long labels fit
the vocabulary table, but the volunteer presentation clipped; Review playback
controls also overlapped the timeline. Explorer snapshot preview extends below
the fold (~1,894–2,022 px document height with selected video), so playing it
requires scrolling; the underlying inventory and admin screens were compact.
The contact sheets show unused area on sparse/empty views without establishing
a usability defect. This is not a full focus-order or accessibility audit.

## Fault and recovery coverage

`qa:recovery` ran **12 passed, 0 failed, 0 skipped**. It covers local API origin
guarding, duplicates, bad checksums, gaps, durable-prefix recovery
after killing the *synthetic* server, missing registered media and later retry,
unavailable simulated volume, cleanup after process retry, and expired/fresh
lease handling. The browser reload case verifies the first acknowledged chunk
survives and the retained prefix can be finalized; continuation on a new
MediaRecorder and valid resumed timestamps are not established.
`bun run qa:inventory -- --interrupt-export` hard-stops the synthetic server
mid-copy and verifies the incomplete export is unpublished after restart.
Abrupt OS/power loss, real drive removal and browser/system memory under physical
recording remain pending.
