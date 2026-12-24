# Streams "~20s late" — 2026-08-09

## Goal

User reports "streams are getting ~20s late again". Find where the delay
accumulates and remove it. "Again" refers to the ffmpeg-era latency creep
documented in `plans/composite-substream-startup-stall.md` (~15s after a warm
restart, drifting to 40-60s) — but that pipeline no longer exists, so this is a
new instance of an old *symptom*, not the old cause.

## Environment

- The GPU host, up 4 days. `restitch` container (network_mode: host), up 2 days.
- Inside the container: `bun run src/index.ts` (supervisor + dashboard),
  `stitchd`, `whisper-server`.
- stitchd args: `--out null --hls-dir /tmp/hls --rtsp-port 8554
  --webrtc-port 8889 --webrtc-udp 8189 --webrtc-host stream.tomsawyerlabs.com`
- Dashboard listens on **:9000** (not 8090 — that port is an unrelated
  `state-control` bun dev server on this box, and it answers `/hls/*` with its
  own SPA fallback HTML, which will mislead you if you probe it).
- stitchd HTTP is **:8889** and serves only `/api/status` and `/whep/<stream>`.
  `/api/paths`, `/api/rtsp`, `/api/hls` are dashboard routes on :9000.

## Measurements (2026-08-09 ~20:00 PDT)

Method: cameras burn an OSD timestamp into the top-left of each frame. Grab one
frame with `ffmpeg -frames:v 1`, note wallclock at completion, compare to OSD.
Includes up to a GOP of connect delay, so these are upper bounds.

| Path | OSD time | Captured at | Latency |
| --- | --- | --- | --- |
| NVR direct `rtsp://10.20.0.2:7447/<bay-1>` | 19:59:21 | 19:59:23 | **~1-2 s** |
| stitchd `raw/bay-1` (verbatim republish) | 19:59:25 | 19:59:26 | **~1 s** |
| stitchd `full-low` composite over RTSP | 19:59:56-57 | 19:59:58 | **~1-2 s** |
| HLS via dashboard `/hls/full-low/index.m3u8` | 20:01:28-29 | 20:01:36 | **~7-8 s** |

**Conclusion: the server-side pipeline is healthy.** Ingest, compositing and
RTSP output are all ~1-2 s. HLS is ~7-8 s, which is inherent to its 2 s
segments × ~3-segment start offset, not a regression.

Supporting evidence that the compositor is not backlogged:

- `/api/status`: 6,010,196 frames, `dropped` 0 on full-low, the-field, john,
  entry, all-field; 18 lifetime on `full`.
- All five bay OSDs inside one composite frame agree within 1 s — no bay skew.
- Audio pump: `uptime 3335.0min lag 0.00s recent 100.0% inflight 0`.

## Findings / gotchas

- **The 20 s is not reproducible from inside the GPU host.** Whatever is late is
  late in the *viewing* path (client, network, or a proxy), not in stitchd.
- **`full` has a client that can't keep up.** The log repeats
  `client playing 'full'` → `client on 'full' stopped reading — dropped` on a
  ~30 s cycle. `full` is hevc 7560x2688. A viewer on a constrained link would
  present exactly as "getting further behind", which is the reported symptom.
  Not yet identified whose connection this is.
- **The public stream page is currently broken, independently of this.** Caddy
  routes `stream.tomsawyerlabs.com/all-field` to `localhost:8890`, and nothing
  is listening on 8890. This is the parked, unpushed fix from `3f2fefc` /
  `plans/stitchd-absorb-mediamtx.md`. If the user watches there, they are not
  seeing a late stream, they are seeing no stream.
- `raw/field-centered` shows a mixer underrun of 139,355,910 ms — larger than
  the process uptime, so it is a counter/accounting bug, not real missing audio.
  Unrelated to latency; worth a separate look.

## User's answers (2026-08-09)

- Viewer: **VLC over RTSP direct**, on the **LAN**.
- Shape: session had been running a long time; noticed today it was 10-20 s late.

