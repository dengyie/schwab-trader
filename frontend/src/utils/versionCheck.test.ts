import { describe, expect, it } from 'vitest';
import {
  fetchRemoteVersionManifest,
  isNewerManifestAvailable,
  type AppVersionManifest,
} from './versionCheck';

describe('versionCheck helpers', () => {
  it('ignores dev, test-build, empty, or identical manifests', () => {
    const sample: AppVersionManifest = { buildId: 'abc1234-k9f1' };

    expect(isNewerManifestAvailable('', sample)).toBe(false);
    expect(isNewerManifestAvailable('dev', sample)).toBe(false);
    expect(isNewerManifestAvailable('test-build', sample)).toBe(false);
    expect(isNewerManifestAvailable('abc1234-k9f1', sample)).toBe(false);
    expect(isNewerManifestAvailable('abc1234-k9f1', null)).toBe(false);
    expect(isNewerManifestAvailable('abc1234-k9f1', { buildId: '   ' })).toBe(false);
  });

  it('detects when a newer remote buildId differs from running buildId', () => {
    expect(
      isNewerManifestAvailable('old123-1', {
        buildId: 'new456-2',
        commit: 'new456',
      }),
    ).toBe(true);
  });

  it('parses valid JSON manifest and rejects HTML fallback or failed requests', async () => {
    const validFetch = (async () =>
      ({
        ok: true,
        headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }),
        json: async () => ({
          buildId: 'd160813-x1',
          commit: 'd160813',
          builtAt: '2026-12-16T12:00:00Z',
        }),
      }) as Response) as typeof fetch;

    const valid = await fetchRemoteVersionManifest(validFetch);
    expect(valid).toEqual({
      buildId: 'd160813-x1',
      commit: 'd160813',
      builtAt: '2026-12-16T12:00:00Z',
    });

    const htmlFallbackFetch = (async () =>
      ({
        ok: true,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        json: async () => ({ buildId: 'should-not-parse' }),
      }) as Response) as typeof fetch;
    expect(await fetchRemoteVersionManifest(htmlFallbackFetch)).toBeNull();

    const errorFetch = (async () =>
      ({
        ok: false,
        status: 404,
        headers: new Headers({ 'content-type': 'application/json' }),
      }) as Response) as typeof fetch;
    expect(await fetchRemoteVersionManifest(errorFetch)).toBeNull();

    const networkErrorFetch = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    expect(await fetchRemoteVersionManifest(networkErrorFetch)).toBeNull();
  });
});
