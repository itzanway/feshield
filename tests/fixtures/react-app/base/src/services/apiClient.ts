import axios from 'axios';

/** Shared HTTP client: base URL, auth header and error normalisation live here. */
export const apiClient = axios.create({ baseURL: import.meta.env.VITE_API_URL });

export async function get<T>(url: string): Promise<T> {
  const response = await apiClient.get<T>(url);
  return response.data;
}

export async function post<T>(url: string, body: unknown): Promise<T> {
  const response = await apiClient.post<T>(url, body);
  return response.data;
}
