import type { ReactNode } from 'react';
import { Icon, type IconName } from '../Icon';
import { StatusIndicator, type StatusType } from '../awesome-ui/StatusIndicator';
import { UiIcon, type UiIconName } from '../awesome-ui/UiIcon';
import styles from './ui.module.css';

export interface PageHeaderProps {
  title: string;
  subtitle?: string;
  icon?: IconName;
  uiIcon?: UiIconName;
  status?: { state: StatusType; label: string };
  onRefresh?: () => void;
  refreshing?: boolean;
  refreshLabel?: string;
  rightContent?: ReactNode;
  className?: string;
}

/** Shared top header layout for workspace views with live status pill & actions. */
export function PageHeader({
  title,
  subtitle,
  icon,
  uiIcon,
  status,
  onRefresh,
  refreshing = false,
  refreshLabel = 'Refresh',
  rightContent,
  className = '',
}: PageHeaderProps) {
  return (
    <header className={`${styles.pageHeader} ${className}`}>
      <div className={styles.pageHeaderLeft}>
        {(icon || uiIcon) && (
          <div className={styles.pageIconWrap}>
            {uiIcon ? <UiIcon name={uiIcon} size={18} /> : icon ? <Icon name={icon} size="md" /> : null}
          </div>
        )}
        <div className={styles.pageHeadingText}>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className={styles.pageTitle}>{title}</h1>
            {status && (
              <StatusIndicator
                status={status.state}
                label={status.label}
                className="!py-0.5 !px-2.5 !text-[11px]"
              />
            )}
          </div>
          {subtitle && <span className={styles.pageSubtitle}>{subtitle}</span>}
        </div>
      </div>

      {(rightContent || onRefresh) && (
        <div className={styles.pageHeaderRight}>
          {rightContent}
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              className={styles.actionBtn}
            >
              <UiIcon name="refresh" size={13} className={refreshing ? 'animate-spin' : ''} />
              <span>{refreshLabel}</span>
            </button>
          )}
        </div>
      )}
    </header>
  );
}

export interface SectionHeaderProps {
  title: string;
  icon?: IconName;
  uiIcon?: UiIconName;
  badge?: ReactNode;
  action?: ReactNode;
  className?: string;
}

/** Consistent subsection title bar with icon, optional badge, and trailing action. */
export function SectionHeader({
  title,
  icon,
  uiIcon,
  badge,
  action,
  className = '',
}: SectionHeaderProps) {
  return (
    <div className={`${styles.sectionHeader} ${className}`}>
      <div className={styles.sectionTitleGroup}>
        {(icon || uiIcon) && (
          <span className={styles.sectionIcon}>
            {uiIcon ? <UiIcon name={uiIcon} size={15} /> : icon ? <Icon name={icon} size="sm" /> : null}
          </span>
        )}
        <h2 className={styles.sectionTitle}>{title}</h2>
        {badge}
      </div>
      {action}
    </div>
  );
}
