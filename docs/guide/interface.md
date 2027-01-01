# The Interface

::: info This chapter is in progress
An outline is below. Help finish it via **Edit this page on GitHub**.
:::

A tour of the Lurker window and how messages are organized.

## Buffers

- What a buffer is: channels, direct messages, and the system buffer.
- The buffer list: pinning, rearranging, and unread indicators.
- Reordering networks: drag a network's name up or down the list.
  `/network move` does the same.
- Folding a network: the chevron on a network's row folds it down to its
  name, until you unfold it the same way. A folded network still lists any
  channel or DM with unread lines or a highlight, and the one you are in.
  Alt+Up and Alt+Down step over the rows it is not listing.
- Categories: groups of your own, for channels and DMs from any network.
  **New Category…** in a buffer's menu makes one and moves that buffer into
  it; the same menu moves a buffer between categories or takes it out. A
  buffer in a category is listed there and not under its network. Categories
  sit below Favorites, fold like a network (Friends and Favorites fold
  too), and reorder by dragging their
  names; the rows inside one drag too. A category's own menu renames or
  deletes it, and deleting one sends its buffers back to their networks.
  `/category` does all of this from the input.
- On a touch screen: nothing in the list drags until you turn on **Edit
  list**, in the ⋮ menu above the list on a phone, or the pencil on the
  LURKER row on a tablet. Then each network, category and pinned or favorite
  row shows a grip to drag it by, a category shows its menu, and **Done**
  ends it. A mouse drags without it.
- **Hide Muted Channels**, in a network's menu, leaves that network's muted
  channels and DMs out of the list until they have a highlight. Pinned and
  favorited ones stay, and the quick switcher still finds them.
- The quick switcher (Ctrl/Cmd + K) lists buffers with a highlight first, so
  Enter takes you to the next one waiting.
- **Numbered buffers.** `/number 3` gives the buffer you are in a number.
  `/go 3` jumps to it from anywhere, and so does typing `3` in the quick
  switcher. `/number` alone takes the number away, and `/number list` shows
  them all. Numbers follow you to every device.

## Reading and writing

- Message composition, drafts, and tab completion.
- **Reply** and **Quote** on a message (the hover bar, or tap the message). Reply
  starts your line with their nick and, on a network that carries IRCv3 reply tags,
  shows a faded quote of the original above your message. Quote puts
  `> <alice> what she said` above your draft as plain text and your answer under
  it, for the people whose clients never see a reply tag. The two lines go out as
  two messages without the split confirmation. Any line that starts with `> `,
  yours or anyone's, is drawn as a block quote: faded, with a bar where the `> `
  was.
- **Delete message** on one of your own lines (and on others' where you're an op),
  on a network that supports message deletion. The line stays in place and reads
  _message deleted_ — for you, for everyone else on a client that understands, and
  in search, bookmarks and replies that quoted it. It asks once before deleting,
  and you can give a reason there. `/delete [reason]` does the same for the last
  thing you said. People on a client that doesn't understand deletion still see
  the line, so the arrow after _message deleted_ shows you what it said too.
- Hover a message's time to see its date, in your date format, and the author's
  own time where their time zone is known.
- **Emoji.** Type `:` and two letters of a name (`:sm`) to complete an emoji.
  `/emoji` opens a picker with the ones you use most and a search that knows
  what an emoji is called and what it means (`/emoji laugh`); each pick goes in
  where your cursor is, and Escape closes it. **Show emoji button**, in the
  input settings, puts a button for the picker in the status bar.
- Saved messages and user notes.
- **Dimmed messages** at the foot of a buffer: yours, still to send. A message
  shows dimmed from the moment you send it, and one typed while your browser
  has lost its connection to Lurker goes when the connection is back. One
  Lurker would not take stays, marked **Not sent**, with **Retry** and
  **Discard**; right-click or tap a waiting one to discard it. Lurker also
  spaces out a long paste or a burst so the server doesn't drop the connection
  for flooding; each message turns solid as it goes, and one that never made
  it (the connection dropped first) is marked in its buffer. What
  you type goes ahead of Lurker's own housekeeping (refreshing names and modes
  after a join or a reconnect), and behind the join itself. If a server exempts
  you from its flood limits (you're an oper there, or you connect through a
  bouncer that paces on its own), turn **Flood protection** off in that
  network's advanced options, or `/network modify <name> -noflood`; lines then
  go out at once. On a server that says it never disconnects for flooding (it
  advertises `SAFERATE`, as Ergo and soju do), what you send is not paced at
  all, whatever the switch says; only Lurker's own housekeeping still is.

## Direct messages & presence

- Starting a DM and reading peer presence (online / away / offline).

## Links

An address is a link with or without `https://` in front: `example.com`,
`docs.rs/tokio`, `www.example.com`. A bare address links on a common ending
(`.com`, `.org`, `.net`, `.io`, most country codes), and on a few more, such as
`.rs` and `.be`, when a path follows it. So `docs.rs/tokio` links, and `main.rs`
and `ok.so` stay text.

## Link previews & inline media

Links in chat can do more than sit there as text. Two toggles in
**Settings → Chat** control it, and both start **off** — turn on what you want:

- **Link previews** — a link to an article or video unfurls into a card below
  the message: title, description, and a picture when the page offers one.
  If the cards take up too much room, turn on **Text-only link previews**: each
  card becomes its title and one line of description, with no picture or video
  player.
- **Inline media** — a link that points straight at an image renders the picture
  itself below the message instead of just the URL. A link to a video or audio
  file gets a card naming it; opening one goes to the site hosting it.

They're independent: preview cards without inline images is a perfectly good
combination, and so is the reverse. Turning both off returns every link to
plain text.

::: info Don't see these settings?
The toggles only appear when your instance has link previews enabled. If they're
missing from Settings → Chat, ask your operator — it's one environment variable
on the server ([self-hosting docs](/SELF_HOSTING#link-previews-inline-media)).
:::

## Customizing the look

- The 90+ settings and the retro terminal theme.
- **Message layout.** Traditional is the three-column grid: time, nick, text.
  Modern puts the nick and time on a line of their own, with or without avatars.
  Pick one under Settings › Appearance. A phone always uses Modern.
- **Avatars.** In the Modern layout with avatars, every
  author gets one: the picture they set on networks that keep profile data, or a
  square in their nick colour with a tile from the active avatar set. Upload your
  own set as a zip of square images under Settings › Appearance › Avatars.
  Pictures need the server to run
  [`lurker-previews`](/SELF_HOSTING#link-previews-inline-media); without it
  everyone gets the generated square.
- **Nick colors.** Coming from The Lounge? You can
  [keep the colors you had there](/guide/from-thelounge).

## See also

- [Slash Commands](/guide/slash-commands)
