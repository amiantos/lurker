# Text Formatting

IRC messages can carry bold, italic, underline, strikethrough, monospace,
reversed colors and sixteen colors. Lurker gives you three ways to add them: a
picker, keyboard shortcuts, and formatting typed as text.

## The picker and shortcuts

**Colors and formatting** in the status bar opens a picker with the six styles
and the color grid. Select some text first and the style wraps it; with nothing
selected it starts at the cursor.

| Style         | Shortcut                                      |
| ------------- | --------------------------------------------- |
| Bold          | <kbd>Ctrl</kbd>+<kbd>B</kbd>                  |
| Italic        | <kbd>Ctrl</kbd>+<kbd>I</kbd>                  |
| Underline     | <kbd>Ctrl</kbd>+<kbd>U</kbd>                  |
| Monospace     | <kbd>Ctrl</kbd>+<kbd>E</kbd>                  |
| Strikethrough | <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd> |
| Reverse       | picker only                                   |

On a Mac the key is <kbd>⌘</kbd>, not <kbd>Ctrl</kbd>.

## Typed formatting

`/format <text>` (or `/f`) sends one message with its typed formatting turned
into real formatting:

```
/format this is **bold**, this is _italic_, and this is $c4red$c
```

To have every message read this way, set **Settings › Input bar › Format
typed markup**:

| Setting               | `/set input.auto_format` | Reads                 |
| --------------------- | ------------------------ | --------------------- |
| Off                   | `off`                    | nothing (the default) |
| Markdown              | `markdown`               | markdown              |
| Markdown and $ tokens | `all`                    | markdown and tokens   |

It is off to begin with because code and file paths are full of `_` and
backticks. While it is on, `/plain <text>` sends one message exactly as typed.

`/me`, `/msg`, `/notice` and `/say` follow the setting too.

### Markdown

| You type       | You get       |
| -------------- | ------------- |
| `*text*`       | italic        |
| `_text_`       | italic        |
| `**text**`     | bold          |
| `***text***`   | bold italic   |
| `__text__`     | underline     |
| `~~text~~`     | strikethrough |
| `` `text` ``   | monospace     |
| `\|\|text\|\|` | spoiler       |

Styles nest: `**bold and _italic_**`. Nothing inside backticks is read; use
double backticks for code with a backtick in it: ``` `` a`b `` ```.

`||spoiler||` hides text until it is clicked. It works in every message,
whatever the setting.

### Tokens

A token switches a style on, and the same token switches it off again.

| Token | Style         |
| ----- | ------------- |
| `$b`  | bold          |
| `$i`  | italic        |
| `$u`  | underline     |
| `$s`  | strikethrough |
| `$m`  | monospace     |
| `$c`  | color (below) |
| `$r`  | back to plain |

```
/format $bbold$b and $iitalic$i, or $b$iboth$r
```

### Colors

`$c` takes a text color, and optionally a background after a comma. A bare
`$c` ends the color.

```
/format $c4red text$c, $c0,2white on blue$c, $cred,lightgreenby name$c
```

| Number | Name      | Number | Name         |
| ------ | --------- | ------ | ------------ |
| 0      | `white`   | 8      | `yellow`     |
| 1      | `black`   | 9      | `lightgreen` |
| 2      | `blue`    | 10     | `cyan`       |
| 3      | `green`   | 11     | `lightcyan`  |
| 4      | `red`     | 12     | `lightblue`  |
| 5      | `brown`   | 13     | `pink`       |
| 6      | `magenta` | 14     | `grey`       |
| 7      | `orange`  | 15     | `lightgrey`  |

How each color looks depends on the reader's client and theme.

### Sending the characters themselves

Put `\` in front of a character to send it as itself, and `$$` for a plain `$`:

```
/format \*not italic\*, and it costs $$5
```

## What is left alone

Lurker is stricter than most markdown so that ordinary chat survives:

- **Inside a word.** `my_var`, `5*3 = 15`, `__init__.py` and `^_^` are sent as
  typed. A style has to start and end at the edge of a word.
- **Links**, and anything in angle brackets: `<some_nick>`.
- **Nicks.** The nicks of people in the channel, and a nick at the start of a
  line (`_bob_: hi`). So a leading `_word_:` is never italic; `*word*:` is.
- **Quotes.** A line starting with `> `.
- **Messages to services.** Anything sent to NickServ, ChanServ and the like,
  or to a bouncer's `*status`, goes exactly as typed, so a password is never
  rewritten.

Two limits: a color ends at the next spoiler, and a style on a message too long
for one IRC line covers its first line only.

## Other clients

The formatting is done by your Lurker server, so it works the same from the
web and from anything else that asks for it. An IRC client attached through the
bouncer sends its text untouched.
