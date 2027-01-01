// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Settings registry shared by the server (validation, defaults) and the client
// (Settings UI, first-paint defaults). Data only; each side wraps it with helpers.

/** Upload ceiling every install starts with, in MiB (#1131). Defined here,
 *  import-free, because the db layer and the hosted env reader both need it. */
export const DEFAULT_UPLOAD_CEILING_MB = 200;

export type SettingType = 'string' | 'color' | 'secret' | 'int' | 'bool' | 'enum' | 'string-list';

/** Decoded form of a stored value. */
export type SettingValue = string | number | boolean | string[];

/** How narrowly a setting can be set: see BaseOption.scope. */
export type SettingScopeLevel = 'network' | 'buffer';

/** The clause holds when the effective value of `key` is one of `in`. */
export interface SettingDependency {
  key: string;
  in: readonly SettingValue[];
}

interface BaseOption {
  key: string;
  label: string;
  category: string;
  group: string;
  description: string;
  // Hidden from the Settings UI in the hosted (node) edition. Client-side only:
  // PUT /api/settings still accepts the key, so a cost, abuse or security lever
  // also needs server-side enforcement there (as uploads.image.* has).
  selfHostedOnly?: boolean;

  // Hidden when the instance feature is off: its routes are not mounted, so the
  // switch would do nothing.
  requiresFeature?: FeatureFlag;

  // Clauses are ORed and resolve transitively: an option whose dependency is
  // inactive is inactive. Presentation only: an inactive setting keeps its
  // stored value, so it returns when the condition flips back.
  dependsOn?: readonly SettingDependency[];

  // Part of a theme snapshot. settingsService keeps a themed row that equals the
  // registry default, since it still overrides the active theme's value. The
  // look.theme.* pointer keys must never be themed: the resolver would recurse.
  themed?: boolean;

  // The narrowest place the value can be set apart from the user's own (#1768):
  // one network, or one buffer (which allows a network too). Absent, the
  // setting has one value everywhere. Never on a themed key: its fallback is
  // the active theme, and a scoped value over that has no rule yet.
  scope?: SettingScopeLevel;
}

export interface StringOption extends BaseOption {
  type: 'string' | 'color' | 'secret';
  default: string;
}

/** No `max` means the server sets the ceiling at runtime (the upload cap) and
 *  clamps a stored value above it at resolve time. */
export interface IntOption extends BaseOption {
  type: 'int';
  min: number;
  max?: number;
  // Floor for nonzero values where 0 means off/unlimited: valid values are 0 or
  // >= minNonzero.
  minNonzero?: number;
  default: number;
}

export interface BoolOption extends BaseOption {
  type: 'bool';
  default: boolean;
}

export interface EnumOption extends BaseOption {
  type: 'enum';
  choices: readonly string[];
  default: string;
  // Display text per choice; a choice with no entry renders its raw value.
  // Stored values stay ids: renaming one needs a migration.
  choiceLabels?: Readonly<Record<string, string>>;
}

export interface StringListOption extends BaseOption {
  type: 'string-list';
  default: string[];
}

export type SettingOption = StringOption | IntOption | BoolOption | EnumOption | StringListOption;

/** Instance features advertised by /api/config. */
export type FeatureFlag = 'linkPreviews' | 'bouncer' | 'dcc';

/** `registry` categories render from REGISTRY entries; `bespoke` ones have a
 *  hand-written pane component. */
export interface SettingCategory {
  id: string;
  label: string;
  kind: 'registry' | 'bespoke';
  selfHostedOnly?: boolean;
  requiresFeature?: FeatureFlag;
}

// A setting is live if either device class (desktop, mobile) can still see what
// it modifies.
const EVENTS_VISIBLE: readonly SettingDependency[] = Object.freeze([
  { key: 'chat.events', in: ['all', 'smart'] },
  { key: 'chat.events.mobile', in: ['all', 'smart'] },
]);

const EVENTS_SMART: readonly SettingDependency[] = Object.freeze([
  { key: 'chat.events', in: ['smart'] },
  { key: 'chat.events.mobile', in: ['smart'] },
]);

