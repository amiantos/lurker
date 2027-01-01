// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import {
  CATEGORIES,
  GROUPS,
  REGISTRY,
  categoryVisible,
  optionVisible,
  optionEnabled,
  dependencyHint,
  dependencyStateFor,
} from './settingsRegistry.js';
import type { SettingOption, SettingValue } from '../../../shared/settingsRegistry.js';

const cat = (id: string) => CATEGORIES.find((c) => c.id === id)!;
const opt = (key: string) => REGISTRY.find((o) => o.key === key)!;
const inPane = (id: string) => REGISTRY.filter((o) => o.category === id);

function reader(overrides: Record<string, SettingValue>) {
  return (key: string): SettingValue | undefined =>
    key in overrides ? overrides[key] : REGISTRY.find((o) => o.key === key)?.default;
}

describe('categoryVisible', () => {
  const standalone = { isNode: false };
  const node = { isNode: true };

  it('hides a category whose feature the instance does not run', () => {
    expect(categoryVisible(cat('bouncer'), standalone)).toBe(false);
    expect(categoryVisible(cat('bouncer'), { ...standalone, features: { bouncer: false } })).toBe(
      false,
    );
    expect(categoryVisible(cat('bouncer'), { ...standalone, features: { bouncer: true } })).toBe(
      true,
    );
    // Self-hosted only: a hosted cell runs no bouncer even with the flag.
    expect(categoryVisible(cat('bouncer'), { ...node, features: { bouncer: true } })).toBe(false);
  });

  it('shows DCC only where the instance runs it, self-hosted', () => {
    expect(categoryVisible(cat('dcc'), standalone)).toBe(false);
    expect(categoryVisible(cat('dcc'), { ...standalone, features: { dcc: true } })).toBe(true);
    expect(categoryVisible(cat('dcc'), { ...node, features: { dcc: true } })).toBe(false);
  });

  it('no longer carries an admin-only category', () => {
    expect(CATEGORIES.some((c) => c.id === 'users')).toBe(false);
  });

  // Asserted through the function, not the data, so a role gate inside
  // categoryVisible fails here.
  it('shows every non-node-restricted category regardless of role', () => {
    const hidden = CATEGORIES.filter(
      (c) => !c.selfHostedOnly && !categoryVisible(c, standalone),
    ).map((c) => c.id);
    expect(hidden).toStrictEqual([]);
  });

  it('hides selfHostedOnly categories in node edition only', () => {
    expect(categoryVisible(cat('api-tokens'), standalone)).toBe(true);
    expect(categoryVisible(cat('api-tokens'), node)).toBe(false);
  });

  it('shows Authorized apps in both editions, since a cell runs OAuth too (#891)', () => {
    expect(categoryVisible(cat('authorized-apps'), standalone)).toBe(true);
    expect(categoryVisible(cat('authorized-apps'), node)).toBe(true);
  });

  it('shows ordinary categories in both editions', () => {
    expect(categoryVisible(cat('appearance'), standalone)).toBe(true);
    expect(categoryVisible(cat('appearance'), node)).toBe(true);
  });
});

describe('optionVisible', () => {
  it('hides selfHostedOnly settings in node edition, shows them standalone', () => {
    expect(optionVisible(opt('uploads.image.max_upload_mb'), { isNode: false })).toBe(true);
    expect(optionVisible(opt('uploads.image.max_upload_mb'), { isNode: true })).toBe(false);
    expect(optionVisible(opt('uploads.image.quality'), { isNode: true })).toBe(false);
  });

  it('hides the cost/abuse pipeline knobs in node edition (operator-controlled)', () => {
    // Enforced server-side in node edition (A8).
    expect(optionVisible(opt('uploads.image.max_dimension'), { isNode: true })).toBe(false);
    expect(optionVisible(opt('uploads.image.quality'), { isNode: true })).toBe(false);
    expect(optionVisible(opt('uploads.image.max_upload_mb'), { isNode: true })).toBe(false);
    expect(optionVisible(opt('uploads.image.quality'), { isNode: false })).toBe(true);
  });

  it('keeps paste-to-upload (a client UX pref, not a cost knob) visible in node edition', () => {
    expect(optionVisible(opt('uploads.paste.enabled'), { isNode: true })).toBe(true);
  });

  it('hides a requiresFeature setting unless the instance advertises the feature', () => {
    // A flagged-off feature has no routes mounted, so the toggle would be inert.
    // An absent flag object reads as off.
    for (const key of [
      'chat.inline_media.enabled',
      'chat.link_previews.enabled',
      'chat.link_previews.text_only',
    ]) {
      expect(optionVisible(opt(key), { isNode: false })).toBe(false);
      expect(optionVisible(opt(key), { isNode: false, features: {} })).toBe(false);
      expect(optionVisible(opt(key), { isNode: false, features: { linkPreviews: false } })).toBe(
        false,
      );
      expect(optionVisible(opt(key), { isNode: false, features: { linkPreviews: true } })).toBe(
        true,
      );
    }
  });

  it('leaves settings with no requiresFeature untouched by the flags', () => {
    expect(optionVisible(opt('chat.image_modal.enabled'), { isNode: false, features: {} })).toBe(
      true,
    );
  });
});

