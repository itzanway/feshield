import { get } from './apiClient';

export interface Profile {
  id: string;
  name: string;
}

export function fetchProfile(): Promise<Profile> {
  return get<Profile>('/me');
}
