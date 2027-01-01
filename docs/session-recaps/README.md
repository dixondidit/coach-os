# Session recap prototypes

For [#37](https://github.com/dixondidit/coach-os/issues/37). Two ways to change the recap, compared with today's on three invented sessions.

**Recommendation: build A.** Keep the same four recap fields and change what goes in them. Lead with the movement and the cue, say who owns each next step, and show the coach's live note beside the recap editor. It needs no new stored data and no change to approval or to what gets published. Try B's per-moment review on paper before building it.

Open [prototype.html](prototype.html) in a browser. It is one file with no network access. Pick a session and a version, edit the wording, approve it, and watch what the client would get. Publishing is switched off and a reload clears everything.

![What Tamsin would receive from each version after the coach reviews it. All three name the setup change. Today puts it in the second bullet, A in the opening line, B in a marked box.](compare-technical.png)

The mostly-talk session is in [compare-talk.png](compare-talk.png).

## The versions

- **Today** is the current recap: an overview and up to three sections.
- **A, same fields, clearer words.** The coach edits the same form, with the live note on the same screen.
- **B, reviewed moments.** Each item says whether it was planned, shown, done, told to the coach or seen by the coach, and where that came from. The coach keeps it, leaves it out or holds it private. The recap is built from what they keep.

## What each person receives

Each cell gives the draft first, then the result after a careful coach review.

| Session | Today | A | B |
| --- | --- | --- | --- |
| **Jules**, mostly talk. One cue clicked. | The draft mentions a family matter and poor sleep. The coach removes both. The cue stays third in a list. 111 words, then 90. | Opens with the cue. Personal talk is already out. No edits. 64 words. | The cue has its own box. Nothing to confirm. 50 words. |
| **Tamsin**, technical. A silent setup change worked. | The draft says "a small change" helped. The coach finds the detail on the Notes tab and edits two fields. 91 words, then 107. | Same gap in the draft. The live note is on the same screen. Two fields edited. 69 words, then 83. | The coach confirms two moments taken from the live note. 32 words, then 57. |
| **Noor**, quiet. No movement record. | The draft says "Not recorded". The coach leaves it unpublished. | No draft. Nothing is sent. Needs step 2 below. | One question: was the hip flow done? Otherwise nothing is sent. |

A careful coach can fix today's recap too. The difference is how much they have to notice and rewrite.

## How they compare

| | Today | A | B |
| --- | --- | --- | --- |
| **Finding the cue** | Can sit anywhere in a list. | In the overview, so it also shows in the client's session list. | Clearest. One marked cue with its movement. |
| **Evidence** | The recap screen shows no sources. The live note is on another tab. | The live note is on screen. Transcript lines still need a search, and shown versus done is not visible. | Every item shows its source and type. |
| **Who does what** | Coach promises sit under "Your next steps". | Each line starts "For you" or "From me". | Separate lists. |
| **Privacy** | Nothing tells the draft to leave out personal talk. Private notes stay out. | Asks for training only. The coach still has to check. | Personal items start private, and the coach can choose to share one. Dictation is locked. |
| **Approval** | Any saved edit withdraws it. | Same. | Same rule. Well-supported items start in the recap as suggestions, so approval covers them. |
| **Carry forward** | The coach's session brief shows the overview, which can be a pleasantry. | The brief shows the movement and cue. | The coach picks items, including private ones. |
| **Coach effort** | Edit up to four text boxes. | Same boxes, usually less text. | Six items and two actions to read for Tamsin. |
| **Cost to build** | None | Small | New stored data, a new draft format and a new screen. |

## What the current code does

These came from reading the code and running the invented sessions through it.

1. **A coach promise can become the client's reminder.** The workout page's rest-day card shows the first line of "Your next steps". For Jules that is "I'll send you a ten-minute hotel room routine by Friday." For Noor, if the draft were published, it would be "We didn't agree anything new today." See `latestCoachNote` in [sessionPublicationRoute.ts](../../src/lib/sessionPublicationRoute.ts).
2. **The draft is asked for a minimum number of bullets.** Three for what we worked on, two each for feedback and next steps. That invites filler. It also never says to leave personal talk out. See `sessionDraftInstructions` in [sessionProcessingWorker.ts](../../tools/coach-os/src/lib/sessionProcessingWorker.ts).
3. **The draft only sees the transcript.** It never gets the agenda, the live note, or the Shown and Done marks on exercises. Tamsin's setup change cannot reach the draft.
4. **A session with nothing to say has no clean ending.** An empty generated draft fails the whole job, so the session lands in Failed. Approval requires "What we worked on", so an empty recap typed by hand stays in Needs review. Raw audio also stays, because the 30-day deletion clock starts when a recap is first published.
5. **The live note can belong to another session.** When no agenda is linked, the Live capture card uses one from the same day. Two recordings of one client on one day can show the same note.

## The smallest useful change

**Step 1** is A for sessions with something to report.

1. **Draft instructions.** Drop the minimum bullet counts. Leave feedback or next steps empty when there is nothing to say. Keep personal talk out. Never describe a planned or shown movement as done, or a prescribed number of reps as completed. Put client actions first, starting "For you:", then coach promises, starting "From me:". Still write one line under "What we worked on", even if it only says no movement is on record. An empty draft fails the job until step 2.
2. **Overview instructions.** Lead with the movement and the cue when there is one.
3. **Heading.** Rename "Your next steps" to "Next steps" in the client recap and the coach editor.
4. **Rest-day card.** Show the first "For you:" line. Show nothing when only the coach has something to do. Older recaps have no labels, so keep using their first line.
5. **Closeout.** Treat "From me:" lines as promises with the label removed, and skip "For you:" lines. Otherwise one promise appears twice, once from the plan and once from the recap. The check below reproduces that.
6. **Live note.** Show the Live capture card on the Client recap tab only when the agenda is linked to that session.

**Step 2** handles sessions like Noor's. Add a **No recap** choice that accepts an empty draft, clears the session from review and starts the audio deletion clock. Until then, the coach can leave the draft unpublished.

A short personal note with no movement would also need the publishing rules to accept an empty "What we worked on". Leave that until a coach asks for it.

## What can vary per person

- **Can vary:** whether a personal note or the cue comes first, how much detail and reasoning to include, which sections appear, and whether a quiet session gets a recap at all.
- **Stays fixed:** who owns each action, what counts as done, private notes staying private, and the coach approving the exact wording.

Start with the coach adjusting the wording. Add a saved preference only if the same edit keeps coming back for the same person.

## What each source can support

| Source | Good for | Cannot show |
| --- | --- | --- |
| Agenda | What was planned. Shown and Done marks on exercises record the coach's taps, but no review screen displays them. | That a ticked bullet was performed. It may only have been discussed. |
| Live note | What the coach saw, in their own shorthand. | Wording ready for a client. |
| Transcript | What was said, by whom and when. | Silent changes, or whether a movement happened. The word matching Closeout uses for promises cannot prove a recap line either. |
| Private dictation | The coach's interpretation and what to check next time. | Anything for the client. It stays private. |

## Flagging a moment nobody says aloud

| Option | Cost during the call | Notes |
| --- | --- | --- |
| Say it aloud: "Front foot forward two inches." | None | Best default. It reaches the transcript and helps the client too. |
| One line in the live note | A few seconds of typing | Works today. A puts it in front of the coach at review. |
| One question after the call: "What changed that you didn't say?" | None | Relies on memory. Worth testing against the live note. |
| A one-tap time marker ([#41](https://github.com/dixondidit/coach-os/issues/41)) | One tap | Says when, never what. Still needs a sentence from the coach. |
| Consented clips ([#39](https://github.com/dixondidit/coach-os/issues/39)) | One tap, plus separate consent | Keep separate from recaps, as below. |

**Clips.** The [private trial](../movement-clips/README.md) measured images 28 and 43 ms behind the audio, on one computer. Timing between real devices is unmeasured. Only the coach can view clips in that trial. They live in the open tab, last ten minutes at most, and either person can erase them. Before any clip informs a recap, someone must decide who can see it, how long it is kept, and what happens to wording based on a deleted clip. Nothing here records or plays video.

## Questions for a real trial

Use A with a few consenting clients for two or three sessions each.

1. Two days later, without looking, can the client name the movement, the cue and their next step?
2. Does the coach write a live note for silent changes, or does the moment get lost?
3. How long does review take, and how often does the coach fix a wrong "done" or a personal detail?
4. Does Done on an exercise mean the client performed it, or that the coach finished with it?
5. Is the overview enough to pick up from next time, or does the coach want to choose what carries forward?
6. Do clients want to see what was only shown, or what was planned and skipped?
7. After a quiet session, is no recap welcome, or does it feel like something was forgotten?

Build B if the coach often has to check sources or sort shown from done. If A's edits are quick and accurate, B is not worth its cost.

## Limits

- Every person, transcript, note and recap is invented. No model was called. The Today and A drafts were written by hand to follow the current and proposed instructions, so they show how each design behaves, not how often a model gets it right. The coach edits are hand-written too.
- The same author wrote the sessions and the recaps. Word counts describe these examples only.
- B's types, sources and private defaults are also hand-written. Whether a model could assign them reliably is untested.
- The prototype copies the current colors and layout by hand. It is not the live component. Its preview updates as you type, while the real one waits for Save.

## Reproduce the check

Install both apps' dependencies, then run this from the repo root. It takes about a second.

```sh
node --import tsx docs/session-recaps/check.mjs
```

[check.mjs](check.mjs) stores each Today and A recap with its live note, dictation, plan and transcript in a temporary session store. Using the real code, it confirms that:

- only the approved recap text is published
- an edit withdraws approval
- an empty recap is refused
- A's label causes the duplicate promise in Closeout

For these sessions, the prototype's rest-day card for Today matches the real code. A's card and all of B use the prototype's own logic. For B, the check confirms that kept items appear under their own type, and that waiting, private and left-out items and the listed private phrases do not appear. It does not click through the page.
