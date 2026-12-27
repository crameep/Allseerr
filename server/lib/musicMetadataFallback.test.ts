import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import type {
  LidarrAlbumMetadata,
  LidarrArtistMetadata,
  LidarrTrack,
} from '@server/api/servarr/lidarr';
import LidarrAPI from '@server/api/servarr/lidarr';
import type { LidarrSettings } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import {
  getLidarrAlbum,
  getLidarrArtist,
  mapLidarrAlbumMetadata,
  mapLidarrArtistMetadata,
  mapLidarrTracks,
} from './musicMetadataFallback';

// Made-up ids and names: nothing here is read from a real service
const ALBUM_MBID = '11111111-aaaa-4aaa-8aaa-111111111111';
const BROADCAST_MBID = '22222222-aaaa-4aaa-8aaa-222222222222';
const ARTIST_MBID = '55555555-bbbb-4bbb-8bbb-555555555555';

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

const artist = (
  overrides: Partial<LidarrArtistMetadata> = {}
): LidarrArtistMetadata => ({
  id: 0,
  artistName: 'The Testers',
  foreignArtistId: ARTIST_MBID,
  monitored: false,
  ...overrides,
});

const album = (
  overrides: Partial<LidarrAlbumMetadata> = {}
): LidarrAlbumMetadata => ({
  id: 0,
  mbId: '',
  title: 'First Light',
  monitored: false,
  artistId: 0,
  foreignAlbumId: ALBUM_MBID,
  titleSlug: '',
  profileId: 0,
  duration: 0,
  albumType: 'Album',
  artist: artist(),
  ...overrides,
});

const track = (overrides: Partial<LidarrTrack>): LidarrTrack => ({
  id: 0,
  title: 'Song',
  ...overrides,
});

describe('Lidarr metadata as MusicBrainz answers', () => {
  it('keeps the MusicBrainz ids of an album and its artist', () => {
    const releaseGroup = mapLidarrAlbumMetadata(
      album({
        secondaryTypes: ['Live'],
        releaseDate: '2001-02-03T00:00:00Z',
        genres: ['Rock', 'Pop'],
        artist: artist({ artistType: 'Person', sortName: 'testers' }),
      })
    );

    assert.equal(releaseGroup?.id, ALBUM_MBID);
    assert.equal(releaseGroup?.['primary-type'], 'Album');
    assert.deepEqual(releaseGroup?.['secondary-types'], ['Live']);
    assert.equal(releaseGroup?.['first-release-date'], '2001-02-03');
    assert.deepEqual(releaseGroup?.['artist-credit'], [
      {
        name: 'The Testers',
        artist: {
          id: ARTIST_MBID,
          name: 'The Testers',
          'sort-name': 'testers',
          type: 'Person',
        },
      },
    ]);
    // In the order Lidarr lists them
    assert.deepEqual(
      releaseGroup?.genres?.map((genre) => genre.name),
      ['Rock', 'Pop']
    );
  });

  it('leaves the date and artist of an album empty when Lidarr has none', () => {
    const releaseGroup = mapLidarrAlbumMetadata(album({ artist: undefined }));

    assert.equal(releaseGroup?.['first-release-date'], '');
    assert.deepEqual(releaseGroup?.['artist-credit'], []);
  });

  it('leaves out an album or artist without a MusicBrainz ID', () => {
    assert.equal(
      mapLidarrAlbumMetadata(album({ foreignAlbumId: 'not-an-mbid' })),
      undefined
    );
    assert.equal(
      mapLidarrArtistMetadata(artist({ foreignArtistId: '' })),
      undefined
    );
  });

  it('tells of an artist only what Lidarr tells', () => {
    assert.deepEqual(
      mapLidarrArtistMetadata(artist({ artistType: 'Group', ended: true })),
      {
        id: ARTIST_MBID,
        name: 'The Testers',
        'sort-name': 'The Testers',
        type: 'Group',
        disambiguation: undefined,
        'life-span': { ended: true },
        genres: [],
        relations: [],
      }
    );
  });

  it('orders tracks by disc and position, without a release id', () => {
    const release = mapLidarrTracks('First Light', [
      track({
        title: 'B1',
        mediumNumber: 2,
        absoluteTrackNumber: 3,
        trackNumber: '1',
      }),
      track({
        title: 'A2',
        mediumNumber: 1,
        absoluteTrackNumber: 2,
        trackNumber: '2',
        duration: 0,
      }),
      track({
        title: 'A1',
        mediumNumber: 1,
        absoluteTrackNumber: 1,
        trackNumber: '1',
        duration: 1500,
        foreignRecordingId: 'rec-a1',
      }),
    ]);

    assert.equal(release.id, '');
    assert.deepEqual(
      release.media?.map((medium) => [
        medium.position,
        medium.tracks?.map((t) => [t.title, t.number, t.position, t.length]),
      ]),
      [
        [
          1,
          [
            ['A1', '1', 1, 1500],
            // A length Lidarr does not know is not a length of zero
            ['A2', '2', 2, null],
          ],
        ],
        [2, [['B1', '1', 1, null]]],
      ]
    );
    assert.equal(release.media?.[0].tracks?.[0].recording.id, 'rec-a1');
  });
});

