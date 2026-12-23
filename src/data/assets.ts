/**
 * Canonical asset URLs are R2 paths served by the Pages Function at
 * /api/assets/<key>. That Function, and the R2 binding behind it, do not exist
 * in `astro dev`, so local development would show every image as broken. In
 * dev only, the same files are served from public/ instead; the deployed build
 * always uses the R2 path.
 *
 *   /api/assets/goal/themes/history.webp  ->  /themes/history.webp  (dev)
 *   /api/assets/goal/brand/logo.png       ->  /brand/logo.png       (dev)
 */
export function assetUrl(r2Path: string): string {
  if (!import.meta.env.DEV) return r2Path;
  return r2Path.replace(/^\/api\/assets\/goal/, '');
}
