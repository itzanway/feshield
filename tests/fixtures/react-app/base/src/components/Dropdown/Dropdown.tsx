import { useState } from 'react';
import styles from './Dropdown.module.scss';

export interface DropdownOption {
  label: string;
  value: string;
}

export interface DropdownProps {
  options: DropdownOption[];
  value?: string;
  placeholder?: string;
  onChange: (value: string) => void;
}

export function Dropdown({ options, value, placeholder, onChange }: DropdownProps) {
  const [open, setOpen] = useState(false);
  const selected = options.find((o) => o.value === value);
  return (
    <div className={styles.dropdown}>
      <button type="button" className={styles.trigger} onClick={() => setOpen(!open)}>
        {selected ? selected.label : placeholder}
      </button>
      {open && (
        <ul className={styles.menu} role="listbox">
          {options.map((o) => (
            <li key={o.value} role="option" aria-selected={o.value === value} onClick={() => { onChange(o.value); setOpen(false); }}>
              {o.label}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