describe('getLidarrAlbum and getLidarrArtist', () => {
  type Restorable = { mock: { restore: () => void } };

  let asked: string[];
  let priorLidarr: LidarrSettings[];
  let mocks: Restorable[];
  let foundAlbums: LidarrAlbumMetadata[];

  const baseUrlOf = (client: LidarrAPI): string =>
    (client as unknown as { axios: { defaults: { baseURL: string } } }).axios
      .defaults.baseURL;

  beforeEach(() => {
    asked = [];
    priorLidarr = getSettings().lidarr;
    foundAlbums = [album()];
    mocks = [
      mock.method(
        LidarrAPI.prototype,
        'lookupAlbum',
        async function (this: LidarrAPI) {
          asked.push(`lookupAlbum@${baseUrlOf(this)}`);
          return album();
        }
      ),
      mock.method(
        LidarrAPI.prototype,
        'lookupArtist',
        async function (this: LidarrAPI) {
          asked.push(`lookupArtist@${baseUrlOf(this)}`);
          return artist();
        }
      ),
      mock.method(LidarrAPI.prototype, 'lookupAlbums', async () => {
        asked.push('lookupAlbums');
        return foundAlbums;
      }),
    ];
  });

  afterEach(() => {
    mocks.forEach((method) => method.mock.restore());
    getSettings().lidarr = priorLidarr;
  });

  it('asks the default server among several', async () => {
    getSettings().lidarr = [server('first', false), server('second', true)];

    const foundAlbum = await getLidarrAlbum(ALBUM_MBID);
    const foundArtist = await getLidarrArtist(ARTIST_MBID);

    assert.equal(foundAlbum?.releaseGroup.id, ALBUM_MBID);
    assert.equal(foundArtist?.artist.id, ARTIST_MBID);
    assert.deepEqual(asked, [
      'lookupAlbum@http://second:8686/api/v1',
      'lookupArtist@http://second:8686/api/v1',
      'lookupAlbums',
    ]);
  });

  it('answers undefined without asking when no server is the default', async () => {
    getSettings().lidarr = [server('first', false)];

    assert.equal(await getLidarrAlbum(ALBUM_MBID), undefined);
    assert.equal(await getLidarrArtist(ARTIST_MBID), undefined);
    assert.deepEqual(asked, []);
  });

  it('has no tracks for an album that is not in the Lidarr library', async () => {
    getSettings().lidarr = [server('only', true)];

    const found = await getLidarrAlbum(ALBUM_MBID);

    assert.equal(found?.release, undefined);
  });

  it('lists the albums, EPs and singles of an artist, like MusicBrainz does', async () => {
    getSettings().lidarr = [server('only', true)];
    foundAlbums = [
      album(),
      album({ foreignAlbumId: BROADCAST_MBID, albumType: 'Broadcast' }),
    ];

    const found = await getLidarrArtist(ARTIST_MBID);

    assert.deepEqual(
      found?.releaseGroups.map((releaseGroup) => releaseGroup.id),
      [ALBUM_MBID]
    );
  });
});
