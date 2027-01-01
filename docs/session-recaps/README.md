# Session recap prototypes

For [#37](https://github.com/dixondidit/coach-os/issues/37). Two ways to change the recap, compared with today's on three invented sessions.

**Recommendation: build A.** Keep the same four recap fields and change what goes in them. Lead with the movement and the cue, say who owns each next step, and show the coach's live note beside the recap editor. It needs no new stored data and no change to approval or publishing. Try B's per-moment review on paper before building it.

Open [prototype.html](prototype.html) in a browser. It is one file with no network access. Pick a session and a version, edit the wording, approve it, and watch what the client would get. Publishing is switched off and a reload clears everything.

![What Tamsin would receive from each version. Today says a small change helped. A and B say what the change was.](compare-technical.png)

The mostly-talk session is in [compare-talk.png](compare-talk.png).

## The versions

- **Today** is the current recap: an overview and up to three sections.
- **A, same fields, clearer words.** The coach edits the same form, with the live note on the same screen.
- **B, reviewed moments.** Each item says whether it was planned, shown, done, told to the coach or seen by the coach, and where that came from. The coach keeps it, leaves it out or holds it private. The recap is built from what they keep.

## What each person receives

| Session | Today | A | B |
| --- | --- | --- | --- |
| **Jules**, mostly talk. One cue clicked. | 111 words. The cue is the third bullet. Mentions a family matter and poor sleep. | 64 words. Opens with the cue. Personal talk left out. | 50 words. The cue has its own box. |
| **Tamsin**, technical. A silent setup change worked. | 91 words. Says "a small change" helped, never which one. | 86 words, after one coach edit from the live note. Names the change. | 60 words, after the coach confirms two moments. Names the change. |
| **Noor**, quiet. No movement record. | 37 words, including "Not recorded". | Nothing is sent. | Nothing is sent, unless the coach confirms the hip flow was done. |

## How they compare

| | Today | A | B |
| --- | --- | --- | --- |
| **Finding the cue** | Can sit anywhere in a list. | In the overview, so it also shows in the client's session list. | Clearest. One marked cue with its movement. |
| **Evidence** | The recap screen shows no sources. The live note is on another tab. | The live note is on screen. Transcript lines still need a search. | Every item shows its source and type. |
| **Who does what** | Coach promises sit under "Your next steps". | Each line starts "For you" or "From me". | Separate lists. |
| **Privacy** | Nothing tells the draft to leave out personal talk. Private notes stay out. | Asks for training only. The coach still has to check. | Personal items start private. Dictation cannot be added. |
| **Approval** | Any saved edit withdraws it. | Same. | Same rule. |
| **Carry forward** | The coach's session brief shows the overview, often a pleasantry. | The brief shows the movement and cue. | The coach picks items, including private ones. |
| **Coach effort** | Edit three or four text boxes. | Same boxes, usually less text. | Six items and two actions to read for Tamsin. |
| **Cost to build** | None | Small | New stored data, a new draft format and a new screen. |

## What the current code does

These came from reading the code and running the invented sessions through it.

1. **A coach promise can become the client's reminder.** The workout page's rest-day card shows the first line of "Your next steps". For Jules that is "I'll send you a ten-minute hotel room routine by Friday." For Noor it is "We didn't agree anything new today." See `latestCoachNote` in [sessionPublicationRoute.ts](../../src/lib/sessionPublicationRoute.ts).
2. **The draft is asked for a minimum number of bullets.** Three for what we worked on, two each for feedback and next steps. That invites filler. See `sessionDraftInstructions` in [sessionProcessingWorker.ts](../../tools/coach-os/src/lib/sessionProcessingWorker.ts).
3. **The draft only sees the transcript.** It never gets the agenda, the live note, or the Shown and Done marks on exercises. Tamsin's setup change cannot reach the draft.
4. **A session with nothing to say has no clean ending.** An empty draft makes overview generation fail, and approval requires "What we worked on". An unapproved session stays in Needs review. Its raw audio also stays, because the 30-day deletion clock starts when a recap is first published.
5. **Existing transcript matching is too weak to act as evidence for recap lines.** It looks for shared words, so it misses paraphrases. It matched 5 of 8 lines for Jules today and 1 of 4 in A. It should stay limited to promises.

## The smallest useful change

Step 1 is A for any session with something to report.

1. In the draft instructions, drop the minimum bullet counts and leave feedback or next steps empty when there is nothing to say. Keep personal talk out. Never describe a planned or shown movement as done. Put client actions first, starting "For you:", then coach promises, starting "From me:".
2. In the overview instructions, lead with the movement and the cue when there is one.
3. Rename "Your next steps" to "Next steps" in the client recap and the coach editor.
4. Make Closeout ignore the "From me:" label. Without this, the same promise shows up twice, once from the plan and once from the recap. The check below reproduces it.
5. Show the existing Live capture card on the Client recap tab.

Step 2 handles sessions like Noor's. Add a **No recap** choice that skips the overview, clears the session from Needs review and starts the audio deletion clock. Until then, the coach can leave the draft unpublished.

A short personal note with no movement would also need the publishing rules to accept an empty "What we worked on". Leave that until a coach asks for it.

## What can vary per person

- **Can vary:** whether a personal note or the cue comes first, how much detail and reasoning to include, which sections appear, and whether a quiet session gets a recap at all.
- **Stays fixed:** who owns each action, what counts as done, private notes staying private, and the coach approving the exact wording.

Start with the coach adjusting the wording. Add a saved preference only if the same edit keeps coming back for the same person.

## What each source can support

| Source | Good for | Cannot show |
| --- | --- | --- |
| Agenda | What was planned. Shown and Done marks record the coach's taps. | That a ticked bullet was performed. It may only have been discussed. |
| Live note | What the coach saw, in their own shorthand. | Wording ready for a client. |
| Transcript | What was said, by whom and when. | Silent changes, or whether a movement happened. |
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

- Every person, transcript, note and recap is invented. No model was called. The Today and A drafts were written by hand to follow the current and proposed instructions, so they show how each design behaves, not how often a model gets it right.
- The same author wrote the sessions and the recaps. Word counts describe these examples only.
- B's types, sources and private defaults are also hand-written. Whether a model could assign them reliably is untested.
- The prototype copies the current colors and layout by hand. It is not the live component.

## Reproduce the check

Install both apps' dependencies, then run this from the repo root. It takes about a second.

```sh
node --import tsx docs/session-recaps/check.mjs
```

[check.mjs](check.mjs) puts the Today and A wording through the real session store, approval, publishing format, Closeout and rest-day card, using a temporary folder. It confirms that private notes stay out, that an edit withdraws approval, that A's label causes the duplicate promise, and that an empty draft is refused. For B it runs the prototype's own logic and confirms that unreviewed and private items never reach the client.
