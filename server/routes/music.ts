import CoverArtArchive, { getLargeCoverUrl } from '@server/api/coverartarchive';
import MusicBrainz, { describeMusicBrainzError } from '@server/api/musicbrainz';
import type {
  MbRelease,
  MbReleaseGroup,
} from '@server/api/musicbrainz/interfaces';
import TheAudioDb from '@server/api/theaudiodb';
import { MediaType } from '@server/constants/media';
import Media from '@server/entity/Media';
import type { LidarrAlbumFallback } from '@server/lib/musicMetadataFallback';
import { getLidarrAlbum } from '@server/lib/musicMetadataFallback';
import { isOnUserWatchlist } from '@server/lib/watchlistStatus';
import logger from '@server/logger';
import {
  mapMusicDetails,
  pickRepresentativeRelease,
} from '@server/models/Music';
import { Router } from 'express';

const musicRoutes = Router();

const MBID_REGEX =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/**
 * Album details, by MusicBrainz release group id. While MusicBrainz cannot
 * answer, the album is read from the default Lidarr server's metadata lookup
 * instead, under the same id and with the same request status.
 */
musicRoutes.get<{ id: string }>('/:id', async (req, res, next) => {
  if (!MBID_REGEX.test(req.params.id)) {
    return next({ status: 404, message: 'Album not found.' });
  }

  const musicbrainz = new MusicBrainz();
  const coverArtArchive = new CoverArtArchive();
  const theAudioDb = new TheAudioDb();

  try {
    let releaseGroup: MbReleaseGroup;
    // Set when MusicBrainz could not answer and Lidarr did
    let lidarrAlbum: LidarrAlbumFallback | undefined;

    try {
      releaseGroup = await musicbrainz.getAlbum({
        releaseGroupId: req.params.id,
      });
    } catch (e) {
      // An album MusicBrainz does not have stays not found. Any other
      // failure says nothing about the album, so Lidarr is asked for it.
      lidarrAlbum =
        describeMusicBrainzError(e, 'album').status === 404
          ? undefined
          : await getLidarrAlbum(req.params.id);

      if (!lidarrAlbum) {
        throw e;
      }

      logger.info('MusicBrainz could not answer, album read from Lidarr', {
        label: 'API',
        errorMessage: e.message,
        mbId: req.params.id,
      });
      releaseGroup = lidarrAlbum.releaseGroup;
    }

    const representativeRelease = lidarrAlbum
      ? undefined
      : pickRepresentativeRelease(releaseGroup.releases);
    const artist = releaseGroup['artist-credit']?.[0]?.artist;

    // Artwork and artist extras are optional, the album renders without them.
    // MusicBrainz is not asked for more while it is not answering.
    const [mbRelease, media, coverUrl, artistImages, artistWikipedia] =
      await Promise.all([
        representativeRelease
          ? musicbrainz
              .getRelease({ releaseId: representativeRelease.id })
              .catch((): MbRelease | undefined => undefined)
          : undefined,
        Media.getMedia(releaseGroup.id, MediaType.MUSIC),
        coverArtArchive.getFrontCoverUrl(releaseGroup.id).catch(() => null),
        artist ? theAudioDb.getArtistImages(artist.id).catch(() => null) : null,
        artist && !lidarrAlbum
          ? musicbrainz
              .getArtistWikipediaExtract({
                artistMbid: artist.id,
                language: req.locale,
              })
              .catch(() => null)
          : null,
      ]);
    const release = lidarrAlbum ? lidarrAlbum.release : mbRelease;
    // The album has a track list that could not be read, which is not the
    // same as an album without tracks
    const tracksUnavailable = lidarrAlbum
      ? !release
      : !!representativeRelease && !release;

    const onUserWatchlist = await isOnUserWatchlist(
      req.user,
      MediaType.MUSIC,
      releaseGroup.id
    );

    return res.status(200).json({
      ...mapMusicDetails(releaseGroup, release, media?.filter(req.user)),
      ...(lidarrAlbum ? { metadataSource: 'lidarr' } : {}),
      ...(lidarrAlbum || tracksUnavailable ? { tracksUnavailable } : {}),
      onUserWatchlist,
      posterPath: coverUrl ? getLargeCoverUrl(coverUrl) : null,
      artistThumb: artistImages?.artistThumb ?? null,
      artistBackdrop: artistImages?.artistBackground ?? null,
      artistWikipedia,
    });
  } catch (e) {
    logger.warn('Something went wrong retrieving album', {
      label: 'API',
      errorMessage: e.message,
      mbId: req.params.id,
    });
    return next(describeMusicBrainzError(e, 'album'));
  }
});

export default musicRoutes;
