import { Button } from '@/components/Button';
import { Modal } from '@/components/Modal/Modal';
import { useProfile } from '@/hooks/useProfile';
import { useToggle } from '@/hooks/useToggle';

export function ProfilePage() {
  const profile = useProfile();
  const [open, toggle] = useToggle();
  return (
    <main>
      <h1>{profile?.name}</h1>
      <Button onClick={toggle}>Edit</Button>
      {open && (
        <Modal title="Edit profile" onClose={toggle}>
          <p>Form goes here</p>
        </Modal>
      )}
    </main>
  );
}