That combination rules out HLS segmenting and the proxy path, and points at a
long-lived RTSP session accumulating backlog — which is exactly what the code
does.

## ROOT CAUSE — confirmed by experiment

`compositor/src/rtsp.cpp` has **no lateness bound per client**. `broadcast()`
(:430) writes each packet straight into the client's socket via `session_write`
(:174) → `write_all` (:33), a *blocking* `send()` whose only escape is
`SO_SNDTIMEO = kSendTimeoutSec = 10` (:31, set at :165).

That timeout only catches a client that stops reading **entirely**. A client
reading slightly *slower* than realtime never blocks for 10 s in one call — it
drains continuously, just not fast enough — so it is never reaped. Its unsent
data accumulates in the kernel send buffer, and since TCP is lossless and
in-order, every accumulated byte is latency the viewer must sit through. There
is no drop-oldest and no resync-to-keyframe.

**Experiment.** Injected a deliberately slow reader on the GPU host:
`ffmpeg -readrate 0.9 -rtsp_transport tcp -i rtsp://localhost:8554/full-low -f null -`
(reads at 90 % of realtime), then sampled `ss -tn 'sport = :8554'`:

| elapsed | Send-Q | ≈ latency (full-low ≈ 1.0 MB/s) |
| --- | --- | --- |
| 0 s | 15 KB | ~0 s |
| 20 s | 290 KB | ~0.3 s |
| 40 s | 554 KB | ~0.6 s |
| 80 s | 1.33 MB | ~1.3 s |
| 100 s | **3.28 MB** | **~3.3 s** |

Monotonic, unbounded, and the client was **never dropped**. Extrapolated, even
a **1 % read deficit accumulates ~36 s of latency per hour** — which is the
reported symptom exactly, and explains why it appears only after a session has
been up a long while.

This is the same failure *family* as the ffmpeg-era creep (unbounded backlog
rather than dropping), reached by a completely different route. It also means
the compositor's stated design requirement — "DROP when outputs aren't
draining, every drop logged, never silent" — is **not** met on the RTSP client
output path.

## Proposed fix

Bound each RTSP session's lateness server-side:

