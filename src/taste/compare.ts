// How alike two people's tastes are, from their anime lists. Ported from Media
// Santa (taste-match.ts and taste-profile.ts) so the percentages agree; keep
// the numbers in step with it.

export type WatchStatus = 'watching' | 'completed' | 'on_hold' | 'dropped' | 'planning';

export interface TasteEntry {
  title: string;
  anilistId: number | null;
  malId: number | null;
  status: WatchStatus;
  score: number; // out of 10; 0 when not rated
  genres: string[];
  tags: { name: string; rank: number }[];
  popularity: number | null; // AniList only
}

const WEIGHTS = { shared: 0.25, ratings: 0.4, taste: 0.35 };
const SHARED_FULL = 0.35;
const WATCH_MIX = 0.6;
const NEUTRAL_LIKED = 0.5;
const TASTE_RANGE = [0.55, 0.93] as const;
const RATINGS_RANGE = [0.4, 0.8] as const;
const RAW_RANGE = [0.3, 0.85] as const;
const FULL_TRUST = { shared: 30, ratings: 12, taste: 25 };
const MIN_RATED_TOGETHER = 3;
const MIN_SHARED = 3;
const OBSCURE_POPULARITY = 1000;
const UNKNOWN_RARITY = 0.5;
const BOTH_LOVED_FROM = 0.4;
const DISAGREE_FROM = 1;
const LABELS: Array<[number, string]> = [
  [85, 'Same taste'], [70, 'Very close'], [55, 'Close'], [40, 'Some overlap'], [0, 'Different'],
];

const DEFAULT_MEAN = 7;
const DEFAULT_SPREAD = 1.5;
const MIN_SPREAD = 0.8;
const BLEND_WEIGHT = 5;
const MAX_SIGNAL = 2.5;
const DROPPED_PENALTY = 0.5;
const UNRATED = { completed: 0.25, watching: 0.1, on_hold: -0.2, dropped: -1 } as const;
const SHRINK = 3;

interface Profile {
  mean: number;
  spread: number;
  affinity: Map<string, number>;
  evidence: Map<string, number>;
  entryCount: number;
}

const clamp = (v: number, low = 0, high = 1): number => Math.min(high, Math.max(low, v));
const isWatched = (e: TasteEntry): boolean => e.status !== 'planning';
const stretch = (v: number | null, [floor, ceiling]: readonly [number, number]): number | null =>
  v === null ? null : clamp((v - floor) / (ceiling - floor));

function featuresOf(e: TasteEntry): Map<string, number> {
  const f = new Map<string, number>();
  for (const g of e.genres) f.set(`g:${g}`, 1);
  for (const t of e.tags) f.set(`t:${t.name}`, t.rank / 100);
  return f;
}

function buildProfile(entries: TasteEntry[]): Profile {
  const scores = entries.filter((e) => e.score > 0 && isWatched(e)).map((e) => e.score);
  const n = scores.length + BLEND_WEIGHT;
  const mean = (scores.reduce((a, s) => a + s, 0) + DEFAULT_MEAN * BLEND_WEIGHT) / n;
  const variance = (scores.reduce((a, s) => a + (s - mean) ** 2, 0) + DEFAULT_SPREAD ** 2 * BLEND_WEIGHT) / n;
  const spread = Math.max(MIN_SPREAD, Math.sqrt(variance));

  const total = new Map<string, number>();
  const evidence = new Map<string, number>();
  let entryCount = 0;
  for (const e of entries) {
    if (e.status === 'planning') continue;
    let signal: number;
    if (e.score > 0) {
      const relative = (e.score - mean) / spread;
      signal = clamp(e.status === 'dropped' ? relative - DROPPED_PENALTY : relative, -MAX_SIGNAL, MAX_SIGNAL);
    } else {
      signal = UNRATED[e.status];
    }
    entryCount += 1;
    for (const [feature, relevance] of featuresOf(e)) {
      total.set(feature, (total.get(feature) ?? 0) + signal * relevance);
      evidence.set(feature, (evidence.get(feature) ?? 0) + relevance);
    }
  }
  const affinity = new Map<string, number>();
  for (const [feature, sum] of total) affinity.set(feature, sum / ((evidence.get(feature) ?? 0) + SHRINK));
  return { mean, spread, affinity, evidence, entryCount };
}

interface Pair { a: TasteEntry; b: TasteEntry; rarity: number }

const rarityOf = (popularity: number | null): number =>
  popularity === null ? UNKNOWN_RARITY
    : 1 / (1 + Math.log10(Math.max(popularity, OBSCURE_POPULARITY) / OBSCURE_POPULARITY));

/** Lists from different sites match by MyAnimeList id. */
function pairUp(aEntries: TasteEntry[], bEntries: TasteEntry[]): Pair[] {
  const byAnilist = new Map<number, TasteEntry>();
  const byMal = new Map<number, TasteEntry>();
  for (const e of bEntries.filter(isWatched)) {
    if (e.anilistId !== null) byAnilist.set(e.anilistId, e);
    if (e.malId !== null) byMal.set(e.malId, e);
  }
  const pairs: Pair[] = [];
  for (const a of aEntries.filter(isWatched)) {
    const b = (a.anilistId !== null ? byAnilist.get(a.anilistId) : undefined)
      ?? (a.malId !== null ? byMal.get(a.malId) : undefined);
    if (b) pairs.push({ a, b, rarity: rarityOf(a.popularity ?? b.popularity) });
  }
  return pairs;
}

const relative = (e: TasteEntry, p: Profile): number => (e.score - p.mean) / p.spread;

