import ListenBrainzAPI from '@server/api/listenbrainz';
import MusicBrainz, { describeMusicBrainzError } from '@server/api/musicbrainz';
import type {
  MbArtist,
  MbReleaseGroup,
} from '@server/api/musicbrainz/interfaces';
import TheAudioDb from '@server/api/theaudiodb';
import { FollowType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import MetadataAlbum from '@server/entity/MetadataAlbum';
import {
  DISCOGRAPHY_RELEASE_GROUP_PAGES,
  getArtistReleaseGroups,
} from '@server/lib/catalogs';
import type { LidarrArtistFallback } from '@server/lib/musicMetadataFallback';
import { getLidarrArtist } from '@server/lib/musicMetadataFallback';
import { isOnUserWatchlist } from '@server/lib/watchlistStatus';
import logger from '@server/logger';
import { mapAlbumResult, mapArtistDetails } from '@server/models/Music';
import type { ArtistResult } from '@server/models/Search';
import { Router } from 'express';
import { In } from 'typeorm';

const artistRoutes = Router();

// Similar artists shown on an artist page, so their images are looked up
// for one row of cards at most
const SIMILAR_ARTISTS_COUNT = 20;

const MBID_REGEX =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/**
 * Groups a release group the way MusicBrainz shows discographies: by its
 * first secondary type (Live, Compilation...) and otherwise by primary type
 */
export const getReleaseGroupType = (releaseGroup: MbReleaseGroup): string =>
  releaseGroup['secondary-types']?.[0] ??
  releaseGroup['primary-type'] ??
  'Other';

// Newest first, undated release groups last
const byReleaseDate = (a: MbReleaseGroup, b: MbReleaseGroup) =>
  (b['first-release-date'] ?? '').localeCompare(a['first-release-date'] ?? '');

interface ArtistCatalog {
  artist: MbArtist;
  releaseGroups: MbReleaseGroup[];
  total: number;
  // Set when MusicBrainz could not answer and Lidarr did
  lidarrArtist?: LidarrArtistFallback;
}

/**
 * An artist and its release groups from MusicBrainz. While MusicBrainz
 * cannot answer either of them, both are read from the default Lidarr
 * server's metadata lookup instead, under the same ids. Lidarr names only
 * some of the albums of an artist, so that list is not the whole discography.
 */
const getArtistCatalog = async (
  musicbrainz: MusicBrainz,
  artistId: string,
  maxPages?: number
): Promise<ArtistCatalog> => {
  try {
    const artist = await musicbrainz.getArtist({ artistId });

    return {
      artist,
      ...(await getArtistReleaseGroups(musicbrainz, artist.id, maxPages)),
    };
  } catch (e) {
    // An artist MusicBrainz does not have stays not found. Any other failure
    // says nothing about the artist, so Lidarr is asked for it.
    const lidarrArtist =
      describeMusicBrainzError(e, 'artist').status === 404
        ? undefined
        : await getLidarrArtist(artistId);

    if (!lidarrArtist) {
      throw e;
    }

    logger.info('MusicBrainz could not answer, artist read from Lidarr', {
      label: 'API',
      errorMessage: e.message,
      artistId,
    });

    return {
      artist: lidarrArtist.artist,
      releaseGroups: lidarrArtist.releaseGroups,
      total: lidarrArtist.releaseGroups.length,
      lidarrArtist,
    };
  }
};

// What an answer read from Lidarr adds, so its list of albums is not taken
// for the whole discography
const lidarrAnswer = {
  metadataSource: 'lidarr',
  releaseGroupsIncomplete: true,
} as const;

/**
 * Artist details and discography, by MusicBrainz artist id
 */
artistRoutes.get<{ id: string }>('/:id', async (req, res, next) => {
  if (!MBID_REGEX.test(req.params.id)) {
    return next({ status: 404, message: 'Artist not found.' });
  }

  const musicbrainz = new MusicBrainz();
  const theAudioDb = new TheAudioDb();

  try {
    const { artist, releaseGroups, total, lidarrArtist } =
      await getArtistCatalog(musicbrainz, req.params.id);

    releaseGroups.sort(byReleaseDate);

    const releaseGroupIds = releaseGroups.map(
      (releaseGroup) => releaseGroup.id
    );

    const [media, albumMetadata, artistImages, extract] = await Promise.all([
      Media.getRelatedMusic(releaseGroupIds),
      releaseGroupIds.length > 0
        ? getRepository(MetadataAlbum).find({
            where: { mbAlbumId: In(releaseGroupIds) },
            select: ['mbAlbumId', 'caaUrl'],
          })
        : [],
      theAudioDb.getArtistImages(artist.id).catch(() => null),
      // MusicBrainz is not asked for more while it is not answering
      lidarrArtist
        ? null
        : musicbrainz
            .getArtistWikipediaExtract({
              artistMbid: artist.id,
              language: req.locale,
            })
            .catch(() => null),
    ]);

    // MusicBrainz serves the Wikipedia extract from its website, which can
    // sit behind a browser check. TheAudioDB has the same text as a fallback,
    // without a Wikipedia link, and after it the description Lidarr has.
    let wikipedia = extract;

    if (!wikipedia) {
      const biography =
        (await theAudioDb
          .getArtistBiography(artist.id, req.locale)
          .catch(() => null)) ?? lidarrArtist?.overview;
      wikipedia = biography
        ? { title: artist.name, url: '', content: biography }
        : null;
    }

    const onUserWatchlist = await isOnUserWatchlist(
      req.user,
      FollowType.ARTIST,
      artist.id
    );

    const mediaMap = new Map(media.map((m) => [m.mbId, m]));
    const coverMap = new Map(
      albumMetadata.map((metadata) => [metadata.mbAlbumId, metadata.caaUrl])
    );

    const typeCounts = releaseGroups.reduce<Record<string, number>>(
      (counts, releaseGroup) => {
        const type = getReleaseGroupType(releaseGroup);
        counts[type] = (counts[type] ?? 0) + 1;
        return counts;
      },
      {}
    );

    return res.status(200).json({
      ...mapArtistDetails(artist),
      wikipedia,
      artistThumb: artistImages?.artistThumb ?? null,
      artistBackdrop: artistImages?.artistBackground ?? null,
      releaseGroups: releaseGroups.map((releaseGroup) =>
        mapAlbumResult(
          releaseGroup,
          mediaMap.get(releaseGroup.id),
          coverMap.get(releaseGroup.id)
        )
      ),
      typeCounts,
      totalReleaseGroups: total,
      ...(lidarrArtist ? lidarrAnswer : {}),
      onUserWatchlist,
    });
  } catch (e) {
    logger.warn('Something went wrong retrieving artist', {
      label: 'API',
      errorMessage: e.message,
      artistId: req.params.id,
    });
    return next(describeMusicBrainzError(e, 'artist'));
  }
});

/**
 * The whole discography of an artist, for requesting it in one go. The
 * artist page reads only the first pages of release groups.
 */
artistRoutes.get<{ id: string }>('/:id/discography', async (req, res, next) => {
  if (!MBID_REGEX.test(req.params.id)) {
    return next({ status: 404, message: 'Artist not found.' });
  }

  const musicbrainz = new MusicBrainz();

  try {
    const { artist, releaseGroups, total, lidarrArtist } =
      await getArtistCatalog(
        musicbrainz,
        req.params.id,
        DISCOGRAPHY_RELEASE_GROUP_PAGES
      );

    // Lidarr naming no album of the artist does not mean there is none, so
    // the answer is that MusicBrainz could not be asked
    if (lidarrArtist && releaseGroups.length === 0) {
      return next({
        status: 503,
        message:
          'MusicBrainz is not answering right now and Lidarr could not list the albums of this artist, so this discography could not be loaded. Try again in a minute.',
      });
    }

    releaseGroups.sort(byReleaseDate);

    const media = await Media.getRelatedMusic(
      releaseGroups.map((releaseGroup) => releaseGroup.id)
    );
    const mediaMap = new Map(media.map((m) => [m.mbId, m]));

    return res.status(200).json({
      artistId: artist.id,
      artistName: artist.name,
      releaseGroups: releaseGroups.map((releaseGroup) =>
        mapAlbumResult(releaseGroup, mediaMap.get(releaseGroup.id))
      ),
      totalReleaseGroups: total,
      ...(lidarrArtist ? lidarrAnswer : {}),
    });
  } catch (e) {
    logger.warn('Something went wrong retrieving artist discography', {
      label: 'API',
      errorMessage: e.message,
      artistId: req.params.id,
    });
    return next(describeMusicBrainzError(e, 'discography'));
  }
});

/**
 * Artists similar to an artist, from ListenBrainz, with their images. An
 * empty list when ListenBrainz cannot be reached, so the artist page just
 * leaves the row out.
 */
artistRoutes.get<{ id: string }>('/:id/similar', async (req, res, next) => {
  if (!MBID_REGEX.test(req.params.id)) {
    return next({ status: 404, message: 'Artist not found.' });
  }

  try {
    const similar = (
      await new ListenBrainzAPI().getSimilarArtists(
        req.params.id.toLowerCase(),
        SIMILAR_ARTISTS_COUNT
      )
    )
      .filter((artist) => MBID_REGEX.test(artist.mbid))
      .slice(0, SIMILAR_ARTISTS_COUNT);
    // Kept in the database once looked up, so only new artists are fetched
    const images = await new TheAudioDb().batchGetArtistImages(
      similar.map((artist) => artist.mbid)
    );

    return res.status(200).json({
      results: similar.map(
        (artist): ArtistResult => ({
          id: artist.mbid,
          mediaType: 'artist',
          name: artist.name,
          type: artist.type,
          disambiguation: artist.comment,
          artistThumb: images[artist.mbid]?.artistThumb ?? null,
          artistBackdrop: images[artist.mbid]?.artistBackground ?? null,
        })
      ),
    });
  } catch (e) {
    logger.debug('Could not retrieve similar artists', {
      label: 'API',
      errorMessage: e.message,
      artistId: req.params.id,
    });
    return res.status(200).json({ results: [] });
  }
});

export default artistRoutes;
