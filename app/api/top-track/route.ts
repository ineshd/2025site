import {NextResponse} from "next/server";
import {englishDataset, englishRecommendedTransformers, RegExpMatcher} from "obscenity";

// Returns only the most played clean track (title + artist) of the last 7 days
// from ListenBrainz. The username (and optional token) stay server-side in env
// vars, and nothing that identifies the account (username, profile URL) is
// passed through to the client.
const CACHE_S = 2 * 60 * 60;
const WINDOW_S = 7 * 24 * 60 * 60;
// Listens per request (the API's maximum) and how many pages to walk back.
const PAGE_SIZE = 1000;
const MAX_PAGES = 5;
// ListenBrainz sometimes answers with a "verifying your browser" page; a plain,
// non-browser user agent gets through far more often, and a retry usually does.
const USER_AGENT = "ineshd.com-top-track/1.0";
const ATTEMPTS = 3;

// Profanity matching comes from the obscenity package (its word list and
// leetspeak handling live in node_modules, not this repo). It errs strict, which
// only skips to the next track; the safe direction for a résumé site.
const matcher = new RegExpMatcher({...englishDataset.build(), ...englishRecommendedTransformers});
const isExplicit = (text: string) => matcher.hasMatch(text);

type Track = { title: string; artist: string };
type Listen = {
    listened_at?: number;
    track_metadata?: {
        track_name?: string;
        artist_name?: string;
        mbid_mapping?: {
            recording_mbid?: string;
            recording_name?: string;
            artists?: { artist_credit_name?: string; join_phrase?: string }[];
        };
    };
};
type ListensResponse = { payload?: { listens?: Listen[] } };

// Last good answer, kept per function instance so a challenge page or outage
// shows the previous track instead of nothing.
let lastGood: Track | null = null;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchListens(url: string, headers: Record<string, string>): Promise<Listen[] | undefined> {
    for (let i = 0; i < ATTEMPTS; i++) {
        if (i) await sleep(400 * i);
        const res = await fetch(url, {headers, cache: "no-store"});
        if (res.ok && res.headers.get("content-type")?.includes("application/json")) {
            const data: ListensResponse = await res.json();
            return data.payload?.listens ?? [];
        }
    }
    return undefined;
}

// One play's track, preferring MusicBrainz's cleaned-up names and id (so
// "Song - Remastered" and "Song" scrobbles count together) over the raw ones.
function identify(listen: Listen): (Track & { key: string }) | null {
    const meta = listen.track_metadata;
    const mapped = meta?.mbid_mapping;
    const mappedArtist = mapped?.artists?.map((a) => `${a.artist_credit_name ?? ""}${a.join_phrase ?? ""}`).join("").trim();
    const title = mapped?.recording_name || meta?.track_name;
    const artist = mappedArtist || meta?.artist_name;
    if (!title || !artist) return null;
    const key = mapped?.recording_mbid ?? `${title.toLowerCase()}\u0000${artist.toLowerCase()}`;
    return {title, artist, key};
}

async function fetchTopTrack(user: string, token?: string): Promise<Track | null | undefined> {
    const headers: Record<string, string> = {"User-Agent": USER_AGENT};
    if (token) headers.Authorization = `Token ${token}`;

    const cutoff = Math.floor(Date.now() / 1000) - WINDOW_S;
    const plays = new Map<string, Track & { count: number }>();
    let maxTs: number | undefined;

    // Listens come newest first; walk back a page at a time until the cutoff.
    for (let page = 0; page < MAX_PAGES; page++) {
        const params = new URLSearchParams({count: String(PAGE_SIZE)});
        if (maxTs) params.set("max_ts", String(maxTs));
        const listens = await fetchListens(
            `https://api.listenbrainz.org/1/user/${encodeURIComponent(user)}/listens?${params}`, headers);
        if (!listens) return undefined;

        let reachedCutoff = listens.length < PAGE_SIZE;
        for (const listen of listens) {
            const at = listen.listened_at ?? 0;
            if (at < cutoff) {
                reachedCutoff = true;
                break;
            }
            maxTs = at;
            const track = identify(listen);
            if (!track) continue;
            const entry = plays.get(track.key);
            if (entry) entry.count++;
            else plays.set(track.key, {title: track.title, artist: track.artist, count: 1});
        }
        if (reachedCutoff) break;
    }

    // Most played first; ties keep the more recently played track (Map keeps
    // first-seen order, which is newest first, and the sort is stable).
    const top = [...plays.values()]
        .sort((a, b) => b.count - a.count)
        .find((t) => !isExplicit(t.title) && !isExplicit(t.artist));
    return top ? {title: top.title, artist: top.artist} : null;
}

export async function GET() {
    const user = process.env.LISTENBRAINZ_USERNAME;
    if (!user) return NextResponse.json({track: null});

    let track: Track | null | undefined;
    try {
        track = await fetchTopTrack(user, process.env.LISTENBRAINZ_TOKEN);
    } catch {
        track = undefined;
    }

    if (track === undefined) {
        // Upstream failed: serve the last known track, but don't let the CDN
        // hold onto it, so the next request tries again.
        return NextResponse.json({track: lastGood}, {headers: {"Cache-Control": "no-store"}});
    }
    lastGood = track;
    return NextResponse.json(
        {track},
        {headers: {"Cache-Control": `public, s-maxage=${CACHE_S}, stale-while-revalidate=${CACHE_S}`}},
    );
}