function correlation(xs: number[], ys: number[]): number {
  const mx = xs.reduce((a, x) => a + x, 0) / xs.length;
  const my = ys.reduce((a, y) => a + y, 0) / ys.length;
  let top = 0, sx = 0, sy = 0;
  for (let i = 0; i < xs.length; i += 1) {
    top += (xs[i]! - mx) * (ys[i]! - my);
    sx += (xs[i]! - mx) ** 2;
    sy += (ys[i]! - my) ** 2;
  }
  return sx === 0 || sy === 0 ? 0 : top / Math.sqrt(sx * sy);
}

function ratingAgreement(rated: Pair[], pa: Profile, pb: Profile): number | null {
  if (rated.length < MIN_RATED_TOGETHER) return null;
  const as = rated.map((p) => relative(p.a, pa));
  const bs = rated.map((p) => relative(p.b, pb));
  const together = (correlation(as, bs) + 1) / 2;
  const gap = as.reduce((t, a, i) => t + Math.abs(a - bs[i]!), 0) / rated.length;
  return 0.5 * together + 0.5 * (1 - Math.min(1, gap / 2.5));
}

function watchedSimilarity(a: Profile, b: Profile): number {
  let top = 0, sa = 0, sb = 0;
  for (const [feature, count] of a.evidence) {
    const share = count / a.entryCount;
    sa += share ** 2;
    top += share * ((b.evidence.get(feature) ?? 0) / b.entryCount);
  }
  for (const count of b.evidence.values()) sb += (count / b.entryCount) ** 2;
  return sa === 0 || sb === 0 ? 0 : top / Math.sqrt(sa * sb);
}

function tasteSimilarity(a: Profile, b: Profile): number {
  let top = 0, sa = 0, sb = 0;
  for (const [feature, x] of a.affinity) {
    const y = b.affinity.get(feature);
    if (y === undefined) continue;
    const w = Math.min(a.evidence.get(feature) ?? 0, b.evidence.get(feature) ?? 0);
    top += w * x * y;
    sa += w * x ** 2;
    sb += w * y ** 2;
  }
  const liked = sa === 0 || sb === 0 ? NEUTRAL_LIKED : (top / Math.sqrt(sa * sb) + 1) / 2;
  return WATCH_MIX * watchedSimilarity(a, b) + (1 - WATCH_MIX) * liked;
}

export interface Match {
  percent: number | null;
  label: string;
  lowConfidence: boolean;
  counts: { shared: number; ratedTogether: number };
  parts: { inCommon: number | null; ratings: number | null; taste: number | null };
  bothLoved: { title: string; a: number; b: number }[];
  disagreements: { title: string; a: number; b: number }[];
}

export function compareTastes(aEntries: TasteEntry[], bEntries: TasteEntry[]): Match {
  const pa = buildProfile(aEntries);
  const pb = buildProfile(bEntries);
  const pairs = pairUp(aEntries, bEntries);
  const rated = pairs.filter((p) => p.a.score > 0 && p.b.score > 0);
  const watchedA = aEntries.filter(isWatched).length;
  const watchedB = bEntries.filter(isWatched).length;
  const weightOf = (entries: TasteEntry[]) =>
    entries.filter(isWatched).reduce((t, e) => t + rarityOf(e.popularity), 0);

  const norm = Math.sqrt(weightOf(aEntries) * weightOf(bEntries));
  const shared = pairs.length < MIN_SHARED ? null
    : clamp((norm === 0 ? 0 : pairs.reduce((t, p) => t + p.rarity, 0) / norm) / SHARED_FULL);
  const ratings = stretch(ratingAgreement(rated, pa, pb), RATINGS_RANGE);
  const taste = pa.entryCount < 3 || pb.entryCount < 3 ? null : stretch(tasteSimilarity(pa, pb), TASTE_RANGE);

  const measures = [
    { score: shared, weight: WEIGHTS.shared, trust: Math.min(1, Math.min(watchedA, watchedB) / FULL_TRUST.shared) },
    { score: ratings, weight: WEIGHTS.ratings, trust: Math.min(1, rated.length / FULL_TRUST.ratings) },
    { score: taste, weight: WEIGHTS.taste, trust: Math.min(1, Math.min(pa.entryCount, pb.entryCount) / FULL_TRUST.taste) },
  ].filter((m) => m.score !== null && m.trust > 0);
  const total = measures.reduce((t, m) => t + m.weight * m.trust, 0);
  const raw = total === 0 ? null : measures.reduce((t, m) => t + m.weight * m.trust * m.score!, 0) / total;
  const percent = raw === null ? null : Math.round(100 * stretch(raw, RAW_RANGE)!);

  const show = (p: Pair) => ({ title: p.a.title, a: p.a.score, b: p.b.score });
  const bothLoved = rated
    .map((p) => ({ p, level: Math.min(relative(p.a, pa), relative(p.b, pb)) }))
    .filter((x) => x.level >= BOTH_LOVED_FROM)
    .sort((x, y) => y.level + 0.2 * y.p.rarity - (x.level + 0.2 * x.p.rarity))
    .slice(0, 5).map((x) => show(x.p));
  const disagreements = rated
    .map((p) => ({ p, gap: Math.abs(relative(p.a, pa) - relative(p.b, pb)) }))
    .filter((x) => x.gap >= DISAGREE_FROM)
    .sort((x, y) => y.gap - x.gap)
    .slice(0, 3).map((x) => show(x.p));

  const pct = (v: number | null) => (v === null ? null : Math.round(100 * v));
  return {
    percent,
    label: percent === null ? 'Not enough to compare' : LABELS.find(([from]) => percent >= from)![1],
    lowConfidence: total < 0.45,
    counts: { shared: pairs.length, ratedTogether: rated.length },
    parts: { inCommon: pct(shared), ratings: pct(ratings), taste: pct(taste) },
    bothLoved,
    disagreements,
  };
}
