import { Button } from '@/components/Button';
import { Dropdown } from '@/components/Dropdown';

export function OrderFilters({ onReset }: { onReset: () => void }) {
  return (
    <div>
      <Dropdown options={[{ label: 'All', value: 'all' }]} onChange={() => undefined} />
      <Button onClick={onReset}>Reset</Button>
    </div>
  );
}
