/** Runs a job every so often, never two at once, and waits for the running one when stopped. */
export function createLoop(job: () => Promise<unknown>, intervalMs: number, onError: (e: unknown) => void) {
  let timer: NodeJS.Timeout | undefined;
  let inflight: Promise<void> | undefined;

  function tick(): Promise<void> {
    inflight ??= job()
      .then(() => undefined)
      .catch(onError)
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  }

  return {
    /** runs once right away, then on the interval */
    start() {
      void tick();
      timer = setInterval(() => void tick(), intervalMs);
    },
    async stop() {
      if (timer) clearInterval(timer);
      await inflight;
    },
    tick,
  };
}
