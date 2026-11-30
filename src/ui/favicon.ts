/**
 * Returns the address of a site's own `/favicon.ico`, or `null` when the
 * bookmark does not point at an http(s) site. Using the site directly keeps
 * the feature free of third-party icon services.
 */
export function faviconUrlFor(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.host === '') {
    return null;
  }

  return `${parsed.origin}/favicon.ico`;
}

/**
 * Creates a favicon image. The caller appends it next to the fallback letter;
 * `onLoad` is expected to hide that letter. Broken or missing icons remove the
 * image so the letter stays visible.
 */
export function createFavicon(
  doc: Document,
  url: string,
  className: string,
  onLoad: () => void,
): HTMLImageElement | null {
  const src = faviconUrlFor(url);
  if (!src) return null;

  const image = doc.createElement('img');
  image.className = className;
  image.alt = '';
  image.decoding = 'async';
  image.referrerPolicy = 'no-referrer';
  image.addEventListener('load', onLoad, { once: true });
  image.addEventListener('error', () => image.remove(), { once: true });
  image.src = src;

  return image;
}
