import { describe, it, expect, beforeEach } from 'vitest';
import { applyThemePreference, resolveTheme, toggleResolvedTheme } from './theme';

describe('theme utilities', () => {
  beforeEach(() => {
    const attrs: Record<string, string> = {};
    const classes = new Set<string>();
    const storage: Record<string, string> = {};
    (globalThis as any).document = {
      documentElement: {
        setAttribute: (k: string, v: string) => { attrs[k] = v; },
        getAttribute: (k: string) => attrs[k] ?? null,
        classList: {
          toggle: (c: string, force?: boolean) => {
            if (force) classes.add(c);
            else classes.delete(c);
            return classes.has(c);
          },
          contains: (c: string) => classes.has(c),
        },
      },
    };
    (globalThis as any).localStorage = {
      getItem: (k: string) => storage[k] ?? null,
      setItem: (k: string, v: string) => { storage[k] = v; },
      removeItem: (k: string) => { delete storage[k]; },
    };
  });

  it('resolves explicit light/dark preferences directly', () => {
    expect(resolveTheme('light')).toBe('light');
    expect(resolveTheme('dark')).toBe('dark');
  });

  it('synchronizes data-theme and .dark class together', () => {
    const root = (globalThis as any).document.documentElement;
    applyThemePreference('light', true);
    expect(root.getAttribute('data-theme')).toBe('light');
    expect(root.classList.contains('dark')).toBe(false);

    const toggled = toggleResolvedTheme();
    expect(toggled).toBe('dark');
    expect(root.getAttribute('data-theme')).toBe('dark');
    expect(root.classList.contains('dark')).toBe(true);
  });
});
