import { useEffect, useState } from 'react';
import { fetchOrders } from '../services/ordersService';
import type { Order } from '../features/orders/types';

export function useOrders() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    fetchOrders().then(setOrders, setError);
  }, []);
  return { orders, error };
}
