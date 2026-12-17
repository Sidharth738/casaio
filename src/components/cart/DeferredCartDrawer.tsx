'use client';

import dynamic from 'next/dynamic';
import { useCart } from '@/hooks/useCart';

const CartDrawer = dynamic(
  () => import('@/components/cart/CartDrawer').then((module) => module.CartDrawer),
  { loading: () => null },
);

export function DeferredCartDrawer() {
  const { isOpen } = useCart();
  return isOpen ? <CartDrawer /> : null;
}
