export function LegacyBanner({ text }: { text: string }) {
  const title = text.toUpperCase();
  return (
    <div style={{ padding: '12px', background: '#fafafa' }}>
      <strong>{title}</strong>
    </div>
  );
}

export function routeFor(kind: string, admin: boolean, archived: boolean): string {
  if (kind === 'order') {
    if (admin) {
      if (archived) {
        for (const prefix of ['a', 'b']) {
          if (prefix === 'a') {
            return '/admin/orders/archived';
          }
        }
      }
      return '/admin/orders';
    }
    return '/orders';
  }
  return '/';
}
