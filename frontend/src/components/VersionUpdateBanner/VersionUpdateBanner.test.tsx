import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VersionUpdateBannerView } from './VersionUpdateBanner';

describe('VersionUpdateBannerView', () => {
  it('renders nothing when no update is available', () => {
    const html = renderToStaticMarkup(
      <VersionUpdateBannerView
        visible={false}
        onReload={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(html).toBe('');
  });

  it('renders accessible bottom notification with version badge and refresh trigger', () => {
    const html = renderToStaticMarkup(
      <VersionUpdateBannerView
        visible
        versionLabel="a1b2c3d"
        onReload={() => {}}
        onDismiss={() => {}}
      />,
    );

    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('a1b2c3d');
    expect(html).toContain('type="button"');
  });
});
