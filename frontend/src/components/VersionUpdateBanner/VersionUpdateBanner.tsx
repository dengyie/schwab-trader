import { useI18n } from '../../i18n';
import { useVersionCheck } from '../../utils/versionCheck';
import { UiIcon } from '../awesome-ui/UiIcon';
import { StatusPill } from '../ui';
import styles from './VersionUpdateBanner.module.css';

export interface VersionUpdateBannerViewProps {
  visible: boolean;
  versionLabel?: string | null;
  isPreloadFallback?: boolean;
  onReload: () => void;
  onDismiss: () => void;
}

/** Pure presentational bottom glass banner notifying users of a newer deployed SPA release. */
export function VersionUpdateBannerView({
  visible,
  versionLabel,
  isPreloadFallback = false,
  onReload,
  onDismiss,
}: VersionUpdateBannerViewProps) {
  const { t } = useI18n();
  if (!visible) return null;

  const copy = t.versionUpdate;
  const tag = versionLabel || 'latest';
  const description = isPreloadFallback
    ? copy.preloadMessage
    : copy.message.replace('{version}', tag);

  return (
    <div className={styles.wrapper} role="status" aria-live="polite">
      <div className={styles.banner}>
        <div className={styles.left}>
          <div className={styles.iconBadge} aria-hidden="true">
            <UiIcon name="sparkles" size={16} />
          </div>
          <div className={styles.textGroup}>
            <div className={styles.titleRow}>
              <span className={styles.title}>{copy.title}</span>
              {versionLabel && (
                <StatusPill tone="info" dot className="font-mono">
                  {versionLabel}
                </StatusPill>
              )}
            </div>
            <span className={styles.message}>{description}</span>
          </div>
        </div>

        <div className={styles.actions}>
          <button type="button" className={styles.refreshBtn} onClick={onReload}>
            <UiIcon name="refresh" size={13} />
            <span>{copy.refreshNow}</span>
          </button>
          <button
            type="button"
            className={styles.dismissBtn}
            onClick={onDismiss}
            aria-label={copy.later}
            title={copy.later}
          >
            <UiIcon name="x" size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}

export function VersionUpdateBanner() {
  const { hasUpdate, availableVersion, preloadFailed, dismiss, reloadToUpdate } = useVersionCheck();
  const label = availableVersion?.commit || availableVersion?.buildId?.slice(0, 7) || null;

  return (
    <VersionUpdateBannerView
      visible={hasUpdate}
      versionLabel={label}
      isPreloadFallback={preloadFailed && !availableVersion}
      onReload={reloadToUpdate}
      onDismiss={dismiss}
    />
  );
}
