# Plan, Run and Review: three ways to lay out one client

Piece 4 of issue #126 ("UI roadmap: session first") replaces the coach's stacked tab rows with three modes per client: Plan, Run and Review. The layout is still open. This folder holds three static mocks to pick from. Nothing in the app has changed.

Open [`index.html`](index.html) from disk to click through them. The pages are plain HTML and CSS with the app's dark colours, type and control shapes, and the local demo's client (Alex Rivera).

## Side by side

Taps are counted on the phone, from the client's page as it opens, with the Run screen from PR #128 in place.

| | Today | A. Three modes in a bar | B. Client home with the next action | C. Strip that follows the session |
| --- | --- | --- | --- | --- |
| In one line | Six equal tabs under the client's name, Build last | Plan, Run and Review always on screen: a bottom bar on the phone, a switch beside the name on the desktop | One home per client says what to do next and folds the rest under Plan and Review. Every screen is one tap in, one tap back | A three-step strip under the name moves by itself: Plan before, Run during, Review after. Tap a step to override |
| Phone: height taken by navigation | 234 px in four rows | 53 px on top, 65 px bar at the bottom | 125 px on the home, 53 px on every other screen | 145 px (106 px mid-session) |
| Desktop: height taken by navigation | 152 px | 118 px | 57 px, plus a 320 px column on the left | 148 px |
| Build | 1 (sixth tab of six) | 1 | 1 from the home (2 when Plan is folded), one more from any other screen | 0 when the strip is on Plan, otherwise 1 |
| Today's Run screen | 1 from the Cockpit, 2 from another tab | 1 from Run, 2 from Plan or Review. 1 to get back to a running session from anywhere | 1 from the home, 2 from any other screen | 1 on a session day, 0 to get back to a running session, 2 on other days |
| Session note | 0 taps, but 1,377 px down the page (about a screen and a half of scrolling) | 0 on Run, on the first screen. 1 from Plan or Review | 1 from the home (Today). 0 once the session runs | 0 on a session day and mid-session, otherwise 1 |
| Closeout | 2 (Sessions, then Closeout, which sits 963 px down the page) | 1 when a promise is waiting, otherwise 2 | 1 from the home when it is the next thing (2 when it is not and Review is folded), one more from any other screen | 0 after End, until it is done. Otherwise 1 or 2 |
| Progress | 1 | 2 (one more than today) | 1 or 2 from the home, depending on whether Review is unfolded | 2 (one more than today) |
| Messages | 1 | 1 from anywhere, and it opens over the screen you are on | 1 from the home, 2 from any other screen | 1 from anywhere |
| Library and Follow-ups on the phone | 1 | 2 (menu button, then the page) | 1 from the home, 2 from any other screen | 2 |
| New data needed | | None | A rule for "what is next", built on the one the Today page already has. No new table | Yes. Where the session is must be stored on the server. See [What would need new data](#what-would-need-new-data) |
| Biggest risk | | The bar sits under the docked note mid-session. Progress is one tap deeper | On the phone, moving between two screens always passes through the home | The screen changes by itself, and guesses wrong when nothing is booked |

Sheets of each option (every frame is also saved on its own in [`screenshots/`](screenshots/)):

| | Phone, 390 px | Desktop, 1280 px |
| --- | --- | --- |
| A | ![Option A on the phone](screenshots/option-a-phone.png) | ![Option A on the desktop](screenshots/option-a-desktop.png) |
| B | ![Option B on the phone](screenshots/option-b-phone.png) | ![Option B on the desktop](screenshots/option-b-desktop.png) |
| C | ![Option C on the phone](screenshots/option-c-phone.png) | ![Option C on the desktop](screenshots/option-c-desktop.png) |

## Recommendation: A, with one thing borrowed from C

Pick **A, three modes in a bar**.

- It is what the issue asks for with the least new machinery. It regroups screens that exist and needs no new data.
- Things stay where the coach left them. Mid-session the coach can step into Review to check last week's numbers and come back to the set in one tap, because Run shows the session clock while a session is running.
- On the phone, navigation drops from 234 px in four rows to one 53 px row and a bar under the thumb. The session note moves from a screen and a half down to the first screen.

Borrow one thing from C: on a day with a workout or a booked session, open the client on Run. Decide that once, when the page opens, and never move the coach after that.

What A costs:

- Progress is two taps, not one.
- On the phone, Library and Follow-ups move behind a menu button while a client is open.
- The bar sits right under the docked note during a session. That needs trying in a real session before it is called done, as the issue already says for the Run screen.

Why not the others. B is the calmest home and the best place to see what is waiting, but on a phone every move between two screens costs a trip back to the home, and on the desktop its column squeezes Build. C is the fastest when it guesses right, and it names the session on every screen, but it moves controls without being asked and depends on session state the server does not hold yet.

## Decisions for the owner

1. Which option: A, B or C.
2. For A and C: may Library and Follow-ups sit behind a menu button on the phone while a client is open? It frees 57 px on every client screen and costs one tap.
3. For A and C: is Progress acceptable at two taps inside Review, or should it stay one tap away?

## Inventory: the coach's view of one client today

Taken from the local demo (`docs/local-demo.md`) on `main`, with Alex Rivera open at `/builder/<email>`.

<img src="screenshots/today-cockpit-phone.png" width="390" alt="The Cockpit today on the phone: four rows of navigation before the week strip">

![The Cockpit today on the desktop](screenshots/today-cockpit-desktop.png)

On a 390 px phone the navigation fills 234 px before any content: the Coach OS row (57 px), the client's name with Settings, the visits and recording line, and the six tabs wrapped onto two lines. On a 1280 px desktop it is 152 px. Sessions and Build then add a row of their own tabs, which is the "three rows of tabs" in finding 3.

<img src="screenshots/today-sessions-phone.png" width="390" alt="Sessions today on the phone: the session's own tabs start below the first screen">

### Row 1: the Coach OS row (every page)

| Link | What it holds |
| --- | --- |
| COACH OS | Today: every client's week, what is waiting on the coach, upcoming sessions |
| Schedule | The week's booked sessions. Moves into More on phones under 460 px |
| Library | The Exercise Library |
| Follow-ups | Promises and tasks across all clients |
| More | Vocabulary, Media, Library history, Intake, Garmin import |

There is no app-wide Messages or Settings page today. Messages and Settings belong to one client. The cross-client view of messages is "Waiting on you" on the Today page.

### Row 2: the client row

| Control | What it holds |
| --- | --- |
| Client's name | Switches to another client, keeping the same tab |
| Visits ("No visits yet") | When the client last opened their dashboard |
| Recording on or off | Opens the recording and recap settings |
| Settings | A drawer: Profile, Workout display, Reminders, Recording and recaps, plus two shortcuts into Build (Resources, Client notes) |

### Row 3: the six tabs

Needed before, during or after a session: ● most times, ○ now and then.

| Tab | What it holds | Before | During | After |
| --- | --- | :-: | :-: | :-: |
| Cockpit | The week strip and the picked day's plan beside what the client did. Run session (PR #128), Log run, Edit in Build. Session brief. Session agenda with the live note and the live call. Last session, upcoming sessions, client file, recent rhythm, workout completion | ● | ● | ○ |
| Progress | Days with recorded work over 8 or 12 weeks, one exercise's numbers over time, runs | ● | ○ | ● |
| Messages | Conversations and client videos, the private coaching context, a new message | ● | ○ | ● |
| Sessions | Session history and recording consent. For one session: Coaching notes, Client recap, Transcript lookup, Closeout | | | ● |
| Client preview | The client's dashboard as published, read-only, at desktop or phone size | ● | | |
| Build | The program editor (see the next table) | ● | ○ | |

### Rows inside a tab

| Inside | Tabs and switches |
| --- | --- |
| Sessions | Coaching notes, Client recap, Transcript lookup, Closeout (with a count of promises waiting). The history list filters by All, Needs review, Failed |
| Build | Program Builder, Client Resources, and a Notes from Coach button. Week or day view. An exercise library column on the right |
| Messages | All, Unread, To review |
| Progress | 8 weeks or 12 weeks |
| Client preview | Desktop or phone size |

## Where everything goes

Every tab and control from the inventory has a place in each option. "Not drawn" means it is placed but the mocks do not show that screen.

| Today | A | B | C |
| --- | --- | --- | --- |
| Cockpit: week strip, the day's plan, Run session, Log run | Run, before the session starts | Today, opened from the home | Run step, before the session starts |
| Cockpit: Session agenda, live note, live call | Run, on the first screen | Today, and the Run screen | Run step |
| Cockpit: Session brief, last session, upcoming sessions, client file | Run, under the plan (right column on the desktop) | Today | Run step |
| Cockpit: recent rhythm, workout completion | Review, Progress (not drawn) | Review, Progress (not drawn) | Review step, Progress (not drawn) |
| Progress | Review, Progress (not drawn) | Home: Review, Progress (not drawn) | Review step, Progress (not drawn) |
| Messages | A button in the header with the unread count. Opens over the current screen (not drawn) | Home: Messages row (not drawn) | A button in the header (not drawn) |
| Sessions: history, and a session's four parts | Review, Sessions. Closeout is first and opens when a promise is waiting | Home: Review, Sessions | Review step, Sessions |
| Client preview | Plan, Client view (not drawn) | Home: Plan, Client view (not drawn) | Plan step, Client view (not drawn) |
| Build: Program Builder | Plan, Program | Home: Plan, Program | Plan step, Program |
| Build: Client Resources | Plan, Resources (not drawn) | Home: Plan, Resources (not drawn) | Plan step, Resources (not drawn) |
| Build: Notes from Coach | Plan, button beside the switch | Home: Plan, Notes from Coach | Plan step, button beside the switch |
| Client's name (switch client) | Header | Top of the home | Header |
| Visits | Desktop: header. Phone: with Client view | Desktop: top of the column. Phone: on the Client view row | Desktop: second row. Phone: with Client view |
| Recording on or off | Desktop: header. Phone: in Settings | Desktop: top of the column. Phone: mic icon on the home | Desktop: second row. Phone: in Settings |
| Settings drawer | Gear in the header | Gear on the home | Gear in the header |
| Today, Schedule, Library, Follow-ups, and the More pages | Desktop: the Coach OS row stays as it is. Phone: a menu button at the top left | The Coach OS row stays on the home, and is off the screen on other pages | Same as A |

## Option A. Three modes in a bar

Plan, Run and Review are places that never move. On the phone they are a bar at the bottom, under the thumb. On the desktop they are a switch beside the client's name, and the client row and the tab row become one row.

- **Plan** opens on the program editor. A small switch at the top holds Program, Resources and Client view.
- **Run** before a session is today's workout with one big Start session button, then the agenda and the live note, then the plan. Start session opens the Run screen from PR #128. While it runs, the Run button shows the clock from any mode and goes straight back to the current set. The coach leaves by tapping Plan or Review. The session keeps running until End.
- **Review** opens on the latest session with Closeout first. A small switch holds Sessions and Progress.
- **Messages** is a button in the header with the unread count, so it is one tap from every mode.

Phone: planning next week, session day, mid-session, after a session.

![Option A on the phone](screenshots/option-a-phone.png)

Desktop: planning next week, mid-session, after a session.

![Option A on the desktop](screenshots/option-a-desktop.png)

Page: [`option-a-mode-bar.html`](option-a-mode-bar.html)

## Option B. A client home with the next action

The client opens on a home, not on a tab. A card at the top says the one thing to do next and does it in one tap: plan next week, run today's session, or close out the last one. Under it, Today, then Plan and Review as folded lists, then Messages. Nothing else is on screen until the coach asks for it.

- On the phone every other screen is pushed from the home and has a back arrow to it. The Run screen is exactly the one from PR #128: its back arrow returns to the home, where the card now reads "Session running" with a way back in.
- On the desktop the home stays on screen as a 320 px column and the chosen screen fills the rest.
- The Coach OS row stays on the home, so Library and Follow-ups are still one tap from there.

Phone: the home when planning, Program one tap in, mid-session, the home after a session, Closeout one tap in.

![Option B on the phone](screenshots/option-b-phone.png)

Desktop: planning next week, mid-session, after a session.

![Option B on the desktop](screenshots/option-b-desktop.png)

Page: [`option-b-client-home.html`](option-b-client-home.html)

## Option C. A strip that follows the session

A strip under the client's name shows three steps for one session: Plan, Run, Review. The app picks the step. With nothing on today it shows Plan for the next session. On a session day it shows Run. After End it shows Review, on the closeout, until that is done. A line under the strip says why ("Session ended. 1 promise waiting."). Tapping another step overrides it, and the "Following the session" chip becomes the way back.

- Plan, Run and Review hold the same screens as in A. The difference is that the coach is taken there, and that the header always names the session in question.
- There is no bar at the bottom, so during a session the thumb has only the Run screen's own controls and the note.
- On the desktop the strip sits beside the client's name, with the reason on a second, thinner row.

Phone: planning next week, session day, mid-session, after a session.

![Option C on the phone](screenshots/option-c-phone.png)

Desktop: planning next week, mid-session, after a session.

![Option C on the desktop](screenshots/option-c-desktop.png)

Page: [`option-c-session-strip.html`](option-c-session-strip.html)

## What would need new data

- **A.** No schema change. Two small things: Review opening on Closeout needs the count of waiting promises before Sessions loads (today it is read per session once Sessions is open), and the clock on the Run button only shows on the device that started the session, because PR #128 keeps the clock and the place in the workout in the browser.
- **B.** No new table, but a new rule. The Today page already works out a next action per client (review a recap, open a draft, plan workouts). The card needs that rule extended with "a session is today" and "a closeout is waiting", and the owner has to decide which wins when several are true. "Session running" on the home has the same one-device limit as A.
- **C.** A schema change. Before and after can be read from what exists (a published workout or booking today, and the agenda being closed by End). "During" cannot: the server does not know a session has started. That needs a stored start time for the session, and a way to start and end one when nothing was booked.
- **All three.** Sets logged on the Run screen still land in the note, not in the client's log. That gap is described in PR #128 and is not changed by any of these layouts.

## What the mocks do not show

- The three mode controls in each page are real links. Nothing else is wired.
- The moments use the demo's own dates: planning the week of Jan 4, running Sat 2 Jan (Full Body Tempo), reviewing Thu 31 Dec (Hinge & Bracing Check-in).
- Three details are made up to fill a screen and are not in the demo seed: the Thursday "Lower & Hinge" draft in Plan, the unread count of 1 on Messages, and the session clock at 12:40 on set 2 of 3.
- Progress, Messages, Resources, Client view, the Settings drawer and the phone menu are placed in the table above but not drawn.
- Tap counts are counted from the designs. Nothing here was tried on a real phone, in a real session or with a screen reader. Coach OS has one theme, dark.

## Files

| File | What it is |
| --- | --- |
| `index.html` | Links to every moment of every option |
| `option-a-mode-bar.html`, `option-b-client-home.html`, `option-c-session-strip.html` | The mocks. Add `#plan`, `#today`, `#run` or `#review` to the address to pick a moment (B also has `#build`, `#closeout` and `#home-running`) |
| `mock.css` | Shared styles, copied by hand from the app's dark palette |
| `capture.mjs` | Takes the screenshots with headless Playwright: `node docs/ui-roadmap/navigation/capture.mjs` |
| `screenshots/` | Each frame at 390 px and 1280 px, one sheet per option and size, and three pictures of the app as it is today |
