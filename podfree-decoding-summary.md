# PodFree: decoding podcast audio on the phone — work so far

> **Update (Dec 8, 20:25 UTC): fixed.** Packing 16 MP3 frames per codec buffer, plus a
> non-debuggable build, cut decoding from 0.25× to **0.020×** of the episode length. A full
> scan with the small model went from ~0.29× to **0.056×**. Details in "Result" at the end.

## Bottom line

Decoding an MP3 episode to 16 kHz mono PCM takes **0.25× the episode's length** (15 min for an hour). Transcription with the small model takes only **0.034×**, so decoding is **~88% of each scan**. The first breakdown of the decode step:

| Part of decode | Share | × audio length | Per MP3 frame |
|---|---|---|---|
| Waiting on Android's MP3 decoder (`c2.android.mp3.decoder`) | 54% | 0.137 | 3.6 ms |
| Our own Java: downmix, resample, silence detection, write | 31% | 0.078 | 2.0 ms |
| Everything else in the decode loop | 15% | 0.039 | ~1.0 ms |

**Leading explanations:**
1. Our Java is slow mainly because the test build is *debuggable*. The same code runs at 0.001× on a desktop JVM, about 80× faster.
2. The decoder is slow because it runs out of process, which costs a round trip per frame. The in-process decoder needs Android 17; the phone runs 16 (API 36).

A non-debuggable build is out for testing to separate the two.

## Context

- **App:** PodFree, an AntennaPod fork that skips podcast ads. It transcribes each downloaded episode on the phone (sherpa-onnx, NVIDIA Parakeet TDT), sends the transcript to Claude to find the ads, then skips them during playback.
- **Pipeline:**
  1. Episode file (usually MP3, 44.1 kHz stereo, 64–160 kbps).
  2. `MediaExtractor` → `MediaCodec` → 16-bit PCM.
  3. Downmix to mono, resample to 16 kHz, detect silences.
  4. Write a 16 kHz PCM file (115 MB per hour).
  5. Transcribe that file in 30 s windows.

  Decoding finishes before transcription starts; they don't overlap.
- **Test phone:** Solana Seeker, MediaTek Dimensity 7300 (MT6878), 8 cores, 8 GB RAM, Android 16 (API 36).
- **Scan conditions:** scans run in a foreground service, with the phone charging at 100% battery and power saving off.

## Field data (decode step only)

From the app's own scan statistics. "×" means seconds of work per second of audio.

| Podcast | Min | kbps | Decode s | Decode × | Transcriber | Transcribe × | Decode share of scan |
|---|---|---|---|---|---|---|---|
| The Zach Lowe Show | 93 | 160 | 1253 | 0.225 | parakeet | 0.094 | 70% |
| Empire | 63 | 160 | 932 | 0.245 | parakeet | 0.094 | 72% |
| Hoop Collective | 58 | 128 | 856 | 0.247 | parakeet | 0.089 | 73% |
| Lumida Wealth | 5 | 128 | 56 | 0.184 | parakeet | 0.090 | 63% |
| The Knowledge Project | 76 | 160 | 1163 | 0.255 | parakeet | — | 76% |
| 1000x | 66 | 128 | 1000 | 0.254 | parakeet-small | 0.034 | 88% |
| Surrounded | 114 | 96 | 1958 | 0.287 | parakeet-small | 0.034 | 89% |
| Excess Returns* | 64 | 128 | 1038 | 0.272 | parakeet-small | 0.034 | 56% |
| PBS News Hour | 54 | 64 | 919 | 0.285 | parakeet-small | 0.033 | 89% |
| New Yorker: Fiction | 82 | 160 | 1313 | 0.268 | parakeet-small | 0.034 | 88% |
| Broken Record† | 66 | 128 | 1000 | 0.254 | parakeet-small | 0.034 | 88% |

\* Speaker detection was on (it took another 662 s), which lowers decode's share.
† The only scan with the detailed decode timings (`c2.android.mp3.decoder`, 150,642 output buffers, 44.1 kHz stereo source).

**Observations:**
- **Decode time doesn't scale with bitrate.** A 64 kbps file (PBS, 0.285×) is no faster than a 160 kbps one (Zach Lowe, 0.225×). That points to a cost per output sample or per frame, not to how hard the MP3 is to decode.
- **Decode speed is the same with either transcription model**, so the models aren't competing with it for CPU. They don't run at the same time anyway.
- **The phone runs hot.** Thermal status reached 3 (severe) at the end of several long scans, mostly with the large model or with speaker detection on. Decode was slow even on scans that started cool (thermal status 0).

## What has been tried

