// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Discord-style `||spoiler||` to IRC spoiler codes: a run with identical
// foreground and background colour. `\||` emits a literal `||`.

// Grey (14,14) is the only slot that reads as a box on both the dark and the
// light canvas. The bare \x03 close resets colour but keeps bold/italic.
const SPOILER_OPEN = '\x0314,14';
const SPOILER_CLOSE = '\x03';

// \x03 before a digit is a colour code that eats up to two digits, so the close
// there is the two-digit default colour 99,99. A bare \x0399 would keep the grey
// background; \x0F would drop bold/italic. splitTextByTokens must not read 99,99 as a spoiler.
// Not used for every close: 99 is less widely understood than a bare reset.
const SPOILER_CLOSE_BEFORE_DIGIT = '\x0399,99';

function spoilerClose(next: string | undefined): string {
  return next !== undefined && next >= '0' && next <= '9'
    ? SPOILER_CLOSE_BEFORE_DIGIT
    : SPOILER_CLOSE;
}

interface Token {
  delim: boolean;
  value: string;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let buf = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\' && text[i + 1] === '|' && text[i + 2] === '|') {
      buf += '||';
      i += 3;
      continue;
    }
    if (text[i] === '|' && text[i + 1] === '|') {
      if (buf) {
        tokens.push({ delim: false, value: buf });
        buf = '';
      }
      tokens.push({ delim: true, value: '||' });
      i += 2;
      continue;
    }
    buf += text[i++];
  }
  if (buf) tokens.push({ delim: false, value: buf });
  return tokens;
}

// Pairing is non-greedy and an empty pair (`||||`) stays literal, as in Discord.
export function applySpoilerMarkup(text: string): string {
  if (!text.includes('||')) return text;
  const tokens = tokenize(text);
  let out = '';
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (!tok.delim) {
      out += tok.value;
      i++;
      continue;
    }
    let content = '';
    let close = -1;
    for (let j = i + 1; j < tokens.length; j++) {
      if (tokens[j].delim) {
        close = j;
        break;
      }
      content += tokens[j].value;
    }
    if (close !== -1 && content.length > 0) {
      const following = tokens[close + 1];
      const next = following && !following.delim ? following.value[0] : undefined;
      out += SPOILER_OPEN + content + spoilerClose(next);
      i = close + 1;
    } else {
      out += '||';
      i++;
    }
  }
  return out;
}
