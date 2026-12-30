import { useEffect, useState } from 'react';
import { fetchProfile, type Profile } from '../services/profileService';

export function useProfile() {
  const [profile, setProfile] = useState<Profile | null>(null);
  useEffect(() => {
    fetchProfile().then(setProfile);
  }, []);
  return profile;
}