| # | Change | Result |
|---|---|---|
| 1 | **Decode loop:** hand the codec every free input buffer without waiting, and wait for output only when nothing was fed. The original loop fed one input, then blocked up to 10 ms for output. | No measurable change (0.18–0.29× before and after). |
| 2 | **Prefer software decoders:** in-process `c2.android.inproc.*` first (API 37+), then software-only codecs from `MediaCodecList`, then `createDecoderByType`. | The phone now uses `c2.android.mp3.decoder` (Google software, out of process). We don't know which decoder ran before; probably MediaTek's. No change: 0.254× afterwards. |
| 3 | **Instrumentation:** time spent inside `dequeueInput/OutputBuffer` (`decodeCodec`) vs in our processing (`decodeProcess`), plus buffer count, decoder name and source format. | Produced the breakdown above. |
| 4 | **Faster resampler:** step table indices by whole taps instead of computing a double per tap (32-tap windowed sinc, 1024 phases). | 4× faster on a desktop JVM (0.004× → 0.001×), with bit-identical output on 7 sample rates. Included in the build that produced the breakdown. |
| 5 | **Non-debuggable test build** (`-PpodfreeFieldTest`). | **Pending field data.** |

## Current decode loop (simplified)

```java
while (true) {
    progress.onProgress(lastPositionUs, durationUs);           // cheap; UI posts throttled
    long t0 = System.nanoTime();
    boolean fed = false;
    while (!inputDone) {
        int in = codec.dequeueInputBuffer(0);
        if (in < 0) break;
        inputDone = queueInput(extractor, codec, in);          // one MP3 frame per input buffer
        fed = true;
    }
    int index = codec.dequeueOutputBuffer(info, fed ? 0 : 10_000);
    codecNs += System.nanoTime() - t0;
    if (index >= 0) {
        ByteBuffer buf = codec.getOutputBuffer(index);
        long t1 = System.nanoTime();
        consume(buf);   // short[] copy → float downmix → resample → silence detector → write PCM
        processNs += System.nanoTime() - t1;
        codec.releaseOutputBuffer(index, false);
    }
}
```

The Java in `consume()` allocates several small arrays per 1152-sample frame and handles each sample one at a time.

## Open questions for reviewers

1. **Is 3.6 ms per MP3 frame expected** for `c2.android.mp3.decoder`, which runs in `media.swcodec`, on Android 16? Could a background or foreground-service app's scheduling (cgroup, CPU affinity) or the codec process's priority throttle it?
2. **Would async `MediaCodec` (callback mode) help** a strictly synchronous decode-to-file loop like this one? Or would more frames per input buffer help? Does the C2 MP3 decoder accept several frames in one input buffer?
3. **Bypass `MediaCodec` for MP3 entirely?** For example, minimp3 (CC0) or dr_mp3 through JNI, in our own process. That costs an NDK build and native code. The expected gain is decode well under 0.02×. AAC and Opus would still go through `MediaCodec` until Android 17's in-process codecs arrive.
4. **Overlap decode with transcription** (a producer/consumer over the PCM file)? It would hide the decode time behind transcription only if decode is faster than transcription. Today decode is the slower of the two, so this helps only after decode gets faster.
5. **Is a debuggable build enough to explain an 80× slowdown** of plain Java loops on ART (Android 16)? Our understanding is that debuggable apps run with reduced JIT and no AOT compilation. Is anything else at play?
6. **Anything else in the pipeline** (extractor reads from app-private storage, 64 KB buffered PCM writes) that could cost ~1 ms per frame?

## Next steps planned

- **If the non-debuggable build makes our processing negligible but the codec stays at ~0.14×:** add a native MP3 decoder (question 3). Expected full scan with the small model: ~0.06× instead of ~0.29×.
- **If the codec time also drops:** the problem was the debug build. Release builds would be fine; keep the tuning we have.
- **Either way:** consider overlapping decode and transcription once decode is faster than transcription.

## Result (build 0d1a86c68: non-debuggable, 16 MP3 frames per input buffer, split timers)

Plain English with Derek Thompson, 67 min, 160 kbps MP3, 44.1 kHz stereo, `c2.android.mp3.decoder`:

| | Before (Broken Record, debuggable, 1 frame/buffer) | After | Per frame before → after |
|---|---|---|---|
| Codec (queue/dequeue) | 540 s (0.137×) | 26.8 s (0.0067×) | 3.6 ms → 0.17 ms |
| Extractor | (inside codec) | 14.7 s (0.0037×) | — → 0.10 ms |
| Our processing | 307 s (0.078×) | 28.7 s (0.0072×) | 2.0 ms → 0.19 ms |
| Rest of loop | 152 s (0.039×) | 9.6 s (0.0024×) | 1.0 ms → 0.06 ms |
| **Decode total** | **1000 s (0.254×)** | **79.8 s (0.020×)** | |
| Whole scan | 1143 s (0.29×) | 223 s (0.056×) | |

- **Packing worked:** 153,461 frames went in 9,592 buffers (16.0 per buffer). Output was 9,593 buffers, decoded length matched the frame timestamps, and there was no unpacked retry.
- **The codec cost is per round trip, not per frame:** 2.8 ms per buffer now against 3.6 ms per buffer before. Answer to question 1: the out-of-process round trip was the cost.
- **Our processing is 10× faster per frame:** non-debuggable plus reused arrays. The two causes weren't measured separately.
- **Next:** decode is now 36% of the scan and transcription 61%. Overlapping the two would bring a scan to about the transcription time, roughly 0.035×.
