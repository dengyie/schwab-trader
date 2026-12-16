import type { ReactNode } from 'react';
import { Icon, type IconName } from '../Icon';
import { Sparkline } from '../Chart/Sparkline';
import { AnimatedCounter } from '../awesome-ui/AnimatedCounter';
import { SurfaceCard } from './SurfaceCard';
import styles from './ui.module.css';

export type StatTone = 'blue' | 'green' | 'orange' | 'purple' | 'red' | 'neutral';

const TONE_CLASS: Record<StatTone, string> = {
  blue: styles.toneBlue,
  green: styles.toneGreen,
  orange: styles.toneOrange,
  purple: styles.tonePurple,
  red: styles.toneRed,
  neutral: styles.toneNeutral,
};

export interface StatTileProps {
  label: string;
  value: string | number;
  prefix?: string;
  suffix?: string;
  decimals?: number;
  subValue?: ReactNode;
  tone?: StatTone;
  icon?: IconName;
  sparkData?: number[];
  sparkColor?: string;
  highlight?: boolean;
  badge?: ReactNode;
  glare?: boolean;
  onClick?: () => void;
  className?: string;
}

/** Shared animated KPI card used across Overview, Orders, Markets, and AI Control. */
export function StatTile({
  label,
  value,
  prefix = '',
  suffix = '',
  decimals = 0,
  subValue,
  tone = 'blue',
  icon,
  sparkData,
  sparkColor = '#3b82f6',
  highlight = false,
  badge,
  glare = true,
  onClick,
  className = '',
}: StatTileProps) {
  return (
    <SurfaceCard
      variant={highlight ? 'accent' : onClick ? 'interactive' : 'default'}
      padding="md"
      glare={glare}
      glareOpacity={0.14}
      onClick={onClick}
      className={`${TONE_CLASS[tone]} ${className}`}
    >
      <div className={styles.statTile}>
        <div className={styles.statTileTop}>
          <div className={styles.statTileLabelWrap}>
            {icon && (
              <div className={styles.statTileIcon}>
                <Icon name={icon} size="xs" />
              </div>
            )}
            <span className={styles.statTileLabel}>{label}</span>
          </div>
          {badge}
        </div>

        <div className={styles.statTileBody}>
          <div className={styles.statTileValueWrap}>
            <span className={styles.statTileValue}>
              {typeof value === 'number' ? (
                value === 0 && !prefix && !suffix && decimals === 0 ? (
                  '0'
                ) : (
                  <AnimatedCounter
                    target={value}
                    prefix={prefix}
                    suffix={suffix}
                    decimals={decimals}
                    duration={550}
                  />
                )
              ) : (
                value
              )}
            </span>
            {subValue && <div className={styles.statTileSub}>{subValue}</div>}
          </div>

          {sparkData && sparkData.length >= 2 && (
            <Sparkline data={sparkData} width={64} height={24} color={sparkColor} lineWidth={1.5} />
          )}
        </div>
      </div>
    </SurfaceCard>
  );
}
