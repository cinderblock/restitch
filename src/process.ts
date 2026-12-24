import type { Subprocess } from "bun";

export interface ManagedProcess {
  name: string;
  process: Subprocess;
  /** Wall-clock ms of the last stdout chunk the current child delivered (its
   *  spawn time until the first one), or null when stdout is not piped. For a
   *  child that writes on a clock — stitchd's PCM — a stale value means the
   *  read side has stopped, whatever the reason. */
  lastStdoutAt: number | null;
  restart(): Promise<void>;
  stop(): void;
}

export type ProcessFactory = () => {
  cmd: string[];
  onStderr?: (line: string) => void;
  /** Optional raw stdout chunk callback. When set, stdout is piped instead
   *  of inherited so callers can consume the byte stream (e.g. audio PCM). */
  onStdout?: (chunk: Uint8Array) => void;
};

/**
 * Launch and manage a child process with automatic restart on crash.
 */
export function launchManaged(
  name: string,
  factory: ProcessFactory,
  opts: { restartDelayMs?: number; maxDelayMs?: number } = {}
): ManagedProcess {
  const baseDelayMs = opts.restartDelayMs ?? 3000;
  const maxDelayMs = opts.maxDelayMs ?? 60_000;
  // How long to wait for a graceful (SIGTERM) exit before force-killing
  // (SIGKILL). ffmpeg reading a half-dead RTSP input — or hung tearing down
  // an NVENC session — can ignore SIGTERM until its own 30s input timeout
  // fires; without a hard deadline `await proc.exited` in restart() hangs
  // forever, and overlapping watchdog restarts then leak orphan ffmpegs.
  const forceKillMs = 5_000;
  let restartCount = 0;
  let stopped = false;
  // Set by restart() so the exit handler doesn't ALSO schedule a respawn —
  // otherwise an intentional restart spawns two processes (the one restart()
  // creates + the one the exit handler creates), which then fight over the
  // old publish path ("closing existing publisher" → Broken pipe →
  // crash loop).
  let intentionalRestart = false;
  // Guards restart() against re-entry. The watchdog polls on an interval and
  // can call restart() again while a previous call is still waiting for a
  // wedged ffmpeg to die; each hung call would spawn its own replacement when
  // the old process finally exits, leaking orphan compositors that nothing
  // tracks or kills (→ NVENC session exhaustion, all composites go dark).
  let restarting = false;
  // The crash-respawn timer armed by the exit handler. restart() and stop()
  // MUST cancel it: if a process exits on its own and the watchdog calls
  // restart() before the timer fires, restart() spawns the replacement and
  // then the stale timer spawns a SECOND one. Observed in production
  // 2026-07-29 — two stitchd instances publishing the same paths,
  // which stuttered every consumer of every output.
  let pendingRespawn: ReturnType<typeof setTimeout> | null = null;
  let lastStdoutAt: number | null = null;
  let proc: Subprocess;

  function cancelPendingRespawn(): void {
    if (pendingRespawn !== null) {
      clearTimeout(pendingRespawn);
      pendingRespawn = null;
    }
  }

  function spawn(): Subprocess {
    const { cmd, onStderr, onStdout } = factory();
    console.log(`[${name}] Starting: ${cmd.join(" ").slice(0, 200)}...`);

    const child = Bun.spawn(cmd, {
      stdout: onStdout ? "pipe" : "inherit",
      stderr: "pipe",
    });

    // Stream stdout to caller as raw byte chunks if requested
    lastStdoutAt = onStdout ? Date.now() : null;
    if (onStdout && child.stdout) {
      const stdoutReader = child.stdout.getReader();
      let consumerThrows = 0;
      let lastConsumerThrowLog = -Infinity;
      (async () => {
        try {
          while (true) {
            const { done, value } = await stdoutReader.read();
            if (done) break;
            if (!value) continue;
            if (child === proc) lastStdoutAt = Date.now();
            // A consumer bug costs the chunk it threw on, not the stream. This
            // loop is the ONLY thing draining the pipe: Bun keeps reading the
            // child's stdout into memory whether or not anything here takes
            // it, so a loop that ends while the child lives buffers every byte
            // the child ever writes again. That is how the supervisor reached
            // 122 GB and took the host into a global OOM on 2026-10-02 — at
            // stitchd's PCM rate, 1.1 GB an hour, with nothing in the log.
            //
            // Consumers are expected to handle their own failures (the PCM one
            // is rebuilt by superviseConsumer). One that throws anyway throws
            // on every chunk, so the full error is logged at most once a
            // minute, with a count of what was dropped meanwhile — a trace per
            // chunk is what filled the GPU host's disk with 79 GB of log in 2026-11.
            try {
              onStdout(value);
            } catch (e) {
              consumerThrows++;
              const now = Date.now();
              if (now - lastConsumerThrowLog >= 60_000) {
                console.error(
                  `[${name}] stdout consumer threw — ${consumerThrows} chunk(s) dropped ` +
                    `since the last report:`,
                  e
                );
                lastConsumerThrowLog = now;
                consumerThrows = 0;
              }
            }
          }
        } catch (e) {
          console.error(`[${name}] stdout read failed:`, e);
        }
        // EOF normally means the child is exiting; give the exit a moment to
        // land before reading anything into it.
        const exited = await Promise.race([
          child.exited.then(() => true),
          new Promise<false>((r) => setTimeout(() => r(false), 1000)),
        ]);
        if (exited) return;
        // The stream ended but the process did not. Nothing will drain this
        // pipe again, so close it (that is what stops Bun buffering — measured:
        // without the cancel RSS keeps climbing at the writer's rate) and
        // replace the child; a process whose output nobody reads is not doing
        // its job anyway.
        console.error(
          `[${name}] stdout closed while the process is still running — restarting it`
        );
        await stdoutReader.cancel().catch(() => {});
        child.kill();
      })();
    }

    // Stream stderr for logging
    if (child.stderr) {
      const reader = child.stderr.getReader();
      const decoder = new TextDecoder();
      (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const text = decoder.decode(value, { stream: true });
            for (const line of text.split("\n").filter(Boolean)) {
              if (onStderr) {
                onStderr(line);
              } else {
                console.error(`[${name}] ${line}`);
              }
            }
          }
        } catch {
          // stream closed
        }
      })();
    }

    // Watch for exit and auto-restart with exponential backoff
    child.exited.then((code) => {
      if (stopped) return;
      // Only the CURRENT child may trigger a respawn. Every spawned child gets
      // this handler, so without the identity check an orphan left over from a
      // race keeps its own respawn lineage alive: killing it just brings it
      // back, and the duplicate can never be cleared without restarting the
      // whole supervisor. (That is exactly how the 2026-07-29 double-stitchd
      // survived being killed twice.)
      if (child !== proc) {
        console.warn(
          `[${name}] A superseded instance exited with code ${code} — not respawning.`
        );
        return;
      }
      // An intentional restart() already spawned the replacement — don't
      // double-spawn. Clear the flag and bail.
      if (intentionalRestart) {
        intentionalRestart = false;
        return;
      }
      restartCount++;
      const delay = Math.min(baseDelayMs * 2 ** (restartCount - 1), maxDelayMs);
      console.warn(
        `[${name}] Exited with code ${code}. Restarting (attempt ${restartCount}) in ${(delay / 1000).toFixed(0)}s...`
      );
      pendingRespawn = setTimeout(() => {
        pendingRespawn = null;
        if (!stopped) {
          proc = spawn();
        }
      }, delay);
    });

    return child;
  }

  proc = spawn();

  return {
    name,
    get process() {
      return proc;
    },
    get lastStdoutAt() {
      return lastStdoutAt;
    },
    async restart() {
      if (stopped || restarting) return;
      restarting = true;
      try {
        // If the process already died on its own, the exit handler has a
        // respawn timer armed. Cancel it before we spawn our own replacement —
        // otherwise both fire and we end up with two live instances fighting
        // over the same publish paths.
        cancelPendingRespawn();
        // Tell the exit handler not to auto-respawn; we'll spawn the one
        // replacement ourselves once the old process is gone.
        intentionalRestart = true;
        const dying = proc;
        dying.kill(); // SIGTERM — ask nicely first
        // ...then force-kill if it doesn't exit promptly, so we never wedge
        // here waiting on an unresponsive ffmpeg (see forceKillMs above).
        const sigkill = setTimeout(() => {
          try {
            dying.kill(9); // SIGKILL
          } catch {
            // already exited
          }
        }, forceKillMs);
        await dying.exited;
        clearTimeout(sigkill);
        restartCount = 0;
        proc = spawn();
      } finally {
        restarting = false;
      }
    },
    stop() {
      stopped = true;
      // A pending crash-respawn would otherwise resurrect the process during
      // shutdown. (`stopped` guards the timer body too, but cancelling is the
      // honest way to say "no more spawns" rather than relying on a flag read
      // inside a timer that has no business still being armed.)
      cancelPendingRespawn();
      const dying = proc;
      dying.kill();
      // Force-kill if it lingers, so container shutdown isn't blocked by a
      // wedged ffmpeg.
      setTimeout(() => {
        try {
          dying.kill(9);
        } catch {
          // already exited
        }
      }, forceKillMs);
    },
  };
}
