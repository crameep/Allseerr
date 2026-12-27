import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { resetServiceHealth } from '@server/api/externalApiHealth';
import type { AxiosAdapter, AxiosInstance } from 'axios';
import { AxiosError } from 'axios';
import MusicBrainz from '.';

type Client = {
  axios: AxiosInstance & {
    setRateLimitOptions: (options: {
      maxRequests: number;
      perMilliseconds: number;
    }) => void;
  };
  busyRetryDelay: number;
};

const lookupClientOf = (musicbrainz: MusicBrainz): Client =>
  musicbrainz as unknown as Client;

const searchClientOf = (musicbrainz: MusicBrainz): Client =>
  (musicbrainz as unknown as { searches: Client }).searches;

/**
 * A MusicBrainz client whose searches are answered in turn from the given
 * bodies, counting the requests that reach the network
 */
const createApi = (answers: unknown[]) => {
  const musicbrainz = new MusicBrainz();
  const calls: string[] = [];

  (searchClientOf(musicbrainz).axios as { get: unknown }).get = async (
    url: string
  ) => {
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

  it('pauses only searching while searches are refused, so pages still load', async () => {
    const musicbrainz = new MusicBrainz();
    const searches = searchClientOf(musicbrainz);
    const lookups = lookupClientOf(musicbrainz);
    const query = `refused-${Date.now()}`;
    const releaseGroupId = '1dc4c347-a1db-32aa-b14f-bc9cc507b843';
    let refusals = 0;

    const busy: AxiosAdapter = async (config) => {
      refusals++;
      throw new AxiosError(
        'Request failed with status code 503',
        'ERR_BAD_RESPONSE',
        config,
        undefined,
        {
          data: '',
          status: 503,
          statusText: 'Service Unavailable',
          headers: {},
          config,
        }
      );
    };

    // Neither the wait before asking again nor the rate limit slows the test
    searches.busyRetryDelay = 0;
    searches.axios.setRateLimitOptions({
      maxRequests: 1000,
      perMilliseconds: 1,
    });
    searches.axios.defaults.adapter = busy;
    lookups.axios.defaults.adapter = async (config) => ({
      data: { id: releaseGroupId, title: 'OK Computer' },
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    });

    // Each refused search is asked once more; three of them are the run of
    // busy answers that pauses the service
    for (let i = 0; i < 3; i++) {
      await assert.rejects(
        musicbrainz.searchAlbum({ query: `${query}-${i}` }),
        /status code 503/
      );
    }
    assert.equal(refusals, 6);

    // Searching is paused: the next search fails without being sent
    await assert.rejects(
      musicbrainz.searchArtist({ query }),
      /is not answering/
    );
    assert.equal(refusals, 6);

    // A lookup by id is still sent and answered
    const found = await musicbrainz.getAlbum({ releaseGroupId });
    assert.equal(found.title, 'OK Computer');
  });
});
