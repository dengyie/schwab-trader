import React, { useEffect, useRef, useState } from "react";

export interface AnimatedCounterProps {
  /** Target final value to count up to */
  target: number;
  /** Initial starting value, default 0 */
  start?: number;
  /** Duration in milliseconds, default 1500 */
  duration?: number;
  /** Delay in milliseconds before animation starts, default 0 */
  delay?: number;
  /** Suffix string attached to the number (e.g. "+", "%", "k") */
  suffix?: string;
  /** Prefix string attached to the number (e.g. "$", "¥") */
  prefix?: string;
  /** Decimal precision for formatted value (default 0) */
  decimals?: number;
  className?: string;
  style?: React.CSSProperties;
}

const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);

export const AnimatedCounter: React.FC<AnimatedCounterProps> = ({
  target,
  start = 0,
  duration = 1500,
  delay = 0,
  suffix = "",
  prefix = "",
  decimals = 0,
  className = "",
  style,
}) => {
  const [displayValue, setDisplayValue] = useState<number>(start);
  const elRef = useRef<HTMLSpanElement | null>(null);
  const enteredRef = useRef<boolean>(false);
  const currentRef = useRef<number>(start);

  const roundVal = (n: number) => {
    if (decimals <= 0) return Math.round(n);
    const factor = Math.pow(10, decimals);
    return Math.round(n * factor) / factor;
  };

  useEffect(() => {
    const el = elRef.current;
    if (!el) return;

    let rafId = 0;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const runAnimation = (from: number, to: number, animDuration: number, animDelay: number) => {
      if (typeof window === "undefined" || typeof requestAnimationFrame === "undefined") {
        currentRef.current = to;
        setDisplayValue(to);
        return;
      }
      const startAnim = () => {
        const startTime = performance.now();
        const range = to - from;
        if (Math.abs(range) < 1e-9 || animDuration <= 0) {
          currentRef.current = to;
          setDisplayValue(to);
          return;
        }
        const tick = (now: number) => {
          const elapsed = now - startTime;
          const progress = Math.min(1, Math.max(0, elapsed / animDuration));
          const next = roundVal(from + easeOutCubic(progress) * range);
          currentRef.current = next;
          setDisplayValue(next);
          if (progress < 1) {
            rafId = requestAnimationFrame(tick);
          } else {
            currentRef.current = to;
            setDisplayValue(to);
          }
        };
        rafId = requestAnimationFrame(tick);
      };

      if (animDelay > 0) {
        timeoutId = setTimeout(startAnim, animDelay);
      } else {
        startAnim();
      }
    };

    if (typeof IntersectionObserver === "undefined") {
      enteredRef.current = true;
      currentRef.current = target;
      setDisplayValue(target);
      return;
    }

    if (enteredRef.current) {
      runAnimation(currentRef.current, target, Math.min(duration, 450), 0);
      return () => {
        if (timeoutId) clearTimeout(timeoutId);
        if (rafId) cancelAnimationFrame(rafId);
      };
    }

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting || enteredRef.current) return;
          enteredRef.current = true;
          observer.unobserve(entry.target);
          runAnimation(start, target, duration, delay);
        });
      },
      { threshold: 0.1 }
    );

    observer.observe(el);

    return () => {
      observer.disconnect();
      if (timeoutId) clearTimeout(timeoutId);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [target, start, duration, delay, decimals]);

  return (
    <span
      ref={elRef}
      className={`font-mono tabular-nums ${className}`}
      style={style}
    >
      {prefix}
      {decimals > 0 ? displayValue.toFixed(decimals) : displayValue}
      {suffix}
    </span>
  );
};
