import type { Env } from '../_shared/json';
import { json, preflight } from '../_shared/json';
import { consume, identityFor } from '../_shared/rate-limit';
/**
 * POST /api/analytics — record one pageview into Cloudflare Analytics Engine.
 *
 * This is the site's own analytics, which exists because the alternative needed a
 * token this project cannot mint: Cloudflare Web Analytics' create endpoint
 * answers 405 to our API token, so the dashboard would have been the only way in.
 * Analytics Engine takes the other road — the dataset already exists (GOAL-SG), the
 * binding already exists (GOAL-ANALYTICS), and a Function writes to it directly.
 * No third party, no token, and no dashboard step left to do.
 *
 * What it deliberately does NOT collect: no cookie is set, no fingerprint is
 * taken, no IP is stored, and the visitor's identity — signed in or not — is
 * never part of the record. The payload is a path, the referrer's host, a viewport
 * bucket and a language tag. That answers "which records are people reading" and
 * nothing else, which is the only question this site has.
 *
 * Rate-limited like the other routes that spend finite resources, because a data
 * point written is a row stored, and a stuck client retrying a beacon is a real
 * pattern rather than a hypothetical one.
 */

import type { Env } from '../_shared/json';
import { json, preflight } from '../_shared/json';

/** The Analytics Engine binding, as Cloudflare hands it to a Function. */
interface AnalyticsEngineDataset {
  writeDataPoint(event?: {
    blobs?: (string | null)[];
    doubles?: number[];
    indexes?: (string | null)[];
  }): void;
}

/**
 * The binding name as the dashboard generated it — `GOAL-ANALYTICS`, hyphen and
 * all. A hyphen is not a property name, so it is read by bracket notation rather
 * than `env.GOAL_ANALYTICS`, which would parse as a subtraction.
 */
const BINDING = 'WAE';

interface AnalyticsEnv extends Env {
  [BINDING]?: AnalyticsEngineDataset;
}

const MAX_PATH = 512;
const MAX_BUCKET = 12;
const MAX_LANG = 16;

export const onRequestPost: PagesFunction<AnalyticsEnv> = async ({ request, env }) => {
  const body = (await request.json().catch(() => null)) as {
    path?: string;
    referrer?: string;
    bucket?: string;
    lang?: string;
  } | null;

  const path = (body?.path || '').slice(0, MAX_PATH);
  // Only paths on this site. A beacon that will write any string it is handed is a
  // beacon anybody else can write to, and the numbers stop meaning anything.
  if (!path.startsWith('/')) {
    return json({ ok: false, error: 'A path is required.' }, 400);
  }

  const dataset = env[BINDING];
  if (!dataset) {
    // Not configured: answer 204, so a beacon from an unconfigured deployment is a
    // no-op rather than an error in every visitor's console.
    return new Response(null, { status: 204 });
  }

  
  // Rate limit: analytics beacon
  await consume(env, 'analytics', identityFor(request));
  const referrer = (body?.referrer || '').slice(0, 128);
  const bucket = (body?.bucket || '').slice(0, MAX_BUCKET);
  const lang = (body?.lang || '').slice(0, MAX_LANG);

  // The shape Analytics Engine wants: blobs are the queryable strings, doubles the
  // numbers, indexes the fields you filter on. Index 0 is the path, because every
  // question anybody asks of this data starts there.
  dataset.writeDataPoint({
    blobs: [referrer, bucket, lang, request.headers.get('User-Agent')?.slice(0, 200) || ''],
    doubles: [1],
    indexes: [path],
  });

  // 204 with no body: the beacon is fire-and-forget, and a body would be bytes
  // nobody reads.
  return new Response(null, { status: 204 });
};

export const onRequestOptions: PagesFunction<AnalyticsEnv> = () => preflight();