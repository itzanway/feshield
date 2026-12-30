import { Button } from '@/components/Button';

export function ProfileSettings({ onSave }: { onSave: () => void }) {
  return (
    <form>
      <Button type="submit" onClick={onSave}>
        Save
      </Button>
    </form>
  );
}
