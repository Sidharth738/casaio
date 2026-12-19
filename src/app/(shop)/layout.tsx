import { AnnouncementBar } from '@/components/layout/AnnouncementBar';
import { StoreHeader } from '@/components/layout/StoreHeader';
import { Footer } from '@/components/layout/Footer';
import { DeferredCartDrawer } from '@/components/cart/DeferredCartDrawer';
import { ContactWidget } from '@/components/layout/ContactWidget';
import { CurrencyProvider } from '@/context/CurrencyContext';

export default function ShopLayout({ children }: { children: React.ReactNode }) {
  return (
    <CurrencyProvider>
      <a
        href="#main-content"
        className="sr-only fixed left-4 top-4 z-[100] rounded-md bg-zinc-950 px-4 py-3 text-sm font-semibold text-white focus:not-sr-only"
      >
        Skip to main content
      </a>
      <AnnouncementBar />
      <StoreHeader />
      <main id="main-content" className="flex-1">{children}</main>
      <Footer />
      <DeferredCartDrawer />
      <ContactWidget />
    </CurrencyProvider>
  );
}
