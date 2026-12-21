# Private movement review trial

For [#39](https://github.com/dixondidit/coach-os/issues/39) and the recap exploration in [#37](https://github.com/dixondidit/coach-os/issues/37).

**Use M for a moment you just saw. Use C when you know you want the whole set or explanation.** Keep observations as the default for paired trials. Automatic selection caught an unrelated gesture and missed a subtle adjustment in the synthetic study. Test how often replay changes a coaching decision before introducing video into live sessions.

## Try it on one laptop

Open [trial.html](trial.html) directly in Chrome and choose **Start practice**. A simulated client repeats a squat. No pairing, sign-in or network setup is needed. Practice uses no real devices until you opt into recording a coach demo.

| Action | What the coach can review |
| --- | --- |
| Press **M** or click **Mark client** | A silent client clip with up to 2.75 seconds before the mark and 0.25 seconds after. You can mark an individual rep during a longer set. |
| Choose **Client set**, then press **C** or click **Start capture** | Silent client video from start to stop. Press **C** again or click **Stop capture** to save and keep going. |
| Choose **Coach demo**, allow your camera and microphone, then start and stop the same way | Your own video and voice. The preview is muted. The client inset stays out of the recording. The app asks for permission again before each demo. |
| Choose **End & review** | Stops and saves any active recording, closes devices and opens a private list in time order. Play or seek through a longer recording. Accept, correct or discard observations. Editing withdraws acceptance. |
| Press **Esc** or click **Stop & erase all** | Immediately ends the trial and drops all clips and observations. |

Use only consenting testers. Keep others out of frame and earshot. **The ten-minute trial clock includes review.** Each mark or longer recording uses one of 12 slots. The controls show the time left, active source, recording time and saved count. An accepted demo stays labeled as a coach demonstration. It cannot establish that the client practiced it.

## Optional two-device trial

1. Use the updated file in Chrome on both devices on a trusted network. An older participant page cannot opt in to full sets. Keep both tabs visible. Choose **Quick marks, sets and demos** on the coach device and **Create invitation**.
2. Transfer the invitation privately. Paste it under **Participant** on the other device, choose **Create reply** and transfer that reply back. Paste the reply on the coach device and choose **Connect**. Pairing text contains temporary connection details. Do not put it in a ticket or share it with anyone else.
3. Read the terms on the participant device. The participant must explicitly opt in before any camera opens. Browser camera permission alone never starts the trial. Both screens indicate recording and either tester can erase the trial. The participant can also mark with M. Only the coach controls longer recording and review.
4. Try a full set with a mark, then a narrated demonstration. Check that the recording indicators agree. Review on the coach device and erase from the participant device. Try reconnecting with fresh consent. Share only aggregate results.

This is a private capture exercise. During pairing the participant sends live video directly to the coach over WebRTC. The coach's camera and mic stay local. The participant's mic is never requested. There is no signalling service or configured relay. If pairing fails, use **Start practice**. One laptop cannot establish physical tablet reliability or the attention required while coaching another person.

## What the prototype retains

- Observations only keeps text and times without sampling frames. Each other paired mode explicitly describes its allowed capture before the participant accepts.
- For quick marks the coach tab keeps a rolling 2.75 seconds of client JPEG frames, about 8 frames/s at 448 pixels wide. Early marks can have less history. Marks within 1.5 seconds of each other collapse. Automatic mode keeps 1.5 seconds on either side instead. It requires two consecutive frames with more than 1.8% of sampled green values changing by over 35, then waits at least three seconds between triggers.
- Longer clips use a separate browser recorder with the selected tracks only, from start until stop. The coach's microphone can pick up sounds in the room. Stopping a set leaves the client track live. Stopping a demo releases both coach devices. The review tab holds encoded clips locally with temporary playback URLs. No clip goes to a server, session database, transcript or recap.
- Discard releases a clip and its accepted text. Overlapping footage can remain in other clips. Revocation clears the entire trial. So do reload, page exit, a lost connection, a stopped camera, a recording failure or expiry. A missed heartbeat takes about five seconds to detect. Browser suspension can delay timers. Clearing application references cannot guarantee immediate memory reclamation, prevent screen capture or clear the clipboard.

## Reproduce the synthetic study

From the repo root, install both apps' locked dependencies and Playwright Chromium, then run the following.

```sh
node --import tsx docs/movement-clips/measure.mjs
```

[The runner](measure.mjs) pairs two isolated browser contexts using the same controls as the manual trial. It replaces the participant camera with a 960 × 540 canvas in an emulated 1180 × 820 landscape tablet. It uses no personal footage. The browser receives the video through a real peer connection on one host. This does not establish reliability on physical devices, across networks, with the live meeting SDK or over a full session.

### Longer captures

The runner records a silent set, marks a rep mid-set, then switches to a demo using Chromium’s synthetic camera and microphone. It verifies replay tracks, decodes the audio to check for a signal, distinguishes accepted demos from client observations and checks that stopping releases devices. It also tests revocation during a demo and cancellation while a permission request is pending.

The paired simulation played back a 5.13 s set with video only (144,079 bytes) and a 4.08 s coach demo with video and sound (145,663 bytes). Both clips and the quick mark survived the switch to review. No real camera, microphone or client footage was used in these tests.

A separate one-laptop Chrome run kept three quick marks during a 61.26 s silent set, then recorded a 21.42 s synthetic coach demo. Seeking to the final two seconds worked in each replay. The demo still had sound there. This longer check was run separately from the repeatable study.

### Quick marks compared with notes and automatic selection

The 15.5 s scene includes a knee bend at 1 s, an unrelated gesture and shift during conversation at 4.2 s, a coach-only demonstration at 7 s, a partly cropped ankle shift at 9 s and an overhead reach at 12.2 s. The demonstration plays on the coach screen, outside the incoming track. Each target lasts 1.8 s. Quiet stretches separate events.

The scripted observer notices the bend and reach and misses the ankle shift. Both manual methods use exactly those opportunities. One mark comes from each keyboard. For the baseline the runner types the same two observations during the call that the other methods enter during review. It allows 1.2 s after a target for typing. Automatic triggers get credit for a distinct target inside its window. Extra triggers count as false positives.

One run in Chromium 153.0.8010.12 on macOS produced these results. Replays and review times vary with frame delivery.

| Method | In-call inputs | Input time | Missed of 3 | False positives | Replay | Total review | Selected payload |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Observations only | 31 characters, two submits | 2.156 s | 1 | 0 | 0 s | 0.061 s | 31 B |
| Marked clips | Two M presses | 0.005 s | 1 | 0 | 6.637 s | 8.854 s | 198,673 B |
| Automatic clips | None | 0 s | 1 | 1 | 9.628 s | 11.863 s | 300,869 B |

These numbers measure interaction cost under a script. Typing takes 65 ms per character. Input time excludes setup, watching and deciding. Review includes one normal-speed replay per clip, entering any missing descriptions, accepting the two supported observations and discarding any distraction. It omits human reading and judgment. Payload is the UTF-8 text or JPEG bytes selected before review, excluding timestamps, base64 expansion, decoded images, the rolling buffer and browser overhead. Nothing is written to a clip store. Real scenes may compress very differently.

The small ankle shift went unmarked by design and undetected by the motion rule. The coach demonstration generated no item. An earlier fixture with arm gestures alone generated no extra clip. Adding a shift during conversation triggered one. The motion rule is sensitive to scene changes, and the manual results reflect the scripted choices. None of this estimates real coach accuracy.

### Timing and interruption checks

The live stereo recorder is separate from the coach demo microphone. Only the automated test injects Coach OS audio code into a disposable browser profile. A synthetic continuous tone is on the right channel and two pulses are on the left. The sender flashes red near the beginning and end. The runner uses the stored audio start time to import synthetic CSV cues with [the transcript parser](../../tools/coach-os/src/lib/liveSessionTranscript.ts), one Unix seconds value and one milliseconds value. It decodes the recovered stereo file and finds the first red JPEG in each marked clip. This checks alignment independently of mark time.

| Cue | Imported CSV | Decoded audio | First red frame | Image after audio |
| --- | ---: | ---: | ---: | ---: |
| Early | 2.100 s | 2.127 s | 2.155 s | 28 ms |
| Late | 13.400 s | 13.427 s | 13.470 s | 43 ms |

All offsets include silence before the first pulse. The test allows 200 ms between the synthetic transcript and audio and 400 ms between the received image and audio. Both contexts share a host clock. Timing on physical devices, drift over a long session and speech recognition quality remain unmeasured. The prototype labels matches approximate and unconfirmed. It does not associate any transcript phrase, demo or exercise with a performed movement.

The runner checks that no camera is requested before opt-in, notes contain no frames, both devices show the stop action, corrections withdraw acceptance, and discarding or revoking clears reviewed text. It separately tests permission denial, a failed frame encoder, stopped sender track, disconnected control channel, simulated expiry and participant revocation. It reconnects from scratch with no retained selection or consent.

All six interruptions cleared video. For each, the runner let audio continue for 3.9 s after cleanup, then reloaded without finalizing. Recovery decoded 3.78 s of stereo audio, including the later pulse and an active right channel. Only those interruption cases shorten the audio chunk request to 250 ms. The marked run uses the normal 10 s setting, finalizes and recovers 15.84 s from IndexedDB.

An abrupt reload can lose the unflushed tail. An initial short test recovered less than 0.8 s after waiting 1.4 s. In three diagnostic repeats, four chunks were present after about 1.4 s and decoded to 1.08 s each run. The longer test checks for sound after the failure. It does not promise recovery up to the last frame.

For recovery the runner bypasses the stale-recording wait and substitutes local responses for consent and upload. It never transmits the synthetic audio. The normal [live recording tests](../../e2e/live-session-recording.test.ts) separately cover consent revision checks, transcript ingestion, stereo splitting and recovery. No hosted transcription service or live session was used.
