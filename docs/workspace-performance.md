# Client workspace switching

**First visits and returns had different costs.** Opening Build for the first time took 676 ms on main with 200 ms added per service call. Starting the two independent reads together and drawing only the nearby exercises brought that median to 342 ms. On an ordinary return there was no workspace request. Reducing the browser work cut that idle median from 150 to 20 ms.

## Click to usable content

Linux x64 development VM, 6 vCPUs, 9.7 GiB RAM, Node 24.21.0, Chromium 153.0.8010.12. The baseline is `7d20c5f`. Each cell shows the median (minimum–maximum) in ms across nine measured laps, after one warmup per condition. This is 270 measured switches per build. The sample is too small to estimate a tail percentile. The added delay applies to each Worker call. “Idle” uses the same services with no added delay.

| Visit and tab | Idle main | Idle fixed | +200 ms main | +200 ms fixed |
| --- | ---: | ---: | ---: | ---: |
| First · Cockpit | 105 (96–112) | 99 (70–122) | 290 (284–304) | 269 (260–286) |
| First · Build | 290 (281–314) | 146 (134–174) | 676 (665–684) | 342 (328–363) |
| First · Sessions | 199 (152–211) | 90 (68–120) | 200 (154–210) | 84 (71–107) |
| First · Messages | 77 (68–85) | 42 (36–56) | 273 (265–279) | 242 (236–252) |
| First · Progress | 132 (129–140) | 54 (45–74) | 132 (128–140) | 59 (49–89) |
| Repeat · Cockpit | 78 (75–82) | 21 (17–30) | 80 (75–85) | 21 (16–28) |
| Repeat · Build | 150 (146–155) | 20 (18–26) | 151 (148–160) | 21 (19–26) |
| Repeat · Sessions | 74 (70–79) | 23 (18–34) | 75 (70–79) | 24 (19–30) |
| Repeat · Messages | 56 (54–59) | 14 (10–22) | 58 (54–60) | 15 (11–21) |
| Repeat · Progress | 95 (92–98) | 39 (32–49) | 95 (91–99) | 37 (30–49) |
| Rapid · Cockpit | 281 (249–300) | 67 (61–96) | 271 (260–294) | 264 (252–283) |
| Rapid · Build | 318 (306–333) | 165 (138–208) | 692 (686–706) | 347 (327–362) |
| Rapid · Sessions | 303 (233–352) | 77 (63–89) | 80 (64–96) | 88 (63–107) |
| Rapid · Messages | 181 (173–195) | 78 (49–89) | 260 (248–266) | 264 (245–276) |
| Rapid · Progress | 240 (235–263) | 63 (52–68) | 97 (95–102) | 57 (52–70) |

## What the hidden tabs did

A separate instrumented run on the earlier fix (`5fb6cc2`) showed a switch from Sessions to Messages rendering all 560 draggable exercise cards and formatting 246 dates across the workspace. Only nine cards fit in the visible rail when Build was open. The rail contained 11,200 descendant elements. In a 32-second observation after the tabs settled there were no further fetches. A single quiet interval cannot rule out other background activity.

The editor, session review and other visited panels stay mounted so drafts and ongoing work survive. Stable callbacks let React skip panels whose inputs are unchanged. Active flags, focus requests, agenda saves and panel state still update normally. Date labels reuse two formatters.

The rail measures variable-height rows and keeps the active preview, drag source and focused controls mounted. At the same viewport the rail initially held 15 of the 560 cards, with 316 descendant elements. Search and facets still cover the full set. The tradeoff is a larger lazy download. Across all 18 first Build visits, decoded JavaScript grew from 223,364 to 269,859 bytes. The first visit still improved on loopback. Transfer time on a slower link will depend on bandwidth and compression.

To isolate this part of the change, the same diagnostic was rerun on `5fb6cc2` immediately before the rendering work. That version already overlapped the service reads and deferred mounting an unopened editor. The table shows the nine idle returns per tab in ms. The last two columns compare renderer medians, which can extend past the first usable frame.

| Return | Earlier fix | Final | Script | Style + layout |
| --- | ---: | ---: | ---: | ---: |
| Cockpit | 86 (76–123) | 21 (17–30) | 102.5 → 23.1 | 6.5 → 6.0 |
| Build | 161 (157–174) | 20 (18–26) | 59.5 → 7.6 | 80.2 → 7.5 |
| Sessions | 80 (77–95) | 23 (18–34) | 67.1 → 21.1 | 15.0 → 5.8 |
| Messages | 62 (58–76) | 14 (10–22) | 55.8 → 7.0 | 3.7 → 2.9 |
| Progress | 109 (104–118) | 39 (32–49) | 102.5 → 21.2 | 7.1 → 6.9 |

