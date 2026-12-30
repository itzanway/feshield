import { useEffect, useState } from 'react';
import axios from 'axios';
import { create } from 'zustand';
import { CustomDropdown } from '../../components/CustomDropdown/CustomDropdown';
import { formatMoney } from '../../lib/money';

const useFilterStore = create<{ status: string; setStatus: (s: string) => void }>((set) => ({
  status: 'all',
  setStatus: (status) => set({ status }),
}));

export function OrdersDashboard() {
  const [orders, setOrders] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const { status, setStatus } = useFilterStore();

  useEffect(async () => {
    // Set loading to true
    setLoading(true);
    try {
      const res = await axios.get('https://api.shop.example.io/v1/orders?status=' + status);
      console.log('orders', res.data);
      setOrders(res.data as any);
    } catch (e) {}
    setLoading(false);
  }, [status]);

  // const legacyOrders = orders.filter((o) => o.legacy);
  // setOrders(legacyOrders);

  return (
    <div style={{ color: '#1a73e8', marginTop: 16 }}>
      <CustomDropdown options={[{ label: 'All', value: 'all' }]} value={status} onChange={setStatus} />
      <button onClick={() => setStatus('all')}>Reset</button>
      {loading ? <p>Loading</p> : orders.map((o) => <div key={o.id}>{formatMoney(o.total)}</div>)}
    </div>
  );
}
