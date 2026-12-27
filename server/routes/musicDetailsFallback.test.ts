import assert from 'node:assert/strict';
import { before, beforeEach, describe, it, mock } from 'node:test';

import CoverArtArchive from '@server/api/coverartarchive';
import MusicBrainz from '@server/api/musicbrainz';
import type {
  MbArtist,
  MbBrowseReleaseGroupsResponse,
  MbRelease,
  MbReleaseGroup,
} from '@server/api/musicbrainz/interfaces';
import type {
  LidarrAlbumMetadata,
  LidarrArtistMetadata,
  LidarrTrack,
} from '@server/api/servarr/lidarr';
import LidarrAPI from '@server/api/servarr/lidarr';
import TheAudioDb from '@server/api/theaudiodb';
import { MediaStatus, MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import type { LidarrSettings } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import { checkUser } from '@server/middleware/auth';
import { setupTestDb } from '@server/test/db';
import type { Express } from 'express';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import artistRoutes from './artist';
import authRoutes from './auth';
import musicRoutes from './music';

// Made-up ids and names: nothing here is read from a real service
const ALBUM_MBID = '11111111-aaaa-4aaa-8aaa-111111111111';
const SECOND_ALBUM_MBID = '22222222-aaaa-4aaa-8aaa-222222222222';
const EP_MBID = '33333333-aaaa-4aaa-8aaa-333333333333';
const OTHER_ARTIST_ALBUM_MBID = '44444444-aaaa-4aaa-8aaa-444444444444';
const ARTIST_MBID = '55555555-bbbb-4bbb-8bbb-555555555555';
const OTHER_ARTIST_MBID = '66666666-bbbb-4bbb-8bbb-666666666666';
const RELEASE_MBID = '77777777-cccc-4ccc-8ccc-777777777777';

const BUSY = (what: string) =>
  new Error(
    `[MusicBrainz] Failed to fetch ${what}: Request failed with status code 503`
  );
const PAUSED = (what: string) =>
  new Error(
    `[MusicBrainz] Failed to fetch ${what}: https://musicbrainz.org is not answering, trying again in 30s`
  );
const MISSING = (what: string) =>
  new Error(
    `[MusicBrainz] Failed to fetch ${what}: Request failed with status code 404`
  );

const credit = {
  name: 'The Testers',
  artist: {
    id: ARTIST_MBID,
    name: 'The Testers',
    'sort-name': 'Testers, The',
  },
};

const mbReleaseGroup: MbReleaseGroup = {
  id: ALBUM_MBID,
  title: 'First Light',
  'primary-type': 'Album',
  'secondary-types': [],
  'first-release-date': '2001-02-03',
  'artist-credit': [credit],
  releases: [
    {
      id: RELEASE_MBID,
      title: 'First Light',
      status: 'Official',
      date: '2001',
    },
  ],
  genres: [{ name: 'rock', count: 2 }],
};

const mbRelease: MbRelease = {
  id: RELEASE_MBID,
  title: 'First Light',
  media: [
    {
      position: 1,
      'track-count': 1,
      tracks: [
        {
          id: 't1',
          number: '1',
          position: 1,
          title: 'From MusicBrainz',
          length: 1000,
          recording: { id: 'r1', title: 'From MusicBrainz' },
        },
      ],
    },
  ],
};

const mbArtist: MbArtist = {
  id: ARTIST_MBID,
  name: 'The Testers',
  'sort-name': 'Testers, The',
  type: 'Group',
  country: 'GB',
  'life-span': { begin: '1990', ended: false },
  genres: [{ name: 'rock', count: 2 }],
};

const mbReleaseGroups: MbBrowseReleaseGroupsResponse = {
  'release-group-count': 1,
  'release-group-offset': 0,
  'release-groups': [mbReleaseGroup],
};

const lidarrArtist = (id: number): LidarrArtistMetadata => ({
  id,
  artistName: 'The Testers',
  foreignArtistId: ARTIST_MBID,
  monitored: id > 0,
  artistType: 'Group',
  sortName: 'testers',
  disambiguation: 'test band',
  overview: 'A band made up for tests.',
  ended: true,
  genres: ['Rock', 'Test Pop'],
  links: [{ name: 'discogs', url: 'https://www.discogs.com/artist/1' }],
});

const lidarrAlbum = (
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
  secondaryTypes: ['Live'],
  disambiguation: 'deluxe',
  releaseDate: '2001-02-03T00:00:00Z',
  genres: ['Rock'],
  links: [{ name: 'discogs', url: 'https://www.discogs.com/master/1' }],
  artist: lidarrArtist(0),
  ...overrides,
});