describe('optionEnabled (#666)', () => {
  it('leaves settings without dependencies alone', () => {
    expect(optionEnabled(opt('chat.events'), reader({}))).toBe(true);
  });

  it('ORs its clauses — one device class still using events keeps modifiers live', () => {
    // A phone set to `none` must not grey out the knobs a desktop is using.
    const phoneOnly = reader({ 'chat.events': 'all', 'chat.events.mobile': 'none' });
    expect(optionEnabled(opt('chat.consolidate_joins'), phoneOnly)).toBe(true);

    const bothOff = reader({ 'chat.events': 'none', 'chat.events.mobile': 'none' });
    expect(optionEnabled(opt('chat.consolidate_joins'), bothOff)).toBe(false);
  });

  it('resolves transitively through a chain', () => {
    // consolidate_max_names names only consolidate_joins; the tier condition
    // arrives through it.
    const bothOff = reader({ 'chat.events': 'none', 'chat.events.mobile': 'none' });
    expect(optionEnabled(opt('chat.consolidate_max_names'), bothOff)).toBe(false);

    const consolidationOff = reader({ 'chat.consolidate_joins': false });
    expect(optionEnabled(opt('chat.consolidate_max_names'), consolidationOff)).toBe(false);

    expect(optionEnabled(opt('chat.consolidate_max_names'), reader({}))).toBe(true);
  });

  it('gates the smart-filter tuning on some device being on the smart tier', () => {
    // Both keys default to `all`, so the tuning starts inactive.
    expect(optionEnabled(opt('chat.smart_filter_delay'), reader({}))).toBe(false);

    const mobileSmart = reader({ 'chat.events.mobile': 'smart' });
    for (const key of [
      'chat.smart_filter_delay',
      'chat.smart_filter_join',
      'chat.smart_filter_quit',
      'chat.smart_filter_nick',
      'chat.smart_filter_mode',
      'chat.smart_filter_join_unmask',
    ]) {
      expect(optionEnabled(opt(key), mobileSmart)).toBe(true);
    }
  });

  it('keeps the event-display modifiers tied to the tier, not to consolidation', () => {
    // show_event_host decorates the individual lines, which are what remains
    // with consolidation off.
    const consolidationOff = reader({ 'chat.consolidate_joins': false });
    expect(optionEnabled(opt('chat.show_event_host'), consolidationOff)).toBe(true);
    expect(optionEnabled(opt('chat.show_join_account'), consolidationOff)).toBe(true);

    const bothOff = reader({ 'chat.events': 'none', 'chat.events.mobile': 'none' });
    expect(optionEnabled(opt('chat.show_event_host'), bothOff)).toBe(false);
  });

  it('points every dependency clause at a real registry key', () => {
    // A typo fails open: an unresolvable clause passes.
    const keys = new Set(REGISTRY.map((o) => o.key));
    for (const option of REGISTRY) {
      for (const dep of option.dependsOn ?? []) {
        expect(keys, `${option.key} depends on unknown ${dep.key}`).toContain(dep.key);
      }
    }
  });

  it('bottoms out rather than recursing forever on a cycle', () => {
    const cyclic = {
      ...opt('chat.consolidate_joins'),
      key: 'x.a',
      dependsOn: [{ key: 'x.a', in: [true] }],
    } as SettingOption;
    // x.a is not in the registry, so the clause resolves on its value check
    // alone; the depth cap covers a cycle of registered keys.
    expect(optionEnabled(cyclic, () => true)).toBe(true);
  });
});

describe('dependencyHint', () => {
  it('names the keys and values that would wake the setting up', () => {
    expect(dependencyHint(opt('chat.smart_filter_delay'), reader({}))).toBe(
      'Inactive — needs chat.events = smart, or chat.events.mobile = smart.',
    );
  });

  it('renders booleans as on/off rather than true/false', () => {
    expect(
      dependencyHint(
        opt('chat.consolidate_max_names'),
        reader({ 'chat.consolidate_joins': false }),
      ),
    ).toBe('Inactive — needs chat.consolidate_joins = on.');
  });

  it('walks past a dependency that is itself inactive', () => {
    // With both tiers on `none`, chat.consolidate_joins (the only key the clause
    // names) reads `on` and is itself disabled, so the hint names the tier.
    const bothOff = reader({ 'chat.events': 'none', 'chat.events.mobile': 'none' });
    expect(dependencyHint(opt('chat.consolidate_max_names'), bothOff)).toBe(
      'Inactive — needs chat.events = all or smart, or chat.events.mobile = all or smart.',
    );
  });

  it('prefers the clause the user can actually act on', () => {
    // Consolidation and the tiers are both off; the nearer clause wins.
    const both = reader({
      'chat.consolidate_joins': false,
      'chat.events': 'none',
      'chat.events.mobile': 'none',
    });
    expect(dependencyHint(opt('chat.consolidate_max_names'), both)).toBe(
      'Inactive — needs chat.consolidate_joins = on.',
    );
  });

  it('is empty for a setting with no dependencies', () => {
    expect(dependencyHint(opt('chat.events'), reader({}))).toBe('');
  });

  it('is empty for a setting whose dependencies are satisfied', () => {
    expect(dependencyHint(opt('chat.consolidate_max_names'), reader({}))).toBe('');
  });
});

