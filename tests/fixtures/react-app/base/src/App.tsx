import { Button } from './components/Button';
import { OrderList } from './features/orders/OrderList';
import { ProfilePage } from './features/profile/ProfilePage';

export function App() {
  return (
    <>
      <ProfilePage />
      <OrderList />
      <Button>Help</Button>
    </>
  );
}
