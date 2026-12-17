/** Hosts that Next Image is configured to optimize for product photos. */
export const PRODUCT_IMAGE_REMOTE_HOSTS = [
  'images.unsplash.com',
  'firebasestorage.googleapis.com',
] as const;

const TELEGRAM_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const PRODUCT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const TELEGRAM_MEDIA_PATH = '/api/telegram/media';

function addProductIdToTelegramMediaUrl(source: string, productId?: string): string {
  if (!productId || !PRODUCT_ID_PATTERN.test(productId)) return source;

  const url = new URL(source, 'https://casaio.invalid');
  if (url.pathname !== TELEGRAM_MEDIA_PATH) return source;

  const fileId = url.searchParams.get('fileId');
  if (!fileId || !TELEGRAM_FILE_ID_PATTERN.test(fileId)) return source;

  url.searchParams.set('productId', productId);
  return `${url.pathname}${url.search}`;
}

/**
 * Product records may outlive image-host configuration changes or contain URLs
 * supplied by sellers. Validate before rendering so bad records use the UI
 * fallback instead of making next/image throw during render.
 */
export function getSafeProductImageSource(value: unknown, productId?: string): string | null {
  if (typeof value !== 'string') return null;

  const source = value.trim();
  if (!source || /[\\\u0000-\u001f]/.test(source)) return null;

  // Root-relative files are served from this application and need no remote
  // image configuration. Protocol-relative URLs are deliberately excluded.
  if (source.startsWith('/') && !source.startsWith('//')) {
    return addProductIdToTelegramMediaUrl(source, productId);
  }

  // Telegram uploads are stored as file IDs. The server-side proxy keeps the
  // bot token out of image URLs.
  if (!source.startsWith('http://') && !source.startsWith('https://')) {
    if (!TELEGRAM_FILE_ID_PATTERN.test(source)) return null;
    return addProductIdToTelegramMediaUrl(
      `${TELEGRAM_MEDIA_PATH}?fileId=${encodeURIComponent(source)}`,
      productId,
    );
  }

  try {
    const url = new URL(source);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      !PRODUCT_IMAGE_REMOTE_HOSTS.includes(url.hostname as (typeof PRODUCT_IMAGE_REMOTE_HOSTS)[number])
    ) {
      return null;
    }

    return url.href;
  } catch {
    return null;
  }
}
