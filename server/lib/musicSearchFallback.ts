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

const MB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const scoreAt = (index: number): number => Math.max(TOP_SCORE - index, 1);

/**
 * A Lidarr album search answer in the shape of a MusicBrainz release group
 * search answer
 */
export const mapLidarrAlbum = (
  album: NonNullable<LidarrSearchResult['album']>,
  index: number
): MbAlbumDetails | undefined => {
  if (!MB_ID.test(album.foreignAlbumId ?? '')) {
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
      artist && MB_ID.test(artist.foreignArtistId ?? '')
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
  if (!MB_ID.test(artist.foreignArtistId ?? '')) {
    return undefined;
  }

  return {
    id: artist.foreignArtistId,
    score: scoreAt(index),
    name: artist.artistName,
    type: artist.artistType === 'Person' ? 'Person' : 'Group',
    'sort-name': artist.sortName ?? artist.artistName,
    disambiguation: artist.disambiguation || undefined,
  };
};

/**
 * Searches albums and artists through the default Lidarr server, for when
 * MusicBrainz cannot answer a search. Undefined when there is no Lidarr
 * server or it cannot answer either.
 */
export const searchLidarrMetadata = async (
  query: string
): Promise<
  { albums: MbAlbumDetails[]; artists: MbArtistDetails[] } | undefined
> => {
  const settings = getSettings();
  const server =
    settings.lidarr.find((lidarr) => lidarr.isDefault) ?? settings.lidarr[0];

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
