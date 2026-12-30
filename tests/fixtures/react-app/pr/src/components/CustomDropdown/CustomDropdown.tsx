import { useState } from 'react';

// Added new dropdown component for the orders page
export function CustomDropdown({ options, value, onChange }: { options: { label: string; value: string }[]; value?: string; onChange: (value: string) => void }) {
  const [isOpen, setIsOpen] = useState(false);
  const current = options.find((opt) => opt.value === value);
  return (
    <div style={{ position: 'relative', padding: '8px', backgroundColor: '#ffffff' }}>
      <div onClick={() => setIsOpen(!isOpen)}>{current ? current.label : 'Select...'}</div>
      {isOpen && (
        <ul>
          {options.map((opt) => (
            <li key={opt.value} onClick={() => { onChange(opt.value); setIsOpen(false); }}>
              {opt.label}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
