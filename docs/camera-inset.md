# Coach camera during shared demos

For #112, start with an **opt-in client overlay for images and videos only**.
Reuse the incoming coach video when live. Hide the inset on camera loss,
presentation change or disconnect. Never open a camera to fill it. Leave
presented 3D alone until the recording policy is settled.

## Where it fits

Try **lower left inside the media box**, 12 CSS px from the left and 12 px
above the space reserved for visible controls. Keep that space when controls
fade. With a 64 px bar and 16 px bottom padding this puts the tile bottom
92 px above the picture edge. Account for safe areas and wrapping at runtime.
Suppress it if space runs out. A clear corner can still hide feet or ink.

A disposable Playwright harness mounted the real [Stage](../src/components/dashboard/LiveSessionCall.tsx)
and dashboard CSS at `9ca4190` with fake RealtimeKit canvas tracks, a local
image and a stub iframe. The 3D case used a 4:3 test card as the presentation
and a separate synthetic tile to test geometry only. Rounded media element
sizes in CSS px with self-view visible, **board off → 12 reps**:

| Viewport | Image or video | Presented 3D |
| --- | --- | --- |
| 390×844 | 390×844 → 390×473 | 390×732 → 390×572 |
| 844×390 | 844×390 → 506×390 | 844×318 → 528×318 |
| 768×1024 | 768×1024 → 768×864 | 768×888 → 768×728 |
| 1024×768 | 1024×768 → 1024×630 | 1024×696 → 852×696 |

Across 96 Chromium 153 cases (four viewports × three media types × self-view,
board and stage fullscreen on/off), a 96×72 tile 12 px from either side gave
the same collision results in and out of fullscreen.

- Image/video at the existing 72 px top offset hit the exercise title on the
  left and visible self-view on the right. At 12 px from the bottom both
  sides hit the control bar except at 1024×768. Lower right also hit the
  fullscreen button at 390×844. Raising both to 92 px cleared all measured UI.
- All four 3D corners at 12 px cleared those elements. Controls and self-view
  sit outside the video. Anchoring to the video also avoids the landscape
  board. A tile baked into the canvas would scale with the contained frame.

Browser emulation only. Check physical phone and tablet rotation, safe areas,
native fullscreen exit affordances and actual movement visibility before release.

## Which frames go where

- **Image/video.** [LiveShownMedia](../src/components/dashboard/LiveShownMedia.tsx)
  covers the registered remote video. Its playback clock advanced while hidden.
  An enabled coach camera still sends frames. Revealing them locally adds no
  outgoing track or recording pixels. Hide restores the normal call layout.
- **Presented 3D.** [presentationVideo](../tools/coach-os/src/lib/presentationVideo.ts)
  draws only rig and ink. [usePresentationVideo](../tools/coach-os/src/components/usePresentationVideo.ts)
  publishes that canvas in the camera slot after first paint. The camera can
  still send during preparation. Once switched, there are no separate coach
  frames to reveal. Hide or presentation failure requests restoration.
  Hangup skips restart. Synthetic swaps restored the selected device and
  prior on/off state. Removing the peer cleared the presentation and rejoining
  resumed video. Queue tests also covered Hide mid-publish and interrupted restore.
- **Record my demo + mic.** With private clips enabled, [liveClips](../tools/coach-os/src/lib/liveClips.ts)
  takes the current live coach video and mic. That can be the camera behind
  an image/video or the published 3D canvas, including any future burned-in
  face. Missing tracks block start. A detected source change stops the demo
  and can retain a nonempty partial clip. Loss of the client indicator lease
  erases clips. Sets and moments use client video only. Session audio carries
  no video. This was a source trace only. No recording or live room was used.

Decide who controls visibility and repositioning, and whether a face may
appear in saved demos. For 3D, a movable live-only inset needs a separate
camera feed. Compositing instead requires keeping camera access during the
swap and explicitly accepting or separating the recorded pixels.
