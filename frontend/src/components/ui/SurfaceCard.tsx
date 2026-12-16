import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import { SpotlightGlareCard } from '../awesome-ui/SpotlightGlareCard';
import styles from './ui.module.css';

export type SurfaceVariant = 'default' | 'elevated' | 'interactive' | 'accent' | 'danger';
export type SurfacePadding = 'none' | 'sm' | 'md' | 'lg';

export interface SurfaceCardProps {
  children: ReactNode;
  variant?: SurfaceVariant;
  padding?: SurfacePadding;
  glare?: boolean;
  glareOpacity?: number;
  enableTilt?: boolean;
  className?: string;
  contentClassName?: string;
  style?: CSSProperties;
  onClick?: (e: MouseEvent<HTMLDivElement>) => void;
}

const VARIANT_CLASS: Record<SurfaceVariant, string> = {
  default: '',
  elevated: styles.surfaceElevated,
  interactive: styles.surfaceInteractive,
  accent: styles.surfaceAccent,
  danger: styles.surfaceDanger,
};

const PAD_CLASS: Record<SurfacePadding, string> = {
  none: styles.padNone,
  sm: styles.padSm,
  md: styles.padMd,
  lg: styles.padLg,
};

/** Token-native card container backed optionally by awesome-ui SpotlightGlareCard. */
export function SurfaceCard({
  children,
  variant = 'default',
  padding = 'md',
  glare = false,
  glareOpacity = 0.14,
  enableTilt = false,
  className = '',
  contentClassName = '',
  style,
  onClick,
}: SurfaceCardProps) {
  const interactiveCls = onClick && variant === 'default' ? styles.surfaceInteractive : '';
  const baseCls = [
    styles.surface,
    VARIANT_CLASS[variant],
    PAD_CLASS[padding],
    interactiveCls,
    className,
  ]
    .filter(Boolean)
    .join(' ');

  if (glare) {
    return (
      <SpotlightGlareCard
        glareOpacity={glareOpacity}
        enableTilt={enableTilt}
        onClick={onClick}
        style={style}
        className={`${styles.surfaceGlare} ${baseCls}`}
        contentClassName={contentClassName}
      >
        {children}
      </SpotlightGlareCard>
    );
  }

  return (
    <div onClick={onClick} style={style} className={baseCls}>
      {contentClassName ? <div className={contentClassName}>{children}</div> : children}
    </div>
  );
}