const lidarrTracks: LidarrTrack[] = [
  {
    id: 2,
    title: 'Second Song',
    trackNumber: '2',
    absoluteTrackNumber: 2,
    mediumNumber: 1,
    duration: 200000,
    foreignTrackId: 'ft2',
    foreignRecordingId: 'fr2',
  },
  {
    id: 1,
    title: 'First Song',
    trackNumber: '1',
    absoluteTrackNumber: 1,
    mediumNumber: 1,
    duration: 100000,
    foreignTrackId: 'ft1',
    foreignRecordingId: 'fr1',
  },
];

const lidarrServer = (name: string, isDefault: boolean): LidarrSettings =>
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

// What each service answers, set by every test
let mb: {
  album: () => Promise<MbReleaseGroup>;
  release: () => Promise<MbRelease>;
  artist: () => Promise<MbArtist>;
  releaseGroups: () => Promise<MbBrowseReleaseGroupsResponse>;
  wikipedia: () => Promise<{
    title: string;
    url: string;
    content: string;
  } | null>;
};
let lidarr: {
  album: () => Promise<LidarrAlbumMetadata | undefined>;
  artist: () => Promise<LidarrArtistMetadata | undefined>;
  albums: () => Promise<LidarrAlbumMetadata[]>;
  libraryAlbums: () => Promise<LidarrAlbumMetadata[]>;
  tracks: () => Promise<LidarrTrack[]>;
};
let cover: () => Promise<string | null>;
let artistImages: () => Promise<{
  artistThumb: string | null;
  artistBackground: string | null;
}>;
let biography: () => Promise<string | null>;
// Every call made to MusicBrainz and Lidarr, as `service.method(argument)`
let calls: string[];

const lidarrCalls = (): string[] =>
  calls.filter((call) => call.startsWith('lidarr.'));

const baseUrlOf = (client: LidarrAPI): string =>
  (client as unknown as { axios: { defaults: { baseURL: string } } }).axios
    .defaults.baseURL;

mock.method(MusicBrainz.prototype, 'getAlbum', async () => {
  calls.push('mb.getAlbum');
  return mb.album();
});
mock.method(MusicBrainz.prototype, 'getRelease', async () => {
  calls.push('mb.getRelease');
  return mb.release();
});
mock.method(MusicBrainz.prototype, 'getArtist', async () => {
  calls.push('mb.getArtist');
  return mb.artist();
});
mock.method(MusicBrainz.prototype, 'getArtistReleaseGroups', async () => {
  calls.push('mb.getArtistReleaseGroups');
  return mb.releaseGroups();
});
mock.method(MusicBrainz.prototype, 'getArtistWikipediaExtract', async () => {
  calls.push('mb.getArtistWikipediaExtract');
  return mb.wikipedia();
});
mock.method(
  LidarrAPI.prototype,
  'lookupAlbum',
  async function (this: LidarrAPI, mbid: string) {
    calls.push(`lidarr.lookupAlbum(${mbid})@${baseUrlOf(this)}`);
    return lidarr.album();
  }
);
mock.method(
  LidarrAPI.prototype,
  'lookupArtist',
  async function (this: LidarrAPI, mbid: string) {
    calls.push(`lidarr.lookupArtist(${mbid})@${baseUrlOf(this)}`);
    return lidarr.artist();
  }
);
mock.method(LidarrAPI.prototype, 'lookupAlbums', async (term: string) => {
  calls.push(`lidarr.lookupAlbums(${term})`);
  return lidarr.albums();
});
mock.method(
  LidarrAPI.prototype,
  'getArtistAlbumMetadata',
  async (artistId: number) => {
    calls.push(`lidarr.getArtistAlbumMetadata(${artistId})`);
    return lidarr.libraryAlbums();
  }
);
mock.method(LidarrAPI.prototype, 'getAlbumTracks', async (albumId: number) => {
  calls.push(`lidarr.getAlbumTracks(${albumId})`);
  return lidarr.tracks();
});
// Reading metadata must never add to Lidarr or start a download
for (const method of [
  'addAlbum',
  'searchAlbum',
  'setAlbumsMonitored',
  'monitorNewArtistReleases',
  'removeAlbumFiles',
] as const) {
  mock.method(LidarrAPI.prototype, method, async () => {
    calls.push(`lidarr.${method}`);
    throw new Error(`${method} must not be called to read metadata`);
  });
}
mock.method(CoverArtArchive.prototype, 'getFrontCoverUrl', async () => cover());
mock.method(TheAudioDb.prototype, 'getArtistImages', async () =>
  artistImages()
);
mock.method(TheAudioDb.prototype, 'getArtistBiography', async () =>
  biography()
);

