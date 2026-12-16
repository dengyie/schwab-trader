import { Icon, type IconName } from '../Icon';
import { UiIcon, type UiIconName } from '../awesome-ui/UiIcon';
import styles from './ui.module.css';

export interface SegmentedTabItem<T extends string> {
  id: T;
  label: string;
  icon?: IconName;
  uiIcon?: UiIconName;
  badge?: string | number;
  tone?: 'default' | 'success' | 'danger';
}

export interface SegmentedTabsProps<T extends string> {
  items: SegmentedTabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  variant?: 'capsule' | 'underline' | 'pills';
  size?: 'sm' | 'md';
  scrollable?: boolean;
  ariaLabel?: string;
  className?: string;
}

/** Accessible segmented tab/pill switcher shared across desktop & mobile pages. */
export function SegmentedTabs<T extends string>({
  items,
  value,
  onChange,
  variant = 'capsule',
  size = 'sm',
  scrollable = false,
  ariaLabel = 'Tabs',
  className = '',
}: SegmentedTabsProps<T>) {
  const variantCls =
    variant === 'underline'
      ? styles.tabUnderline
      : variant === 'pills'
        ? styles.tabPills
        : styles.tabCapsule;
  const sizeCls = size === 'md' ? styles.tabBtnMd : styles.tabBtnSm;

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`${styles.tabTrack} ${variantCls} ${scrollable ? styles.tabScrollable : ''} ${className}`}
    >
      {items.map((item) => {
        const active = value === item.id;
        const toneCls =
          item.tone === 'success'
            ? styles.tabToneSuccess
            : item.tone === 'danger'
              ? styles.tabToneDanger
              : '';
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(item.id)}
            className={`${styles.tabBtn} ${sizeCls} ${active ? styles.tabBtnActive : ''} ${toneCls}`}
          >
            {item.uiIcon ? (
              <UiIcon name={item.uiIcon} size={size === 'md' ? 15 : 13} />
            ) : item.icon ? (
              <Icon name={item.icon} size="xs" />
            ) : null}
            <span>{item.label}</span>
            {item.badge !== undefined && item.badge !== null && item.badge !== 0 && (
              <span className={styles.tabBadge}>{item.badge}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
