// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

export function setEnv(name: string, value: string): () => void {
  const prev = process.env[name];
  process.env[name] = value;
  return () => {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  };
}

export function setEnvAll(vars: Record<string, string>): () => void {
  const restores = Object.entries(vars).map(([k, v]) => setEnv(k, v));
  return () => {
    for (const restore of restores) restore();
  };
}