let app: Express;

function createApp() {
  const app = express();
  app.use(express.json());
  app.use(
    session({ secret: 'test-secret', resave: false, saveUninitialized: false })
  );
  app.use(checkUser);
  app.use('/auth', authRoutes);
  app.use('/music', musicRoutes);
  app.use('/artist', artistRoutes);
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      _next: express.NextFunction
    ) => {
      res
        .status(err.status ?? 500)
        .json({ status: err.status ?? 500, message: err.message });
    }
  );
  return app;
}

async function login() {
  const settings = getSettings();
  const priorLocalLogin = settings.main.localLogin;
  settings.main.localLogin = true;

  try {
    const agent = request.agent(app);
    const res = await agent
      .post('/auth/local')
      .send({ email: 'demo@seerr.dev', password: 'test1234' });
    assert.strictEqual(res.status, 200);
    return agent;
  } finally {
    settings.main.localLogin = priorLocalLogin;
  }
}

const saveMedia = (mbId: string, status: MediaStatus) =>
  getRepository(Media).save(
    new Media({ mbId, mediaType: MediaType.MUSIC, status })
  );

before(() => {
  app = createApp();
});

setupTestDb();

beforeEach(() => {
  calls = [];
  getSettings().lidarr = [lidarrServer('lidarr', true)];
  mb = {
    album: async () => mbReleaseGroup,
    release: async () => mbRelease,
    artist: async () => mbArtist,
    releaseGroups: async () => mbReleaseGroups,
    wikipedia: async () => null,
  };
  lidarr = {
    album: async () => lidarrAlbum(),
    artist: async () => lidarrArtist(0),
    albums: async () => [],
    libraryAlbums: async () => [],
    tracks: async () => lidarrTracks,
  };
  cover = async () => 'https://covers.test/front_thumb250.jpg';
  artistImages = async () => ({
    artistThumb: 'https://images.test/thumb.jpg',
    artistBackground: null,
  });
  biography = async () => null;
});

