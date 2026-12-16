import type { ReactNode } from 'react';
import { UiIcon } from '../awesome-ui/UiIcon';
import styles from './ui.module.css';

export type PillTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'ai';

const TONE_CLASS: Record<PillTone, string> = {
  neutral: styles.pillNeutral,
  info: styles.pillInfo,
  success: styles.pillSuccess,
  warning: styles.pillWarning,
  danger: styles.pillDanger,
  ai: styles.pillAi,
};

export interface StatusPillProps {
  children: ReactNode;
  tone?: PillTone;
  dot?: boolean;
  title?: string;
  className?: string;
}

/** Semantic token badge used consistently for order, circuit, and outcome states. */
export function StatusPill({
  children,
  tone = 'neutral',
  dot = false,
  title,
  className = '',
}: StatusPillProps) {
  return (
    <span title={title} className={`${styles.pill} ${TONE_CLASS[tone]} ${className}`}>
      {dot && <span className={styles.pillDot} aria-hidden="true" />}
      {children}
    </span>
  );
}

export interface AiSourceTagProps {
  reason?: string | null;
  label?: string;
  className?: string;
}

/** Crisp AI attribution badge replacing inline hardcoded violet tags. */
export function AiSourceTag({ reason, label = 'AI', className = '' }: AiSourceTagProps) {
  return (
    <span title={reason || 'AI Agent'} className={`${styles.aiTag} ${className}`}>
      <UiIcon name="sparkles" size={10} />
      <span>{label}</span>
    </span>
  );
}

export interface MarketBadgeProps {
  market: string;
  className?: string;
}

/** Monospace market venue code tag (US / HK / JP / CN / CRYPTO). */
export function MarketBadge({ market, className = '' }: MarketBadgeProps) {
  return <span className={`${styles.marketBadge} ${className}`}>{market}</span>;
}
