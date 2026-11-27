import { useEffect, useState } from 'react';
import { Monitor } from 'lucide-react';
import { subscribeShopPcStatus, type ShopPcStatus } from '@/lib/shop-pc';

/** Tiny status next to the photo count. Renders nothing unless paired with a shop PC. */
export function ShopPcPill() {
  const [s, setS] = useState<ShopPcStatus | null>(null);
  useEffect(() => subscribeShopPcStatus(setS), []);
  if (!s?.connected) return null;
  const problem = !s.paused && (s.lastError || !s.online) && s.waiting > 0;
  const label = s.paused ? 'PC paused' : s.waiting > 0 ? `PC ${s.waiting}↑` : 'PC ✓';
  const tone = problem ? 'bg-destructive/15 text-destructive' : s.paused ? 'bg-amber-500/15 text-amber-600' : s.waiting > 0 ? 'bg-primary/10 text-primary' : 'bg-green-600/10 text-green-700';
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${tone}`} title={s.lastError ?? undefined}>
      <Monitor className="h-3 w-3" />{label}
    </span>
  );
}
