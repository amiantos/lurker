// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// `what` names the wait in the timeout error; `dump` adds context to it. A predicate
// that throws rejects with its error instead of throwing out of a timer tick; a dump
// that throws is reported inside the timeout error.
export function until(
  pred: () => boolean,
  ms = 5000,
  what = 'condition',
  dump?: () => string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + ms;
    const tick = () => {
      let holds: boolean;
      try {
        holds = pred();
      } catch (err) {
        return reject(err instanceof Error ? err : new Error(String(err)));
      }
      if (holds) return resolve();
      if (Date.now() > deadline) {
        let detail = '';
        if (dump) {
          try {
            detail = `; ${dump()}`;
          } catch (err) {
            detail = `; (dump threw: ${(err as Error)?.message ?? err})`;
          }
        }
        return reject(new Error(`timed out waiting for ${what}${detail}`));
      }
      setTimeout(tick, 10);
    };
    tick();
  });
}
