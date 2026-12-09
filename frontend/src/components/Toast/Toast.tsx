import { useCallback, useMemo } from 'react';
import { useNotificationStore, notification } from '../../store/notificationStore';
import { ToastStack, type ToastItem as AwesomeToastItem } from '../awesome-ui/ToastStack';
import { useI18n } from '../../i18n';

// Legacy toast API for backward compatibility (will be migrated gradually)
export const toast = {
  success: (message: string, duration?: number) => {
    notification.success(`warning:legacy-success-${Date.now()}` as const, message, 'normal', duration);
  },
  error: (message: string, duration?: number) => {
    notification.error(`error:legacy-error-${Date.now()}` as const, message, 'high', duration);
  },
  warning: (message: string, duration?: number) => {
    notification.warning(`warning:legacy-warning-${Date.now()}` as const, message, 'normal', duration);
  },
  info: (message: string, duration?: number) => {
    notification.info(`warning:legacy-info-${Date.now()}` as const, message, 'low', duration);
  },
};

function resolveToastTitle(key: string, type: AwesomeToastItem['type']): string {
  const prefix = key.split(':')[0] || '';
  switch (prefix) {
    case 'order': return 'Order Execution';
    case 'oco': return 'OCO Order';
    case 'trailing': return 'Trailing Stop';
    case 'automation': return 'Automation';
    case 'connection': return 'Connection';
    default:
      if (type === 'success') return 'Success';
      if (type === 'error') return 'Error';
      if (type === 'warning') return 'Warning';
      return 'Notice';
  }
}

export function ToastContainer() {
  const { t } = useI18n();
  const { toasts, remove, dismissSuppressed, suppressedCount } = useNotificationStore();

  const handleDismiss = useCallback(
    (id: string) => {
      if (id === '__suppressed__') {
        dismissSuppressed();
      } else {
        remove(id);
      }
    },
    [remove, dismissSuppressed],
  );

  const mappedToasts = useMemo<AwesomeToastItem[]>(() => {
    const items: AwesomeToastItem[] = toasts.map((item) => ({
      id: item.id,
      title: resolveToastTitle(item.key, item.type),
      message: item.message,
      type: item.type,
      duration: item.duration,
    }));
    if (suppressedCount > 0) {
      items.push({
        id: '__suppressed__',
        title: 'Rate Limit',
        message: `${suppressedCount} ${t.toast?.eventsSuppressed || 'events suppressed'}`,
        type: 'info',
        duration: 5000,
      });
    }
    return items;
  }, [toasts, suppressedCount, t.toast?.eventsSuppressed]);

  if (mappedToasts.length === 0) return null;

  return <ToastStack toasts={mappedToasts} onDismiss={handleDismiss} />;
}

