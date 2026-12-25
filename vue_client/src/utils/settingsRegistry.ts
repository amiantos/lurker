// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import {
  REGISTRY,
  getOption,
  defaultsAsObject,
  CATEGORIES,
  COMMAND_CATEGORY_HOME,
  GROUPS,
  THEMED_KEYS,
  themedDefaults,
} from '../../../shared/settingsRegistry.js';
import type {
  SettingValue,
  SettingOption,
  SettingCategory,
  SettingDependency,
  FeatureFlag,
} from '../../../shared/settingsRegistry.js';

export {
  REGISTRY,
  getOption,
  defaultsAsObject,
  CATEGORIES,
  COMMAND_CATEGORY_HOME,
  GROUPS,
  THEMED_KEYS,
  themedDefaults,
};

export function getDefault(key: string): SettingValue | undefined {
  const opt = getOption(key);
  return opt ? opt.default : undefined;
}

export interface VisibilityContext {
  isNode: boolean;
  features?: Partial<Record<FeatureFlag, boolean>>;
}

/** `selfHostedOnly` categories are hidden in the hosted (node) edition, where the operator owns them. */
export function categoryVisible(cat: SettingCategory, ctx: VisibilityContext): boolean {
  if (cat.selfHostedOnly && ctx.isNode) return false;
  if (cat.requiresFeature && ctx.features?.[cat.requiresFeature] !== true) return false;
  return true;
}

export function optionVisible(
  opt: SettingOption,
  ctx: Pick<VisibilityContext, 'isNode' | 'features'>,
): boolean {
  if (opt.selfHostedOnly && ctx.isNode) return false;
  // Absent flags read as off: an older server that doesn't advertise the feature doesn't have it.
  if (opt.requiresFeature && ctx.features?.[opt.requiresFeature] !== true) return false;
  return true;
}

// Real chains are two links; the cap keeps an accidental registry cycle from hanging the pane.
const MAX_DEPENDENCY_DEPTH = 8;

/** Injectable so the depth cap is testable; the real registry has no cycle. */
export type OptionLookup = (key: string) => SettingOption | null | undefined;

/**
 * Clauses are ORed, and resolution is transitive: an option whose dependency is inactive is
 * inactive too. Inactive is a rendering state only; the stored value is kept. `read` supplies
 * effective values.
 */
export function optionEnabled(
  opt: SettingOption,
  read: (key: string) => SettingValue | undefined,
  depth = 0,
  lookup: OptionLookup = getOption,
): boolean {
  if (!opt.dependsOn?.length) return true;
  if (depth >= MAX_DEPENDENCY_DEPTH) return false;
  return opt.dependsOn.some((dep) => {
    if (!dep.in.includes(read(dep.key) as SettingValue)) return false;
    const parent = lookup(dep.key);
    // A key missing from the registry can't be followed further; its value check passed.
    return parent ? optionEnabled(parent, read, depth + 1, lookup) : true;
  });
}

/**
 * The clauses the user can act on: those with the wrong value. When there are none, every
 * failure is an inactive parent, and what the parents need is returned instead.
 */
function unmetClauses(
  opt: SettingOption,
  read: (key: string) => SettingValue | undefined,
  depth = 0,
  lookup: OptionLookup = getOption,
): SettingDependency[] {
  if (!opt.dependsOn?.length || depth >= MAX_DEPENDENCY_DEPTH) return [];
  const actionable: SettingDependency[] = [];
  const blockedParents: SettingOption[] = [];
  for (const dep of opt.dependsOn) {
    const parent = lookup(dep.key);
    if (!dep.in.includes(read(dep.key) as SettingValue)) {
      actionable.push(dep);
      continue;
    }
    if (parent && !optionEnabled(parent, read, depth + 1, lookup)) blockedParents.push(parent);
  }
  if (actionable.length) return actionable;
  const inherited = blockedParents.flatMap((parent) =>
    unmetClauses(parent, read, depth + 1, lookup),
  );
  // Two parents can bottom out on the same root clause.
  const seen = new Set<string>();
  return inherited.filter((dep) => {
    const id = `${dep.key}=${dep.in.join('|')}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/**
 * '' when the setting is live, otherwise the line under a greyed-out row. At the depth cap
 * `optionEnabled` is false while `dependencyHint` is '', so the fallback string fails closed.
 */
export function dependencyStateFor(
  opt: SettingOption,
  read: (key: string) => SettingValue | undefined,
  lookup: OptionLookup = getOption,
): string {
  if (optionEnabled(opt, read, 0, lookup)) return '';
  return dependencyHint(opt, read, lookup) || 'Inactive — its dependencies could not be resolved.';
}

export function dependencyHint(
  opt: SettingOption,
  read: (key: string) => SettingValue | undefined,
  lookup: OptionLookup = getOption,
): string {
  const clauses = unmetClauses(opt, read, 0, lookup).map((dep) => {
    const values = dep.in.map((v) => (typeof v === 'boolean' ? (v ? 'on' : 'off') : String(v)));
    return `${dep.key} = ${values.join(' or ')}`;
  });
  if (!clauses.length) return '';
  return `Inactive — needs ${clauses.join(', or ')}.`;
}
