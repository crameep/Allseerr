import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isTitleUnavailable } from './titleUnavailable';

const failure = (status?: number) => ({
  response: status === undefined ? undefined : { status },
});

describe('isTitleUnavailable', () => {
  it('is true when the service a title is read from could not answer', () => {
    assert.equal(isTitleUnavailable(failure(503)), true);
    assert.equal(isTitleUnavailable(failure(502)), true);
  });

  it('is false for a title that does not exist', () => {
    assert.equal(isTitleUnavailable(failure(404)), false);
  });

  it('is false for other failures, which stay shown as before', () => {
    assert.equal(isTitleUnavailable(failure(500)), false);
    assert.equal(isTitleUnavailable(failure()), false);
    assert.equal(isTitleUnavailable(new Error('Network Error')), false);
    assert.equal(isTitleUnavailable(undefined), false);
  });
});
