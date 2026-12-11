# Coach OS Architecture Map

- `src/db/schema.ts` — Drizzle SQLite schema mirroring D1 snapshots plus local drafts, recovery records, and work state.
- `src/db/backfill/*.sql` — Offline backfill SQL aligned with D1 contracts.
- `src/lib/` — Domain stores and clients:
  - `programGroups.ts`, `planBuilderDraft.ts`, `planBuilderPublication.ts` — Program & workout composition
  - `libraryBaseline*.ts`, `libraryChange.ts`, `libraryBrowse.ts`, `exerciseMediaCatalogue.ts` — Library change-set management
  - `mediaCatalogue*.ts`, `mediaManagementProxy.ts` — Cloudflare Images/Stream coordination
  - `sessionStore.ts`, `sessionReview.ts`, `sessionCloseout.ts`, `sessionProcessingWorker.ts` — Session recording & closeout
  - `followUpTriage*.ts`, `todayDashboard*.ts`, `dayLedger*.ts` — Daily triage & cockpit views
- `src/pages/` — Astro pages & API proxies (`/builder`, `/clients`, `/library`, `/media`, `/intake`, `/follow-ups`, `/publications`).
