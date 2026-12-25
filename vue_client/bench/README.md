# Benchmarks

Standalone pages that mount a real component over seeded stores, with no
server and no socket, so the same page runs in Safari, Chrome and Firefox.

    npm run bench:build
    python3 tools/bench-serve.py vue_client/bench-dist 8899 /tmp/bench.jsonl

Then open `http://127.0.0.1:8899/sidebar.html?label=safari` (or
`messages.html`) in a browser, in a visible window (a background tab is
throttled). The page prints its numbers
and POSTs them to the collector, one line of JSON per run.

## sidebar.html

The buffer list (#1619). Query: `nets` (6), `rows` per network (60), `secs`
per scenario (4), `label`, `variant=nohas` (drops every `:has()` rule), and
`profile=unread|switch` (Chrome: self time by function, built unminified).

- Frame scenarios (`idle`, `scroll`, `traffic`, …): the time between frames.
  Read `missed`: the frames the run went without, from the time it took and
  the display's rate. `over25` counts late callbacks too, and a callback that
  runs late with the next on time is two frames shown (Safari under traffic:
  twenty-odd gaps over 25ms, and all 240 frames). `period` in the report is the
  display's, read from idle frames before the first scenario.
- `mountMs`: mounting the whole list, five times, layout included.
- `cost:*:render`: what one store change costs in script, to `nextTick`.
  This is the number that scales with the size of the list. Each sample is
  the mean of a batch of 20, so its p95 and max are of batches, not of single
  changes. `switch` moves the active key only.
- `cost:*:layout`: the style and layout after it.

## Checking a change draws the same list

`?static=1` seeds a fixed spread of row states (unread, highlighted, parted, a
disconnected network, a folded one) and runs nothing, for a screenshot.
`BENCH_LIST=<path to another BufferList.vue>` builds the page over that copy of
the list. Shoot both builds headless and compare the files:

```sh
git show <ref>:vue_client/src/components/buffers/BufferList.vue > vue_client/src/components/buffers/BufferListOld.vue
(cd vue_client && BENCH_LIST=src/components/buffers/BufferListOld.vue npx vite build -c vite.bench.config.ts)
```

The copy sits beside the list so its own imports resolve. A `<ref>` from before
the components were grouped (2.9.1 and earlier) cannot be built this way: its
imports point at the old layout. Build the bench page in a checkout of that
ref and compare the two outputs.

The copy sits beside the list so its imports resolve; git ignores it. Delete
it after, or lint and the type check read it.

## Finding the rule a cost comes from

`?probe=switch` makes a change of buffer by hand (the `active` class alone) and
through the store, to rows in view and to any row, and reports script and
layout for each; `&only=raw` stops after the by-hand ones. The scroll that
follows a change is not in these numbers. `?drop=a|b` deletes
every rule whose selector holds one of the strings, and `?inject=<css>` adds a
stylesheet after the app's. Dropping rules until a cost goes, then injecting
them back a declaration at a time, is how the kebab's fade was found.

## Walks over every buffer, outside the list

`?probe=scans` times the other code that reads every buffer: the two highlight
totals (the app badge and the Activity bell), `flattenBufferOrder` (keyboard
navigation and the quick switcher), a buffer looked up by id, and `findByTarget`
with the name as stored and in another case. Microseconds per call, called
bare: a caller inside a computed also pays Vue for tracking what it reads.
Keep the window in view: a browser slows a page it is not showing, and the
rest of the bench waits on frames and timers that a hidden page barely gets.

## messages.html

The message list (#1639): two full buffers of seeded lines (text, links,
joins, quits, actions), the same lines every run. Query: `rows` per buffer
(500, the most a buffer holds), `previews=1`, `secs`, `label`, `only=a|b` to
run some scenarios, and `profile=append|append-any|switch` (Chrome).

With `previews=1` inline media and link previews are on. The page answers the
preview resolver itself, with pictures it draws, so nothing leaves it and
each preview has a JPEG of its own to decode.

- `mountMs`: opening a full buffer from nothing, five times.
- `switch`: going from one full buffer to the other, as a click does
  (`buffers.activate`).
- `append`: one line of text into a full buffer with the reader at the bottom.
  `append-scrolled-up` is the same from the middle of the history.
- `hover-row`: the pointer going from one row to the next, which moves the
  hover bar.
- `burst-20`: twenty lines in one turn.
- `preview-lands`: a preview arriving for a line already drawn (`previews=1`
  only). One landing per sample, from the answer being let go to the row
  drawn, so it holds the turns of the event loop the answer takes to arrive,
  and Safari and Firefox give it in whole milliseconds.
- `prepend-50`: a page of fifty older lines above a full buffer.
- `idle`, `scroll`, `traffic`, `scroll-traffic`: the time between frames, with
  a line every 100ms as the traffic. Read `missed`, as on the sidebar page.

Each cost has three rows. `script` is the change to `nextTick`. The list
measures its time and nick columns after it draws, which makes the browser
lay the rows out inside that time, so `of-which-layout` is the part of
`script` spent in those reads (one mean for the run) and `layout` is only
what was still left to do after. The list looks at its columns once more a frame
later, off this clock; the frame scenarios hold that.

`layout=modern` and `avatars=1` pick the other layout, and
`set=key:value|key:value` any other setting. `drop` and `inject` work as on
the sidebar page. `?probe=layout` puts a copy of the last row in by hand and
lays the list out, with no Vue in it: what the browser alone charges for one
more row.

`?static=1` draws the buffer and runs nothing, for a screenshot (`top=<px>`
scrolls it there, `width=<px>` sizes the pane). To compare two builds of the
list, build the page over the other copy:

```sh
git show main:vue_client/src/components/messages/MessageList.vue > vue_client/src/components/messages/MessageListOld.vue
(cd vue_client && BENCH_MESSAGES=src/components/messages/MessageListOld.vue npx vite build -c vite.bench.config.ts)
```

`hidden: true` in a report means the window left view during the run. Throw
that run away.
