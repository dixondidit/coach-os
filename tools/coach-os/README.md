# Coach OS Studio

Local/private Astro + React Node application for program design, exercise library administration, media management, live session workspace, recap review, and follow-up triage.

## Commands

```bash
npm ci --include=dev
npm run dev          # http://127.0.0.1:4322
npm run build        # Build standalone SSR bundle to dist/
npm run db:upgrade   # Apply transactional SQLite migrations to COACH_OS_DB_PATH
npm run sync:pull    # Pull snapshots from production Worker API into coach.db
```