// The card of a request (Recent Requests) reads GET /music/:id for its
// title: any error there shows as a red "Album Not Found" card
describe('GET /music/:id while MusicBrainz is unavailable', () => {
  beforeEach(() => {
    mb.album = async () => {
      throw BUSY('album');
    };
  });

  it('answers a requested album from Lidarr, with its status and tracks', async () => {
    await saveMedia(ALBUM_MBID, MediaStatus.PROCESSING);
    lidarr.album = async () =>
      lidarrAlbum({ id: 105, artist: lidarrArtist(5) });

    const agent = await login();
    const res = await agent.get(`/music/${ALBUM_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.id, ALBUM_MBID);
    assert.strictEqual(res.body.mbId, ALBUM_MBID);
    assert.strictEqual(res.body.mediaType, 'album');
    assert.strictEqual(res.body.title, 'First Light');
    assert.strictEqual(res.body.type, 'Album');
    assert.deepStrictEqual(res.body.secondaryTypes, ['Live']);
    assert.strictEqual(res.body.disambiguation, 'deluxe');
    assert.strictEqual(res.body.releaseDate, '2001-02-03');
    assert.deepStrictEqual(res.body.artist, {
      id: ARTIST_MBID,
      name: 'The Testers',
      type: 'Group',
    });
    assert.strictEqual(res.body.artistCredit, 'The Testers');
    assert.deepStrictEqual(res.body.genres, ['Rock']);
    assert.deepStrictEqual(res.body.links, [
      { type: 'discogs', url: 'https://www.discogs.com/master/1' },
    ]);
    // The request and its status are Allseerr's own and stay as they were
    assert.strictEqual(res.body.mediaInfo.mbId, ALBUM_MBID);
    assert.strictEqual(res.body.mediaInfo.status, MediaStatus.PROCESSING);
    assert.strictEqual(res.body.metadataSource, 'lidarr');
    assert.strictEqual(res.body.tracksUnavailable, false);
    // Lidarr does not say which release its tracks are of
    assert.strictEqual(res.body.releaseId, undefined);
    assert.deepStrictEqual(
      res.body.tracks.map(
        (track: {
          name: string;
          number: string;
          position: number;
          disc: number;
          length: number;
          recordingMbid: string;
        }) => [
          track.name,
          track.number,
          track.position,
          track.disc,
          track.length,
          track.recordingMbid,
        ]
      ),
      [
        ['First Song', '1', 1, 1, 100000, 'fr1'],
        ['Second Song', '2', 2, 1, 200000, 'fr2'],
      ]
    );
    assert.strictEqual(
      res.body.posterPath,
      'https://covers.test/front_thumb500.jpg'
    );
    assert.deepStrictEqual(calls, [
      'mb.getAlbum',
      `lidarr.lookupAlbum(${ALBUM_MBID})@http://lidarr:8686/api/v1`,
      'lidarr.getAlbumTracks(105)',
    ]);
  });

  it('answers an album Lidarr does not hold without inventing tracks', async () => {
    const agent = await login();
    const res = await agent.get(`/music/${ALBUM_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.title, 'First Light');
    assert.strictEqual(res.body.metadataSource, 'lidarr');
    assert.deepStrictEqual(res.body.tracks, []);
    assert.strictEqual(res.body.tracksUnavailable, true);
    assert.strictEqual(res.body.mediaInfo, undefined);
    // Nothing is added to Lidarr to read its tracks
    assert.deepStrictEqual(lidarrCalls(), [
      `lidarr.lookupAlbum(${ALBUM_MBID})@http://lidarr:8686/api/v1`,
    ]);
  });

  it('says the tracks are unavailable when Lidarr cannot list them', async () => {
    lidarr.album = async () => lidarrAlbum({ id: 105 });
    lidarr.tracks = async () => {
      throw new Error('[Lidarr] Failed to retrieve tracks: timeout');
    };

    const agent = await login();
    const res = await agent.get(`/music/${ALBUM_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.title, 'First Light');
    assert.deepStrictEqual(res.body.tracks, []);
    assert.strictEqual(res.body.tracksUnavailable, true);
  });

  it('still names the album when its artwork cannot be loaded', async () => {
    cover = async () => {
      throw new Error('Cover Art Archive is down');
    };
    artistImages = async () => {
      throw new Error('TheAudioDB is down');
    };

    const agent = await login();
    const res = await agent.get(`/music/${ALBUM_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.title, 'First Light');
    assert.strictEqual(res.body.posterPath, null);
    assert.strictEqual(res.body.artistThumb, null);
  });

  it('falls back while MusicBrainz requests are paused too', async () => {
    mb.album = async () => {
      throw PAUSED('album');
    };

    const agent = await login();
    const res = await agent.get(`/music/${ALBUM_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.metadataSource, 'lidarr');
  });

  it('asks the default Lidarr server among several', async () => {
    getSettings().lidarr = [
      lidarrServer('first', false),
      lidarrServer('second', true),
    ];

    const agent = await login();
    const res = await agent.get(`/music/${ALBUM_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(lidarrCalls(), [
      `lidarr.lookupAlbum(${ALBUM_MBID})@http://second:8686/api/v1`,
    ]);
  });

  it('answers that MusicBrainz is busy, not "not found", without a default Lidarr server', async () => {
    getSettings().lidarr = [lidarrServer('first', false)];

    const agent = await login();
    const res = await agent.get(`/music/${ALBUM_MBID}`);

    assert.strictEqual(res.status, 503);
    assert.match(res.body.message, /MusicBrainz is busy/);
    assert.deepStrictEqual(lidarrCalls(), []);
  });

  it('answers that MusicBrainz is busy, not "not found", when Lidarr is down too', async () => {
    lidarr.album = async () => {
      throw new Error(
        '[Lidarr] Failed to look up metadata: connect ECONNREFUSED'
      );
    };

    const agent = await login();
    const res = await agent.get(`/music/${ALBUM_MBID}`);

    assert.strictEqual(res.status, 503);
    assert.match(res.body.message, /MusicBrainz is busy/);
    // What Lidarr answered stays in the log, not in the answer
    assert.doesNotMatch(res.body.message, /Lidarr|ECONNREFUSED/);
  });

  it('does not take a Lidarr that knows no such album as "not found"', async () => {
    lidarr.album = async () => undefined;

    const agent = await login();
    const res = await agent.get(`/music/${ALBUM_MBID}`);

    assert.strictEqual(res.status, 503);
  });
});

describe('GET /music/:id', () => {
  it('answers from MusicBrainz alone while it works', async () => {
    await saveMedia(ALBUM_MBID, MediaStatus.AVAILABLE);

    const agent = await login();
    const res = await agent.get(`/music/${ALBUM_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.title, 'First Light');
    assert.strictEqual(res.body.releaseId, RELEASE_MBID);
    assert.deepStrictEqual(
      res.body.tracks.map((track: { name: string }) => track.name),
      ['From MusicBrainz']
    );
    assert.deepStrictEqual(res.body.genres, ['rock']);
    assert.strictEqual(res.body.mediaInfo.status, MediaStatus.AVAILABLE);
    assert.ok(!('metadataSource' in res.body));
    assert.ok(!('tracksUnavailable' in res.body));
    assert.deepStrictEqual(lidarrCalls(), []);
  });

  it('says the tracks are unavailable when only the track list fails', async () => {
    mb.release = async () => {
      throw BUSY('release');
    };

    const agent = await login();
    const res = await agent.get(`/music/${ALBUM_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.title, 'First Light');
    assert.deepStrictEqual(res.body.tracks, []);
    assert.strictEqual(res.body.tracksUnavailable, true);
    assert.ok(!('metadataSource' in res.body));
    assert.deepStrictEqual(lidarrCalls(), []);
  });

  it('answers 404 for an album MusicBrainz does not have, without asking Lidarr', async () => {
    mb.album = async () => {
      throw MISSING('album');
    };

    const agent = await login();
    const res = await agent.get(`/music/${ALBUM_MBID}`);

    assert.strictEqual(res.status, 404);
    assert.deepStrictEqual(lidarrCalls(), []);
  });

  it('answers 404 for an id that is not a MusicBrainz id, without asking anyone', async () => {
    const agent = await login();
    const res = await agent.get('/music/not-an-mbid');

    assert.strictEqual(res.status, 404);
    assert.deepStrictEqual(calls, []);
  });
});

describe('GET /artist/:id while MusicBrainz is unavailable', () => {
  beforeEach(() => {
    mb.artist = async () => {
      throw BUSY('artist');
    };
    lidarr.albums = async () => [
      lidarrAlbum(),
      lidarrAlbum({
        foreignAlbumId: EP_MBID,
        title: 'Short One',
        albumType: 'EP',
        secondaryTypes: [],
        releaseDate: '2005-06-07T00:00:00Z',
      }),
      // A search also answers with albums of other artists
      lidarrAlbum({
        foreignAlbumId: OTHER_ARTIST_ALBUM_MBID,
        title: 'Somebody Else',
        artist: { ...lidarrArtist(0), foreignArtistId: OTHER_ARTIST_MBID },
      }),
      lidarrAlbum({ foreignAlbumId: 'not-an-mbid', title: 'No Id' }),
    ];
  });

  it('answers an artist that is not in Lidarr, with the albums Lidarr finds', async () => {
    await saveMedia(EP_MBID, MediaStatus.PENDING);
    biography = async () => 'Biography from TheAudioDB.';

    const agent = await login();
    const res = await agent.get(`/artist/${ARTIST_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.id, ARTIST_MBID);
    assert.strictEqual(res.body.mbId, ARTIST_MBID);
    assert.strictEqual(res.body.mediaType, 'artist');
    assert.strictEqual(res.body.name, 'The Testers');
    assert.strictEqual(res.body.type, 'Group');
    assert.strictEqual(res.body.disambiguation, 'test band');
    assert.strictEqual(res.body.ended, true);
    assert.deepStrictEqual(res.body.genres, ['Rock', 'Test Pop']);
    assert.deepStrictEqual(res.body.links, [
      { type: 'discogs', url: 'https://www.discogs.com/artist/1' },
    ]);
    // Lidarr's lookup does not tell these, so they are left out
    assert.strictEqual(res.body.country, undefined);
    assert.strictEqual(res.body.beginDate, undefined);
    assert.strictEqual(
      res.body.wikipedia.content,
      'Biography from TheAudioDB.'
    );
    assert.strictEqual(res.body.artistThumb, 'https://images.test/thumb.jpg');
    assert.strictEqual(res.body.metadataSource, 'lidarr');
    // Newest first, only this artist's albums
    assert.deepStrictEqual(
      res.body.releaseGroups.map((album: { id: string }) => album.id),
      [EP_MBID, ALBUM_MBID]
    );
    assert.deepStrictEqual(res.body.typeCounts, { EP: 1, Live: 1 });
    // A search is not the whole discography, and the answer says so
    assert.strictEqual(res.body.releaseGroupsIncomplete, true);
    assert.strictEqual(res.body.totalReleaseGroups, 2);
    assert.strictEqual(res.body.releaseGroups[0].artistId, ARTIST_MBID);
    assert.strictEqual(res.body.releaseGroups[0].artistName, 'The Testers');
    assert.strictEqual(res.body.releaseGroups[0].releaseDate, '2005-06-07');
    assert.strictEqual(
      res.body.releaseGroups[0].mediaInfo.status,
      MediaStatus.PENDING
    );
    assert.strictEqual(res.body.releaseGroups[1].mediaInfo, undefined);
    assert.deepStrictEqual(calls, [
      'mb.getArtist',
      `lidarr.lookupArtist(${ARTIST_MBID})@http://lidarr:8686/api/v1`,
      'lidarr.lookupAlbums(The Testers)',
    ]);
  });

  it('adds the albums Lidarr holds of an artist in its library', async () => {
    lidarr.artist = async () => lidarrArtist(5);
    lidarr.libraryAlbums = async () => [
      // Also found by the search: listed once
      lidarrAlbum({ id: 105, artist: lidarrArtist(5) }),
      lidarrAlbum({
        id: 106,
        foreignAlbumId: SECOND_ALBUM_MBID,
        title: 'Second Wind',
        secondaryTypes: [],
        releaseDate: '2003-01-01T00:00:00Z',
        artist: undefined,
      }),
    ];

    const agent = await login();
    const res = await agent.get(`/artist/${ARTIST_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(
      res.body.releaseGroups.map((album: { id: string }) => album.id),
      [EP_MBID, SECOND_ALBUM_MBID, ALBUM_MBID]
    );
    assert.strictEqual(res.body.releaseGroups[1].artistName, 'The Testers');
    assert.strictEqual(res.body.releaseGroupsIncomplete, true);
    assert.deepStrictEqual(lidarrCalls().sort(), [
      'lidarr.getArtistAlbumMetadata(5)',
      'lidarr.lookupAlbums(The Testers)',
      `lidarr.lookupArtist(${ARTIST_MBID})@http://lidarr:8686/api/v1`,
    ]);
  });

  it('uses the description Lidarr has when there is no biography', async () => {
    const agent = await login();
    const res = await agent.get(`/artist/${ARTIST_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body.wikipedia, {
      title: 'The Testers',
      url: '',
      content: 'A band made up for tests.',
    });
  });

  it('still names the artist when no album can be listed, and says the list is incomplete', async () => {
    lidarr.albums = async () => {
      throw new Error('[Lidarr] Failed to look up metadata: timeout');
    };
    artistImages = async () => {
      throw new Error('TheAudioDB is down');
    };

    const agent = await login();
    const res = await agent.get(`/artist/${ARTIST_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.name, 'The Testers');
    assert.deepStrictEqual(res.body.releaseGroups, []);
    assert.strictEqual(res.body.releaseGroupsIncomplete, true);
    assert.strictEqual(res.body.artistThumb, null);
  });

  it('falls back when only the list of albums fails at MusicBrainz', async () => {
    mb.artist = async () => mbArtist;
    mb.releaseGroups = async () => {
      throw BUSY('artist release groups');
    };

    const agent = await login();
    const res = await agent.get(`/artist/${ARTIST_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.metadataSource, 'lidarr');
    assert.strictEqual(res.body.releaseGroupsIncomplete, true);
    assert.strictEqual(res.body.releaseGroups.length, 2);
  });

  it('answers that MusicBrainz is busy, not "not found", when Lidarr is down too', async () => {
    lidarr.artist = async () => {
      throw new Error(
        '[Lidarr] Failed to look up metadata: connect ECONNREFUSED'
      );
    };

    const agent = await login();
    const res = await agent.get(`/artist/${ARTIST_MBID}`);

    assert.strictEqual(res.status, 503);
    assert.match(res.body.message, /MusicBrainz is busy/);
    assert.doesNotMatch(res.body.message, /Lidarr|ECONNREFUSED/);
  });

  it('does not take a Lidarr that knows no such artist as "not found"', async () => {
    lidarr.artist = async () => undefined;

    const agent = await login();
    const res = await agent.get(`/artist/${ARTIST_MBID}`);

    assert.strictEqual(res.status, 503);
  });
});

describe('GET /artist/:id', () => {
  it('answers from MusicBrainz alone while it works', async () => {
    const agent = await login();
    const res = await agent.get(`/artist/${ARTIST_MBID}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.name, 'The Testers');
    assert.strictEqual(res.body.country, 'GB');
    assert.strictEqual(res.body.beginDate, '1990');
    assert.deepStrictEqual(res.body.genres, ['rock']);
    assert.strictEqual(res.body.totalReleaseGroups, 1);
    assert.ok(!('metadataSource' in res.body));
    assert.ok(!('releaseGroupsIncomplete' in res.body));
    assert.deepStrictEqual(lidarrCalls(), []);
  });

  it('answers 404 for an artist MusicBrainz does not have, without asking Lidarr', async () => {
    mb.artist = async () => {
      throw MISSING('artist');
    };

    const agent = await login();
    const res = await agent.get(`/artist/${ARTIST_MBID}`);

    assert.strictEqual(res.status, 404);
    assert.deepStrictEqual(lidarrCalls(), []);
  });

  it('answers 404 for an id that is not a MusicBrainz id, without asking anyone', async () => {
    const agent = await login();
    const res = await agent.get('/artist/the-testers');

    assert.strictEqual(res.status, 404);
    assert.deepStrictEqual(calls, []);
  });
});

describe('GET /artist/:id/discography', () => {
  it('answers from MusicBrainz alone while it works', async () => {
    const agent = await login();
    const res = await agent.get(`/artist/${ARTIST_MBID}/discography`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.artistId, ARTIST_MBID);
    assert.strictEqual(res.body.totalReleaseGroups, 1);
    assert.ok(!('metadataSource' in res.body));
    assert.ok(!('releaseGroupsIncomplete' in res.body));
    assert.deepStrictEqual(lidarrCalls(), []);
  });

  describe('while MusicBrainz is unavailable', () => {
    beforeEach(() => {
      mb.artist = async () => {
        throw BUSY('artist');
      };
      lidarr.albums = async () => [lidarrAlbum()];
    });

    it('lists the albums Lidarr finds of an artist that is not in Lidarr, as incomplete', async () => {
      await saveMedia(ALBUM_MBID, MediaStatus.AVAILABLE);

      const agent = await login();
      const res = await agent.get(`/artist/${ARTIST_MBID}/discography`);

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.artistId, ARTIST_MBID);
      assert.strictEqual(res.body.artistName, 'The Testers');
      assert.deepStrictEqual(
        res.body.releaseGroups.map((album: { id: string }) => album.id),
        [ALBUM_MBID]
      );
      assert.strictEqual(
        res.body.releaseGroups[0].mediaInfo.status,
        MediaStatus.AVAILABLE
      );
      assert.strictEqual(res.body.metadataSource, 'lidarr');
      assert.strictEqual(res.body.releaseGroupsIncomplete, true);
      assert.strictEqual(res.body.totalReleaseGroups, 1);
      assert.deepStrictEqual(lidarrCalls(), [
        `lidarr.lookupArtist(${ARTIST_MBID})@http://lidarr:8686/api/v1`,
        'lidarr.lookupAlbums(The Testers)',
      ]);
    });

    it('answers that MusicBrainz is busy rather than an empty discography', async () => {
      lidarr.albums = async () => [];

      const agent = await login();
      const res = await agent.get(`/artist/${ARTIST_MBID}/discography`);

      assert.strictEqual(res.status, 503);
      assert.match(res.body.message, /MusicBrainz is not answering/);
    });

    it('answers that MusicBrainz is busy when Lidarr is down too', async () => {
      lidarr.artist = async () => {
        throw new Error('[Lidarr] Failed to look up metadata: timeout');
      };

      const agent = await login();
      const res = await agent.get(`/artist/${ARTIST_MBID}/discography`);

      assert.strictEqual(res.status, 503);
    });

    it('answers 404 for an artist MusicBrainz does not have', async () => {
      mb.artist = async () => {
        throw MISSING('artist');
      };

      const agent = await login();
      const res = await agent.get(`/artist/${ARTIST_MBID}/discography`);

      assert.strictEqual(res.status, 404);
      assert.deepStrictEqual(lidarrCalls(), []);
    });
  });
});
