# Client workspace switching

**Build caused the longest wait.** With 200 ms added to each service call, the median first visit took 676 ms on main and 466 ms after the fix. Starting the published plan and Library reads together saved one round trip. Both reads are fresh on workspace load. A plan failure still stops the editor, and a Library failure still falls back to the mirror.

Build also rendered the editor when its data arrived after the coach had already switched away. Keeping the response and deferring that first render until Build is visible cut the idle median for a rapid switch through Build to Sessions from 303 to 73 ms. Once visible, the editor stays mounted with its draft. Ordinary returns to Build still took about 150 ms.

## Click to usable content

Linux x64 development VM, 6 vCPUs, 9.7 GiB RAM, Node 24.21.0, Chromium 153.0.8010.12. The baseline is `7d20c5f`. Each cell shows the median (minimum–maximum) in ms across nine measured laps, after one warmup per condition. This is 270 measured switches per build. The sample is too small to estimate a tail percentile. The added delay applies to each Worker call. “Idle” uses the same services with no added delay.

| Visit and tab | Idle main | Idle fixed | +200 ms main | +200 ms fixed |
| --- | ---: | ---: | ---: | ---: |
| First · Cockpit | 105 (96–112) | 106 (97–126) | 290 (284–304) | 287 (276–291) |
| First · Build | 290 (281–314) | 293 (281–330) | 676 (665–684) | 466 (460–472) |
| First · Sessions | 199 (152–211) | 198 (156–210) | 200 (154–210) | 157 (147–213) |
| First · Messages | 77 (68–85) | 74 (68–93) | 273 (265–279) | 270 (264–278) |
| First · Progress | 132 (129–140) | 131 (125–140) | 132 (128–140) | 132 (126–140) |
| Repeat · Cockpit | 78 (75–82) | 75 (74–81) | 80 (75–85) | 76 (74–85) |
| Repeat · Build | 150 (146–155) | 149 (144–159) | 151 (148–160) | 149 (148–156) |
| Repeat · Sessions | 74 (70–79) | 73 (71–84) | 75 (70–79) | 75 (70–77) |
| Repeat · Messages | 56 (54–59) | 55 (54–60) | 58 (54–60) | 58 (54–64) |
| Repeat · Progress | 95 (92–98) | 98 (95–101) | 95 (91–99) | 95 (93–99) |
| Rapid · Cockpit | 281 (249–300) | 89 (83–110) | 271 (260–294) | 269 (259–277) |
| Rapid · Build | 318 (306–333) | 310 (302–325) | 692 (686–706) | 489 (479–517) |
| Rapid · Sessions | 303 (233–352) | 73 (68–93) | 80 (64–96) | 77 (66–93) |
| Rapid · Messages | 181 (173–195) | 71 (62–77) | 260 (248–266) | 260 (248–274) |
| Rapid · Progress | 240 (235–263) | 103 (98–112) | 97 (95–102) | 97 (95–121) |

## Where the time went

Median first visit on main, in ms. The table follows the request that supplies each view. The script column measures browser execution. Lazy JS shows the last chunk's completion relative to the click. A blank means the tab needed no further script download. SQLite and service waits sit inside the handler, which sits inside the browser request. Sessions shows list then detail.

| Tab | Added delay | Lazy JS end | Script | Style + layout | API duration | Handler | SQLite | Service wait |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cockpit | 0 | | 69 | 27 | 18 | 12 | 0.2 | 2 |
| Build | 0 | 61 | 128 | 95 | 47 | 42 | 6.6 | 3 then 3 |
| Sessions | 0 | 44 | 148 | 29 | 9 then 6 | 6 then 4 | 4.1 then 0.5 | 0 |
| Messages | 0 | | 49 | 5 | 4 | 3 | 0 | 1 |
| Progress | 0 | | 109 | 12 | 15 | 13 | 5.2 | 0 |
| Cockpit | 200 | | 81 | 30 | 217 | 205 | 0.2 | 202 |
| Build | 200 | 20 | 136 | 95 | 442 | 439 | 6.4 | 202 then 202 |
| Sessions | 200 | 43 | 153 | 29 | 9 then 6 | 7 then 4 | 5.3 then 0.6 | 0 |
| Messages | 200 | | 52 | 5 | 203 | 202 | 0 | 201 |
| Progress | 200 | | 109 | 11 | 15 | 14 | 5.2 | 0 |

- **Build.** With 200 ms added, the Library request started 209 ms into the handler on main. The two services were the largest measured wait. The editor still has to process a 1.38 MB workspace and lay out its exercise list. At zero added delay the last script finished around 61 ms, overlapping the workspace response. On return no workspace request was made. The browser spent about 54 ms in script and 76 ms in style and layout on main.
- **Rapid switches.** A run with concurrent reads alone cut delayed first Build to 464 ms but moved work into other tabs. Rapid Cockpit went from 271 to 307 ms and Messages from 260 to 301 ms. A browser test confirmed the editor mounted after the coach had left. Its mount-time vocabulary request appeared in all 36 idle bursts leaving Build on main and none after the fix. Deferring that initial hidden mount cut idle script time across the three clicks ending in Sessions from 321 to 92 ms. The wait before its list request started fell from 221 to 30 ms. With slower services the target can appear before Build's data even arrives, explaining some faster rapid results under delay.
- **Cockpit and Progress.** On return with added delay, Cockpit showed the previous live workout at 80 ms on main. The new live week response ended at 305 ms. Progress read its local history again in 12 ms including about 5 ms in SQLite. These reads still run on activation.
- **Sessions and Messages.** The Sessions list and detail were sequential, both local. The first list request started about 100 ms after the click. The first conversation list needed one service round trip. Returning showed the existing list without fetching it again. Activity badge requests can run separately.

