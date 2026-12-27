import { UUID_REGEX } from '@server/api/musicbrainz';
import type {
  MbAlbumDetails,
  MbArtistDetails,
} from '@server/api/musicbrainz/interfaces';
import type { LidarrSearchResult } from '@server/api/servarr/lidarr';
import LidarrAPI from '@server/api/servarr/lidarr';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';

// Lidarr's /search answers in its own best-first order without a score.
// Results are scored from this down by position so the music ranking keeps
// that order among results it does not otherwise prefer.
const TOP_SCORE = 100;

// How long a Lidarr search answer is kept: MusicBrainz refuses searches for
// minutes at a time, so the same search typed again (or asked by the combined
// search and then the music filter) does not wait on both services again.
const FALLBACK_TTL_MS = 15 * 60_000;
// Answers kept at most; the oldest is dropped first
const FALLBACK_CACHE_SIZE = 200;

export interface MusicSearchFallback {
  albums: MbAlbumDetails[];
  artists: MbArtistDetails[];
}

const fallbackCache = new Map<
  string,
  { until: number; answer: Promise<MusicSearchFallback | undefined> }
>();

export const resetMusicSearchFallbackCache = (): void => {
  fallbackCache.clear();
};

const scoreAt = (index: number): number => Math.max(TOP_SCORE - index, 1);

/**
 * A Lidarr album search answer in the shape of a MusicBrainz release group
 * search answer
 */
export const mapLidarrAlbum = (
  album: NonNullable<LidarrSearchResult['album']>,
  index: number
): MbAlbumDetails | undefined => {
  if (!UUID_REGEX.test(album.foreignAlbumId ?? '')) {
    return undefined;
  }

  const artist = album.artist;

  return {
    id: album.foreignAlbumId,
    score: scoreAt(index),
    title: album.title,
    'primary-type': album.albumType as MbAlbumDetails['primary-type'],
    'secondary-types': album.secondaryTypes ?? [],
    'first-release-date': album.releaseDate?.slice(0, 10) ?? '',
    'artist-credit':
      artist && UUID_REGEX.test(artist.foreignArtistId ?? '')
        ? [
            {
              name: artist.artistName,
              artist: {
                id: artist.foreignArtistId,
                name: artist.artistName,
                'sort-name':
                  (artist.sortName as string | undefined) ?? artist.artistName,
              },
            },
          ]
        : [],
  };
};

/**
 * A Lidarr artist search answer in the shape of a MusicBrainz artist search
 * answer
 */
export const mapLidarrArtist = (
  artist: NonNullable<LidarrSearchResult['artist']>,
  index: number
): MbArtistDetails | undefined => {
  if (!UUID_REGEX.test(artist.foreignArtistId ?? '')) {
    return undefined;
  }

  return {
    id: artist.foreignArtistId,
    score: scoreAt(index),
    name: artist.artistName,
    // Lidarr names more types than the two MusicBrainz searches are typed
    // with (Orchestra, Choir, Character, Other); they are shown as they are
    type: (artist.artistType || 'Group') as MbArtistDetails['type'],
    'sort-name': artist.sortName ?? artist.artistName,
    disambiguation: artist.disambiguation || undefined,
  };
};

const askLidarr = async (
  query: string
): Promise<MusicSearchFallback | undefined> => {
  const server = getSettings().lidarr.find((lidarr) => lidarr.isDefault);

  if (!server?.hostname) {
    return undefined;
  }

  try {
    const lidarr = new LidarrAPI({
      apiKey: server.apiKey,
      url: LidarrAPI.buildUrl(server, '/api/v1'),
    });
    const results = await lidarr.search(query);

    const albums: MbAlbumDetails[] = [];
    const artists: MbArtistDetails[] = [];

    results.forEach((result, index) => {
      if (result.album) {
        const album = mapLidarrAlbum(result.album, index);
        if (album) {
          albums.push(album);
        }
      } else if (result.artist) {
        const artist = mapLidarrArtist(result.artist, index);
        if (artist) {
          artists.push(artist);
        }
      }
    });

    return { albums, artists };
  } catch (e) {
    logger.warn('Lidarr search failed', {
      label: 'Search',
      query,
      errorMessage: e instanceof Error ? e.message : String(e),
    });
    return undefined;
  }
};

/**
 * Searches albums and artists through the default Lidarr server, for when
 * MusicBrainz cannot answer a search. Undefined when there is no default
 * Lidarr server or it cannot answer either. An answer that found something
 * is kept for a while; an empty or failed one is asked again.
 */
export const searchLidarrMetadata = (
  query: string
): Promise<MusicSearchFallback | undefined> => {
  const key = query.trim().toLowerCase();
  const cached = fallbackCache.get(key);

  if (cached && cached.until > Date.now()) {
    return cached.answer;
  }

  const entry = {
    until: Date.now() + FALLBACK_TTL_MS,
    answer: askLidarr(query).then((answer) => {
      if (!answer || answer.albums.length + answer.artists.length === 0) {
        // Only while it is still this search's entry
        if (fallbackCache.get(key) === entry) {
          fallbackCache.delete(key);
        }
      }

      return answer;
    }),
  };

  fallbackCache.delete(key);
  fallbackCache.set(key, entry);

  if (fallbackCache.size > FALLBACK_CACHE_SIZE) {
    const oldest = fallbackCache.keys().next().value;

    if (oldest !== undefined) {
      fallbackCache.delete(oldest);
    }
  }

  return entry.answer;
};