export const REGISTRY: readonly SettingOption[] = Object.freeze([
  // The font is themed. Its size, weight and smoothing belong to the reader, so they are not.
  {
    key: 'look.font.base',
    label: 'Base font style',
    category: 'appearance',
    group: 'fonts',
    themed: true,
    type: 'enum',
    choices: ['monospace', 'sans-serif', 'serif'],
    choiceLabels: { monospace: 'Monospace', 'sans-serif': 'Sans-serif', serif: 'Serif' },
    default: 'monospace',
    description: 'The kind of font the whole UI uses. A font named in Font family is tried first.',
  },
  {
    key: 'look.font.family',
    label: 'Font family',
    category: 'appearance',
    group: 'fonts',
    themed: true,
    type: 'string',
    // Empty means no custom font; the stacks are in shared/fontStack.ts.
    default: '',
    description:
      'Optional. A font installed on this device, used in place of the base style. ' +
      'Safari cannot use fonts you installed yourself.',
  },
  {
    key: 'look.font.size',
    label: 'Font size',
    category: 'appearance',
    group: 'fonts',
    type: 'int',
    min: 9,
    max: 32,
    default: 14,
    description: 'Font size in pixels. Phone-width screens use the mobile size instead.',
  },
  {
    key: 'look.font.size.mobile',
    label: 'Font size (mobile)',
    category: 'appearance',
    group: 'fonts',
    type: 'int',
    min: 9,
    max: 32,
    default: 14,
    description: 'Font size in pixels on phone-width screens (768px and under).',
  },
  {
    key: 'look.font.weight',
    label: 'Font weight',
    category: 'appearance',
    group: 'fonts',
    type: 'int',
    min: 100,
    max: 900,
    default: 400,
    description:
      'Font weight, 100–900 in steps of 100. Try 500 on macOS for a terminal-like ' + 'density.',
  },
  {
    key: 'look.font.smoothing_macos',
    label: 'Terminal-style font smoothing (macOS)',
    category: 'appearance',
    group: 'fonts',
    type: 'bool',
    default: false,
    description: 'Subpixel antialiasing on macOS, for denser Terminal.app-style text.',
  },

  {
    key: 'look.color.bg',
    label: 'Background',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: '#212022',
    description: 'Window background.',
  },
  {
    key: 'look.color.bg_soft',
    label: 'Soft background (hover / active)',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: '#2c2a2e',
    description: 'Background for hover and the active buffer.',
  },
  {
    key: 'look.color.fg',
    label: 'Foreground (text)',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: '#fcfcfa',
    description: 'Default text color.',
  },
  {
    key: 'look.color.fg_muted',
    label: 'Muted text',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: '#939293',
    description: 'Timestamps, events and secondary labels.',
  },
  {
    key: 'look.color.accent',
    label: 'Accent',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: '#a99dec',
    description: 'Logo, active-buffer indicator and focused borders.',
  },
  {
    key: 'look.color.link',
    label: 'Link color',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: 'var(--fg)',
    description: 'Links in chat messages.',
  },
  {
    key: 'look.color.good',
    label: 'Good / connected',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: '#b3db82',
    description: 'Connected and positive states.',
  },
  {
    key: 'look.color.warn',
    label: 'Warning',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: '#f9d978',
    description: 'In-progress states, and the marker on a modified setting.',
  },
  {
    key: 'look.color.bad',
    label: 'Error / disconnected',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: '#ed6c89',
    description: 'Errors, disconnected states and destructive actions.',
  },
  {
    key: 'look.color.border',
    label: 'Borders',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: '#38353b',
    description: 'Separators between regions.',
  },
  {
    key: 'look.color.header.bg',
    label: 'Top bar background',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: 'var(--bg)',
    description:
      'Background of the bar above the messages: the buffer name, topic and its buttons.',
  },
  {
    key: 'look.color.header.fg',
    label: 'Top bar text',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: 'var(--fg-muted)',
    description: 'The topic and member count in the bar above the messages.',
  },
  {
    key: 'look.color.composer.bg',
    label: 'Input area background',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: 'var(--bg)',
    description: 'Background of the status line and the message input under the messages.',
  },
  {
    key: 'look.color.composer.fg',
    label: 'Input area text',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: 'var(--fg)',
    description: 'What you type in the message input.',
  },
  {
    key: 'look.color.scrollbar',
    label: 'Scrollbar',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: 'var(--bg-soft)',
    description: 'Color of the scrollbar thumb.',
  },
  // The default matches --embed-bg in main.css.
  {
    key: 'look.color.embed_bg',
    label: 'Link preview background',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: 'color-mix(in srgb, var(--fg) 3%, var(--bg-soft))',
    description: 'Background of link preview cards and attachments under a message.',
  },
  {
    key: 'look.color.popup_bg',
    label: 'Menu and dialog background',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: 'var(--bg)',
    description: 'Background of menus, dialogs, pickers and notifications.',
  },
  // Empty means the browser's own selection colours. Setting either applies both;
  // the other falls back to the system's.
  {
    key: 'look.color.selection_bg',
    label: 'Selected text background',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: '',
    description: "Background of text you select. Empty uses the browser's own.",
  },
  {
    key: 'look.color.selection_fg',
    label: 'Selected text',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'color',
    default: '',
    description: "Color of text you select. Empty uses the browser's own.",
  },
  {
    key: 'look.color.mirc_colors',
    label: 'mIRC color palette',
    category: 'appearance',
    group: 'palette',
    themed: true,
    type: 'string-list',
    // One entry per mIRC colour code 0..15. Every slot must be a literal colour: a
    // run carries its own background, so a theme reference can be unreadable on it.
    // Keep in sync with MIRC_PALETTE_FALLBACK in vue_client/src/utils/nickColor.ts.
    default: [
      '#ffffff', // 0  white
      '#000000', // 1  black
      '#6799f3', // 2  navy
      '#a9dc76', // 3  green
      '#ff6188', // 4  red
      '#ed6c89', // 5  maroon
      '#ab9df2', // 6  purple
      '#fc9867', // 7  orange
      '#ffd866', // 8  yellow
      '#b3db82', // 9  lime
      '#78dce8', // 10 teal
      '#a0f1ff', // 11 cyan
      '#7ba4ff', // 12 blue
      '#ff7494', // 13 magenta
      '#7f7f7f', // 14 gray       — mIRC's own grey
      '#d2d2d2', // 15 light gray — mIRC's own light grey
    ],
    description:
      'How mIRC color codes 0–15 render, one CSS color per line: white, black, ' +
      'navy, green, red, maroon, purple, orange, yellow, lime, teal, cyan, blue, ' +
      'magenta, gray, light gray. Use literal colors, not theme variables: text set ' +
      'to var(--bg) is invisible.',
  },

  {
    key: 'look.color.favorites',
    label: 'Favorite colors',
    category: 'appearance',
    group: 'palette',
    // Not themed: favourites are the user's bookmarks and survive a theme switch.
    type: 'string-list',
    default: [],
    description:
      'Colors starred in the color picker, one per line. Shown as swatches in every ' + 'picker.',
  },
  {
    key: 'look.color.message.alt_bg',
    label: 'Alternating row background',
    category: 'appearance',
    group: 'messages',
    themed: true,
    type: 'color',
    default: 'var(--bg)',
    description:
      'Background of every other message line. Set it to the window background for ' +
      'no striping.',
  },
  {
    key: 'look.color.message.alt_fg',
    label: 'Alternating row text',
    category: 'appearance',
    group: 'messages',
    themed: true,
    type: 'color',
    default: '#c4c4c4',
    description:
      'Text color of every other message line. Nick colors and highlights still ' + 'override it.',
  },
  // Empty, not var(--fg): unset leaves the lines in the row's own foreground,
  // which on an alternating row is alt_fg (#1268).
  {
    key: 'look.color.message.self_fg',
    label: 'Your own message text',
    category: 'appearance',
    group: 'messages',
    themed: true,
    type: 'color',
    default: '',
    description: 'Text color of your own messages. Empty matches everyone else.',
  },
  // Empty: the built-in tint is two strengths of Warning (stronger on an
  // alternating row), which one colour cannot express.
  {
    key: 'look.color.message.highlight_bg',
    label: 'Highlighted row background',
    category: 'appearance',
    group: 'messages',
    themed: true,
    type: 'color',
    default: '',
    description:
      'Background of a message that mentions you. Empty uses a tint of the Warning color.',
  },
  {
    key: 'look.color.message.time',
    label: 'Timestamp color',
    category: 'appearance',
    group: 'messages',
    themed: true,
    type: 'color',
    default: 'var(--fg-muted)',
    description: 'Color of message times.',
  },
  // Empty: ordinary text is not one colour (an alternating row has its own).
  {
    key: 'look.color.message.highlight_fg',
    label: 'Highlighted row text',
    category: 'appearance',
    group: 'messages',
    themed: true,
    type: 'color',
    default: '',
    description:
      'Text color of a message that mentions you. Empty is the color of ordinary message text.',
  },
  {
    key: 'look.color.message.unread_marker',
    label: 'Unread marker',
    category: 'appearance',
    group: 'messages',
    themed: true,
    type: 'color',
    default: 'var(--warn)',
    description: 'The line and label above the first message you have not read.',
  },
  {
    key: 'look.color.message.date_marker',
    label: 'Date and other dividers',
    category: 'appearance',
    group: 'messages',
    themed: true,
    type: 'color',
    default: 'var(--fg-muted)',
    description:
      'The line and label where the date changes, and the other dividers drawn the same way.',
  },

  {
    key: 'look.message.layout',
    scope: 'buffer',
    label: 'Message layout',
    // `layout` is absent from CATEGORIES, as `avatars` is: the Appearance pane
    // draws this key and look.message.avatars as one picker. /set still reaches
    // both (COMMAND_CATEGORY_HOME).
    category: 'layout',
    group: 'message-layout',
    type: 'enum',
    choices: ['traditional', 'modern'],
    choiceLabels: {
      traditional: 'Traditional',
      modern: 'Modern',
    } as Readonly<Record<string, string>>,
    default: 'traditional',
    description:
      'Traditional is the three-column grid: time, nick, text. Modern puts nick and ' +
      'time on one line and the text below, with avatars if they are on. Modern ' +
      'always groups repeated authors and shows one time per group. Phone-width ' +
      'screens always use modern.',
  },
  {
    key: 'look.message.collapse_authors',
    label: 'Collapse repeated authors',
    category: 'appearance',
    group: 'messages',
    type: 'bool',
    default: false,
    description:
      'Hide the nick on consecutive messages from the same author. Traditional ' +
      'layout only, and only for plain messages; the modern layout always groups. A ' +
      'divider, or a gap longer than the collapse window, starts a new group.',
  },
  {
    key: 'look.message.collapse_authors_window',
    label: 'Author collapse window (minutes)',
    category: 'appearance',
    group: 'messages',
    type: 'int',
    min: 0,
    max: 1440,
    default: 5,
    description:
      'Longest gap, in minutes, between two messages that still group. 0 groups ' +
      'only messages with the same timestamp.',
  },
  {
    key: 'look.action.italic',
    label: 'Italicize /me actions',
    category: 'appearance',
    group: 'messages',
    type: 'bool',
    default: true,
    description: 'Show /me actions in italics.',
  },
  {
    key: 'look.message.hover_actions',
    label: 'Show hover action bar on messages',
    category: 'appearance',
    group: 'messages',
    type: 'bool',
    default: true,
    description:
      'Show the action bar (reply, quote, copy, bookmark, ignore) when hovering a ' +
      'message. Right-click a message for the same actions as a menu. Touch devices ' +
      'always use the menu, on a tap.',
  },

  // WeeChat's prefix_align_min / prefix_align_max (#1405).
  {
    key: 'look.message.traditional.nick_column_min',
    label: 'Nick column minimum (chars)',
    category: 'appearance',
    group: 'traditional-layout',
    type: 'int',
    min: 0,
    max: 64,
    default: 0,
    description:
      'Narrowest the nick column gets in the traditional layout, in characters. ' +
      '0 fits it to the widest nick shown.',
  },
  {
    key: 'look.message.traditional.nick_column_max',
    label: 'Nick column maximum (chars)',
    category: 'appearance',
    group: 'traditional-layout',
    type: 'int',
    min: 0,
    max: 64,
    default: 0,
    description:
      'Widest the nick column gets in the traditional layout, in characters. A ' +
      'longer nick is cut short and ends in a +. 0 is no limit. Set both to ' +
      'the same number for a fixed column.',
  },

  // The phone apps read the same three values, so the units are ones a native
  // renderer applies without CSS: px, %, chars (#1186).
  {
    key: 'look.message.modern.group_gap',
    label: 'Modern group gap (px)',
    category: 'appearance',
    group: 'modern-layout',
    themed: true,
    type: 'int',
    min: 0,
    max: 48,
    default: 10,
    description:
      'Space in pixels between message groups in the modern layout. 0 packs the ' +
      'buffer like a terminal.',
  },
  {
    key: 'look.message.modern.line_height',
    label: 'Modern line height (%)',
    category: 'appearance',
    group: 'modern-layout',
    themed: true,
    type: 'int',
    min: 100,
    max: 250,
    default: 155,
    description:
      'Line height of message text in the modern layout, as a percentage of the ' + 'font size.',
  },
  {
    key: 'look.message.modern.indent',
    label: 'Modern body indent (chars)',
    category: 'appearance',
    group: 'modern-layout',
    themed: true,
    type: 'int',
    min: 0,
    max: 8,
    default: 1,
    // Greyed out while avatars are on: the gutter is the indent then.
    dependsOn: [{ key: 'look.message.avatars', in: [false] }],
    description:
      'How far, in characters, message text sits in from the nick above it in the ' +
      'modern layout. Ignored while avatars are on.',
  },

  {
    key: 'look.buffer.time_format',
    label: 'Message timestamp format',
    category: 'appearance',
    group: 'timestamps',
    type: 'string',
    default: 'HH:mm:ss',
    description:
      'Format of the time column in chat buffers. Tokens: YYYY MM DD HH H hh h mm ' +
      'ss a A (hh and h are 12-hour, a and A are am/pm). Empty hides the column.',
  },
  {
    key: 'look.buffer.date_format',
    label: 'Date format',
    category: 'appearance',
    group: 'timestamps',
    type: 'string',
    default: 'YYYY-MM-DD',
    description:
      'Format of dates outside the message list: topics, ban lists, notes, search ' +
      "results. Tokens: YYYY MM DD. Empty uses your browser's date format.",
  },
  {
    key: 'look.buffer.time_format_modern',
    label: 'Modern-layout timestamp format',
    category: 'appearance',
    group: 'timestamps',
    type: 'string',
    default: 'HH:mm',
    description:
      'Time format in the modern layout, which phones always use. Tokens: YYYY MM ' +
      'DD HH H hh h mm ss a A (hh and h are 12-hour, a and A are am/pm). Empty ' +
      'hides the time.',
  },
  {
    key: 'look.buffer.date_format_modern',
    label: 'Modern-layout date format',
    category: 'appearance',
    group: 'timestamps',
    type: 'string',
    default: 'YYYY-MM-DD',
    description:
      'In the modern layout, the date shown before the time on lines from another ' +
      'day. Same tokens as the time formats. Empty never shows a date.',
  },
  {
    key: 'look.message.collapse_timestamps',
    label: 'Collapse repeated timestamps',
    category: 'appearance',
    group: 'timestamps',
    type: 'bool',
    default: true,
    description:
      'Hide a timestamp that repeats the one on the row above. Traditional layout ' + 'only.',
  },

  // Empty by default: the built-in look gives an event's marker one colour and
  // its text another. A colour set here paints both.
  {
    key: 'look.color.event.join',
    label: 'Join',
    category: 'appearance',
    group: 'events',
    themed: true,
    type: 'color',
    default: '',
    description: 'Lines for someone joining. Empty keeps the built-in colors.',
  },
  {
    key: 'look.color.event.part',
    label: 'Part and quit',
    category: 'appearance',
    group: 'events',
    themed: true,
    type: 'color',
    default: '',
    description:
      'Lines for someone leaving a channel or quitting. Empty keeps the built-in colors.',
  },
  {
    key: 'look.color.event.kick',
    label: 'Kick',
    category: 'appearance',
    group: 'events',
    themed: true,
    type: 'color',
    default: '',
    description: 'Lines for someone being kicked. Empty keeps the built-in colors.',
  },
  {
    key: 'look.color.event.nick',
    label: 'Nick change',
    category: 'appearance',
    group: 'events',
    themed: true,
    type: 'color',
    default: '',
    description: 'Lines for someone changing nick. Empty keeps the built-in colors.',
  },
  {
    key: 'look.color.event.mode',
    label: 'Mode change',
    category: 'appearance',
    group: 'events',
    themed: true,
    type: 'color',
    default: '',
    description: 'Lines for channel and user mode changes. Empty keeps the built-in colors.',
  },
  {
    key: 'look.color.event.topic',
    label: 'Topic change',
    category: 'appearance',
    group: 'events',
    themed: true,
    type: 'color',
    default: '',
    description: 'Lines for a topic being set or shown. Empty keeps the built-in colors.',
  },
  {
    key: 'look.color.event.other',
    label: 'Other events',
    category: 'appearance',
    group: 'events',
    themed: true,
    type: 'color',
    default: '',
    description:
      'Away and back, CTCP, the message of the day and summaries of several events. ' +
      'Empty keeps the built-in colors.',
  },
  {
    key: 'look.color.event.action',
    label: 'Action (/me)',
    category: 'appearance',
    group: 'events',
    themed: true,
    type: 'color',
    default: '',
    description: 'Text of a /me line. Empty is the color of ordinary message text.',
  },
  {
    key: 'look.color.event.notice',
    label: 'Notice',
    category: 'appearance',
    group: 'events',
    themed: true,
    type: 'color',
    default: '',
    description: 'Text of a notice. Empty is the color of ordinary message text.',
  },
  {
    key: 'look.color.event.error',
    label: 'Error',
    category: 'appearance',
    group: 'events',
    themed: true,
    type: 'color',
    default: '',
    description: 'Lines for an error from the server. Empty keeps the built-in colors.',
  },
  {
    key: 'look.color.event.system',
    label: 'System message',
    category: 'appearance',
    group: 'events',
    themed: true,
    type: 'color',
    default: '',
    description:
      'Lines Lurker writes itself, such as command output. Empty keeps the built-in colors.',
  },

  {
    key: 'look.color.member.owner',
    label: 'Owner prefix (~)',
    category: 'appearance',
    group: 'members',
    themed: true,
    type: 'color',
    default: '#ed6c89',
    description: 'Mode +q, usually ~. Ranks a network adds above the usual five use it too.',
  },
  {
    key: 'look.color.member.admin',
    label: 'Admin prefix (&)',
    category: 'appearance',
    group: 'members',
    themed: true,
    type: 'color',
    default: '#fc9867',
    description: 'Mode +a, usually &.',
  },
  {
    key: 'look.color.member.op',
    label: 'Op prefix (@)',
    category: 'appearance',
    group: 'members',
    themed: true,
    type: 'color',
    default: '#a99dec',
    description: 'Mode +o, usually @.',
  },
  {
    key: 'look.color.member.halfop',
    label: 'Half-op prefix (%)',
    category: 'appearance',
    group: 'members',
    themed: true,
    type: 'color',
    default: '#78dce8',
    description: 'Mode +h, usually %.',
  },
  {
    key: 'look.color.member.voice',
    label: 'Voiced prefix (+)',
    category: 'appearance',
    group: 'members',
    themed: true,
    type: 'color',
    default: '#b3db82',
    description: 'Mode +v, usually +.',
  },
  {
    key: 'look.color.member.bg',
    label: 'Member list background',
    category: 'appearance',
    group: 'members',
    themed: true,
    type: 'color',
    default: 'var(--bg)',
    description: 'Background of the member list beside a channel.',
  },
  {
    key: 'look.color.member.away',
    label: 'Away member',
    category: 'appearance',
    group: 'members',
    themed: true,
    type: 'color',
    default: 'var(--fg-muted)',
    description: 'Someone in the member list who is marked away.',
  },

  {
    key: 'look.color.buffer.unread',
    label: 'Unread row color',
    category: 'appearance',
    group: 'buffer-list',
    themed: true,
    type: 'color',
    default: 'var(--accent)',
    description: 'Rows with unread messages but no highlights.',
  },
  {
    key: 'look.color.buffer.highlight',
    label: 'Highlighted row color',
    category: 'appearance',
    group: 'buffer-list',
    themed: true,
    type: 'color',
    default: 'var(--warn)',
    description: 'Rows with highlights.',
  },
  // Resting colours (#1433): one for headers, three for rows. An unread or
  // highlighted row takes its own colour over the three row colours; a row both
  // muted and offline is drawn as offline.
  {
    key: 'look.color.buffer.header',
    label: 'Header color',
    category: 'appearance',
    group: 'buffer-list',
    themed: true,
    type: 'color',
    default: 'var(--fg)',
    description:
      'Network names, the Friends and Favorites headings, and the Lurker header at ' +
      'the top of the list.',
  },
  {
    key: 'look.color.buffer.name',
    label: 'Buffer name color',
    category: 'appearance',
    group: 'buffer-list',
    themed: true,
    type: 'color',
    default: 'var(--fg)',
    description: 'Channel and DM names with nothing new in them.',
  },
  {
    key: 'look.color.buffer.muted',
    label: 'Muted row color',
    category: 'appearance',
    group: 'buffer-list',
    themed: true,
    type: 'color',
    default: 'var(--fg-muted)',
    description:
      'Channels and DMs you have muted, a friend who is away, and the other quiet ' +
      'text in the buffer list.',
  },
  {
    key: 'look.color.buffer.offline',
    label: 'Offline row color',
    category: 'appearance',
    group: 'buffer-list',
    themed: true,
    type: 'color',
    default: 'var(--fg-muted)',
    description:
      'Channels you are not in or whose network is disconnected, DMs with ' +
      'someone who is offline, and DCC chats that are not connected. These rows ' +
      'are also in italics.',
  },
  {
    key: 'look.color.buffer.bg',
    label: 'Buffer list background',
    category: 'appearance',
    group: 'buffer-list',
    themed: true,
    type: 'color',
    default: 'var(--bg)',
    description: 'Background of the buffer list. The row colors above are its text.',
  },
  {
    key: 'look.color.buffer.selected_bg',
    label: 'Selected row background',
    category: 'appearance',
    group: 'buffer-list',
    themed: true,
    type: 'color',
    default: 'var(--bg-soft)',
    description: 'Background of the open buffer, and of a row under the pointer.',
  },
  {
    key: 'look.color.buffer.accent',
    label: 'Buffer list accent',
    category: 'appearance',
    group: 'buffer-list',
    themed: true,
    type: 'color',
    default: 'var(--accent)',
    description:
      'Unread counts, icons, the mark beside the open buffer, and the bar that says ' +
      'unread buffers are scrolled out of view.',
  },
  {
    key: 'look.color.buffer.border',
    label: 'Buffer list lines',
    category: 'appearance',
    group: 'buffer-list',
    themed: true,
    type: 'color',
    default: 'var(--border)',
    description: 'The tree lines and dividers in the buffer list.',
  },
  {
    key: 'look.color.buffer.connected',
    label: 'Connected light',
    category: 'appearance',
    group: 'buffer-list',
    themed: true,
    type: 'color',
    default: 'var(--good)',
    description: 'The light beside a network that is connected, and beside LURKER.',
  },
  {
    key: 'look.color.buffer.connecting',
    label: 'Connecting light',
    category: 'appearance',
    group: 'buffer-list',
    themed: true,
    type: 'color',
    default: 'var(--warn)',
    description: 'The light beside a network that is connecting or reconnecting.',
  },
  {
    key: 'look.color.buffer.disconnected',
    label: 'Disconnected light',
    category: 'appearance',
    group: 'buffer-list',
    themed: true,
    type: 'color',
    default: 'var(--bad)',
    description: 'The light beside a network that is disconnected.',
  },
  {
    key: 'look.buffer_list.unread_bold',
    label: 'Bold unread rows',
    category: 'appearance',
    group: 'buffer-list',
    type: 'bool',
    default: false,
    description: 'Bold the names of rows with unread messages or highlights.',
  },
  {
    key: 'look.buffer_list.unread_display',
    label: 'Unread indicator display',
    category: 'appearance',
    group: 'buffer-list',
    type: 'enum',
    choices: ['full', 'highlights', 'badge', 'off'],
    default: 'full',
    description:
      '"full" shows the highlight dot and an unread count. "highlights" shows the ' +
      'dot and a count of highlights only. "badge" shows only the dot. "off" shows ' +
      'neither.',
  },

  {
    key: 'look.nick.colors',
    label: 'Nick color palette',
    category: 'appearance',
    group: 'nicks',
    themed: true,
    type: 'string-list',
    default: [
      '#ff6188',
      '#fc9867',
      '#ffd866',
      '#a9dc76',
      '#78dce8',
      '#ab9df2',
      '#ed6c89',
      '#d4996e',
      '#f9d978',
      '#b3db82',
      '#91dae6',
      '#a99dec',
      '#ff7494',
      '#ffaf75',
      '#c4e29a',
      '#a0f1ff',
      '#b6aaff',
      '#7ba4ff',
      '#6799f3',
    ],
    description: "Colors given to other people's nicks, one CSS color per line.",
  },
  {
    key: 'look.nick.self_color',
    label: 'Your own nick color',
    category: 'appearance',
    group: 'nicks',
    themed: true,
    type: 'color',
    default: 'var(--fg)',
    description: 'Color of your own nick.',
  },
  {
    key: 'look.nick.color_stop_chars',
    label: 'Trailing characters to ignore',
    category: 'appearance',
    group: 'nicks',
    type: 'string',
    default: '_|',
    description:
      "Trailing characters ignored when picking a nick's color, so amiantos__ gets " +
      'the same color as amiantos.',
  },
  {
    key: 'look.nick.color_hash',
    label: 'Nick hash algorithm',
    category: 'appearance',
    group: 'nicks',
    type: 'enum',
    choices: ['djb2-32', 'sum'],
    choiceLabels: { 'djb2-32': 'djb2 (WeeChat)', sum: 'Sum (The Lounge)' },
    default: 'djb2-32',
    description:
      'How a nick is mapped to a palette color. Sum matches The Lounge when the ' +
      'palette is its 32 colors and no trailing characters are ignored.',
  },
  {
    key: 'look.nick.show_mode_prefix',
    label: 'Show mode prefix on nicks',
    category: 'appearance',
    group: 'nicks',
    type: 'bool',
    default: false,
    description:
      "Show a speaker's channel status (@ op, + voice, % halfop, ~ owner, & admin) " +
      'before their nick in the message list.',
  },
  {
    key: 'look.nick.mode_prefix_nick_color',
    label: 'Color mode prefix like the nick',
    category: 'appearance',
    group: 'nicks',
    type: 'bool',
    default: false,
    description:
      "Draw a mode prefix in its nick's color, in the member list and the " +
      'message list, instead of the Member prefixes colors.',
  },
  {
    key: 'look.nick.display_names',
    label: 'Show display names',
    category: 'appearance',
    group: 'nicks',
    type: 'bool',
    default: true,
    description:
      'On networks that support it, show the name a user set for themselves in ' +
      'place of their nick. The nick still shows on hover and in the profile, and ' +
      'mentions still match it.',
  },

  {
    key: 'look.bar.time_format',
    label: 'Status-bar clock format',
    category: 'appearance',
    group: 'status-bar',
    type: 'string',
    default: 'HH:mm:ss',
    description:
      'Format of the status bar clock. Tokens: YYYY MM DD HH H hh h mm ss a A (hh ' +
      'and h are 12-hour, a and A are am/pm). Empty hides the clock.',
  },
  {
    key: 'look.bar.lag_min_show_ms',
    label: 'Lag indicator threshold (ms)',
    category: 'appearance',
    group: 'status-bar',
    type: 'int',
    min: 0,
    max: 60000,
    default: 500,
    description: 'Lag, in milliseconds, at which the lag indicator appears.',
  },
  {
    key: 'look.bar.lag_alarm_ms',
    label: 'Lag alarm threshold (ms)',
    category: 'appearance',
    group: 'status-bar',
    type: 'int',
    min: 0,
    max: 60000,
    default: 2000,
    description:
      'Lag, in milliseconds, at which the indicator turns red. Below that it shows ' +
      'in the warning color.',
  },
  {
    key: 'look.bar.lag_always_show',
    label: 'Always show lag value',
    category: 'appearance',
    group: 'status-bar',
    type: 'bool',
    default: false,
    description: 'Show the lag value even below the threshold.',
  },

  {
    key: 'look.layout.show_channel_list',
    label: 'Show channel list (desktop)',
    category: 'appearance',
    group: 'panels',
    type: 'bool',
    default: true,
    description:
      'Show the channel list on the left. Off leaves a slim rail to reopen it. No ' +
      'effect on mobile.',
  },
  {
    key: 'look.layout.show_member_list',
    label: 'Show member list (desktop)',
    category: 'appearance',
    group: 'panels',
    type: 'bool',
    default: true,
    description:
      "Whether the member list shows by default. The toggle in each channel's topic " +
      'bar overrides this per channel. No effect on mobile.',
  },
  {
    key: 'look.modal.overlay',
    label: 'Modal backdrop (desktop)',
    category: 'appearance',
    group: 'panels',
    type: 'enum',
    choices: ['wordmark', 'dimmed', 'clear'],
    default: 'wordmark',
    description:
      '"wordmark" is the tiled-word wallpaper. "dimmed" darkens the chat behind the ' +
      'modal. "clear" leaves it untouched. No effect on mobile, where every modal ' +
      'is a full-screen sheet.',
  },

  {
    key: 'look.title.buffer_names',
    label: 'Buffer names in the page title',
    category: 'appearance',
    group: 'browser-tab',
    type: 'bool',
    default: false,
    description:
      'Title each page after its channel or DM and network. Titles show in the tab ' +
      'strip and in browser history. Off titles them all "Lurker".',
  },

  // Registry order is the order the pane renders its groups in: filter,
  // consolidation, smart-filter tuning (#666).
  {
    key: 'chat.events',
    scope: 'buffer',
    label: 'Event filter',
    category: 'events',
    group: 'event-filter',
    type: 'enum',
    choices: ['all', 'smart', 'none'],
    choiceLabels: { all: 'No filter', smart: 'Smart filter', none: 'Hide all' },
    default: 'all',
    description:
      'How many join, part, quit, nick, host and mode events reach the message ' +
      'list. "Smart filter" shows them only for people who spoke recently. "Hide ' +
      'all" removes them. Kicks, topic changes and invites always show.',
  },
  {
    key: 'chat.events.mobile',
    label: 'Event filter (mobile)',
    category: 'events',
    group: 'event-filter',
    type: 'enum',
    choices: ['all', 'smart', 'none'],
    choiceLabels: { all: 'No filter', smart: 'Smart filter', none: 'Hide all' },
    default: 'all',
    description:
      'The same choice for phone-width screens and the mobile apps. The settings ' +
      'below apply to both.',
  },

  {
    key: 'chat.consolidate_joins',
    label: 'Consolidate join/part/quit/nick/host-change and op/voice events',
    category: 'events',
    group: 'consolidate',
    type: 'bool',
    default: true,
    dependsOn: EVENTS_VISIBLE,
    description:
      'Merge consecutive events into one summary line, such as "Alice and Bob ' +
      'joined; Dave left". Op, voice and user limit changes join the same line. ' +
      'Bans, keys and channel flags keep their own line.',
  },
  {
    key: 'chat.consolidate_max_names',
    label: 'Max nicks per summary category',
    category: 'events',
    group: 'consolidate',
    type: 'int',
    min: 1,
    max: 50,
    default: 5,
    // The tier condition arrives transitively through chat.consolidate_joins.
    dependsOn: [{ key: 'chat.consolidate_joins', in: [true] }],
    description:
      'Most nicks named in each part of a summary line before the rest become "and ' +
      'N others". Recent speakers are named first.',
  },
  {
    key: 'chat.show_event_host',
    label: 'Show user@host on join/part/quit/nick',
    category: 'events',
    group: 'consolidate',
    type: 'bool',
    default: false,
    // On the tier, not consolidation: this decorates the individual lines,
    // which are what remain when consolidation is off.
    dependsOn: EVENTS_VISIBLE,
    description:
      'Show user@host beside the nick on join, part, quit and nick-change lines. ' +
      'Not shown in summary lines.',
  },
  {
    key: 'chat.show_join_account',
    label: 'Show services account on join lines',
    category: 'events',
    group: 'consolidate',
    type: 'bool',
    default: false,
    dependsOn: EVENTS_VISIBLE,
    description:
      'Show the services (NickServ) account beside the nick on join lines, on ' +
      'networks with extended-join. Not shown in summary lines.',
  },
  // On the tier, not consolidation: it words both the single lines and the
  // summary (#1656).
  {
    key: 'chat.mode_words',
    label: 'Describe mode changes in words',
    category: 'events',
    group: 'consolidate',
    type: 'bool',
    default: true,
    dependsOn: EVENTS_VISIBLE,
    description:
      'Show a mode change as a sentence, such as "gave voice to alice (+v)". ' +
      'Turned off, it reads "set +v alice", and summary lines use the letters too.',
  },

  {
    key: 'chat.smart_filter_delay',
    label: '"Recently spoke" window (minutes)',
    category: 'events',
    group: 'smart-filter',
    type: 'int',
    min: 0,
    max: 1440,
    default: 5,
    dependsOn: EVENTS_SMART,
    description:
      'How many minutes back counts as speaking recently. For an op or voice ' +
      'change, it is the person opped or voiced who must have spoken.',
  },
  {
    key: 'chat.smart_filter_join',
    label: 'Filter joins',
    category: 'events',
    group: 'smart-filter',
    type: 'bool',
    default: true,
    dependsOn: EVENTS_SMART,
    description: 'Hide joins from people who have not spoken recently.',
  },
  {
    key: 'chat.smart_filter_quit',
    label: 'Filter parts and quits',
    category: 'events',
    group: 'smart-filter',
    type: 'bool',
    default: true,
    dependsOn: EVENTS_SMART,
    description: 'Hide parts and quits from people who have not spoken recently.',
  },
  {
    key: 'chat.smart_filter_nick',
    label: 'Filter nick changes',
    category: 'events',
    group: 'smart-filter',
    type: 'bool',
    default: true,
    dependsOn: EVENTS_SMART,
    description: 'Hide nick changes from people who have not spoken recently.',
  },
  {
    key: 'chat.smart_filter_mode',
    label: 'Filter op and voice changes',
    category: 'events',
    group: 'smart-filter',
    type: 'bool',
    default: true,
    dependsOn: EVENTS_SMART,
    description:
      'Hide op and voice changes for people who have not spoken recently. Bans, ' +
      'keys, limits and channel flags always show.',
  },
  {
    key: 'chat.smart_filter_join_unmask',
    label: 'Reveal join when user speaks (minutes)',
    category: 'events',
    group: 'smart-filter',
    type: 'int',
    min: 0,
    max: 1440,
    default: 30,
    dependsOn: EVENTS_SMART,
    description:
      'Reveal a hidden join if that person speaks within this many minutes. 0 never ' + 'reveals.',
  },

  {
    key: 'chat.allow_split_messages',
    label: 'Allow long messages to split',
    category: 'chat',
    group: 'composing',
    type: 'bool',
    default: false,
    description:
      'Send long messages as several lines without asking. Off, a message that ' +
      'would split needs a second press of Send, and one that would split into ' +
      'three or more offers to upload as a file. /me actions never split.',
  },
  {
    key: 'chat.send_typing_notifications',
    scope: 'buffer',
    label: 'Send typing notifications',
    category: 'chat',
    group: 'composing',
    type: 'bool',
    default: true,
    description: 'Let others see when you are typing. You still see theirs either way.',
  },
  {
    key: 'chat.keep_position_on_send',
    label: 'Stay where you are when you send',
    category: 'chat',
    group: 'composing',
    type: 'bool',
    default: false,
    description:
      'Keep your scroll position when you send, instead of jumping to the newest ' +
      'message. Sending from a jumped-to point in history returns to the live ' +
      'conversation either way.',
  },
  {
    key: 'chat.jitsi_url',
    label: 'Jitsi server',
    category: 'chat',
    group: 'composing',
    type: 'string',
    default: '',
    description:
      "The Jitsi Meet server /jitsi uses, as a URL. Empty uses this server's " +
      'default, or meet.jit.si.',
  },

  {
    key: 'chat.open_at_unread',
    label: 'Open at the unread marker',
    category: 'chat',
    group: 'viewing',
    type: 'bool',
    default: false,
    description: 'Open a buffer at its first unread line instead of the newest.',
  },

  {
    // The key predates video, audio and text in the viewer (#563). Renaming it
    // needs a migration: the stored row lives under this one, and a new key
    // would switch the viewer back on for those who turned it off.
    key: 'chat.image_modal.enabled',
    label: 'Media viewer',
    category: 'chat',
    group: 'viewing',
    type: 'bool',
    default: true,
    description:
      'Open links to images, video, audio and .txt files in a viewer instead of a ' +
      'new tab. Cmd/Ctrl-click always opens a new tab.',
  },

  {
    key: 'chat.inline_media.enabled',
    scope: 'buffer',
    requiresFeature: 'linkPreviews',
    label: 'Inline media',
    category: 'chat',
    group: 'viewing',
    type: 'bool',
    default: false,
    // The privacy sentence covers images only: video and audio cards link
    // straight to the origin, which sees the reader's address.
    description:
      'Show linked images under the message. Your Lurker server fetches them, so ' +
      'the host never sees your device. Video and audio links get a card that opens ' +
      "the host's site.",
  },
  {
    key: 'chat.inline_media.hide_urls',
    scope: 'buffer',
    label: 'Hide inline media URLs',
    category: 'chat',
    group: 'viewing',
    type: 'bool',
    default: true,
    description:
      'Hide the URL of a link shown as inline media. It stays available as a button ' +
      'in the viewer.',
  },
  {
    key: 'chat.link_previews.enabled',
    scope: 'buffer',
    requiresFeature: 'linkPreviews',
    label: 'Link previews',
    category: 'chat',
    group: 'viewing',
    type: 'bool',
    default: false,
    description:
      "Show a card with a page's title, description and thumbnail. Your Lurker " +
      'server fetches the page, so the site never sees your device. Nothing reaches ' +
      'a video host until you press play.',
  },
  {
    key: 'chat.link_previews.text_only',
    requiresFeature: 'linkPreviews',
    label: 'Text-only link previews',
    category: 'chat',
    group: 'viewing',
    type: 'bool',
    default: false,
    dependsOn: [{ key: 'chat.link_previews.enabled', in: [true] }],
    description:
      'Show a card as its title and one line of description, with no picture or ' + 'video player.',
  },

  // WeeChat's irc.look.notice_as_pv, with its values (#1174). Read by the server
  // where the notice is stored, so every device shows it in the same place.
  {
    key: 'chat.notice_buffer',
    scope: 'network',
    label: 'Where notices to you appear',
    category: 'chat',
    group: 'notices',
    type: 'enum',
    choices: ['private', 'auto', 'server'],
    // WeeChat's default.
    default: 'auto',
    description:
      'Where a notice sent to your nick appears: "private" is a buffer for its ' +
      'sender, "auto" that buffer if you have it open and the server buffer if ' +
      'not, "server" always the server buffer. A notice you send follows the same rule.',
  },

  {
    key: 'chat.quit_message',
    label: 'Quit message',
    category: 'chat',
    group: 'connection',
    type: 'string',
    default: '',
    description:
      'What others see when you disconnect without giving /quit a message. Empty ' +
      "uses Lurker's version and project URL.",
  },

  {
    key: 'chat.message_tags',
    label: 'Keep custom message tags',
    category: 'chat',
    group: 'connection',
    type: 'bool',
    default: false,
    description:
      'Store the extra tags bridges and some networks attach to messages, for ' +
      'userscripts and other clients to read. Lurker does not show them.',
  },

  {
    key: 'away.all_networks',
    label: 'Scope away to all networks by default',
    category: 'away',
    group: 'away',
    type: 'bool',
    default: false,
    description:
      'Make /away and /back apply to every network. On, -one limits them to the ' +
      'current network. Off, -all reaches every network.',
  },

  {
    key: 'away.auto.enabled',
    label: 'Auto-set away when no client connected',
    category: 'away',
    group: 'auto-away',
    type: 'bool',
    default: true,
    description:
      'Set you away on every network when no Lurker client is in front of you and ' +
      'no IRC client is attached through the bouncer, and clear it when one ' +
      'returns. A bouncer client that sent AWAY * does not count as attached.',
  },
  {
    key: 'away.auto.delay_seconds',
    label: 'Auto-away delay (seconds)',
    category: 'away',
    group: 'auto-away',
    type: 'int',
    min: 5,
    max: 3600,
    default: 900,
    description: 'Seconds to wait after the last client leaves before setting away.',
  },
  {
    // Client-side: each web client times its own input (useAttention); the
    // server sees only the presence frame. 0 = a visible client always counts.
    // Drives push and read state too, not only IRC away.
    key: 'client.idle.delay_seconds',
    label: 'Idle after (seconds)',
    category: 'away',
    group: 'auto-away',
    type: 'int',
    min: 0,
    default: 300,
    description:
      'Seconds without input before an open client stops counting as in front ' +
      'of you. Push and auto-away then treat it as gone, and new lines stay ' +
      'unread. 0 turns this off.',
  },
  {
    key: 'away.auto.message',
    label: 'Auto-away message',
    category: 'away',
    group: 'auto-away',
    type: 'string',
    default: 'afk',
    description:
      'Your auto-away message. The time is appended, as in "afk since 2026-05-09 ' +
      '15:30:00-0500".',
  },

  // Answered cell-side, so replies work with no tab open. PING is not templated
  // (it echoes the asker's token) but the master switch silences it. An attached
  // bouncer client answers each type whose setting is unchanged (#932, ctcp.ts).
  {
    key: 'ctcp.replies',
    label: 'Answer CTCP queries',
    category: 'ctcp',
    group: 'ctcp',
    type: 'bool',
    default: true,
    description:
      'Answer CTCP queries: VERSION, TIME, SOURCE, CLIENTINFO and PING. Off, Lurker ' +
      'answers none, and IRC clients attached through the bouncer are not sent ' +
      'them. On, an attached client answers each type whose reply you have not ' +
      'changed.',
  },
  {
    key: 'ctcp.msgbuffer',
    label: 'Where CTCP notices appear',
    category: 'ctcp',
    group: 'ctcp',
    type: 'enum',
    choices: ['auto', 'server', 'system'],
    // As chat.notice_buffer.
    default: 'auto',
    description:
      'Where incoming CTCP requests and unsolicited replies appear: "auto" is the ' +
      "sender's buffer (or the channel it was sent to) if you have it open and the " +
      'server buffer if not, "server" always the server buffer, "system" the system ' +
      'buffer. Replies to your own /ctcp return to the buffer you sent from.',
  },
  {
    key: 'ctcp.version',
    label: 'CTCP VERSION reply',
    category: 'ctcp',
    group: 'ctcp',
    type: 'string',
    default: '${name} ${version}',
    description:
      'Reply to VERSION. Placeholders: ${name}, ${version}, ${source}, ${time}, ' +
      '${clientinfo}, ${nick}. Empty sends no reply. Unchanged, an IRC client ' +
      'attached through the bouncer answers instead, with "via Lurker <version>" ' +
      'added.',
  },
  {
    key: 'ctcp.time',
    label: 'CTCP TIME reply',
    category: 'ctcp',
    group: 'ctcp',
    type: 'string',
    default: '${time}',
    description: 'Reply to TIME. Same placeholders as VERSION. Empty sends no reply.',
  },
  {
    key: 'ctcp.source',
    label: 'CTCP SOURCE reply',
    category: 'ctcp',
    group: 'ctcp',
    type: 'string',
    default: '${source}',
    description: 'Reply to SOURCE. Same placeholders as VERSION. Empty sends no reply.',
  },
  {
    key: 'ctcp.clientinfo',
    label: 'CTCP CLIENTINFO reply',
    category: 'ctcp',
    group: 'ctcp',
    type: 'string',
    default: '${clientinfo}',
    description:
      'Reply to CLIENTINFO. ${clientinfo} is the list of types you answer. Same ' +
      'placeholders as VERSION. Empty sends no reply.',
  },

  // Only the processing pipeline is a setting; the destination is an
  // `uploader_config` row selected via /api/uploaders (#514).
  {
    key: 'uploads.image.format',
    label: 'Static image format',
    category: 'uploads',
    group: 'pipeline',
    type: 'enum',
    choices: ['webp', 'jpeg'],
    default: 'webp',
    // Not selfHostedOnly, unlike the other `uploads.image.*` keys: a compatibility
    // preference, and the hosted dropper accepts both formats.
    description:
      'Format static images are re-encoded to. WebP is smaller and keeps ' +
      'transparency. Use JPEG if a client or host mangles WebP. Animated images are ' +
      'uploaded untouched.',
  },
  {
    key: 'uploads.image.max_dimension',
    label: 'Max image dimension (longest edge)',
    category: 'uploads',
    group: 'pipeline',
    type: 'int',
    min: 256,
    max: 8192,
    default: 2048,
    // Cost/abuse lever, owned by the operator in hosted edition.
    selfHostedOnly: true,
    description:
      'Static images are scaled down to this many pixels on their longest edge. ' +
      'Animated images are uploaded untouched.',
  },
  {
    key: 'uploads.image.quality',
    label: 'Image re-encode quality',
    category: 'uploads',
    group: 'pipeline',
    type: 'int',
    min: 30,
    max: 100,
    default: 85,
    selfHostedOnly: true,
    description:
      'Re-encode quality for static images, 30–100. Higher looks better and is ' + 'larger.',
  },
  {
    key: 'uploads.image.max_upload_mb',
    label: 'Max upload size (MB)',
    category: 'uploads',
    group: 'pipeline',
    type: 'int',
    // No `max`: the bound is the admin's instance ceiling (#1131), clamped at
    // resolve time. 0 means the ceiling.
    min: 0,
    default: 0,
    selfHostedOnly: true,
    description:
      "Largest file you can upload, in MB. 0 uses this server's ceiling, and a " +
      'value above the ceiling counts as it.',
  },
  {
    key: 'uploads.paste.enabled',
    label: 'Upload pasted files',
    category: 'uploads',
    group: 'pipeline',
    type: 'bool',
    default: true,
    description: 'Upload a pasted image and insert its link. Off, paste is text only.',
  },

  // Toast (a tab is visible) and push (none is) are two deliveries of one
  // intent, so each signal type has a single `enabled` toggle for both.
  {
    key: 'notifications.highlight.enabled',
    label: 'Highlight notifications',
    category: 'notifications',
    group: 'alerts',
    type: 'bool',
    default: true,
    description:
      'When a message matches one of your highlight rules. A toast if a tab is ' +
      'visible, a push if none is.',
  },
  {
    key: 'notifications.highlight.sound.enabled',
    label: 'Highlight sound',
    category: 'notifications',
    group: 'alerts',
    type: 'bool',
    default: false,
    description: 'Play a sound for highlights.',
  },
  {
    key: 'notifications.highlight.sound.choice',
    label: 'Highlight sound choice',
    category: 'notifications',
    group: 'alerts',
    type: 'enum',
    choices: ['ping', 'chime', 'pop', 'beep', 'knock', 'plink'],
    default: 'ping',
    description: 'Which sound plays for highlights.',
  },
  {
    key: 'notifications.highlight.sound.volume',
    label: 'Highlight sound volume',
    category: 'notifications',
    group: 'alerts',
    type: 'int',
    min: 0,
    max: 100,
    default: 60,
    description: 'Volume of the highlight sound, 0–100.',
  },

  {
    key: 'notifications.dm.enabled',
    label: 'DM notifications',
    category: 'notifications',
    group: 'alerts',
    type: 'bool',
    default: true,
    description:
      'When someone sends you a direct message. A toast if a tab is visible, a push ' +
      'if none is.',
  },
  {
    key: 'notifications.dm.sound.enabled',
    label: 'DM sound',
    category: 'notifications',
    group: 'alerts',
    type: 'bool',
    default: false,
    description: 'Play a sound for direct messages.',
  },
  {
    key: 'notifications.dm.sound.choice',
    label: 'DM sound choice',
    category: 'notifications',
    group: 'alerts',
    type: 'enum',
    choices: ['ping', 'chime', 'pop', 'beep', 'knock', 'plink'],
    default: 'chime',
    description: 'Which sound plays for direct messages.',
  },
  {
    key: 'notifications.dm.sound.volume',
    label: 'DM sound volume',
    category: 'notifications',
    group: 'alerts',
    type: 'int',
    min: 0,
    max: 100,
    default: 60,
    description: 'Volume of the direct message sound, 0–100.',
  },

  {
    // Reuses the key names of the removed friends system, whose user_settings
    // rows were never purged, so stored preferences revive.
    key: 'notifications.friend_online.enabled',
    label: 'Friend online notifications',
    category: 'notifications',
    group: 'alerts',
    type: 'bool',
    default: true,
    description: 'A toast when someone in your Friends section comes online.',
  },
  {
    key: 'notifications.friend_online.sound.enabled',
    label: 'Friend online sound',
    category: 'notifications',
    group: 'alerts',
    type: 'bool',
    default: false,
    description: 'Play a sound when a friend comes online.',
  },
  {
    key: 'notifications.friend_online.sound.choice',
    label: 'Friend online sound choice',
    category: 'notifications',
    group: 'alerts',
    type: 'enum',
    choices: ['ping', 'chime', 'pop', 'beep', 'knock', 'plink'],
    default: 'knock',
    description: 'Which sound plays when a friend comes online.',
  },
  {
    key: 'notifications.friend_online.sound.volume',
    label: 'Friend online sound volume',
    category: 'notifications',
    group: 'alerts',
    type: 'int',
    min: 0,
    max: 100,
    default: 60,
    description: 'Volume of the friend-online sound, 0–100.',
  },

  {
    key: 'notifications.always_notify.enabled',
    label: 'Always-notify channel notifications',
    category: 'notifications',
    group: 'alerts',
    type: 'bool',
    default: true,
    description:
      'Every message in channels you set to always notify. A toast if a tab is ' +
      'visible, a push if none is.',
  },
  {
    key: 'notifications.always_notify.sound.enabled',
    label: 'Always-notify sound',
    category: 'notifications',
    group: 'alerts',
    type: 'bool',
    default: true,
    description: 'Play a sound for messages in always-notify channels.',
  },
  {
    key: 'notifications.always_notify.sound.choice',
    label: 'Always-notify sound choice',
    category: 'notifications',
    group: 'alerts',
    type: 'enum',
    choices: ['ping', 'chime', 'pop', 'beep', 'knock', 'plink'],
    default: 'plink',
    description: 'Which sound plays for always-notify channels.',
  },
  {
    key: 'notifications.always_notify.sound.volume',
    label: 'Always-notify sound volume',
    category: 'notifications',
    group: 'alerts',
    type: 'int',
    min: 0,
    max: 100,
    default: 60,
    description: 'Volume of the always-notify sound, 0–100.',
  },

  {
    // Independent of the notify-always bell (#968).
    key: 'notifications.kicked.enabled',
    label: 'Kick notifications',
    category: 'notifications',
    group: 'alerts',
    type: 'bool',
    default: true,
    description: 'When you are kicked from a channel. A muted channel stays silent.',
  },
  {
    key: 'notifications.kicked.sound.enabled',
    label: 'Kick sound',
    category: 'notifications',
    group: 'alerts',
    type: 'bool',
    default: true,
    description: 'Play a sound when you are kicked.',
  },
  {
    key: 'notifications.kicked.sound.choice',
    label: 'Kick sound choice',
    category: 'notifications',
    group: 'alerts',
    type: 'enum',
    choices: ['ping', 'chime', 'pop', 'beep', 'knock', 'plink'],
    default: 'beep',
    description: 'Which sound plays when you are kicked.',
  },
  {
    key: 'notifications.kicked.sound.volume',
    label: 'Kick sound volume',
    category: 'notifications',
    group: 'alerts',
    type: 'int',
    min: 0,
    max: 100,
    default: 60,
    description: 'Volume of the kick sound, 0–100.',
  },

  {
    // No toast for the viewed buffer either way: the line is already on screen.
    // Each kind's own toggles still decide the sound (#1411).
    key: 'notifications.viewed_buffer.sound',
    label: 'Play sounds for the active buffer',
    category: 'notifications',
    group: 'alerts',
    type: 'bool',
    default: false,
    description:
      'Play notification sounds for the buffer on screen too. Off, a buffer you ' +
      'are looking at stays silent.',
  },
  {
    // Never plays where a push reaches the browser: it would double the alert.
    key: 'notifications.background_tab.sound',
    label: 'Play sounds in a background tab',
    category: 'notifications',
    group: 'alerts',
    type: 'bool',
    default: false,
    description:
      'Play notification sounds while the tab is in the background. Has no ' +
      'effect in a browser with push on.',
  },

  {
    key: 'notifications.push.mute_when_away',
    label: 'Mute push when manually away',
    category: 'notifications',
    group: 'push_filters',
    type: 'bool',
    default: false,
    description:
      'No push from a network while you are manually /away on it. Auto-away does ' + 'not count.',
  },
  {
    key: 'notifications.push.quiet_hours.enabled',
    label: 'Push quiet hours',
    category: 'notifications',
    group: 'push_filters',
    type: 'bool',
    default: false,
    description: 'No push during quiet hours. Toasts still show.',
  },
  {
    key: 'notifications.push.quiet_hours.start',
    label: 'Quiet hours start',
    category: 'notifications',
    group: 'push_filters',
    type: 'string',
    default: '22:00',
    description:
      'Start of quiet hours, HH:MM in 24-hour time, in your timezone. A start later ' +
      'than the end wraps past midnight.',
  },
  {
    key: 'notifications.push.quiet_hours.end',
    label: 'Quiet hours end',
    category: 'notifications',
    group: 'push_filters',
    type: 'string',
    default: '07:00',
    description: 'End of quiet hours, HH:MM in 24-hour time, in your timezone.',
  },

  {
    key: 'input.spellcheck',
    label: 'Spellcheck input',
    category: 'input',
    group: 'input-bar',
    type: 'bool',
    default: true,
    description: "Use the browser's spellchecker in the message box.",
  },
  {
    key: 'input.autocorrect',
    label: 'Autocorrect input',
    category: 'input',
    group: 'input-bar',
    type: 'bool',
    default: true,
    description:
      'Let the browser correct what you type. Off also stops it capitalizing the ' +
      'start of sentences.',
  },
  {
    key: 'input.autocorrect_force_mobile',
    label: 'Force autocorrect on mobile',
    category: 'input',
    group: 'input-bar',
    type: 'bool',
    default: false,
    description:
      'Keep autocorrect and sentence capitals on for touch devices, even with ' +
      'autocorrect off.',
  },

  {
    key: 'input.suggestion_strip_on_desktop',
    label: 'Use suggestion strip on desktop',
    category: 'input',
    group: 'input-bar',
    type: 'bool',
    default: false,
    description:
      'Show matching nicks in a strip above the message box as you type, instead of ' +
      'the @ popup.',
  },
  // Stored as the punctuation alone; the client appends the trailing space
  // (irssi's completion_char), so empty means space only. A string, not an
  // enum, to allow free-form values (#835).
  {
    key: 'input.completion.nick_suffix',
    label: 'Nick completion suffix',
    category: 'input',
    group: 'input-bar',
    type: 'string',
    default: ':',
    description:
      'What follows a nick completed at the start of a line, as in "nick: ". Empty ' +
      'leaves just a space. Mid-line completions are unaffected.',
  },

  // Off by default: code and paths are full of `_` and backticks.
  // `||spoiler||` is always read (#1610).
  {
    key: 'input.auto_format',
    label: 'Format typed markup',
    category: 'input',
    group: 'input-bar',
    type: 'enum',
    choices: ['off', 'markdown', 'all'],
    choiceLabels: { off: 'Off', markdown: 'Markdown', all: 'Markdown and $ tokens' },
    default: 'off',
    description:
      'Send *italic*, **bold**, __underline__, ~~strikethrough~~ and `monospace` as ' +
      'formatting. "Markdown and $ tokens" also reads $b, $i, $u, $s, $m, $r and ' +
      'colors like $c4 or $cred. Off, /format does it for one message; on, /plain ' +
      'sends one as typed.',
  },

  {
    key: 'input.show_format_button',
    label: 'Show formatting button',
    category: 'input',
    group: 'input-bar',
    type: 'bool',
    default: false,
    description:
      'Show the button that opens the color and formatting picker. The formatting ' +
      'shortcuts work either way.',
  },

  {
    key: 'input.show_emoji_button',
    label: 'Show emoji button',
    category: 'input',
    group: 'input-bar',
    type: 'bool',
    default: false,
    description:
      'Show the button that opens the emoji picker. /emoji opens it and typing ' +
      ':name completes an emoji either way.',
  },

  // Category `theme` is absent from CATEGORIES: the Appearance pane renders
  // these. A pointer holds 'dark', 'light' or a saved theme's row id; a dangling
  // one resolves as Dark. None are `themed`: that would make resolution recursive.
  {
    key: 'look.theme.mode',
    label: 'Theme selection mode',
    category: 'theme',
    group: 'presets',
    type: 'enum',
    choices: ['single', 'system'],
    // Ascribed: TS unions every literal in REGISTRY, and a second choiceLabels
    // key-set would fail the Record<string, string> index signature.
    choiceLabels: {
      single: 'One theme everywhere',
      system: 'Follow system light/dark',
    } as Readonly<Record<string, string>>,
    default: 'single',
    description:
      '"single" uses the active theme everywhere. "system" follows each device\'s ' +
      'light or dark setting.',
  },
  // `avatars` is absent from CATEGORIES: the Appearance pane renders these (#607).
  // Bundled set ids are in avatarTiles.ts; any other value is an uploaded set's id.
  {
    key: 'look.message.avatars',
    scope: 'buffer',
    label: 'Show avatars',
    category: 'avatars',
    group: 'sets',
    type: 'bool',
    default: false,
    description:
      'Show an avatar beside each author in the modern layout. People without one ' +
      'get a placeholder from the avatar set.',
  },
  {
    key: 'look.avatars.set',
    label: 'Avatar set',
    category: 'avatars',
    group: 'sets',
    type: 'string',
    default: 'initial',
    description:
      'Where placeholder avatars come from: "initial" is the first letter of the ' +
      'name, "plain" a silhouette, "ealain" the bundled art, or the id of a set you ' +
      'uploaded.',
  },
  {
    key: 'look.theme.active',
    label: 'Active theme',
    category: 'theme',
    group: 'presets',
    type: 'string',
    default: 'dark',
    description:
      'The theme used when the mode is "single": "dark", "light" or the id of a ' + 'saved theme.',
  },
  {
    key: 'look.theme.light',
    label: 'Light-mode theme',
    category: 'theme',
    group: 'presets',
    type: 'string',
    default: 'light',
    description: 'The theme used in light mode when the mode is "system".',
  },
  {
    key: 'look.theme.dark',
    label: 'Dark-mode theme',
    category: 'theme',
    group: 'presets',
    type: 'string',
    default: 'dark',
    description: 'The theme used in dark mode when the mode is "system".',
  },

  {
    key: 'system.timezone',
    label: 'Timezone',
    category: 'system',
    group: 'locale',
    type: 'string',
    default: '',
    description:
      'IANA timezone, such as "America/Chicago", for times the server writes for ' +
      'you, like the auto-away message. Your browser sets it automatically. Empty ' +
      "uses the server's time.",
  },
  {
    key: 'onboarding.look_answered',
    label: 'Onboarding look answered',
    category: 'system',
    group: 'onboarding',
    type: 'bool',
    default: false,
    description: 'Set once the first-run flow has asked how chat should look.',
  },
  {
    key: 'onboarding.completed',
    label: 'Onboarding completed',
    category: 'system',
    group: 'onboarding',
    type: 'bool',
    default: false,
    // Server-side so it follows the user across devices. Must default to false:
    // settingsService drops any row whose value equals the registry default.
    description: 'Set once the first-run flow is finished or skipped.',
  },
  {
    key: 'hints.commands_seen',
    label: 'Commands hint seen',
    category: 'system',
    group: 'hints',
    type: 'bool',
    default: false,
    // The input bar says "try /commands" until this is set (#1494).
    description: 'Set once /commands has been run.',
  },

  // min/max are not the enforcement: effectiveRetentionLines() clamps to the
  // LURKER_MAX_RETENTION_LINES ceiling. minNonzero is a write-time guard
  // against a mistyped cap, since pruning is irreversible.
  {
    key: 'data.retention.lines',
    label: 'History limit (lines per buffer)',
    category: 'data',
    group: 'retention',
    type: 'int',
    min: 0,
    max: 10_000_000,
    minNonzero: 1000,
    default: 0,
    description:
      'Each buffer keeps this many lines; older ones are deleted permanently. 0 ' +
      'keeps everything, up to any limit this server sets. The smallest limit is ' +
      '1,000. Bookmarked messages are never deleted.',
  },
  // Deletes the shared/eventFilter.ts EARLY_PRUNE_TYPES rows. Clamped by
  // effectiveEventRetentionHours() to LURKER_MAX_EVENT_RETENTION_HOURS.
  {
    key: 'data.retention.event_hours',
    label: 'Event history age limit (hours)',
    category: 'data',
    group: 'retention',
    type: 'int',
    min: 0,
    max: 87_600,
    // A change flags the sweep due immediately, so a mistyped low value would
    // delete nearly all event history within a tick.
    minNonzero: 24,
    default: 168,
    description:
      'Joins, parts, quits, nick and mode changes and other server noise are ' +
      'deleted permanently after this many hours. 0 keeps them as long as messages. ' +
      'The smallest limit is 24.',
  },
  // Off by default: search and highlights reach into closed buffers. Ceiling
  // is LURKER_MAX_CLOSED_BUFFER_DAYS.
  {
    key: 'data.retention.closed_buffer_days',
    label: 'Delete closed buffers after (days)',
    category: 'data',
    group: 'retention',
    type: 'int',
    min: 0,
    max: 3650,
    minNonzero: 7,
    default: 0,
    description:
      'Closed buffers are deleted, history included, after this many days. 0 keeps ' +
      'them. The smallest limit is 7. A buffer holding a bookmark is never deleted.',
  },
  // The undocumented /sheep. Its category is absent from CATEGORIES, so these
  // never show in the settings pane or /set.
  {
    key: 'sheep.flock',
    label: 'Sheep on screen',
    category: 'sheep',
    group: 'flock',
    type: 'string-list',
    // A third ":<name>" field in older entries parses and is ignored.
    default: [],
    description: 'The sheep walking around, one "<id>:<color>" entry each, in spawn order.',
  },
  {
    key: 'sheep.sounds',
    label: 'Sheep sounds',
    category: 'sheep',
    group: 'flock',
    type: 'bool',
    default: true,
    description: 'Whether the sheep make their noises.',
  },
  {
    key: 'sheep.scale',
    label: 'Sheep size',
    category: 'sheep',
    group: 'flock',
    type: 'int',
    min: 1,
    max: 3,
    default: 1,
    description: 'Pixel scale of the sheep: 1 is the original 40px, 2 and 3 are bigger.',
  },
]);

