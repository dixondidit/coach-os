# Can private clips open in frame markup?

**Keep the guard.** Opening a still can send its pixels to the Coach OS server
before the coach draws anything. Closing the editor can accelerate that save.
Hiding Send would still break the promise that clips stay in the coach's tab.

## Two separate paths today

Source trace at `9ca4190`, using the silent set and moment marked during it in
[`live-session-browser.spec.ts`](../e2e/live-session-browser.spec.ts#L2860).
Below, coach paths start at `tools/coach-os/src/` and shared paths at `src/`.

- **Private review.** Commit `fe1881b` introduced the explicit ban on passing
  clips to the still tray in [liveClips.ts](../tools/coach-os/src/lib/liveClips.ts).
  `49100e7` moved to verbal consent per call and a visible client indicator.
  [LiveClipIndicator](../src/components/dashboard/LiveClipIndicator.tsx) promises
  tab-only review for up to ten minutes after the call and no recap.
  A set is a client-video-only Blob. Coach `components/LiveClips.tsx` plays it
  through an object URL, then detaches the video and revokes the URL on cleanup.
  A moment holds timestamped JPEG data URLs from a rolling canvas sample
  (448 px maximum edge). The player displays those strings directly.
  Observations and acceptance are component state. Only status travels via
  the clip protocol. A voiced coach demo is a separate source.
- **End and withdrawal.** Coach `components/useLiveClips.ts` waits for indicator
  acknowledgement. Stop and erase, client off, camera loss, hiding the client page,
  leaving or a lost seven-second lease discard capture. End drains the recorder and requires a
  final review acknowledgement, valid peer and unchanged live camera. Failed
  confirmation loses the clips. The acknowledgement checks indicator state,
  granting no new permission to retain or share. In
  [LiveSessionPane](../tools/coach-os/src/components/LiveSessionPane.tsx),
  discard one/all, pagehide, reload, client change, another call or expiry
  clear the corresponding review state. Expiry checks wall time each second
  and on visibility change. No post-call remote withdrawal path was found.
- **Ordinary Grab frame.** Coach [liveStills.ts](../tools/coach-os/src/lib/liveStills.ts)
  draws live video to a native-size PNG. Its tray thumbnail URL points to the
  full Blob. The tray survives End. Eviction past 24, the first grab in a new
  session or pane unmount revokes affected URLs. Reload loses the strip.
  Clip erase and expiry do not clear this independent tray.

## What a handoff would expose

Neither clip enters this path. A paused set would need a decoded still, a
moment would need its selected JPEG decoded or converted to a Blob. Either
copy could outlive its source. A clip-relative time or sample clock is not
the tray's call-relative millisecond key. Collisions can select an existing
still or comparison panel.

1. **Open alone can persist.** Coach [LiveFrameTray](../tools/coach-os/src/components/LiveFrameTray.tsx)
   reads notification settings and opens the client's `live:<session>` draft.
   Shared [FrameMarkup](../src/components/dashboard/FrameMarkup.tsx)
   restores prior stills, then `openWith` calls `addGrabbed` for the selection.
   Other thumbnails remain choices. A new still gets a bitmap and its own
   object URL. The frames effect calls `keepPicture` and `draft.change` even
   with zero marks. Shared [replyDrafts.ts](../src/lib/replyDrafts.ts) schedules
   a save after 500 ms. Closing the dialog calls `flush`. The first save posts new
   pictures with draft JSON to `/api/client-communication/drafts`.
   Since `ede78c8`, coach [replyDraftStore.ts](../tools/coach-os/src/lib/replyDraftStore.ts)
   stores content and image bytes in SQLite, available after reload and from
   another coach browser. Today can link back to a live draft and `client:drafts`
   can list it (coach `lib/todayDashboard.ts`, `lib/clientDraftsClient.ts`).
   The page can retain picture Blobs after close or
   discard until a refresh prunes unused entries. Retryable saves can continue
   after close and past clip expiry. No client message exists at this point.
2. **Compare keeps the originals.** Another still, a fetched library demo or
   a 3D snapshot can become the second panel. Side-by-side and stacked previews
   use a composite Blob URL, overlays a JPEG data URL. The draft saves both
   panel sources, layout, transforms and marks, including obscured pixels.
   Reopening rebuilds previews. Normal removal or close revokes editor object URLs,
   without erasing copies. A late `addGrabbed` decode could create a URL after
   cleanup, since it does not recheck unmount. Canceling discard keeps the draft. Successful
   discard deletes draft and picture rows but leaves the tray and a closed
   identity for late writes. A failed or conflicting discard can leave a draft.
3. **Send stills** flattens every included still to JPEG, including comparisons.
   Coach `liveStills.ts` starts a Messages reply with text, image metadata and
   the email choice before uploading bytes. The tray attempts to
   store files and upload URLs in IndexedDB before confirming draft removal,
   uploads to Cloudflare Images, then confirms completion. When the reply lands,
   the Worker [confirmation route](../src/pages/api/admin/communication/images/[messageId]/uploaded.ts)
   attempts a client push even with email off, plus any requested email. Shared
   [stillUploads.ts](../src/lib/stillUploads.ts) offers Retry after reload.
   Success, permanent refusal or Dismiss attempt to delete local jobs. Expired jobs are
   pruned on database open. Fully uploaded jobs get another day for confirmation.
   Dismiss cannot retract a stored reply or uploaded bytes.
4. **Show on call** is separate, available only for a matching joined call,
   unavailable in post-call review. It uploads the original grabbed PNG and
   shares a signed link outside Messages. Hide or cancellation can suppress
   display without undoing upload. See coach `lib/liveShow.ts` and shared
   [liveSessionImages.ts](../src/lib/liveSessionImages.ts), which keeps images
   after End. Link expiry does not erase the image.

## Options and checks before any change

- **Keep playback only** for now. This preserves the promise but leaves drawing unavailable.
- **Prefer isolated, temporary drawing** if needed. Reuse drawing primitives
  without tray, draft, comparison imports or outbound actions. Bind all copies
  and late decode results to the clip lifetime. This costs separate cleanup tests.
- **Allow explicit export** only after a separate consent and retention decision
  covering recipients, durable copies and withdrawal. Current consent cannot
  answer those questions. Physical deletion from browser caches, backups and
  provider storage remains unverified.

Use synthetic fixtures, real local draft handlers and temporary SQLite.
Mock the Worker (including target validation), uploads, push and email. Use
ordinary grabs as positive controls for draft writes, all three comparison
partners (check both saved originals and each preview layout),
Show and Send with interrupted upload, reload and both notification settings.
Fail a save, close, advance past expiry and restore connectivity. Check each
private source for zero derived tray entries, draft requests, SQLite pictures,
IndexedDB jobs, outbound images or recap entries. Track URL creation/revocation
and data URL references. Exercise cancel during decode, discard, withdrawal,
lost acknowledgement at End, successful End, sleep past expiry, new call and
reload. Resolve delayed callbacks last and verify nothing reappears.
