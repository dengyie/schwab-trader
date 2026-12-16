import { useEffect, type ReactNode } from 'react';
import { UiIcon } from '../awesome-ui/UiIcon';
import styles from './ui.module.css';

export interface ModalDrawerProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  headerExtra?: ReactNode;
  width?: number | string;
  children: ReactNode;
}

/** Accessible frosted-backdrop slide-over drawer supporting Escape dismiss. */
export function ModalDrawer({
  open,
  onClose,
  title,
  subtitle,
  headerExtra,
  width = 420,
  children,
}: ModalDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className={styles.drawerOverlay} onClick={onClose} role="presentation">
      <aside
        className={styles.drawerPanel}
        style={{ width }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className={styles.drawerHeader}>
          <div className={styles.drawerTitleWrap}>
            <div className="flex items-center gap-2">
              <h3 className={styles.drawerTitle}>{title}</h3>
              {headerExtra}
            </div>
            {subtitle && <span className={styles.drawerSub}>{subtitle}</span>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close drawer"
            className={styles.drawerCloseBtn}
          >
            <UiIcon name="x" size={14} />
          </button>
        </div>
        <div className={styles.drawerBody}>{children}</div>
      </aside>
    </div>
  );
}
