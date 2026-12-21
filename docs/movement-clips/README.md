# Private movement review trial

For [#39](https://github.com/dixondidit/coach-os/issues/39) and the recap exploration in [#37](https://github.com/dixondidit/coach-os/issues/37).

**Keep coach observations as the default. Test a one-key timestamped bookmark next.** Marking shifted writing out of the call. Clips added replay time. Automatic selection caught a conversational gesture and missed a small adjustment near the edge of the frame. Compare bookmarks with explicitly consented clips in a real trial before deciding whether video improves what a coach can confidently say.

## Try it with two devices

Use only consenting testers in a private space. Keep everyone else out of frame. This exercise is independent of both apps. It has no sign-in, session identifier, microphone, upload or publication step.

1. Copy [trial.html](trial.html) to both devices on a trusted local network. Open the file directly in Chrome and keep both tabs visible. Use landscape framing.
2. On the coach device choose a method and **Create invitation**. Privately transfer the pairing text to the participant. On that device paste it under **Participant**, choose **Create reply**, and transfer the reply back. On the coach device paste the reply and **Connect**. Pairing text contains temporary connection details. Do not put it in a ticket or send it to anyone else.
3. Read the terms on the participant device. Choose whether to share the camera for this method. **Stop & erase** declines or revokes. Browser camera permission alone never starts the exercise.
4. Try two clear movements, a subtle change partly outside the frame and a conversation while staying still, then while gesturing. Have only the coach demonstrate a separate movement. For marked clips press **M** on either focused tab just after each moment. Leave two seconds between marks and after the last one.
5. Choose **End capture & review** on the coach device. Both tabs must stay connected. Play each silent clip. Enter or correct the observation, then accept or discard it. Editing withdraws acceptance. Only accepted text appears in the private list. Discard unsupported moments, including any apparent match to a demonstration alone.
6. Press **Esc** on either device. Check both return to camera off, with no review remaining. Repeat after a disconnect using a fresh invitation. Never send the clips, observations or pairing strings as results.

For a physical trial repeat with each method, vary the order, and count marks, missed targets, distractions, false positives and seconds spent reviewing through the final decision. Include a real landscape tablet, a stopped track and a reconnect. Record only aggregate results. A solo laptop trial can test keyboard reach and replay. It cannot measure the attention of a coach working with someone else.

## What the prototype retains

- The participant sends live video directly to the coach over WebRTC. Pairing is manual. There is no signalling server, configured relay or external service. Use a network that allows peer connections. Use fresh pairing text if negotiation fails.
- Observations only is the default. It requires camera sharing for the trial and keeps only submitted text and times. It does no frame sampling. Each clip mode has its own explicit participant opt-in before the camera opens. Both screens show capture status and an immediate stop action.
- In clip modes the coach tab samples the received track at roughly 8 frames/s, 448 pixels wide. It holds about 1.5 seconds of rolling JPEG frames, plus up to 12 selected sequences with up to 1.5 seconds on each side of a trigger. Closely spaced marks within 1.5 seconds collapse. Automatic selection also compares successive frames and waits at least three seconds between triggers. The detector needs two consecutive frames in which over 1.8% of sampled pixels change by more than 35 on the green channel. It cannot identify an exercise.
- Ending capture stops the camera and drops the rolling buffer. Review is local to the coach tab. Discard removes a row and its accepted text. Overlapping frames can remain in another selected clip. Revocation clears the whole trial, including accepted text. A reload, page exit, lost connection, stopped camera, sampling failure or ten minutes from capture start also clears it. A missed peer heartbeat takes about five seconds to detect. Browser suspension can delay timers. A reconnect requires new consent.
- No trial content goes to browser storage, a server, a transcript or a recap. Clearing removes application references. It cannot guarantee immediate memory reclamation, prevent screen capture or clear the system clipboard. Only test with a trusted peer. No live session behavior changes.

## Reproduce the synthetic study

From the repo root, install both apps' locked dependencies and Playwright Chromium, then run the following.

```sh
node --import tsx docs/movement-clips/measure.mjs
```

[The runner](measure.mjs) pairs two isolated browser contexts using the same controls as the manual trial. It replaces the participant camera with a 960 × 540 canvas in an emulated 1180 × 820 landscape tablet. It uses no personal footage. The browser receives the video through a real peer connection on one host. This does not establish reliability on physical devices, across networks, with the live meeting SDK or over a full session.

### What was measured

The 15.5 s scene includes a knee bend at 1 s, an unrelated gesture and shift during conversation at 4.2 s, a coach-only demonstration at 7 s, a partly cropped ankle shift at 9 s and an overhead reach at 12.2 s. The demonstration plays on the coach screen, outside the incoming track. Each target lasts 1.8 s. Quiet stretches separate events.

The scripted observer notices the bend and reach and misses the ankle shift. Both manual methods use exactly those opportunities. One mark comes from each keyboard. For the baseline the runner types the same two observations during the call that the other methods enter during review. It allows 1.2 s after a target for typing. Automatic triggers get credit for a distinct target inside its window. Extra triggers count as false positives.

One run in Chromium 153.0.8010.12 on macOS produced these results. Replays and review times vary with frame delivery.

| Method | In-call inputs | Input time | Missed of 3 | False positives | Replay | Total review | Selected payload |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Observations only | 31 characters, two submits | 2.112 s | 1 | 0 | 0 s | 0.063 s | 31 B |
| Marked clips | Two M presses | 0.007 s | 1 | 0 | 6.726 s | 8.946 s | 207,161 B |
| Automatic clips | None | 0 s | 1 | 1 | 9.631 s | 11.903 s | 300,798 B |

These numbers measure interaction cost under a script. Typing takes 65 ms per character. Input time excludes setup, watching and deciding. Review includes one normal-speed replay per clip, entering any missing descriptions, accepting the two supported observations and discarding any distraction. It omits human reading and judgment. Payload is the UTF-8 text or JPEG bytes selected before review, excluding timestamps, base64 expansion, decoded images, the rolling buffer and browser overhead. Nothing is written to a clip store. Real scenes may compress very differently.

The small ankle shift went unmarked by design and undetected by the motion rule. The coach demonstration generated no item. An earlier fixture with arm gestures alone generated no extra clip. Adding a shift during conversation triggered one. The motion rule is sensitive to scene changes, and the manual results reflect the scripted choices. None of this estimates real coach accuracy.

### Timing and interruption checks

Only the automated test injects Coach OS audio code into a disposable browser profile. A synthetic continuous tone is on the right channel and two pulses are on the left. The sender flashes red near the beginning and end. The runner uses the stored audio start time to import synthetic CSV cues with [the transcript parser](../../tools/coach-os/src/lib/liveSessionTranscript.ts), one Unix seconds value and one milliseconds value. It decodes the recovered stereo file and finds the first red JPEG in each marked clip. This checks alignment independently of mark time.

| Cue | Imported CSV | Decoded audio | First red frame | Image after audio |
| --- | ---: | ---: | ---: | ---: |
| Early | 2.100 s | 2.127 s | 2.149 s | 22 ms |
| Late | 13.400 s | 13.427 s | 13.515 s | 88 ms |

All offsets include silence before the first pulse. The test allows 200 ms between the synthetic transcript and audio and 400 ms between the received image and audio. Both contexts share a host clock. Timing on physical devices, drift over a long session and speech recognition quality remain unmeasured. The prototype labels matches approximate and unconfirmed. It does not associate any transcript phrase, demo or exercise with a performed movement.

The runner checks that no camera is requested before opt-in, notes contain no frames, both devices show the stop action, corrections withdraw acceptance, and discarding or revoking clears reviewed text. It separately tests permission denial, a failed frame encoder, stopped sender track, disconnected control channel, simulated expiry and participant revocation. It reconnects from scratch with no retained selection or consent.

All six interruptions cleared video. For each, the runner let audio continue for 3.9 s after cleanup, then reloaded without finalizing. Recovery decoded 3.30 to 3.78 s of stereo audio, including the later pulse and an active right channel. Only those interruption cases shorten the audio chunk request to 250 ms. The marked run uses the normal 10 s setting, finalizes and recovers 15.84 s from IndexedDB.

An abrupt reload can lose the unflushed tail. An initial short test recovered less than 0.8 s after waiting 1.4 s. In three diagnostic repeats, four chunks were present after about 1.4 s and decoded to 1.08 s each run. The longer test checks for sound after the failure. It does not promise recovery up to the last frame.

For recovery the runner bypasses the stale-recording wait and substitutes local responses for consent and upload. It never transmits the synthetic audio. The normal [live recording tests](../../e2e/live-session-recording.test.ts) separately cover consent revision checks, transcript ingestion, stereo splitting and recovery. No hosted transcription service or live session was used.
