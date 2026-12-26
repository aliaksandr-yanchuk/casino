import { setTimeout as sleep } from 'node:timers/promises';

// Runs `pass` over and over: again at once if it returned true (more work), otherwise after
// `pauseMs`. An error is logged and does not end the loop.
// Returns a function that stops the loop and waits for the running pass.
export function startLoop(
  name: string,
  pauseMs: number,
  log: { warn(obj: object, msg: string): void },
  pass: () => Promise<boolean | void>,
): () => Promise<void> {
  const stop = new AbortController();
  const run = async () => {
    while (!stop.signal.aborted) {
      const more = await pass().catch((err: unknown) => log.warn({ err }, `${name} failed, trying again`));
      if (!more) await sleep(pauseMs, undefined, { signal: stop.signal }).catch(() => {}); // woken by stop
    }
  };
  const running = run();
  return () => {
    stop.abort();
    return running;
  };
}
