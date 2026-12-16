import { UiIcon } from '../awesome-ui/UiIcon';
import styles from './ui.module.css';

export interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  size?: 'sm' | 'md';
  ariaLabel?: string;
  className?: string;
}

/** Token-styled filter input with search glyph and clear button. */
export function SearchInput({
  value,
  onChange,
  placeholder = 'Search...',
  size = 'sm',
  ariaLabel,
  className = '',
}: SearchInputProps) {
  return (
    <div
      className={`${styles.searchBox} ${size === 'md' ? styles.searchBoxMd : styles.searchBoxSm} ${className}`}
    >
      <span className={styles.searchIcon} aria-hidden="true">
        <UiIcon name="search" size={13} />
      </span>
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel || placeholder}
        className={styles.searchInput}
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange('')}
          aria-label="Clear search"
          className={styles.searchClear}
        >
          <UiIcon name="x" size={11} />
        </button>
      )}
    </div>
  );
}
