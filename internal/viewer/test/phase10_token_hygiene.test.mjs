// phase10_token_hygiene.test.mjs - pairing/auth UX regressions: opening the
// viewer WITHOUT ?token= must degrade gracefully on a 401, while ?token= and
// X-OpenCloudXR-Token auth keep working exactly as before.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendTokenToUrl,
  fetchLiveCertInfo,
  resolveAuthToken,
  tokenFromLocationSearch,
} from '../web/q72-viewer.mjs';

describe('Phase 10 token hygiene', () => {
  it('tokenFromLocationSearch reads only an explicit ?token=', () => {
    assert.equal(tokenFromLocationSearch(''), '');
    assert.equal(tokenFromLocationSearch('?hud=1'), '');
    assert.equal(tokenFromLocationSearch('?token=abc123'), 'abc123');
  });

  it('resolveAuthToken prefers an explicit option and falls back to the URL', () => {
    assert.equal(resolveAuthToken({ token: 'opt' }), 'opt');
    assert.equal(resolveAuthToken({}), '');
  });

  it('an explicit empty token ignores a stale page token after cookie unlock', () => {
    const previous = globalThis.location;
    globalThis.location = { search: '?token=stale' };
    try {
      assert.equal(resolveAuthToken({}), 'stale');
      assert.equal(resolveAuthToken({ token: '' }), '');
      assert.equal(resolveAuthToken({ token: 'valid' }), 'valid');
    } finally {
      if (previous === undefined) delete globalThis.location;
      else globalThis.location = previous;
    }
  });

  it('appendTokenToUrl never duplicates an existing token and is a no-op without one', () => {
    assert.equal(appendTokenToUrl('https://h:4433/q72b', ''), 'https://h:4433/q72b');
    assert.equal(appendTokenToUrl('https://h:4433/q72b?token=old', 'new'), 'https://h:4433/q72b?token=old');
    const u = new URL(appendTokenToUrl('https://h:4433/q72b?x=1', 'new'));
    assert.equal(u.searchParams.get('token'), 'new');
    assert.equal(u.searchParams.get('x'), '1');
  });

  it('a 401 on /api/status degrades to empty status instead of throwing', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return {
        ok: false,
        status: 401,
        json: async () => {
          throw new Error('401 body is not JSON');
        },
      };
    };
    const info = await fetchLiveCertInfo({ fetchImpl, token: 'abc123' });
    assert.deepEqual(info, { hashHex: null, caTrusted: false, certMode: null, micCodec: null, foveationK: null });
    assert.equal(calls[0].url, '/api/status');
    assert.equal(calls[0].init.headers['X-OpenCloudXR-Token'], 'abc123');
  });
});
