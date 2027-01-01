import type { RecoRow } from './types';

export interface Show { t: string; r: 0 | 1 }

/** One entry per title; reviewed if anyone who got it wrote about it. */
export function showsOf(recos: RecoRow[]): Show[] {
  const byTitle = new Map<string, 0 | 1>();
  for (const x of recos) {
    const t = x.title ?? '?';
    byTitle.set(t, x.wrote || byTitle.get(t) ? 1 : 0);
  }
  return [...byTitle].map(([t, r]) => ({ t, r })).sort((a, b) => a.t.localeCompare(b.t));
}