const BY_KEY = new Map(REGISTRY.map((opt) => [opt.key, opt] as const));

export function getOption(key: string): SettingOption | null {
  return BY_KEY.get(key) || null;
}

export function defaultsAsObject(): Record<string, SettingValue> {
  const out: Record<string, SettingValue> = {};
  for (const opt of REGISTRY) out[opt.key] = opt.default;
  return out;
}

/** The keys a theme preset snapshots, in registry order. */
export const THEMED_KEYS: readonly string[] = Object.freeze(
  REGISTRY.filter((opt) => opt.themed).map((opt) => opt.key),
);

/**
 * The built-in Dark theme's values. Arrays are copied because REGISTRY's
 * freeze is shallow.
 */
export function themedDefaults(): Record<string, SettingValue> {
  const out: Record<string, SettingValue> = {};
  for (const opt of REGISTRY) {
    if (opt.themed) out[opt.key] = Array.isArray(opt.default) ? [...opt.default] : opt.default;
  }
  return out;
}

// Sidebar order; the first category is the redirect target for bare /settings.
// `system` is absent: system.timezone is synced from the browser.
export const CATEGORIES: readonly SettingCategory[] = Object.freeze([
  { id: 'appearance', label: 'Appearance', kind: 'bespoke' },
  { id: 'chat', label: 'Chat', kind: 'registry' },
  { id: 'events', label: 'Events', kind: 'registry' },
  { id: 'input', label: 'Input bar', kind: 'registry' },
  { id: 'uploads', label: 'Uploads', kind: 'bespoke' },
  { id: 'notifications', label: 'Notifications', kind: 'bespoke' },
  { id: 'highlights', label: 'Highlights', kind: 'bespoke' },
  { id: 'ignores', label: 'Ignores', kind: 'bespoke' },
  { id: 'aliases', label: 'Aliases', kind: 'bespoke' },
  { id: 'away', label: 'Away', kind: 'registry' },
  { id: 'ctcp', label: 'CTCP', kind: 'registry' },
  {
    id: 'bouncer',
    label: 'Bouncer',
    kind: 'bespoke',
    selfHostedOnly: true,
    requiresFeature: 'bouncer',
  },
  {
    id: 'dcc',
    label: 'DCC',
    kind: 'bespoke',
    selfHostedOnly: true,
    requiresFeature: 'dcc',
  },
  { id: 'account', label: 'Account', kind: 'bespoke' },
  // An API token can't be routed through the per-cell proxy, so hosted does
  // not mount /api/api-tokens.
  { id: 'api-tokens', label: 'API tokens', kind: 'bespoke', selfHostedOnly: true },
  { id: 'authorized-apps', label: 'Authorized apps', kind: 'bespoke' },
  { id: 'data', label: 'Data', kind: 'bespoke' },
  { id: 'about', label: 'About', kind: 'bespoke' },
]);

