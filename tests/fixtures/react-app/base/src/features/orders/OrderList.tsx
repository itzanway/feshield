import { Card } from '@/components/Card/Card';
import { useOrders } from '@/hooks/useOrders';
import { formatCurrency } from '@/utils/formatCurrency';
import { useAppSelector } from '@/store/hooks';
import styles from './OrderList.module.scss';

export function OrderList() {
  const { orders } = useOrders();
  const cart = useAppSelector((s) => s.cart.items);
  return (
    <Card title={`Orders (${cart.length} in cart)`}>
      <ul className={styles.list}>
        {orders.map((o) => (
          <li key={o.id}>{formatCurrency(o.total)}</li>
        ))}
      </ul>
    </Card>
  );
}
