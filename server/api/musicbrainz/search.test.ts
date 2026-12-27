import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import {
  assertServiceAvailable,
  recordServiceFailure,
  resetServiceHealth,
} from '@server/api/externalApiHealth';
import MusicBrainz from '.';

type Client = { axios: Record<string, unknown>; service: string };

const searchClientOf = (musicbrainz: MusicBrainz): Client =>
  (musicbrainz as unknown as { searchClient: Client }).searchClient;

/**
 * A MusicBrainz client whose searches are answered in turn from the given
 * bodies, counting the requests that reach the network
 */
const createApi = (answers: unknown[]) => {
  const musicbrainz = new MusicBrainz();
  const calls: string[] = [];

  searchClientOf(musicbrainz).axios.get = async (url: string) => {
    calls.push(url);
    return { data: answers[Math.min(calls.length, answers.length) - 1] };
  };

  return { musicbrainz, calls };
};

const artist = { id: 'a1', name: 'Kacey Musgraves' };
const album = { id: 'r1', title: 'Golden Hour' };

describe('MusicBrainz search caching', () => {
  it('asks again after an empty artist search', async () => {
    const query = `empty-artist-${Date.now()}`;
    const { musicbrainz, calls } = createApi([
      { artists: [] },
      { artists: [artist] },
    ]);

    assert.deepEqual(await musicbrainz.searchArtist({ query }), []);
    assert.deepEqual(await musicbrainz.searchArtist({ query }), [artist]);
    assert.equal(calls.length, 2);
  });

  it('asks again after an album search with no results key', async () => {
    const query = `missing-album-${Date.now()}`;
    const { musicbrainz, calls } = createApi([
      {},
      { 'release-groups': [album] },
    ]);

    assert.deepEqual(await musicbrainz.searchAlbum({ query }), []);
    assert.deepEqual(await musicbrainz.searchAlbum({ query }), [album]);
    assert.equal(calls.length, 2);
  });

  it('keeps a search that found something', async () => {
    const query = `found-artist-${Date.now()}`;
    const { musicbrainz, calls } = createApi([{ artists: [artist] }]);

    await musicbrainz.searchArtist({ query });
    assert.deepEqual(await musicbrainz.searchArtist({ query }), [artist]);
    assert.equal(calls.length, 1);
  });
});

describe('MusicBrainz search health', () => {
  afterEach(() => {
    resetServiceHealth();
  });

  it('pauses only searching while searches are refused, so pages still load', () => {
    const musicbrainz = new MusicBrainz();
    const lookups = (musicbrainz as unknown as Client).service;
    const searches = searchClientOf(musicbrainz).service;
    const busy = Object.assign(
      new Error('Request failed with status code 503'),
      { isAxiosError: true, response: { status: 503, headers: {} } }
    );

    assert.notEqual(searches, lookups);

    // A run of refused searches, enough to pause a service
    for (let i = 0; i < 10; i++) {
      recordServiceFailure(searches, busy);
    }

    assert.throws(() => assertServiceAvailable(searches));
    assert.doesNotThrow(() => assertServiceAvailable(lookups));
  });
});
