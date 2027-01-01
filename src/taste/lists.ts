// Reads a public anime list from MyAnimeList or AniList, the way Media Santa
// does (mal-list.ts and taste-data.ts).

import type { TasteEntry, WatchStatus } from './compare';
import { sleep } from '../util';

export type Site = 'mal' | 'anilist';
export interface ListRef { site: Site; username: string }

export type TasteList =
  | { status: 'ok'; entries: TasteEntry[] }
  | { status: 'not-found' | 'private' | 'unavailable' };

export const SITE_NAMES: Record<Site, string> = { mal: 'MyAnimeList', anilist: 'AniList' };

const TIMEOUT_MS = 8000;
const NAMES: Record<Site, RegExp> = { mal: /^[A-Za-z0-9_-]{2,16}$/, anilist: /^[A-Za-z0-9_]{2,20}$/ };

/** A profile or list link from either site. */
export function parseListLink(raw: string): ListRef | null {
  const m = /^(?:https?:\/\/)?(?:www\.)?(myanimelist\.net\/(?:profile|animelist)|anilist\.co\/user)\/([^/?#\s]+)/i
    .exec(raw.trim());
  if (!m) return null;
  const site: Site = m[1]!.toLowerCase().startsWith('anilist') ? 'anilist' : 'mal';
  return NAMES[site].test(m[2]!) ? { site, username: m[2]! } : null;
}

export const listLink = (r: ListRef): string =>
  r.site === 'mal' ? `https://myanimelist.net/profile/${r.username}` : `https://anilist.co/user/${r.username}`;

const MAL_STATUS: Record<string, WatchStatus> = {
  watching: 'watching', completed: 'completed', on_hold: 'on_hold', dropped: 'dropped', plan_to_watch: 'planning',
};
const MAL_PAGES = 3; // 1,000 shows each

interface MalRow {
  node: { id: number; title: string; alternative_titles?: { en?: string }; genres?: { name: string }[] };
  list_status?: { status?: string; score?: number };
}

async function readMal(username: string, clientId: string | null): Promise<TasteList> {
  if (!clientId) return { status: 'unavailable' };
  const entries: TasteEntry[] = [];
  for (let page = 0; page < MAL_PAGES; page += 1) {
    const q = new URLSearchParams({
      fields: 'list_status,alternative_titles,genres', limit: '1000', offset: String(page * 1000), nsfw: 'true',
    });
    const res = await fetch(`https://api.myanimelist.net/v2/users/${encodeURIComponent(username)}/animelist?${q}`, {
      headers: { 'X-MAL-CLIENT-ID': clientId, accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 404) return { status: 'not-found' };
    if (res.status === 403) return { status: 'private' };
    if (!res.ok) return { status: 'unavailable' };
    const body = await res.json() as { data?: MalRow[]; paging?: { next?: string } };
    for (const row of body.data ?? []) {
      const status = MAL_STATUS[row.list_status?.status ?? ''];
      if (!status) continue;
      entries.push({
        title: row.node.alternative_titles?.en || row.node.title,
        anilistId: null, malId: row.node.id, status,
        score: row.list_status?.score ?? 0,
        genres: (row.node.genres ?? []).map((g) => g.name),
        tags: [], popularity: null,
      });
    }
    if (!body.paging?.next) break;
  }
  return { status: 'ok', entries };
}

const ANILIST_STATUS: Record<string, WatchStatus> = {
  CURRENT: 'watching', REPEATING: 'watching', COMPLETED: 'completed',
  PAUSED: 'on_hold', DROPPED: 'dropped', PLANNING: 'planning',
};
const CAST_TAGS = new Set([
  'Male Protagonist', 'Female Protagonist', 'Primarily Male Cast', 'Primarily Female Cast',
  'Primarily Adult Cast', 'Primarily Teen Cast', 'Primarily Child Cast', 'Ensemble Cast',
]);

const ANILIST_QUERY = `query ($name: String, $chunk: Int) {
  MediaListCollection(userName: $name, type: ANIME, chunk: $chunk, perChunk: 500) {
    hasNextChunk
    lists { isCustomList entries { status score(format: POINT_10) media {
      id idMal popularity genres title { english romaji } tags { name rank isMediaSpoiler }
    } } }
  }
}`;

interface AniEntry {
  status: string;
  score: number | null;
  media: {
    id: number; idMal: number | null; popularity: number | null; genres: string[] | null;
    title: { english: string | null; romaji: string | null };
    tags: { name: string; rank: number; isMediaSpoiler: boolean }[] | null;
  };
}
interface AniCollection {
  hasNextChunk: boolean;
  lists: { isCustomList: boolean; entries: AniEntry[] }[];
}

async function readAnilist(username: string): Promise<TasteList> {
  const lists: AniCollection['lists'] = [];
  for (let chunk = 1; chunk <= 5; chunk += 1) {
    let res: Response | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      res = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'AnimeExchangeBot/1.0' },
        body: JSON.stringify({ query: ANILIST_QUERY, variables: { name: username, chunk } }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const wait = Number(res.headers.get('retry-after'));
      if (res.status !== 429 || attempt > 0 || !(wait <= 8)) break;
      await sleep(wait * 1000);
    }
    if (res!.status === 404) {
      const body = await res!.json().catch(() => null) as { errors?: { message?: string }[] } | null;
      return { status: /private/i.test(body?.errors?.[0]?.message ?? '') ? 'private' : 'not-found' };
    }
    if (!res!.ok) return { status: 'unavailable' };
    const found = (await res!.json() as { data?: { MediaListCollection?: AniCollection } }).data?.MediaListCollection;
    if (!found) break;
    lists.push(...found.lists);
    if (!found.hasNextChunk) break;
  }
  // A show can repeat in custom lists; keep it once, normal lists first.
  const entries = new Map<number, TasteEntry>();
  for (const list of [...lists].sort((a, b) => Number(a.isCustomList) - Number(b.isCustomList))) {
    for (const { status, score, media } of list.entries) {
      const s = ANILIST_STATUS[status];
      if (!s || entries.has(media.id)) continue;
      entries.set(media.id, {
        title: media.title.english || media.title.romaji || 'Untitled',
        anilistId: media.id, malId: media.idMal, status: s, score: score ?? 0,
        genres: media.genres ?? [],
        tags: (media.tags ?? []).filter((t) => !t.isMediaSpoiler && t.rank >= 30 && !CAST_TAGS.has(t.name))
          .map(({ name, rank }) => ({ name, rank })),
        popularity: media.popularity,
      });
    }
  }
  return { status: 'ok', entries: [...entries.values()] };
}

export async function fetchList(ref: ListRef, malClientId: string | null): Promise<TasteList> {
  try {
    return ref.site === 'mal' ? await readMal(ref.username, malClientId) : await readAnilist(ref.username);
  } catch (e) {
    console.error(`${ref.site} list read failed`, e);
    return { status: 'unavailable' };
  }
}
