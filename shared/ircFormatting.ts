// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The IRC formatting state machine: a line's text as runs, each with the
// formatting in effect. Here, and not with the renderer, because the server
// reads it too: a text log writes a spoiler back as it was typed (logLine).

// A colour a formatting code named: a mIRC slot from \x03, or a '#rrggbb' from
// \x04 truecolour (#558). A truecolour value is literal, like every slot.
export type IrcColor = number | string;

// Whether a run's text is invisible: foreground and background the same
// colour, which is the IRC spoiler convention (and how ASCII art fills a
// block). The renderer draws it as a click-to-reveal box, and link previews
// skip its URLs, so both ask here.
// ⚠ The colour has to be one we can paint. The palette has sixteen slots, so
// anything above resolves to null (see mircColor) and paints no box —
// `\x0399,99text\x03` satisfied fg === bg while drawing nothing, so text
// rendered in the clear became a neutral grey spoiler nobody could usefully
// reveal. 99 is mIRC's "default", a common way to write a run, and it is also
// what applySpoilerMarkup emits to close a spoiler before a digit: without this
// check that close would turn the whole rest of the line into a spoiler box.
export function hidesText(fg: IrcColor | null, bg: IrcColor | null): boolean {
  if (fg == null || fg !== bg) return false;
  return typeof fg === 'string' || fg <= 15;
}

export interface IrcRun {
  text: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  // \x11: a run in a monospace font. It only shows where the UI font is not
  // one already (look.font.base).
  monospace: boolean;
  // \x16: the renderer swaps fg and bg (#558). Kept as a flag rather than
  // applied here, because an unset side swaps with the theme's own colour,
  // which only the renderer knows.
  reverse: boolean;
  fg: IrcColor | null;
  bg: IrcColor | null;
}

// Walk the IRC formatting state machine and emit runs of text, each tagged
// with the formatting attrs in effect when that text was emitted. Codes:
//   \x02 bold, \x1D italic, \x1F underline, \x1E strike  — toggles
//   \x11 monospace, \x16 reverse                         — toggles
//   \x0F                                                 — reset all
//   \x03[FG[,BG]] mIRC colour                            — FG and BG kept
//   \x04[hex6[,hex6]] truecolour                         — FG and BG kept
export function parseIrcFormatting(text: string): IrcRun[] {
  const runs: IrcRun[] = [];
  let bold = false,
    italic = false,
    underline = false,
    strike = false,
    monospace = false,
    reverse = false;
  let fg: IrcColor | null = null;
  let bg: IrcColor | null = null;
  let buf = '';
  const flush = (): void => {
    if (!buf) return;
    runs.push({ text: buf, bold, italic, underline, strike, monospace, reverse, fg, bg });
    buf = '';
  };
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x02) {
      flush();
      bold = !bold;
      i++;
      continue;
    }
    if (code === 0x1d) {
      flush();
      italic = !italic;
      i++;
      continue;
    }
    if (code === 0x1f) {
      flush();
      underline = !underline;
      i++;
      continue;
    }
    if (code === 0x1e) {
      flush();
      strike = !strike;
      i++;
      continue;
    }
    if (code === 0x16) {
      flush();
      reverse = !reverse;
      i++;
      continue;
    }
    if (code === 0x11) {
      flush();
      monospace = !monospace;
      i++;
      continue;
    }
    if (code === 0x0f) {
      flush();
      bold = italic = underline = strike = monospace = reverse = false;
      fg = null;
      bg = null;
      i++;
      continue;
    }
    if (code === 0x03) {
      flush();
      i++;
      let digits = '';
      while (digits.length < 2 && i < text.length && text[i] >= '0' && text[i] <= '9') {
        digits += text[i++];
      }
      if (digits === '') {
        // A bare \x03 closes the colour run — resets both fg and bg.
        fg = null;
        bg = null;
      } else {
        fg = parseInt(digits, 10);
        if (text[i] === ',' && text[i + 1] >= '0' && text[i + 1] <= '9') {
          i++;
          let bgDigits = '';
          while (bgDigits.length < 2 && i < text.length && text[i] >= '0' && text[i] <= '9') {
            bgDigits += text[i++];
          }
          bg = parseInt(bgDigits, 10);
        }
        // A foreground with no trailing background leaves bg as-is, per the
        // modern IRC formatting spec — \x0304 recolours text but keeps
        // whatever background was already in effect.
      }
      continue;
    }
    if (code === 0x04) {
      flush();
      i++;
      const hex = /^[0-9A-Fa-f]{6}/.exec(text.slice(i));
      if (hex) {
        fg = `#${hex[0].toLowerCase()}`;
        i += 6;
        const bgHex = text[i] === ',' ? /^[0-9A-Fa-f]{6}/.exec(text.slice(i + 1)) : null;
        if (bgHex) {
          bg = `#${bgHex[0].toLowerCase()}`;
          i += 7;
        }
        // As with \x03, a foreground alone keeps the background in effect.
      } else {
        // A bare \x04 closes the colour run, like a bare \x03.
        fg = null;
        bg = null;
      }
      continue;
    }
    buf += text[i++];
  }
  flush();
  return runs;
}
