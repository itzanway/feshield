import { get } from './apiClient';

export function fetchProducts(): Promise<string[]> {
  return get<string[]>('/products');
}
