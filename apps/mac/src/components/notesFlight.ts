// Notes on their way to the thread, per doc or browser tab. A doc page can be left and opened
// again while its notes are being sent; the new one sees the same send (Sending…, then the
// result) instead of offering the same notes again.

export interface Flight {
  /** The notes in this send. */
  ids: Set<string>;
  /** True once sent, false when it failed. */
  done: Promise<boolean>;
}

const flights = new Map<string, Flight>();

export function flightOf(key: string): Flight | undefined {
  return flights.get(key);
}

/** Starts a send of `ids` for `key`; `run` sends them. */
export function startFlight(key: string, ids: Iterable<string>, run: () => Promise<void>): Flight {
  const flight: Flight = {
    ids: new Set(ids),
    done: run().then(
      () => true,
      (err) => {
        lastErrors.set(key, (err as Error)?.message || 'Could not send. Try again.');
        return false;
      },
    ),
  };
  flights.set(key, flight);
  void flight.done.finally(() => {
    if (flights.get(key) === flight) flights.delete(key);
  });
  return flight;
}

const lastErrors = new Map<string, string>();

/** Why the last send for `key` failed (read once). */
export function takeError(key: string): string {
  const e = lastErrors.get(key) ?? 'Could not send. Try again.';
  lastErrors.delete(key);
  return e;
}
