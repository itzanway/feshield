import { get, post } from './apiClient';
import type { Order } from '../features/orders/types';

export function fetchOrders(): Promise<Order[]> {
  return get<Order[]>('/orders');
}

export function createOrder(order: Omit<Order, 'id'>): Promise<Order> {
  return post<Order>('/orders', order);
}
