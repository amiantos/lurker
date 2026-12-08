# Benchmarks

Standalone pages that mount a real component over seeded stores, with no
server and no socket, so the same page runs in Safari, Chrome and Firefox.

    npm run bench:build
    python3 tools/bench-serve.py vue_client/bench-dist 8899 /tmp/bench.jsonl

Then open `http://127.0.0.1:8899/sidebar.html?label=safari` in a browser, in
a visible window (a background tab is throttled). The page prints its numbers
and POSTs them to the collector, one line of JSON per run.

## sidebar.html

The buffer list (#1619). Query: `nets` (6), `rows` per network (60), `secs`
per scenario (4), `label`, `variant=nohas` (drops every `:has()` rule), and
`profile=unread|switch` (Chrome: self time by function, built unminified).

- Frame scenarios (`idle`, `scroll`, `traffic`, …): the time between frames.
  A browser that keeps up shows 16.7 throughout, so read `>25ms`.
- `cost:*:render`: what one store change costs in script, to `nextTick`.
  This is the number that scales with the size of the list. Each sample is
  the mean of a batch of 20, so its p95 and max are of batches, not of single
  changes. `switch` moves the active key only.
- `cost:*:layout`: the style and layout after it.
