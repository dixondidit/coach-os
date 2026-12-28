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

## Session schedule

Open **Schedule** in Studio to book one session or a series of 2 to 52 weekly
sessions. The week uses `COACH_DEFAULT_TIME_ZONE`. Each booking keeps the wall
time in the zone you select. If a clock change skips or repeats that time,
choose another start. A conflict on any date leaves the entire booking unchanged.

**Move** and **Cancel** can apply to one session or to that session and the
rest of the series. The latter skips later appointments that were moved or
cancelled individually. Workouts, private agendas and ad hoc calls stay separate.
Clients see their next session on the dashboard and up to eight in **Sessions**,
in their browser's time zone.

The Worker stores bookings in D1 (migration `0006_session_appointments.sql`).
Studio uses its existing service connection to `/api/admin/appointments`.
The signed-in client's `GET /api/communication/appointments?id=<id>` returns
only their own occurrence, or 404 for an unknown or other client's ID.
Use a fresh lookup to check `clientEmail`, `startsAt` and `endsAt` (Unix seconds),
`status` (`scheduled` or `cancelled`) and `revision` before relying on a time
window. A move or cancellation keeps the ID and increments the revision.

## Movement marks on client videos

Clients often film themselves setting up. A client video can carry a movement
start and an optional end, kept in `sessions.sqlite` on this machine and never
sent to the client. **Play video** then begins about a second before the start
and offers **From the beginning**. In Messages, **Set movement start** plays the
archive copy so the coach can set, correct or clear both. Mark up opens at the
same place, shows both on its scrub bar and starts with them as its loop; **Set
start here** and **Set end here** correct them at the frame shown. Once the coach
has set or cleared them, an agent cannot change them. `client:erase` removes them.

`client:videos` lets an agent go through client videos without marking any
message read. Opening a thread in the browser marks it read, so agents should
use this instead. Every command prints JSON, and times are in seconds.

```bash
npm run client:videos -- list                 # conversations not yet addressed, in the order to answer them
npm run client:videos -- archive --email client@example.com --message <id>
npm run client:videos -- mark --email client@example.com --message <id> --start 12.4 --end 31
npm run client:videos -- clear --email client@example.com --message <id>
```

