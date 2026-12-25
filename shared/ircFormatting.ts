// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A line's text as runs, each with the formatting in effect. Shared because
// the server's text log reads it too (logLine).

// A mIRC slot from \x03, or a '#rrggbb' from \x04 truecolour (#558).
export type IrcColor = number | string;

// Foreground equal to background is the IRC spoiler convention. Slots above 15
// paint nothing, so they hide nothing: 99,99 is mIRC's "default", and what
// applySpoilerMarkup emits to close a spoiler before a digit.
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
  monospace: boolean;
  // \x16 (#558). Not applied here: an unset side swaps with the theme's own
  // colour, which only the renderer knows.
  reverse: boolean;
  fg: IrcColor | null;
  bg: IrcColor | null;
}

// \x03[FG[,BG]] is mIRC colour, \x04[hex6[,hex6]] truecolour.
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
        // A foreground alone keeps the background in effect, per the modern
        // IRC formatting spec.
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
      } else {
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