describe('dependencyStateFor', () => {
  it('is empty for a live setting and explains an inactive one', () => {
    expect(dependencyStateFor(opt('chat.consolidate_max_names'), reader({}))).toBe('');
    expect(
      dependencyStateFor(
        opt('chat.consolidate_max_names'),
        reader({ 'chat.consolidate_joins': false }),
      ),
    ).toBe('Inactive — needs chat.consolidate_joins = on.');
  });

  it('fails CLOSED when the resolvers give up, rather than rendering a live row', () => {
    // At the depth cap `optionEnabled` returns false and `dependencyHint` returns
    // '', and the pane greys a row on a non-empty hint. The lookup is injected
    // because an unregistered key passes on its value check and REGISTRY has no cycle.
    const a = {
      ...opt('chat.consolidate_joins'),
      key: 'x.a',
      dependsOn: [{ key: 'x.b', in: [true] }],
    } as SettingOption;
    const b = {
      ...opt('chat.consolidate_joins'),
      key: 'x.b',
      dependsOn: [{ key: 'x.a', in: [true] }],
    } as SettingOption;
    const lookup = (key: string) => ({ 'x.a': a, 'x.b': b })[key];
    const readTrue = () => true;

    expect(optionEnabled(a, readTrue, 0, lookup)).toBe(false);
    expect(dependencyHint(a, readTrue, lookup)).toBe('');
    expect(dependencyStateFor(a, readTrue, lookup)).toBe(
      'Inactive — its dependencies could not be resolved.',
    );
  });
});

describe('optionEnabled — compact body indent (#1186)', () => {
  it('is live without avatars and greyed out with them, since the gutter is the indent then', () => {
    const indent = REGISTRY.find((o) => o.key === 'look.message.modern.indent')!;
    expect(optionEnabled(indent, () => false)).toBe(true);
    expect(optionEnabled(indent, () => true)).toBe(false);
  });
});

describe('pane structure', () => {
  // RegistryPane falls back to the raw group id for a group with no label.
  it('labels every group a registry pane renders', () => {
    const shown = REGISTRY.filter((o) => CATEGORIES.some((c) => c.id === o.category));
    const unlabelled = [...new Set(shown.map((o) => o.group))].filter((g) => !(g in GROUPS));
    expect(unlabelled).toEqual([]);
  });

  // A pane with a lone group draws no heading, which is what makes it flat.
  it('keeps Input bar one flat list', () => {
    expect(new Set(inPane('input').map((o) => o.group)).size).toBe(1);
  });

  // Registry order is render order.
  it('orders the Appearance groups, with no catch-all among them', () => {
    expect([...new Set(inPane('appearance').map((o) => o.group))]).toEqual([
      'fonts',
      'palette',
      'messages',
      'traditional-layout',
      'modern-layout',
      'timestamps',
      'events',
      'members',
      'buffer-list',
      'nicks',
      'status-bar',
      'panels',
      'browser-tab',
    ]);
  });

  // There is no Networks pane; the sidebar covers it (#1629).
  it('gives away and CTCP a pane each, and Chat the quit message', () => {
    const paneOf = (re: RegExp) => [
      ...new Set(REGISTRY.filter((o) => re.test(o.key)).map((o) => o.category)),
    ];
    expect(paneOf(/^away\./)).toEqual(['away']);
    expect(paneOf(/^ctcp\./)).toEqual(['ctcp']);
    expect(REGISTRY.find((o) => o.key === 'chat.quit_message')).toMatchObject({
      category: 'chat',
      group: 'connection',
    });
    expect(cat('networks')).toBeUndefined();
    // Each has to exist in the sidebar, or its rows are unreachable.
    for (const id of ['away', 'ctcp']) expect(cat(id)).toBeTruthy();
    expect([...new Set(inPane('chat').map((o) => o.group))]).toEqual([
      'composing',
      'viewing',
      'notices',
      'connection',
    ]);
  });
});
