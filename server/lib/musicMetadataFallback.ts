import { UUID_REGEX } from '@server/api/musicbrainz';
import type {
  MbArtist,
  MbArtistCredit,
  MbGenre,
  MbMedium,
  MbRelation,
  MbRelease,
  MbReleaseGroup,
} from '@server/api/musicbrainz/interfaces';
import type {
  LidarrAlbumMetadata,
  LidarrArtistMetadata,
  LidarrLink,
  LidarrTrack,
} from '@server/api/servarr/lidarr';
import LidarrAPI from '@server/api/servarr/lidarr';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';

// The release group types an artist page lists from MusicBrainz
const DISCOGRAPHY_TYPES = new Set(['album', 'ep', 'single']);

/**
 * An album read from Lidarr while MusicBrainz cannot answer, in the shapes
 * MusicBrainz answers with
 */
export interface LidarrAlbumFallback {
  releaseGroup: MbReleaseGroup;
  // Only when Lidarr could list the tracks: it holds them just for albums in
  // its library, of the release it picked
  release?: MbRelease;
}

/**
 * An artist read from Lidarr while MusicBrainz cannot answer, in the shapes
 * MusicBrainz answers with
 */
export interface LidarrArtistFallback {
  artist: MbArtist;
  // The description Lidarr's metadata service has of the artist
  overview?: string;
  // The albums Lidarr could name, which is not the whole discography: the
  // albums of its library when the artist is in it, and what an album search
  // for the artist's name finds
  releaseGroups: MbReleaseGroup[];
}

const errorMessage = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/**
 * A client for the default Lidarr server, which is the one music is looked
 * up through. Undefined when no server is the default.
 */
const getDefaultLidarr = (): LidarrAPI | undefined => {
  const server = getSettings().lidarr.find((lidarr) => lidarr.isDefault);

  if (!server?.hostname) {
    return undefined;
  }

  return new LidarrAPI({
    apiKey: server.apiKey,
    url: LidarrAPI.buildUrl(server, '/api/v1'),
  });
};

// Lidarr lists genres by name only, in its own order
const mapGenres = (genres: string[] = []): MbGenre[] =>
  genres.map((name) => ({ name, count: 0 }));

const mapLinks = (links: LidarrLink[] = []): MbRelation[] =>
  links
    .filter((link) => link.url)
    .map((link) => ({
      type: link.name,
      url: { id: '', resource: link.url },
    }));

const mapArtistCredit = (
  artist: LidarrArtistMetadata | undefined
): MbArtistCredit[] =>
  artist && UUID_REGEX.test(artist.foreignArtistId ?? '')
    ? [
        {
          name: artist.artistName,
          artist: {
            id: artist.foreignArtistId,
            name: artist.artistName,
            'sort-name': artist.sortName ?? artist.artistName,
            type: artist.artistType ?? undefined,
          },
        },
      ]
    : [];

/**
 * A Lidarr album in the shape of a MusicBrainz release group, under the same
 * MusicBrainz ID. `artist` credits an album Lidarr lists without its artist.
 */
export const mapLidarrAlbumMetadata = (
  album: LidarrAlbumMetadata,
  artist?: LidarrArtistMetadata
): MbReleaseGroup | undefined => {
  if (!UUID_REGEX.test(album.foreignAlbumId ?? '')) {
    return undefined;
  }

  return {
    id: album.foreignAlbumId,
    title: album.title,
    disambiguation: album.disambiguation || undefined,
    'primary-type': album.albumType || undefined,
    'secondary-types': album.secondaryTypes ?? [],
    'first-release-date': album.releaseDate?.slice(0, 10) ?? '',
    'artist-credit': mapArtistCredit(album.artist ?? artist),
    genres: mapGenres(album.genres),
    relations: mapLinks(album.links),
  };
};

/**
 * A Lidarr artist in the shape of a MusicBrainz artist, under the same
 * MusicBrainz ID. Lidarr does not tell the country, area or dates of an
 * artist, so those are left out.
 */
export const mapLidarrArtistMetadata = (
  artist: LidarrArtistMetadata
): MbArtist | undefined => {
  if (!UUID_REGEX.test(artist.foreignArtistId ?? '')) {
    return undefined;
  }

  return {
    id: artist.foreignArtistId,
    name: artist.artistName,
    'sort-name': artist.sortName ?? artist.artistName,
    type: artist.artistType ?? undefined,
    disambiguation: artist.disambiguation || undefined,
    'life-span': { ended: artist.ended ?? false },
    genres: mapGenres(artist.genres),
    relations: mapLinks(artist.links),
  };
};

/**
 * The tracks Lidarr holds of an album as a MusicBrainz release. Lidarr does
 * not say which release they are of, so the release has no ID.
 */