`list` puts a direct question first, then reported pain, then the longest wait.
It goes by the [review brief](#review-briefs) where there is one, and otherwise by
the note sent with the video. Today's **Waiting on you** uses the same order and
quotes the pain. A video the coach has already written after is `answered`, and
comes last. Today shows no row for it beside a waiting video or an unread message,
and otherwise keeps its conversation, last, until the coach marks it done.
Dismissing a line of a brief does not move its video.

Add `--dry-run` to `archive`, `mark` or `clear` to write nothing. The server is
the one `client:agenda` uses, or `--url`. `archive` prints the local path on the
Coach OS host. On another machine add `--save-to DIR`, and delete that copy when
you are done: `client:erase` cannot reach it.

**Privacy:** frames, clips or contact sheets shown to a hosted model leave this
machine. To find the start without that, use a local model or FFmpeg. This
prints when each still stretch ends. Treat it as a hint, since walking into
place counts as movement too:

```bash
ffmpeg -hide_banner -nostats -i <path> -an -vf freezedetect=n=-50dB:d=1 -f null - 2>&1 | grep freeze_end
```

A wrong mark costs the coach one click.

### Suggested stills

An agent can find the useful frames of a video ahead of time. It looks at a
contact sheet, then at full-size frames, and suggests up to 8 stills, each with
a time and a short reason. A pair to compare counts as two.

```bash
npm run client:videos -- sheet --email client@example.com --message <id> --out <dir>
npm run client:videos -- frames --email client@example.com --message <id> --out <dir> --at 12.383 --at 14.05
npm run client:videos -- suggest --email client@example.com --message <id> \
  --still "12.383 bottom of rep 3" --pair "2.117,14.05 bottom of the first and last rep"
npm run client:videos -- withdraw --email client@example.com --message <id>
```

These need FFmpeg, and archive the video first when needed. `sheet` spaces its
frames evenly between the movement marks, or across the whole video without
them; `--start`, `--end` and `--count` change that. Each tile shows its time, and
`times` lists them. Any time means the frame on screen then, and comes back as
the middle of that frame. `suggest` refuses a time outside the video and replaces
what an agent suggested before. `list` shows what is waiting. Take what `sheet`
and `frames` write as private footage: the privacy note above applies, and delete
it when you are done, since `client:erase` cannot reach it.

The message says how many are waiting. In Mark up they sit in a strip of their
own. A time moves the video there, and the coach can step either way before
**Grab frame** adds a still, up to the reply's 4. Once both frames of a pair are
grabbed, **Compare** puts them side by side. The coach can dismiss one or all,
and an agent that suggests the same frame again does not bring it back. Sending
the stills dismisses the rest; sending a voice-over leaves them. The reasons never enter the reply or reach the
client. Only times and reasons are kept, in `sessions.sqlite` on this machine,
and `client:erase` removes them.

### Review briefs

An agent can gather what the coach needs before answering a form check. The coach
sees it as a private note beside the video, and can collapse it, dismiss any line
or dismiss all of it.

Briefs are off until the coach turns them on, because preparing one with a hosted
model shares client text and footage. After reading what is shared below, set
`COACH_OS_REVIEW_BRIEFS=true` for the Coach OS server and restart it. While it is
off, the server refuses `facts` and `brief`. Nothing here starts by itself, and no
scheduled job is set up.

```bash
npm run client:videos -- facts --email client@example.com --message <id>
npm run client:videos -- brief --email client@example.com --message <id> --stream-uid <uid> \
  --question "Is my depth better than last week?" --pain "left knee pinches" \
  --rep 2.1 --rep 4.6 --rep 7.2 --check "7.2 left knee at the bottom of rep 3"
```

- `--stream-uid` is the `streamUid` that `facts` gave. If the footage has been
  replaced since, the brief is refused.
- `--question` is what the client asked, in one line. Use `--no-question` when they
  did not ask one.
- `--pain` is copied from what the client wrote with this video, not with another
  one. It is refused if they did not write it, or wrote that it does not hurt. The
  coach sees the whole sentence. Pain in the video's own note is added even when it
  is left out.
- `--rep` is when each rep starts, up to 30.
- `--check` is a time and a place to look, up to 3. Say where to look, not what is
  there: "left knee at the bottom of rep 3", never "left knee caves in". It takes
  only parts of the body, equipment and moments of a rep, so anything that reads as
  a finding is refused.
- For a video with no exercise attached, suggest one with `--exercise NAME`, or
  from the `workouts` that `facts` lists with `--workout DATE --occurrence ID
  [--set N [--side left|right]]`. It is attached only when the coach confirms it.

Prescribed and logged work, the previous video of the exercise and the coach's
reply after it are not written by the agent. Coach OS looks them up when the
brief is opened. Running `brief` again replaces the last one, and what the coach
dismissed stays dismissed. To prepare every waiting video, go through `list`:
`brief` is null where there is none, and `briefDismissed` means leave it alone.

**What reaches a hosted model** is what the agent running these commands reads:

| Command | What it holds |
| --- | --- |
| `list` | Each client's email, conversation title, exercise and the note sent with the video, with its marks, suggested stills and brief |
| `facts` | Up to 50 messages of that conversation, both sides. The exercise with prescribed and logged sets, or the client's workouts within two weeks. The coach's reply to the previous video |
| `sheet`, `frames` | Pictures of the client, only if the agent opens them |

The video file goes nowhere by itself. A brief with `--rep` or `--check` archives
it on this machine first. A local model keeps all of this here. Without footage,
leave out `--rep` and `--check`.

A brief is kept in `sessions.sqlite` on this machine, and `client:erase` removes
it. It never enters a reply, a recap or the client file, and never reaches the
client app.

## Reply drafts

What the coach writes in Messages or draws in Mark up saves by itself in
`sessions.sqlite` on this machine: the text, the email choice, and the stills
with their marks, compare layout and overlay settings. Another browser shows the
same draft. A tab left open from before overlays or paths says a still laid over
another, or one with a path, could not load. Reload that tab.
Drafts show in the conversation list, on the video, and in **Waiting on you**.
Sending or **Discard draft** deletes one, and so does `client:erase`. Nothing
reaches the client before it is sent. Attached files and voice-overs are not
saved.

A save made over a newer draft is refused, and the page asks which one to keep.
Mark-up drafts an older version kept in one browser are imported when that
browser next opens the client's Messages or live call.

`client:drafts` lets an agent write a reply for the coach to finish. It cannot
send. The draft is labelled as written by an agent until the coach edits it, and
after that an agent cannot change it. Every command prints JSON.

```bash
npm run client:drafts -- list --email client@example.com
npm run client:drafts -- write --email client@example.com --conversation <id> --text "Nice depth." --notify no
npm run client:drafts -- write --email client@example.com --video <message id> --text "Watch the knee."
npm run client:drafts -- write --email client@example.com --video <message id> --text "Watch the knee." \
  --still 12.383 --pair 2.117,14.05
npm run client:drafts -- clear --email client@example.com --conversation <id>
```

A `--video` draft waits in that video's Mark up and is sent with a still.
`--still` and `--pair` put up to 4 stills in it, at times `client:videos sheet`
and `frames` give. A pair is one compare still. They are the frames **Grab
frame** would take, at full size, and the coach can draw on, remove or add to
them. Use `client:videos suggest` instead for moments the coach should choose
from. Stills need FFmpeg and archive the video first when needed. Off the Coach
OS host add `--save-to DIR`, and delete that copy when you are done:
`client:erase` cannot reach it.

To replace an agent's own draft, pass the `saveId` that `list` shows as
`--replaces`. Text, email choice or stills you leave out stay as they were, and
stills you give replace all the ones there. Add
`--dry-run` to `write` or `clear` to change nothing. The server is the one
`client:agenda` uses, or `--url`.

## Live transcript timing

Session Review seeks in seconds from the beginning of the local recording. The
importer treats contemporary Unix seconds, Unix milliseconds and ISO dates as
absolute times. Short numeric offsets are milliseconds and clocks are relative.
The browser saves the recorder start with the audio chunks, including on crash
recovery. The importer checks it against the call window. Room creation can
precede capture and job creation can follow it by hours.

For example, if recording starts at Unix millisecond `1700000000250` and
“Brace before you hinge” starts at Unix second `1700000003.500`, selecting the
phrase should play at **3.25 s**, after the opening silence. An explicit end of
`1700000004.750` becomes **4.5 s**. Missing ends use the next start or the
segment's own start for the last turn. Speech before recording starts is
clamped to zero so later cues keep their offsets.

When the origin is missing or inconsistent, including transcript-only imports,
the first absolute turn anchors the transcript at zero. This preserves elapsed
time but loses any initial silence. For a new transcript-only import with
absolute times, Coach OS keeps the first timestamp. If audio arrives later,
Coach OS aligns untouched cues during attachment using the recorder start.
Edited, reviewed or ambiguous cues keep their times and the server logs a
warning. Approved sessions and sessions with a publication attempt skip late
attachment. Check an early and a late phrase if the browser clock may be off.

### Review an earlier import

1. In **Transcript lookup**, use **Download JSON**. Keep all artifacts in private
   storage outside the checkout. Look for live segments with `rtk-` IDs, starts
   beyond the recording duration (often around 1,700,000 s) and a compressed
   span (an hour appears as 3.6 s). These symptoms identify candidates only.
2. Match the original CSV to the same recording. Confirm the recorder start
   from capture metadata or subtract a known phrase's measured playback offset
   from its absolute timestamp. Verify independently against a second phrase.
   If the source, units, origin or one-to-one turn order is uncertain, mark the
   case for manual review. Old rounded offsets can have lost precision.
3. For a confirmed Unix-seconds CSV, run this read-only comparison from the
   repository root with the two private paths and verified origin in ms.
   It checks the turn mapping only. It cannot verify the recorder clock.
   A mismatch, an edited passage or a first turn at zero (possibly clipped)
   requires manual alignment.

```bash
node --import tsx --input-type=module - /private/review.json /private/transcript.csv 1700000000250 <<'JS'
import { readFileSync, writeFileSync } from 'node:fs'
import { emptySessionDraft, validateSessionDraft } from './tools/coach-os/src/lib/sessionReview.ts'
import { parseRealtimeTranscriptCsv } from './tools/coach-os/src/lib/liveSessionTranscript.ts'
const [review, csv, origin] = process.argv.slice(2)
const { date, segments } = JSON.parse(readFileSync(review, 'utf8'))
const recordingStartedAtMs = Number(origin)
const source = readFileSync(csv, 'utf8')
const next = parseRealtimeTranscriptCsv(source, { recordingStartedAtMs })
if (!Number.isSafeInteger(recordingStartedAtMs) || recordingStartedAtMs < Date.UTC(2000, 0, 1)
    || !next.length || next.length !== segments.length || next[0].start === 0
    || new Set(segments.map(s => s.id)).size !== segments.length
    || next.some((s, i) => s.text !== segments[i].text || !Number.isFinite(segments[i].start)
      || Math.abs((recordingStartedAtMs + s.start * 1000) / 1e6 - segments[i].start) > 0.00051)) {
  throw Error('Ambiguous source or turn mapping. Review manually.')
}
console.table(segments.map(({ id, start, end }, i) => ({
  id, start, end, proposedStart: next[i].start, proposedEnd: next[i].end
})))
if (process.env.RECOVERY_BUNDLE) {
  const draft = emptySessionDraft(date, 'Private timing review')
  draft.segments = segments.map((s, i) => ({ ...s, start: next[i].start, end: next[i].end }))
  writeFileSync(process.env.RECOVERY_BUNDLE, JSON.stringify(validateSessionDraft(draft)), { flag: 'wx', mode: 0o600 })
}
JS
```

4. Verify the proposed times against the audio, especially the first and last
   turns. If they match, repeat the command with
   `RECOVERY_BUNDLE=/private/recovered.json` before `node`. This creates a new
   transcript-only draft with the current IDs, speakers, text and review flags.
   It refuses to overwrite a file.
5. To play the recovered draft, use an isolated local Studio with a fresh
   session directory and an authorized copy of the audio (up to 100 MB).
   Substitute the matching local client's email. Keep the original session,
   checkpoints, approvals and publication intact. Do not republish the copy.

```bash
export COACH_OS_SESSION_DATA_DIR=/private/timing-review
npm --prefix tools/coach-os run sessions:import -- --email client@example.com \
  --bundle /private/recovered.json --audio /private/recording.webm
npm --prefix tools/coach-os run dev
```