After the fix, the two delayed Build reads started 0.6 and 0.8 ms into the handler. With their waits overlapping, the median API duration fell from 442 to 239 ms. Node took 237 ms including 6.2 ms in SQLite. The last lazy script finished 15 ms after the click. Browser execution and style/layout took about 134 and 94 ms respectively. The rapid median ending on Build fell from 692 to 489 ms. Changes of a few ms and differences inside the wide first Sessions range are inconclusive.

## Capacity and limits

The guest was 99–100% idle immediately before each measured sequence. Utilization covers the whole guest including Chromium. Peak CPU and memory readings use approximately 250 ms samples. Node RSS includes both servers and the driver. The Node process averaged 0.2–0.3 CPU cores.

| Run | CPU busy mean / peak | Node peak RSS | Minimum available RAM |
| --- | ---: | ---: | ---: |
| Idle main | 26% / 50% | 430 MiB | 7,995 MiB |
| Idle fixed | 25% / 45% | 441 MiB | 8,061 MiB |
| +200 ms main | 17% / 41% | 433 MiB | 8,018 MiB |
| +200 ms fixed | 17% / 58% | 461 MiB | 8,007 MiB |

There was no sustained whole-guest saturation in these runs. They isolate costs for one coach with synthetic history on loopback. Real networks, service processing, simultaneous users, live video, media-heavy libraries and other VM jobs can change the balance. A capacity decision would need correlated slow-click browser traces, server queue and event-loop delay, upstream wait, SQLite time, CPU contention and memory pressure from the affected environment. These results alone do not justify resizing.

## Reproduce

Use the repo's Node and npm versions and a clean checkout with no tenant configuration. Install both apps and Playwright Chromium once. On a shared Linux runner, take the same exclusive lock around setup and each complete run. Wait for other heavy work to finish before sampling.

```sh
flock --exclusive "$HOME/.coach-os-verify.lock" bash -ec '
  npm ci --include=dev
  npm --prefix tools/coach-os ci --include=dev
  npx playwright install chromium
'
flock --exclusive "$HOME/.coach-os-verify.lock" npm run profile:workspace
```

The npm command builds Studio. To rerun against that build and save only JSON Lines, use the following command. The optional argument sets the number of measured laps per condition (default 9). Timing is diagnostic only and runs outside CI.

```sh
flock --exclusive "$HOME/.coach-os-verify.lock" node --import tsx e2e/profile-workspace.mjs 9 > workspace.jsonl
```

For the baseline, use the same two profiler files (`e2e/profile-workspace.mjs` and `e2e/support/workspace-fixture.mjs`) in a disposable checkout of `7d20c5f`. Install as above, build with `npm --prefix tools/coach-os run build` under the lock and run the Node command.

## What the clock measures

- One built Astro Node handler, temporary SQLite mirror and session stores, and a loopback Worker stand-in. Both servers run in the profiler process. Each upstream GET has either zero added delay or 200 ms added delay, including background reads. The browser talks to the real Studio routes. No external service, account or sync is required.
- Two synthetic clients with 52 weeks each, 156 published workouts of six exercises, 936 prescriptions, 2,808 checked and logged sets and 52 session reviews with 300 transcript segments apiece. The selected client has 25 conversations, one unread. The shared Library has 560 exercises without media. Today's date is UTC.
- Headless Chromium at 1440 × 1000. Each lap uses seven fresh browser contexts. The server and browser processes stay up. Each condition starts with one full discarded lap. The clock excludes document loading and initial hydration.
- First visits start from Cockpit, then open Build, Sessions, Messages and Progress in order. A separate context starts on Progress for the first Cockpit click. Repeat visits make a second circuit in the original workspace. Allow pending requests to finish between individual switches.
- Each rapid sample starts a fresh workspace and schedules three mouse clicks 60 ms apart. The median observed gap was 60.3 ms on both builds (56–66 ms on main, 48–72 ms after the fix). The destination is a first visit. For Cockpit, Sessions and Progress, start with Build then Messages. For Build start with Messages then Sessions. For Messages start with Build then Sessions. Enter through Progress for the Cockpit destination and Cockpit for the others.
- Measure from the last click's browser timestamp through a frame with visible content, checked again on the next animation frame. Require the live workout heading and exercise row, the editable workout title for today, the latest session's editable title, the first conversation button or a populated Progress grid and plotted point. Check the destination again after outstanding requests settle. A retained view can be usable before its refresh completes.

## Reading the output

All times are milliseconds. Each sample includes the actual click offsets, script execution and style/layout counters from Chromium, plus Resource Timing for scripts and API calls. Negative starts are work initiated before the last click. The renderer counters span the entire action (all three clicks for rapid), through collection just after readiness. They can include overlapping work and instrumentation. The frame check approximates presentation, without measuring physical display latency.

For each API resource, `start` is relative to the last click, `ms` includes the response body and `server` runs from Node request handling through response finish. `db` counts synchronous SQLite preparation and execution including native row materialization. `remote` gives start offsets within that handler and fetch times to response headers. Body parsing, ORM work, projection and serialization can occupy the remaining handler time. Overlapping intervals must not be added. A canceled request can lack server timings.
