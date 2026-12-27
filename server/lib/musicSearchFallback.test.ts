import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import type { LidarrSearchResult } from '@server/api/servarr/lidarr';
import LidarrAPI from '@server/api/servarr/lidarr';
import type { LidarrSettings } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import {
  mapLidarrAlbum,
  mapLidarrArtist,
  resetMusicSearchFallbackCache,
  searchLidarrMetadata,
} from './musicSearchFallback';

const ALBUM_MBID = '1dc4c347-a1db-32aa-b14f-bc9cc507b843';
const ARTIST_MBID = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';

const server = (name: string, isDefault: boolean): LidarrSettings =>
  ({
    id: 0,
    name,
    hostname: name,
    port: 8686,
    apiKey: `${name}-key`,
    useSsl: false,
    baseUrl: '',
    isDefault,
  }) as LidarrSettings;

const artistAnswer = (
  artistType?: string | null
): NonNullable<LidarrSearchResult['artist']> => ({
  id: 0,
  artistName: 'Radiohead',
  foreignArtistId: ARTIST_MBID,
  monitored: false,
  artistType,
});

const albumAnswer: NonNullable<LidarrSearchResult['album']> = {
  id: 0,
  mbId: '',
  title: 'I Might Be Wrong',
  monitored: false,
  artistId: 0,
  foreignAlbumId: ALBUM_MBID,
  titleSlug: '',
  profileId: 0,
  duration: 0,
  albumType: 'Album',
  secondaryTypes: ['Compilation', 'Live'],
  releaseDate: '2001-11-12T00:00:00Z',
};

describe('Lidarr search answers as MusicBrainz ones', () => {
  it('keeps the secondary types of an album', () => {
    const album = mapLidarrAlbum(albumAnswer, 0);

    assert.deepEqual(album?.['secondary-types'], ['Compilation', 'Live']);
    assert.equal(album?.['first-release-date'], '2001-11-12');
    assert.equal(album?.score, 100);
  });

  it('keeps the type of an artist, a group when Lidarr names none', () => {
    assert.equal(mapLidarrArtist(artistAnswer('Person'), 0)?.type, 'Person');
    assert.equal(
      mapLidarrArtist(artistAnswer('Orchestra'), 0)?.type,
      'Orchestra'
    );
    assert.equal(mapLidarrArtist(artistAnswer(null), 0)?.type, 'Group');
    assert.equal(mapLidarrArtist(artistAnswer(), 0)?.type, 'Group');
  });

  it('leaves out an answer without a MusicBrainz ID', () => {
    assert.equal(
      mapLidarrAlbum({ ...albumAnswer, foreignAlbumId: 'not-an-mbid' }, 0),
      undefined
    );
  });
});

describe('searchLidarrMetadata', () => {
  let asked: { url: string; term: string }[];
  let answer: LidarrSearchResult[];
  let priorLidarr: LidarrSettings[];
  let searchMock: { mock: { restore: () => void } };

  beforeEach(() => {
    resetMusicSearchFallbackCache();
    asked = [];
    answer = [{ foreignId: ARTIST_MBID, artist: artistAnswer('Group') }];
    priorLidarr = getSettings().lidarr;
    searchMock = mock.method(
      LidarrAPI.prototype,
      'search',
      async function (this: LidarrAPI, term: string) {
        asked.push({
          url: (this as unknown as { axios: { defaults: { baseURL: string } } })
            .axios.defaults.baseURL,
          term,
        });
        return answer;
      }
    );
  });

  afterEach(() => {
    searchMock.mock.restore();
    getSettings().lidarr = priorLidarr;
    resetMusicSearchFallbackCache();
  });

  it('asks the default server among several', async () => {
    getSettings().lidarr = [server('first', false), server('second', true)];

    const found = await searchLidarrMetadata('radiohead');

    assert.deepEqual(asked, [
      { url: 'http://second:8686/api/v1', term: 'radiohead' },
    ]);
    assert.deepEqual(
      found?.artists.map((artist) => artist.id),
      [ARTIST_MBID]
    );
    assert.deepEqual(found?.albums, []);
  });

  it('answers undefined without asking when no server is the default', async () => {
    getSettings().lidarr = [server('first', false)];

    assert.equal(await searchLidarrMetadata('radiohead'), undefined);
    assert.deepEqual(asked, []);
  });

  it('keeps an answer for the same search, whatever its case and spacing', async () => {
    getSettings().lidarr = [server('only', true)];

    const first = await searchLidarrMetadata('Radiohead');
    const second = await searchLidarrMetadata('  radiohead ');

    assert.equal(asked.length, 1);
    assert.deepEqual(second, first);
  });

  it('asks again after an answer that found nothing', async () => {
    getSettings().lidarr = [server('only', true)];
    answer = [];

    assert.deepEqual(await searchLidarrMetadata('radiohead'), {
      albums: [],
      artists: [],
    });
    await searchLidarrMetadata('radiohead');

    assert.equal(asked.length, 2);
  });
});
