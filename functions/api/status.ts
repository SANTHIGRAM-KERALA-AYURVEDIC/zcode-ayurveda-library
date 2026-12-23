/**
 * GET /api/status — a live check of the whole stack, from inside the deployment.
 *
 * This is the endpoint behind the admin's status board. It is deliberately not the
 * pre-flight script: that one needs the Cloudflare API token from the workspace
 * and can see the *account*; this one runs in the Worker and sees only what the
 * Worker can see — its own bindings and secrets. Which turns out to be most of it.
 *
 *   D1          reachability, and whether the nightly cursor's last run is stale
 *   Neon        the TEST editorial database (pins), when configured
 *   R2          the keyword index object, and its size
 *   Zilliz      collection statistics, and its entity count
 *   Workers AI  embeds a probe string and checks the width
 *   NVIDIA      a short generation through the production failover chain
 *   Zotero      whether the nightly worker recorded a run
 *
 * Every check is independent: one failure does not abort the rest, because a board
 * that goes blank when one service is down is the opposite of useful.
 *
 *   GET  /api/status             run the checks, do not record
 *   GET  /api/status?record=1    run them and append a row to status_checks
 *   GET  /api/status?history=30  the last 30 recorded snapshots, newest first
 */

import type { Env } from '../_shared/json';
import { can, currentUser, json, preflight, neonClient } from '../_shared/json';
import { EMBED_DIMENSION } from '../_shared/embed';
import { complete, LlmUnavailable, NVIDIA_MODELS } from '../_shared/llm';

type Check = { ok: boolean; value?: string; detail?: string; ms?: number };

async function checkD1(env: Env): Promise<Record<string, Check>> {
  // Per-poll D1 check: a single reachability probe, not three COUNT(*) scans.
  // COUNT(*) over the mirror exhausted the account's daily read row limit.
  try {
    await env.DB.prepare('SELECT 1 AS n').all();
    const cursor = await env.DB.prepare(
      `SELECT last_run_at, last_status,
              CAST((julianday('now') - julianday(last_run_at)) * 24 AS INTEGER) AS hours_ago
         FROM sync_cursor WHERE id = 1`,
    ).first<{ last_run_at: string | null; last_status: string | null; hours_ago: number | null }>();
    const hoursAgo = cursor?.hours_ago ?? null;
    // A nightly job older than two days is not "ok", whatever it said last time.
    // The board used to show a green OK for a run from two weeks ago.
    const stale = hoursAgo != null && hoursAgo > 48;
    return {
      d1: { ok: true, value: 'reachable' },
      nightly: {
        ok: Boolean(cursor?.last_run_at) && !stale && (cursor?.last_status || 'ok') === 'ok',
        value: cursor?.last_run_at || 'never',
        detail: cursor?.last_run_at
          ? `${cursor.last_status || 'unknown'}${hoursAgo != null ? ` · ${hoursAgo}h ago` : ''}${stale ? ' · STALE' : ''}`
          : undefined,
      },
    };
  } catch (err) {
    // D1 down (daily row limit, etc.) — not a hard failure; the board stays readable
    return {
      d1: { ok: false, value: `unavailable: ${(err as Error).message}` },
      nightly: { ok: false, value: 'unknown', detail: 'unavailable' },
    };
  }
}

async function checkNeon(env: Env): Promise<Record<string, Check>> {
  // TEST keeps the editorial pins in Neon; production still reads D1. When the
  // secret is absent this is not a failure, but when it is present it must answer.
  if (!env.NEON_DATABASE_URL) return { neon: { ok: true, value: 'not used on this deployment' } };
  try {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    const rows = await sql`SELECT count(*)::int AS pins FROM pins`;
    return { neon: { ok: true, value: `${rows[0]?.pins ?? 0} pins` } };
  } catch (err) {
    return { neon: { ok: false, value: `unavailable: ${(err as Error).message}`.slice(0, 90) } };
  }
}

async function checkR2(env: Env): Promise<Record<string, Check>> {  if (!env.BUCKET) return { r2: { ok: false, value: 'not bound' } };
  const obj = await env.BUCKET.get('search/docs.json');
  if (!obj) return { r2: { ok: false, value: 'object missing' } };
  const size = obj.size;
  return { r2: { ok: size > 1000, value: `${(size / 1e6).toFixed(1)} MB` } };
}

async function checkZilliz(env: Env): Promise<Record<string, Check>> {
  if (!env.ZILLIZ_API_KEY || !env.ZILLIZ_HOST) return { zilliz: { ok: false, value: 'secrets not set' } };
  try {
    const res = await fetch(`${env.ZILLIZ_HOST.replace(/\/$/, '')}/v2/vectordb/collections/get_stats`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.ZILLIZ_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ collectionName: env.ZILLIZ_COLLECTION || 'goal_semantic' }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json() as { code: number; data?: { rowCount?: number } };
    const rows = payload.data?.rowCount;
    return { zilliz: { ok: payload.code === 0 && typeof rows === 'number', value: rows == null ? 'no count' : `${rows} vectors` } };
  } catch (err) {
    // Zilliz unavailable (deleted cluster, DNS failure, auth error, etc.) — not a hard failure
    return { zilliz: { ok: false, value: `unavailable: ${(err as Error).message}` } };
  }
}