1. Sample unsent bytes with `ioctl(fd, TIOCOUTQ, &n)` before writing.
2. Above a threshold (a configured number of seconds' worth, ~2-3 s), stop
   sending that session's packets and set a "needs resync" flag.
3. While flagged, discard packets until the next keyframe, then resume — so the
   client sees a brief freeze and returns to live rather than a clean stream
   that is permanently 20 s stale.
4. Log every resync with the stream name and how far behind it was. Never
   silent.
5. Consider capping `SO_SNDBUF` so the kernel cannot hoard seconds of video
   before step 1 even notices.

**Caveat worth testing:** this fixes backlog held in *our* socket buffer. If
VLC has additionally buffered inside its own pipeline (it queues unboundedly
when its decoder can't keep up), the server-side bound cannot retract that.
Distinguish by checking Send-Q for the VLC peer while it is visibly late:
large Send-Q → ours to fix; ~0 → the backlog is inside VLC and the answer is a
lighter stream or VLC caching settings.

## The fix, and the two wrong versions before it

Shipped as `7c8fe76` → `1bd79dc` → `c5713eb` → `b2658ae`. The last one is the
keeper; the first three are recorded because each failed in a way that was
invisible without measuring the *encoder*, not just the client.

1. **Cap `SO_SNDBUF` alone** (`7c8fe76`). Bounded the client's backlog, but
   `broadcast()` writes inline on the encoder thread, so a full buffer blocked
   the *producer*. `broadcast()`'s `try_lock` skip can never fire for media —
   the producer IS the writer, so nothing ever contends. Cost full-low **2744
   of 7070 frames** while every sibling output dropped none: one slow viewer
   degraded the stream for all of them.
2. **`sendmsg(MSG_DONTWAIT)`, treat EAGAIN as "behind"** (`c5713eb`). EAGAIN
   almost never fires — a nearly-full buffer accepts a few bytes and returns a
   *short count*. So the "finish the torn remainder, it's only ~1.5 KB" path
   ran constantly, and finishing it meant blocking on a slow client. Cost
   full-low **1585 of 3937 frames with zero EAGAIN logged**.
3. **Check room before writing** (`b2658ae`, current). Refuse the packet up
   front unless `outq + 4 + size <= sndbuf/2`. The half-buffer margin is
   load-bearing: `TIOCOUTQ` counts payload bytes while the kernel budgets by
   skb truesize (several KB for a ~1.5 KB packet), so a bare `outq + size`
   comparison was tried and still stalled.

Two invariants have to hold simultaneously, and each wrong version satisfied
only one: **never tear a frame** (the `$`-framing is length-prefixed, so a
short write desynchronises the client permanently — far worse than a lost
frame) and **never block the producer**.

## Verified live (2026-08-09 22:19, deploy `b2658ae`)

With a deliberately pathological reader (`-readrate 0.4`, i.e. 40 % of
realtime) on `full-low`:

| | result |
| --- | --- |
| Encoder drops, all 6 outputs | **0**, frame counts identical (2538 each) |
| The slow client itself | **3988 packets dropped**, resyncing at keyframes |
| Send-Q ceiling | **1,048,223 B** — exactly half the 2 MB buffer |
| A healthy client on the same stream | OSD 22:19:30-31, captured 22:19:32 → **~1-2 s, unchanged** |

The cost is now borne entirely by the client that can't keep up, and every
drop is logged (`not draining … — dropping to next keyframe` /
`resynced at keyframe (N packets dropped, resync #M)`) and counted per session
in `/api/status`.

## REVERTED 2026-08-10 — the fix was worse than the bug

All of it is backed out (`6517c4c`, compositor identical to `08ee127`). Live
and verified healthy after the revert: 6 outputs, 0 encoder drops, ~2 s
latency, healthy client shows **0 decode errors and zero drop/reap events**.

**What happened.** Overnight the user's VLC froze and only came back when they
reconnected it by hand. The logs showed 6002 "not draining" / 5683 "resynced"
events cycling forever.

**Why it was unfixable as designed.** Once a client falls behind, its backlog
sits *pinned at the drop threshold*. The keyframe that would resync it has to
fit in the same buffer — and it doesn't, because the buffer is full of the
backlog. So the client never receives one complete frame and never recovers.
Every mechanism added on top made it worse:

- Clearing `resync` per keyframe re-stamped the "behind since" clock every GOP,
  so the stall reaper never fired.
- Fixing that made the reaper fire correctly — and then it disconnected a
  *healthy* client every 10 s.

**The threshold was the root flaw.** Half of a 2 MB socket buffer is ~1 s of
slack on full-low. A normal client does not read that smoothly: plain ffmpeg
decoding 3600x1280 reads in bursts. Measured on the deployed build, a
full-speed **local** reader went `behind=true` within 5 s, took 11 h264 decode
errors, and was reaped at 10 s. `john` and `all-field` behaved the same.

**The load-bearing lesson:** with TCP you cannot un-send what is already in the
kernel socket buffer. Every "drop to catch up" scheme that queues in the kernel
is really a "drop and stay behind anyway" scheme. Latency can only be bounded
where frames are still discardable — in userspace, before the socket.

### What a correct fix would look like

A per-session **userspace queue** with a small socket buffer beneath it, which
is how mediamtx and go2rtc do this and why their reader queues are configurable:

- Each session gets a bounded queue of whole encoded frames and its own writer
  thread draining it into the socket.
- `broadcast()` enqueues and returns — it never touches the socket, so the
  encoder can never block (and `broadcast()`'s existing `try_lock` skip finally
  means something, since a real second thread now holds the lock).
- When the queue is full, discard from it — **stale frames are still in our
  hands**, so a client genuinely returns to live instead of pinning at a
  threshold it can never get under.
- Size the queue in seconds of that stream's measured bitrate (~5 s), not in
  bytes, and reap only after a long continuous stall (~60 s), so a client that
  hiccups and recovers is never punished.

## The userspace queue — built and validated 2026-08-10

Implemented as designed above. Each session gets a bounded queue of whole
encoded packets plus its own writer thread; `broadcast()` clones into the queue
and returns, so the encoder thread never touches a socket. On overflow the
queue is **flushed** and the client resumes at the next keyframe — possible
only because those frames are still in our memory, which is the exact thing the
kernel-buffer approach could never do.

Key sizes: `kMaxQueueFrames = 90` (~3 s at 30 fps) and `kMaxQueueBytes = 24 MiB`
(whichever trips first — frames bound latency, bytes bound memory so `full`
can't hoard hundreds of MB per viewer), with `SO_SNDBUF` at 512 KiB so the
kernel can't become a second invisible queue.

**Sized deliberately generously.** The reverted attempt bounded a client to
~1 s and dropped the moment it exceeded that, which mangled healthy viewers.

Reaping came back for free: the writer thread does a blocking send, so
`SO_SNDTIMEO` fires on a client that stops reading and marks it dead — the
mechanism that existed before, working again now that blocking costs only the
one client.

### The test rig (reusable — use it before touching this code again)

Kept in `plans/`, because every bad version of this change looked fine until it
was tested with a healthy client present:

- `tmp-rtsp-relay.py` — dumb TCP relay. A side stitchd reads production's RTSP
  *through* it, so killing the relay simulates an input dying without touching
  production.
- `tmp-side-instance.sh` — brings up two relays plus a side stitchd on ports
  8556 (RTSP) / 8891 (status), reading production's `entry` as its inputs.
- `tmp-client-matrix.sh`, `tmp-client-matrix2.sh` — the four client cases below.

Build the binary with the `stitchd-test:latest` image (= `stitchd-dev` plus
`libssl-dev` and libdatachannel; the plain dev image cannot configure, because
`find_package(OpenSSL REQUIRED)` is unconditional). Note a side instance reading
full-res bays hit `CUDA_ERROR_MAP_FAILED` on NVDEC while production was running
— use production's smaller outputs (`entry`) as test inputs instead.

### Validation (side instance, ports 8556/8891, production untouched)

| Case | Result |
| --- | --- |
| Healthy client alone, 32 s | 0 client drops, 0 queued, **0 decode errors**, 0 encoder drops |
| Healthy + 40 %-speed client | healthy stays `dropped=0 queued=0`, **0 decode errors**; slow one absorbs 229 drops; `out_dropped=0` throughout |
| Frozen client (reads nothing) | flushed, then **reaped** (`rtspClients` 2 → 1); healthy sibling **0 decode errors**; `out_dropped=0` |
| 25 connect/disconnect cycles | threads 12 → **12** (no writer-thread leak), `rtspClients` back to 0 |
| 4 min healthy soak | see progress log |

The slow client took **0 decode errors** — resuming at a keyframe gives it a
decodable stream. The reverted attempt produced 11 decode errors on a *healthy*
client.

### Things not to do (learned the hard way)

- Do not bound latency with `SO_SNDBUF` alone — it makes the blocking `send()`
  stall the *encoder*, since `broadcast()` writes inline on the producer thread.
- Do not rely on `broadcast()`'s `try_lock` skip as a drop mechanism as the code
  stands: the producer IS the writer, so nothing ever contends and it never
  fires.
- Do not predict a blocking send from `TIOCOUTQ` vs `SO_SNDBUF` — the kernel
  budgets by skb truesize, not payload bytes.
- Do not treat `MSG_DONTWAIT` + EAGAIN as the "client is behind" signal — a
  nearly-full buffer returns a *short count* instead, and finishing the torn
  remainder blocks.
- Do not measure staleness by "when did a byte last move" — a wedged client's
  small packets keep squeezing under the threshold and reset the clock.
- **Verify against the encoder's drop counters, not the client.** Every wrong
  version above looked fine from the client side. `full-low dropped=N` while
  siblings sit at 0 is the tell, and a *healthy* client must be part of every
  test — three of these bugs only appear when a normal reader is present.

## Progress log

- [x] Confirmed ingest, compositing and RTSP output are all ~1-2 s.
- [x] Confirmed HLS ~7-8 s, inherent to 2 s segments, not a regression.
- [x] Located the mechanism in `rtsp.cpp` and proved it with a slow reader.
- [x] Implemented the per-client lateness bound (three attempts, see above).
- [x] Re-ran the slow-reader experiment: Send-Q plateaus, resyncs log, encoder
      untouched — but this test used only a *slow* client, which is exactly why
      it passed while the build was broken for healthy ones.
- [x] **REVERTED** (`6517c4c`) after it froze the user's VLC overnight. Verified
      healthy: 0 encoder drops, ~2 s latency, 0 decode errors for a normal
      client.
- [x] User chose to build it ("do it all", 2026-08-10). Implemented as designed
      below and validated on an isolated side instance before deploying.
- [x] Shipped the userspace queue (`8b38317`) and verified in production:
      6 outputs 0 drops, sessions `dropped=0 queued=0`, a 30 s healthy client
      with **0 decode errors**, **0 flushes**, latency ~1-2 s against the
      camera OSD.
## 2026-08-12 17:00 freeze — a restart, not the queue

User's VLC froze at 17:00:07 PDT. Cause, established from timestamps:

- An **ops deploy** ran at 23:56:56Z ("labels: serve the label printer at
  labels.tomsawyerlabs.com"), which restarted the docker daemon
  (`Daemon has completed initialization` 17:00:14) and recreated the containers.
- caddy started 00:00:09Z, restitch **00:00:21Z** — restitch exited cleanly
  (status 0, `hasBeenManuallyStopped=true`, so not a crash and not the restart
  policy).
- VLC froze at 17:00:07 PDT = 00:00:07Z: the exact moment stitchd went down.
  It then never reconnected during the ~14 s outage, and sat on its last frame.

**The queue was healthy through all of it:** 386,184 frames with 0 drops on all
six outputs, every session `dropped=0 queued=0`, and only 2 flushes in 4 hours.

**The input reconnect fix earned its keep, twice**, both recovering in 2.0 s:

```
12:35:36 input 'raw/field-centered' dropped (End of file) — reconnecting
12:35:38 input 'raw/field-centered' reconnected
03:28:35 input 'raw/field-centered' dropped (End of file) — reconnecting
03:28:37 input 'raw/field-centered' reconnected
```

Under the old code each of those would have frozen that camera's region until a
human noticed — the Doorbell incident, twice, silently.

**The remaining gap is the player, not the server.** Restarts are normal and
expected here (deploys, ops runs, docker upgrades: the daemon restarted Aug 6,
7 and 12). Nothing server-side can make VLC reconnect — VLC treats a mid-stream
disconnect as a fatal error rather than end-of-item, so a single-item loop does
not restart it. `compositor/src/player.h` (the WHEP page) already does the right
thing: backoff retry capped at 30 s, written for a page that "sits unattended on
a scoreboard for hours". The HLS player page recovers similarly.

Follow-up worth doing: `stopped reading — dropped` fired **1447 times in 4
hours** — that is the dashboard snapshotter connecting, taking one frame and
closing, ~6/min across 6 streams. Benign, but it buries a genuine client reap in
noise. The snapshotter should close cleanly (TEARDOWN) or that path should not
log at INFO.

- [ ] **Confirm against the user's real VLC over days.** A long-lived session
      should now stay near live: if it falls behind it loses a few seconds of
      video and resumes at a keyframe, and if it wedges entirely it is reaped
      and a looping player reconnects. Watch `dropped`/`queued` per session in
      `/api/status`.

## Still open, found along the way (not latency)

- `stream.tomsawyerlabs.com/all-field` proxies to `localhost:8890`, where
  nothing listens — the parked, unpushed fix from `3f2fefc`. Public stream page
  is broken, independently of this work.
- `raw/field-centered` reports a mixer underrun of 139,355,910 ms, longer than
  the process uptime. Counter bug, not real missing audio.
- `bun run check` has two pre-existing typecheck errors (`src/config.ts:332`,
  `src/dashboard.ts:1059`) unrelated to the compositor.
- `Session::pending` in `rtsp.cpp` is declared and never used.

## Things not to do

- Don't probe :8090 for restitch routes — that is a different app.
- Don't conclude anything about latency from `alive:` frame counts alone; the
  compositor can be perfectly on-time while a client falls arbitrarily behind.
- Don't touch Caddy / the 8890 route without per-change authorization.

## 2026-08-25: the actual cause of the drift — RTCP was on the wrong channel

"Video in VLC is lagging reality again." Measured while it was happening, which
is what finally separated the layers:

| measurement | value | reading |
| --- | --- | --- |
| VLC's session `queued` | **0** | our userspace queue held nothing |
| VLC's socket Send-Q | **1460 B** | one MTU; the kernel held nothing either |
| output frame rate | **29.9987 fps** | vs nominal 30 → −0.2 s/hour, and in the starving direction |
| fresh client vs camera OSD | **within ~1-2 s** | the server was delivering live |

So the server had *nothing* buffered and was producing at the right rate, while
the viewer was minutes behind. Everything left pointed at the client's clock —
and that turned out to be our fault after all.

**libavformat's rtp muxer emits an RTCP Sender Report every ~5 s onto the same
AVIO as the media, and `session_write` framed all of it as interleaved channel
0.** Captured from production: channel 0 carried 17800 packets of PT 96 *and 5
of PT 200*, while channel 1 — the RTCP channel we advertise in
`interleaved=0-1` — carried nothing.

A Sender Report is the only thing that tells a receiver how the RTP clock maps
to the sender's NTP wall clock. Delivered on the RTP channel it is an unknown
payload type and the client throws it away. VLC then has no absolute reference
at all: it free-runs on its own jitter buffer, and any latency it picks up — a
hiccup, a slow decode, a busy moment — is **permanent**, because nothing ever
tells it that it is behind. Hence drift that only a reconnect clears, which is
exactly the reported behaviour from the very first message in this work.

Fix (`7900bca`): route by payload type, the same test ffmpeg's own RTSP muxer
uses — 200-204 is RTCP, so it goes on `rtp_channel + 1`. Our RTP payload type
is 96 (224 with the marker bit), so there is no overlap.

Verified on the side instance and then in production: channel 1 now carries an
SR every ~5 s, channel 0 is pure RTP, ffmpeg still decodes clean.
`plans/tmp-rtcp-check.py` is the probe — it counts interleaved frames by
channel and by payload type.

**Watch out when checking this yourself:** mask the payload type with `& 0x7f`
and an SR (200 = 0xC8) reads as 72 and looks like an ordinary RTP type. The
first run of the probe reported "no RTCP anywhere" for that reason; the byte
has to be read unmasked.

**Still not proven:** whether this cures the user's VLC over a full day. The
server-side protocol defect is real and fixed, but VLC's willingness to *act*
on an SR and pull itself back to live is its own behaviour. That needs a day of
watching, not another measurement here.

## Deploys kill VLC — and now VLC comes back on its own

Yes: every restart of this server drops every RTSP client, and every deploy in
this work did exactly that to the user's stream. Measured on the last one: the
deploy job ran 26 s, the container came up at 17:03:54 and stitchd then had to
re-open ten cameras before serving — call it **20-30 s of no RTSP**.

There is no way to hand a live RTP session between processes. stitchd holds
per-client packetizer state (sequence numbers, timestamps, fragmentation), so a
restart necessarily ends the session. What can change is (a) how often it
happens and (b) whether the viewer notices.

**(b) is solved: `GET /vlc/<name>.m3u`** (`bd180d1`) returns a playlist carrying
VLC's own `input-repeat=65535`, which reopens the input when it ends — and a
dropped connection counts as an end. It is delivered through the playlist so
nothing has to be configured on the viewing machine; open it once and it keeps
itself alive. Linked as **vlc** on all 16 rows, including the raw ones, which
are RTSP-only and so are exactly where a bare `rtsp://` URL was the only option.

The same playlist carries the other half of the drift story: `network-caching`
and `live-caching` at 300 ms instead of VLC's ~1.5 s defaults, and
`clock-jitter=0` so VLC stops letting a live stream slide. Those pair with the
RTCP fix (`7900bca`): the sender reports give VLC a wall-clock reference, and
these stop it padding the buffer.

Verified in production: correct playlist for a composite and for a raw stream
(the `/` in `raw/bay-1` survives), a bad name is rejected, and all 16 rows carry
the link.

**(a) is not addressed.** The deploy rebuilds one image and recreates one
container, so a dashboard-only or HTML-only change still bounces the video. The
obvious improvement is to split the supervisor/dashboard from stitchd so UI work
never touches the streams — a real change to the container layout, not something
to slip in.

**Untested by me:** VLC's actual behaviour on `input-repeat` across a restart.
The endpoint and its contents are verified; whether VLC reconnects the way its
documentation says needs one real outage to confirm — the next deploy will do it.

## 2026-11-09: `entry` in VLC is 2-3 s late — the server is not

Asked: can the entry stream be closer to realtime without losing the frame
sync? Measured against the Foyer camera's OSD clock (Doorbell's OSD is cropped
out of `entry`), 2026-11-09 ~11:30 AM PST:

- **Camera → NVR → the GPU host:** 0.04-0.53 s (ffmpeg on the GPU host,
  `-use_wallclock_as_timestamps 1 -copyts`, arrival time vs OSD).
- **stitchd `entry` output:** ~0.3-0.8 s. The OSD second ticks irregularly
  through stitchd's newest-frame-per-tick pacing, so this is a band, not a
  number. stitchd adds a few hundred ms at most.
- **Server state for the one `entry` viewer:** `queued 0`, `dropped 0`, Send-Q
  622 B. Nothing is buffered server-side.
- **The viewer's long-running VLC** (started 2026-11-06 4:13 PM PST via
  `~/scripts/Start-EntryCam.ps1`, flags `--network-caching=300` only): showing
  OSD 11:33:58 at real time ~11:34:01.0, i.e. **2-3 s late**.
- **Fresh headless VLCs, same stream** (20 s each):
  - `--network-caching=300`: ~1.35 s
  - `+ --clock-jitter=0`: same, as expected on a fresh session
  - `--network-caching=100 --clock-jitter=0`: ~1.1 s

So a fresh VLC is ~1.1-1.4 s behind the camera and the multi-day one had
drifted another 1-1.5 s on top. The launcher bypasses the `/vlc/<name>.m3u`
playlist, so it never got the playlist's `clock-jitter=0`.

Changed `~/scripts/Start-EntryCam.ps1` (not in git): `network-caching=150`,
`clock-jitter=0`, `input-repeat=65535`. Nothing server-side changed; frame
pairing in stitchd is untouched by any of this.

### How to measure this again

- **This PC's clock was 8.6 s slow** (Windows Time service stopped). Correct
  every local timestamp against the GPU host (`ssh gpu-host date +%s.%N`, take the
  lowest-RTT sample) or the numbers are nonsense: the first raw read said VLC
  was 6 s *ahead* of reality.
- Headless VLC frame capture: `-I dummy --vout vdummy --avcodec-hw=none
  --video-filter=scene --scene-ratio=10 --scene-path=<dir>`. Without
  `--avcodec-hw=none` the D3D11 opaque frames can't be converted for the scene
  filter and it silently writes nothing.
- `-t` with `-copyts` on an RTSP input cuts every frame (the timestamps are
  epoch-sized); use `-frames:v N`.

### Left to confirm

- [ ] Whether `clock-jitter=0` actually holds a multi-day VLC session near
      ~1.1-1.3 s. Re-measure after the relaunched window has run a few days.
- What remains (~1.1 s) is ~0.3-0.8 s server-side, most of it the camera and
  the NVR, plus VLC's own buffer and decode. Going lower means a different
  player (the WHEP page, `/whep/entry`), not server changes.