As a separate check on visit order, a temporary variation ran all 20 directions between tabs with 200 ms added per service call. Each of two fresh contexts opened all five tabs and completed a warmup circuit. Starting at Progress, follow the circuit above in steps of one, three, two and four positions, five clicks per step size. Repeat that sequence three times per context. That gave six samples per direction and 120 returns per build. All 20 medians fell. Across the 120 clicks the median went from 70 ms (49–168) on `5fb6cc2` to 20 ms (8–45). Both runs made the same 240 API requests by route and count, including 96 upstream calls.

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

- **Build.** On main the second service call began 209 ms into the delayed handler. On the final build the plan and Library reads started at 0.8 and 0.9 ms. The median API time fell from 442 to 249 ms, including 244 ms in Node and 6.9 ms in SQLite. A plan failure still stops the editor. The concurrent Library read may finish in the background, and only a failed Library read can fall back to the mirror. The browser still receives a 1.38 MB workspace. With the added delay, the final lazy script finished at 29 ms and script execution and style/layout took 72 and 28 ms respectively.
- **Rapid switches.** Rendering the editor after the coach left blocked the next tab. Studio now keeps the module and data ready and defers that first render until Build is visible. Its mount-time vocabulary request appeared in all 36 idle bursts leaving Build on main and two on the final build. In both, the workspace and builder script finished loading before the next click. In bursts ending on Sessions, idle script time fell from 321 to 63 ms and the list request started at 14 ms instead of 221 ms. When services were slow, the destination could appear before Build's response arrived even on main. The delayed ranges for rapid Messages and Sessions overlap, so no gain is clear there.
- **Cockpit and Progress.** Both still refresh on activation. With added delay, the retained live workout was usable at 21 ms on return and the new week response finished at 241 ms. Progress read the local history again in 17 ms, including 5.9 ms in SQLite.
- **Sessions and Messages.** The list and detail reads for Sessions were sequential and local. The first list request began at 17 ms on the final idle build, down from 100 ms. Messages still needed a service round trip for the first conversation list. Returning showed the existing list without fetching it again. Activity badge requests can run separately.

## Capacity and limits

The guest was 99–100% idle immediately before the main and final sequences. Utilization covers the whole guest including Chromium. Peak CPU and memory readings use approximately 250 ms samples. Node RSS includes both servers and the driver. The Node process averaged 0.2–0.3 CPU cores.

| Run | CPU busy mean / peak | Node peak RSS | Minimum available RAM |
| --- | ---: | ---: | ---: |
| Idle main | 26% / 50% | 430 MiB | 7,995 MiB |
| Idle fixed | 24% / 49% | 522 MiB | 8,060 MiB |
| +200 ms main | 17% / 41% | 433 MiB | 8,018 MiB |
| +200 ms fixed | 17% / 50% | 526 MiB | 8,013 MiB |

Peak Node RSS was higher on the final build. This includes the fixture services and test driver, and does not measure browser heap. The guest did not show sustained CPU or memory pressure. They isolate costs for one coach with synthetic history on loopback. Real networks, service processing, simultaneous users, live video, media-heavy libraries and other VM jobs can change the balance. A capacity decision would need correlated slow-click browser traces, server queue and event-loop delay, upstream wait, SQLite time, CPU contention and memory pressure from the affected environment. These results alone do not justify resizing.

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
- Each rapid sample starts a fresh workspace and schedules three mouse clicks 60 ms apart. The median observed gap was 60.3 ms on main (56–66 ms) and 60.4 ms after the fix (41–79 ms). The destination is a first visit. For Cockpit, Sessions and Progress, start with Build then Messages. For Build start with Messages then Sessions. For Messages start with Build then Sessions. Enter through Progress for the Cockpit destination and Cockpit for the others.
- Measure from the last click's browser timestamp through a frame with visible content, checked again on the next animation frame. Require the live workout heading and exercise row, the editable workout title for today, the latest session's editable title, the first conversation button or a populated Progress grid and plotted point. Check the destination again after outstanding requests settle. A retained view can be usable before its refresh completes.

## Reading the output

All times are milliseconds. Each sample includes the actual click offsets, script execution and style/layout counters from Chromium, plus Resource Timing for scripts and API calls. Negative starts are work initiated before the last click. The renderer counters span the entire action (all three clicks for rapid), through collection just after readiness. They can include overlapping work and instrumentation. The frame check approximates presentation, without measuring physical display latency.

The profiler records `bytes` after decoding and `encodedBytes` for the response body transferred, excluding headers. Compare these fields on a first visit using the same profiler and fixture on each build. The current fixture includes workout headings, exercises and recorded sets for the legacy Messages request. The historical timing tables above used an empty workout list.

For each API resource, `start` is relative to the last click, `ms` includes the response body and `server` runs from Node request handling through response finish. `db` counts synchronous SQLite preparation and execution including native row materialization. `remote` gives start offsets within that handler and fetch times to response headers. Body parsing, ORM work, projection and serialization can occupy the remaining handler time. Overlapping intervals must not be added. A canceled request can lack server timings.
