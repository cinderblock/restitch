# Reduce restitch's GPU memory on sentinel

## Goal

Free VRAM on sentinel's RTX 4090 for a Qwen4-35B-A3B LLM (ops plan:
`ops/plans/sentinel-qwen4-llm.md`, "Who holds the VRAM"). Keep transcription
quality and keep the rule that nothing silently falls back to the CPU.

## Baseline (sentinel `nvidia-smi`, 2026-12-15, from the ops thread)

- `stitchd`: 3.1 GiB
- `whisper-server` (distil-large-v3 f16 + silero VAD): 2.1 GiB, always, idle or not

## Decisions

- whisper-server runs on demand: started for the first speech segment, stopped
  after `transcription.whisper_server.idle_unload_seconds` (default 600, the same
  TTL idj-whisper uses) with nothing in flight. Still started once at boot to
  prove it loads on the GPU, then left to idle out.
- whisper-server must report a CUDA backend (`whisper_backend_init_gpu: using
  CUDA… backend`) or it is stopped and the segment fails loudly. whisper.cpp
  otherwise drops to the CPU silently when it finds no GPU.
- Model: **q8_0** of distil-large-v3, made by the entrypoint from the official
  f16 file with whisper.cpp's own `whisper-quantize` (no third-party uploads).
  q5_0 scored the same WER but changed 2–3× as many words relative to f16;
  shop audio is harder than the test set, and with on-demand loading the extra
  280 MB q5_0 would save is only held while someone is talking.
- stitchd: output frame pools no longer preallocate 16 frames each; they grow to
  what is actually in flight. The thumbnail decoder for audio-only cameras is
  closed after its frame.

## Steps

1. [x] Read the code: whisper always loaded; stitchd preallocates `POOL = 16`
   NV12 frames per output (6 outputs).
2. [x] On-demand whisper-server + GPU check + dashboard state (transcribe.ts).
3. [x] Quality check of f16 vs q8_0 vs q5_0 on CPU here (noook has no NVIDIA
   GPU; the text does not depend on the backend).
4. [x] Entrypoint quantizes; Dockerfile ships `whisper-quantize`; config default.
5. [x] stitchd pool prealloc + snapshot decoder (`cd732ec`).
6. [x] Typecheck + tests (15 pass, 20 repeat runs clean).
7. [x] Pushed `91a3354` to master; CI run 49725798645 passed (test +
   build-and-push, so stitchd compiles). Image
   `ghcr.io/cinderblock/restitch@sha256:8da68de2831862cb3992e2f177e0355f974101f5881591510e4319b24ffc8e30`.
8. [x] ops pin.json bump (Cameron: "Yes"), ops `d632bb29`; Server Deploys run
   49737389542 succeeded, sentinel deployed 2026-12-15 10:57 PM PST (06:57Z).
9. [x] After deploy: `nvidia-smi` on sentinel (read-only); see "On sentinel".
10. [ ] **Current:** whisper never idles out on sentinel (see Findings). Needs
    Cameron's pick; Open question 2.

## Measurements

### Transcript quality (whisper.cpp v1.8.7, CPU, 2026-12-15)

73 LibriSpeech utterances (`hf-internal-testing/librispeech_asr_dummy`, 481 s,
1150 words), packed into 22 chunks of ≤ 28 s. "Noisy" adds brown noise + 120 Hz
hum at 5 dB SNR as a stand-in for machinery. Decoded like restitch's
whisper-server: greedy, best-of 2, silero VAD 0.4, `en`, restitch's initial
prompt. Scripts: scratchpad `scripts/{prep,pack,run.sh,wer}.py`.

| set | model | WER | words differing from f16 |
|---|---|---|---|
| clean | f16 | 5.30% | — |
| clean | q8_0 | 5.39% | 3 |
| clean | q5_0 | 5.30% | 11 |
| noisy | f16 | 7.13% | — |
| noisy | q8_0 | 6.87% | 5 |
| noisy | q5_0 | 7.13% | 9 |

(WER is high for distil-large-v3 on LibriSpeech because the normalizer is crude:
"Mr." vs "mister" and the like count. It is the same for every model.)

