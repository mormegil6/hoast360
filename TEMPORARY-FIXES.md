# Temporary fixes

The player works around faults in browsers and in the libraries it uses. This page lists those fixes, whose fault each one covers and when it can be removed. States are as of 2 January 2027.

## dash.js

The player uses dash.js 4.7.4 with [patches/dashjs+4.7.4.patch](patches/dashjs+4.7.4.patch). Each part of the patch can go when the player moves to a dash.js release that has the fix. A pull request is listed where there is one.

| What goes wrong without it | Fix in dash.js | State |
|---|---|---|
| The final static manifest of a live stream is ignored | [#5077](https://github.com/Dash-Industry-Forum/dash.js/pull/5077) | Released in 5.2.1 |
| A crash on a manifest caught halfway through being written, and on WebM segments | [#5104](https://github.com/Dash-Industry-Forum/dash.js/pull/5104) | Released in 5.3.0 |
| No data is requested after Safari's ManagedMediaSource has sent `endstreaming` with nothing loaded | [#5128](https://github.com/Dash-Industry-Forum/dash.js/pull/5128) | Open. It solves this in another way, so test on an iPhone before removing |
| After a failed refresh of a live manifest, no other can be started | [#5319](https://github.com/Dash-Industry-Forum/dash.js/pull/5319) | Open |
| A planned gap jump survives a change of source and moves the new stream back | [#5337](https://github.com/Dash-Industry-Forum/dash.js/pull/5337) | Open |
| A live timeline whose last entry has a negative repeat count does not play | [#5342](https://github.com/Dash-Industry-Forum/dash.js/pull/5342) | Open |
| A `play()` made before the stream is ready goes unnoticed, and the live manifest is read only once | [#5344](https://github.com/Dash-Industry-Forum/dash.js/pull/5344) | Open |
| A recording with a gap between Periods does not end | [#5346](https://github.com/Dash-Industry-Forum/dash.js/pull/5346) | Open |
| After a decode error, a live stream resumes outside its window and stands still | [#5348](https://github.com/Dash-Industry-Forum/dash.js/pull/5348) | Open |
| The same gap is jumped twice in WebKit, the second time backwards | [#5350](https://github.com/Dash-Industry-Forum/dash.js/pull/5350) | Open |
| Play pressed some time after the page opened waits for the next manifest refresh | [#5186](https://github.com/Dash-Industry-Forum/dash.js/pull/5186) changes when the manifest is refreshed before Play | Open. Repeat the late Play test with it before removing |
| A segment that a manifest update adds is requested up to 500 ms late | None yet | Not reported yet |
| A looping clip can be paused for good at its end | None yet. [#5196](https://github.com/Dash-Industry-Forum/dash.js/pull/5196) changes the same check but does not cover this case | Not reported yet |

The patch also makes the player prefer MediaSource where Safari has both it and ManagedMediaSource. That is a choice of this player, so it has no end date.

## Browsers

| Browser and fault | What the player does | Where | When it can go |
|---|---|---|---|
| Firefox: a frame is reported up to one refresh before a copy of the video shows it ([Mozilla 2113363](https://bugzilla.mozilla.org/show_bug.cgi?id=2113363)) | Copies such a frame at the time Firefox gives for it | `COPIES_LAG` in `dependencies/videojs-xr/plugin.js` | When that bug is fixed and its `testcase.html` shows no difference |
| Firefox: a page is told of at most about 25 video frames a second, so the 360° view left some out ([Mozilla 1935256](https://bugzilla.mozilla.org/show_bug.cgi?id=1935256)) | Works out from the reported frames when the next one is on, and copies it then. Copies a frame a second time if the first copy was made close to its beginning or end, because it may hold the frame before or after | `dependencies/UnnamedFrames.js`, `NAMES_TOO_FEW` and `takeUnnamed_` in `plugin.js`, `_correct` in `dependencies/FrameRing.js` | When the oldest supported Firefox has the fix (a patch is attached to the bug since 26 December 2026) |
| Firefox: a page is not told when the viewer opens Firefox's own picture-in-picture window | Nothing. The sound is 120 ms late in that window. The player's own picture-in-picture button is not affected | `_canvasShown` in `hoast360.js` | When `document.pictureInPictureElement` is set for that window too. Not reported yet |
| Firefox on Android does not report when a drawing reaches the screen | Counts three screen refreshes | `PATH_REFRESHES` in `plugin.js` | When Firefox supports Element Timing with `presentationTime`. The player then uses the reported time by itself; measure it once, because it may be an estimate |
| Firefox on Android 11 and older reports a fixed delay for the sound, which can be far from the real one ([Mozilla 1612093](https://bugzilla.mozilla.org/show_bug.cgi?id=1612093)). On a OnePlus 5T it reports 80 ms and the real delay is about 28 ms, so the sound is about 55 ms early | Nothing. A page cannot measure this delay | None | Nothing to remove |
| Safari and desktop Firefox do not report it either | Uses 34 ms | `PATH_MS` in `plugin.js` | The same, for each browser |
| Firefox: `DynamicsCompressorNode` turns down sound below its threshold ([Mozilla 2107035](https://bugzilla.mozilla.org/show_bug.cgi?id=2107035)) | Sets the limiter's threshold to 0 dBFS, and raises quiet programmes only until their peaks reach -3 dBFS | `LIMITER_GECKO` in `hoast360.js` | When the oldest supported Firefox has the fix ([D354177](https://phabricator.services.mozilla.com/D354177), in review) |
| Safari: the frame times of a MediaSource video are on the wrong clock ([WebKit 336220](https://bugs.webkit.org/show_bug.cgi?id=336220)) | Does not use them | `PF_SANE_MS` in `dependencies/SegmentAudioFeed.js`, `storeFrame_` in `plugin.js` | When the oldest supported Safari has the fix. Correct times are used again without a change here |
| Safari: `getOutputTimestamp()` leaves out the output latency ([WebKit 332977](https://bugs.webkit.org/show_bug.cgi?id=332977)) | Adds the latency when it is missing | `_stampLacks` in `SegmentAudioFeed.js` | The same. A corrected Safari is not corrected twice |
| Safari: video whose key frames start an open GOP, such as H.265 with B-frames from Apple's encoder, does not play when the key frames are marked only by the sample group `rap `, as ISO/IEC 14496-12 Annex I has it and GPAC writes it ([WebKit 338192](https://bugs.webkit.org/show_bug.cgi?id=338192)) | Marks them as sync samples too, before the segment reaches the browser | `dependencies/OpenGopKeyframes.js`, `IS_WEBKIT` in `hoast360.js` | When the oldest supported Safari has the fix. The extra mark does a corrected Safari no harm |
| Safari: a closed AudioContext with a ConvolverNode is never freed ([WebKit 337841](https://bugs.webkit.org/show_bug.cgi?id=337841)) | Disconnects the nodes before closing | `_releaseAudio` in `hoast360.js` | It can stay, since the order does no harm |
| Chrome on Android: `expectedDisplayTime` is earlier than the frame on the screen ([Chromium 597427358](https://issues.chromium.org/issues/597427358)) | Adds 27 ms in the flat view | `DISPLAY_LAG_S` in `SegmentAudioFeed.js` | When that bug is fixed. Remove it then, or the delay counts twice |
| Chrome up to 158: the edit list of a live video track is ignored, so the picture comes early ([Chromium 537235698](https://issues.chromium.org/issues/537235698), fixed in 159) | Measures the shift and moves the sound by it | `dependencies/EmptyEditProbe.js`, `SegmentAudioFeed.js` | When Chrome 158 and older no longer need support. It measures no shift in a fixed browser |
| Safari does not decode Opus with more than two channels ([WebKit 327697](https://bugs.webkit.org/show_bug.cgi?id=327697)) | Decodes the sound with libopus in WebAssembly | `dependencies/WasmOpusBackend.js` | When the oldest supported Safari decodes it. The player tests this at each start and then uses the browser's decoder by itself |
| Safari on iPhone: all sound in a tab can go silent while every API reports success ([WebKit 323104](https://bugs.webkit.org/show_bug.cgi?id=323104)) | Sets the audio session category again | `_rearmAudioSession` in `hoast360.js` | When the oldest supported iOS has the fix. It does no harm until then |
| Chrome 151 and 152: Opus with more than two channels does not decode (fixed in 153) | Tests real decoding and tells the viewer to update | `dependencies/OpusProbe.js` | The message, when those versions are gone. The test itself stays, because it also finds Safari's missing support |

## videojs-contrib-dash

[patches/videojs-contrib-dash+5.1.1.patch](patches/videojs-contrib-dash+5.1.1.patch) makes the plugin work with dash.js 4.7.4 and on iPhones, and reports segments that cannot be downloaded. It is needed for as long as the player uses this plugin.