export const mapLidarrTracks = (
  title: string,
  tracks: LidarrTrack[]
): MbRelease => {
  const byMedium = new Map<number, LidarrTrack[]>();

  for (const track of tracks) {
    const medium = track.mediumNumber ?? 1;
    byMedium.set(medium, [...(byMedium.get(medium) ?? []), track]);
  }

  const media: MbMedium[] = [...byMedium.entries()]
    .sort(([a], [b]) => a - b)
    .map(([position, mediumTracks]) => {
      const ordered = [...mediumTracks].sort(
        (a, b) => (a.absoluteTrackNumber ?? 0) - (b.absoluteTrackNumber ?? 0)
      );

      return {
        position,
        'track-count': ordered.length,
        tracks: ordered.map((track, index) => ({
          id: track.foreignTrackId ?? '',
          number: track.trackNumber ?? String(index + 1),
          position: index + 1,
          title: track.title,
          length: track.duration || null,
          recording: {
            id: track.foreignRecordingId ?? '',
            title: track.title,
          },
        })),
      };
    });

  return { id: '', title, media };
};

/**
 * An album by its MusicBrainz release group ID, read from the default Lidarr
 * server for when MusicBrainz cannot answer. Nothing is added to Lidarr.
 *
 * Undefined when there is no default Lidarr server, it cannot answer either,
 * or its metadata service has no such album. None of those say the album
 * does not exist, so the caller answers with what MusicBrainz failed with.
 */
export const getLidarrAlbum = async (
  mbId: string
): Promise<LidarrAlbumFallback | undefined> => {
  const lidarr = getDefaultLidarr();

  if (!lidarr) {
    return undefined;
  }

  try {
    const album = await lidarr.lookupAlbum(mbId);
    const releaseGroup = album && mapLidarrAlbumMetadata(album);

    if (!album || !releaseGroup) {
      return undefined;
    }

    // An album outside the library has no tracks in Lidarr: it is not added
    // to read them
    const tracks = album.id
      ? await lidarr.getAlbumTracks(album.id).catch((e) => {
          logger.debug('Lidarr could not list the tracks of an album', {
            label: 'Music',
            mbId,
            errorMessage: errorMessage(e),
          });
          return [];
        })
      : [];

    return {
      releaseGroup,
      release:
        tracks.length > 0 ? mapLidarrTracks(album.title, tracks) : undefined,
    };
  } catch (e) {
    logger.warn('Lidarr could not look up an album either', {
      label: 'Music',
      mbId,
      errorMessage: errorMessage(e),
    });
    return undefined;
  }
};

/**
 * The albums Lidarr can name of an artist, whether or not the artist is in
 * its library. Lidarr has no listing of every album of an artist it does not
 * hold, so this is what it has: the albums of its library (as its metadata
 * profile selects them) and the albums a search for the artist's name finds.
 */
const getLidarrReleaseGroups = async (
  lidarr: LidarrAPI,
  artist: LidarrArtistMetadata
): Promise<MbReleaseGroup[]> => {
  const [library, found] = await Promise.allSettled([
    artist.id ? lidarr.getArtistAlbumMetadata(artist.id) : [],
    lidarr.lookupAlbums(artist.artistName),
  ]);
  const releaseGroups = new Map<string, MbReleaseGroup>();

  for (const answer of [library, found]) {
    if (answer.status === 'rejected') {
      logger.debug('Lidarr could not list albums of an artist', {
        label: 'Music',
        artistId: artist.foreignArtistId,
        errorMessage: errorMessage(answer.reason),
      });
    }
  }

  if (library.status === 'fulfilled') {
    for (const album of library.value) {
      const releaseGroup = mapLidarrAlbumMetadata(album, artist);

      if (releaseGroup) {
        releaseGroups.set(releaseGroup.id, releaseGroup);
      }
    }
  }

  if (found.status === 'fulfilled') {
    for (const album of found.value) {
      // A search also answers with albums of other artists
      if (
        album.artist?.foreignArtistId?.toLowerCase() !==
        artist.foreignArtistId.toLowerCase()
      ) {
        continue;
      }

      const releaseGroup = mapLidarrAlbumMetadata(album);

      if (releaseGroup && !releaseGroups.has(releaseGroup.id)) {
        releaseGroups.set(releaseGroup.id, releaseGroup);
      }
    }
  }

  return [...releaseGroups.values()].filter((releaseGroup) =>
    DISCOGRAPHY_TYPES.has((releaseGroup['primary-type'] ?? '').toLowerCase())
  );
};

/**
 * An artist by its MusicBrainz ID with the albums Lidarr can name, read from
 * the default Lidarr server for when MusicBrainz cannot answer. Nothing is
 * added to Lidarr.
 *
 * Undefined when there is no default Lidarr server, it cannot answer either,
 * or its metadata service has no such artist. None of those say the artist
 * does not exist, so the caller answers with what MusicBrainz failed with.
 */
export const getLidarrArtist = async (
  mbId: string
): Promise<LidarrArtistFallback | undefined> => {
  const lidarr = getDefaultLidarr();

  if (!lidarr) {
    return undefined;
  }

  try {
    const lidarrArtist = await lidarr.lookupArtist(mbId);
    const artist = lidarrArtist && mapLidarrArtistMetadata(lidarrArtist);

    if (!lidarrArtist || !artist) {
      return undefined;
    }

    return {
      artist,
      overview: lidarrArtist.overview?.trim() || undefined,
      releaseGroups: await getLidarrReleaseGroups(lidarr, lidarrArtist),
    };
  } catch (e) {
    logger.warn('Lidarr could not look up an artist either', {
      label: 'Music',
      mbId,
      errorMessage: errorMessage(e),
    });
    return undefined;
  }
};
