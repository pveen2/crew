// Notes on their way to the thread, per doc or browser tab. A doc page can be left and opened
// again while its notes are being sent; the new one sees the same send (Sending…, then the
// result) instead of offering the same notes again.

export interface Flight {
  /** The notes in this send. */
  ids: Set<string>;
  /** The message that went with them. */
  message: string;
  /** True once sent, false when it failed. */
  done: Promise<boolean>;
  /** The same send again (after it failed). */
  retry: () => Flight;
}

const flights = new Map<string, Flight>();

export function flightOf(key: string): Flight | undefined {
  return flights.get(key);
}

/** Starts a send of `ids` for `key`; `run` sends them. */
export function startFlight(key: string, ids: Iterable<string>, message: string, run: () => Promise<void>): Flight {
  lastErrors.delete(key);
  const flight: Flight = {
    ids: new Set(ids),
    message,
    done: run().then(
      () => true,
      (err) => {
        lastErrors.set(key, (err as Error)?.message || 'Could not send. Try again.');
        return false;
      },
    ),
    retry: () => startFlight(key, ids, message, run),
  };
  flights.set(key, flight);
  void flight.done.finally(() => {
    if (flights.get(key) === flight) flights.delete(key);
  });
  return flight;
}

const lastErrors = new Map<string, string>();

/** Why the last send for `key` failed, read once; also when it failed while the doc was closed. */
export function takeError(key: string): string | undefined {
  const e = lastErrors.get(key);
  lastErrors.delete(key);
  return e;
}