async function checkWorkersAI(env: Env): Promise<Record<string, Check>> {
  if (!env.AI) return { embeddings: { ok: false, value: 'binding absent' } };
  try {
    const out = (await env.AI.run('@cf/baai/bge-small-en-v1.5', { text: ['status probe'] })) as { data?: number[][] };
    const v = out?.data?.[0];
    const ok = Array.isArray(v) && v.length === EMBED_DIMENSION;
    return { embeddings: { ok, value: ok ? `${v!.length}-dim` : 'unexpected width' } };
  } catch (err) {
    return { embeddings: { ok: false, value: `unavailable: ${(err as Error).message}` } };
  }
}

async function checkNvidia(env: Env): Promise<Record<string, Check>> {
  if (!env.NVIDIA_API_KEY) return { generation: { ok: false, value: 'secret not set' } };
  // The board probes the same failover chain production uses (NVIDIA_MODELS in
  // ../_shared/llm) instead of one pinned model. Probing only the head model read
  // the board as broken while /api/ask was serving from the fallbacks:
  // nemotron-3-ultra-550b has been 400 DEGRADED upstream since 2026-12-20
  // (re-probed 2026-12-21, still degraded), and every other model in the chain
  // answered 200 that same day. The value names the model that served, so the
  // history shows which one is carrying generation while the head is down.
  const errors: string[] = [];
  for (const model of NVIDIA_MODELS) {
    const t0 = Date.now();
    try {
      const text = (await complete({
        apiKey: env.NVIDIA_API_KEY,
        model,
        messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
        // Enough budget for the model's answer plus its reasoning pass — 5 returned
        // an empty content field, which reads as a dead model and is not one. This
        // check is reachability and latency, not answer quality; /api/ask is where
        // answer quality is measured. glm-5.3-flash still returns a null content
        // on this probe (2026-12-21), so an empty reply moves to the next model.
        maxTokens: 32,
        temperature: 0,
        timeoutMs: 20_000,
      })).trim();
      if (text) {
        return { generation: { ok: true, value: `${model.split('/').pop()} · ${Date.now() - t0}ms` } };
      }
      errors.push(`${model}: empty content`);
    } catch (err) {
      errors.push(`${model}: ${(err as Error).message}`);
      // A thrown LlmUnavailable carries an HTTP status for THIS model, so the
      // next one is worth trying. Anything else (network error, abort) would
      // fail identically for every model on the same endpoint — stop here.
      if (!(err instanceof LlmUnavailable)) break;
    }
  }
  return {
    generation: {
      ok: false,
      value: (errors[0] || 'no model answered').slice(0, 60),
      detail: errors.join(' | ').slice(0, 200) || undefined,
    },
  };
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const url = new URL(request.url);
  const wantHistory = url.searchParams.has('history');
  const wantRecord = url.searchParams.has('record');

  // History is public-ish operational detail; recording is a curator action.
  const session = await currentUser(request, env);

  if (wantHistory) {
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 30, 1), 200);
    try {
      const rows = await env.DB.prepare(
        `SELECT id, run_at, results, ok_count, fail_count, duration_ms
           FROM status_checks ORDER BY run_at DESC, id DESC LIMIT ?`,
      ).bind(limit).all<{ id: number; run_at: string; results: string; ok_count: number; fail_count: number; duration_ms: number }>();

      const snapshots = (rows.results || []).map((r) => {
        let results: Record<string, Check> = {};
        try { results = JSON.parse(r.results); } catch { /* a bad row must not break the board */ }
        return { id: r.id, runAt: r.run_at, ok: r.ok_count, fail: r.fail_count, ms: r.duration_ms, results };
      });

      // A snapshot against the one before it: the whole point of history.
      const withDelta = snapshots.map((s, i) => {
        const prev = snapshots[i + 1];
        const changes: Record<string, string> = {};
        if (prev) {
          for (const [k, v] of Object.entries(s.results)) {
            const before = prev.results[k];
            if (!before) { changes[k] = 'new'; continue; }
            if (v.ok !== before.ok) changes[k] = v.ok ? 'recovered' : 'broke';
            else if (v.value !== before.value) changes[k] = `${before.value} → ${v.value}`;
          }
          for (const k of Object.keys(prev.results)) if (!s.results[k]) changes[k] = 'removed';
        }
        return { ...s, delta: Object.keys(changes).length ? changes : null };
      });

      return json({ configured: true, snapshots: withDelta });
    } catch (err) {
      return json({ configured: false, error: (err as Error).message, snapshots: [] }, 200);
    }
  }

  if (wantRecord && (!session || !can(session.role, 'curator'))) {
    return json({ error: 'Sign-in required to record a check.' }, 401);
  }

  const started = Date.now();
  const groups = await Promise.all([
    checkD1(env), checkNeon(env), checkR2(env), checkZilliz(env), checkWorkersAI(env), checkNvidia(env),
  ]);
  const results = Object.assign({}, ...groups) as Record<string, Check>;
  const entries = Object.entries(results);
  const okCount = entries.filter(([, v]) => v.ok).length;

  const payload: Record<string, unknown> = {
    ok: okCount === entries.length,
    checked: entries.length,
    okCount,
    failCount: entries.length - okCount,
    ms: Date.now() - started,
    results,
  };

  if (wantRecord && session) {
    try {
      await env.DB.prepare(
        `INSERT INTO status_checks (results, ok_count, fail_count, duration_ms) VALUES (?, ?, ?, ?)`,
      ).bind(JSON.stringify(results), okCount, entries.length - okCount, payload.ms).run();
      payload.recorded = true;
    } catch (err) {
      payload.recorded = false;
      payload.recordError = (err as Error).message;
    }
  }

  return json(payload);
};

export const onRequestOptions: PagesFunction<Env> = () => preflight();