// Categories drawn by a bespoke section and absent from CATEGORIES, mapped to
// the category that /set and /get file their keys under.
export const COMMAND_CATEGORY_HOME: Readonly<Record<string, string>> = Object.freeze({
  layout: 'appearance',
  avatars: 'appearance',
});

// Groups without an entry fall back to the raw group id.
export const GROUPS: Readonly<Record<string, string>> = Object.freeze({
  fonts: 'Fonts',
  palette: 'Colors',
  messages: 'Message rows',
  events: 'Event lines',
  'traditional-layout': 'Traditional layout',
  'modern-layout': 'Modern layout',
  timestamps: 'Timestamps',
  members: 'Member list',
  'buffer-list': 'Buffer list',
  nicks: 'Nick coloring',
  'status-bar': 'Status bar',
  panels: 'Panels',
  'browser-tab': 'Browser tab',
  'event-filter': 'Filter',
  consolidate: 'Consolidation',
  composing: 'Composing',
  'input-bar': 'Input bar',
  'smart-filter': 'Smart filter tuning',
  connection: 'Connection',
  away: 'Away',
  ctcp: 'CTCP replies',
  'auto-away': 'Auto-away',
  pipeline: 'Image pipeline',
  viewing: 'Viewing',
  notices: 'Notices',
  alerts: 'Alerts',
  push_filters: 'Push filters',
  locale: 'Locale',
  retention: 'Retention',
});