### whisper.cpp's own allocation report

| | f16 | q8_0 | q5_0 |
|---|---|---|---|
| model weights | 1518.9 MB | 817.7 MB | 537.2 MB |
| KV caches + compute buffers | 228.8 MB | same | same |

The rest of the 2.1 GiB (~0.4 GiB) is the CUDA context and the VAD model.
Projected whisper-server while loaded: ~1.45 GiB (q8_0); unloaded: 0.

### stitchd output pools (from `--dry-run` with the ops config)

| output | size | 16-frame prealloc |
|---|---|---|
| full | 7200x2560 | 442 MB |
| all-field | 3686x3290 | 291 MB |
| the-field | 4096x1216 | 120 MB |
| full-low | 3600x1280 | 111 MB |
| john | 2880x1280 | 88 MB |
| entry | 1200x1352 | 39 MB |
| total | | ~1.09 GB |

Steady-state need is a few frames per output (queue depth 6, NVENC holds ~4,
one being built, one snapshot ref), so most of this should come back; the
sentinel reading after deploy is the real number.

### On sentinel (`nvidia-smi`, after the deploy)

| process | before (2026-12-15) | 35 s after boot (06:57Z) | 12 min after (07:09Z) |
|---|---|---|---|
| whisper-server | 2.1 GiB | 1384 MiB | 1384 MiB (still loaded) |
| stitchd | 3.1 GiB | 2069 MiB | 2077 MiB |

GPU total 15,677 / 24,564 MiB at 07:09Z, with llama-server at 11,378 MiB.
The entrypoint quantized the model on first start in 6.3 s (779.8 MB file).

## Findings

- **whisper does not idle out on sentinel, even at 11 PM.** Shop noise
  crosses restitch's own silence gate (`silence_threshold_db: -30`; the mono
  mix sat at −38.6 dB) about every 30–60 s: `transitions_total` 21 at 729 s
  of pump uptime, 27 at 765 s. Each crossing of ≥ 0.4 s is sent to
  whisper-server, whose VAD returns empty text; `flushSegment` drops empty
  results silently (`if (!text) return;`), so `last_segment_at` stayed null
  and nothing logged, but every request resets the 600 s idle timer.
  Inference: true for the busy shop by day as well, so the on-demand
  unload saves nothing until segments stop reaching whisper for noise.

- whisper.cpp v1.8.7 builds the quantizer as `whisper-quantize`
  (`examples/quantize/CMakeLists.txt`). Quantizing distil-large-v3 takes ~7 s.
- whisper-server loads the model before it listens, so any HTTP answer means
  loaded. It defaults to flash attention on.
- A CPU-only whisper-server logs `whisper_backend_init_gpu: no GPU found` and
  then serves anyway. Tested here against the real binary: restitch's launcher
  rejects it ("refusing to transcribe on the CPU") and the process is gone
  1.5 s after start, port released.
- FFmpeg n7.1.5: `av_hwframe_ctx_init` preallocates `initial_pool_size` frames
  and keeps them; the CUDA frames pool is unbounded (`av_buffer_pool_init2`
  with no cap), so the prealloc was only a floor. CUDA→CUDA
  `av_hwframe_transfer_data` is supported (`cuda_transfer_data`).
- The dashboard prewarms thumbnails every 60 s (`src/dashboard.ts`), so the
  audio-only cameras' thumbnail decoders were opened at boot and never closed.
- CPU whisper on noook: ~0.5× real time per utterance at 4 threads because every
  clip pays a full 30 s encoder window; packing clips into 28 s chunks fixed it.

## Open questions

1. Noticed, not fixed: an audio-only camera's thumbnail (`blue`, `bullet`) is
   decoded once and never refreshed, since `latest()` succeeds from then on.
2. How to stop noise from keeping whisper loaded. Recommendation: (a) first,
   count segments sent and empty results in `/api/transcription-stats` (small
   restitch change) to confirm the rate; then (b) only send a segment to
   whisper when Silero VAD finds speech in it, so noise never wakes the GPU.
   (b) means running the VAD in restitch itself. Alternative: raise
   `silence_threshold_db` in the ops config, which is quick but also drops quiet
   speech.
