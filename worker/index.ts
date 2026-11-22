// Serves the static UI (via the assets binding) and a thin read API over
// files the daily pipeline uploads to R2. No per-request compute beyond
// streaming an object, so it sits comfortably inside the free tier's 10 ms.

interface Env {
  BUCKET: R2Bucket;
  INGEST_TOKEN: string;
}

const DATE = String.raw`\d{4}-\d{2}-\d{2}`;
const INGEST_KEY = new RegExp(`^data/(index\\.json|days/${DATE}/(summary\\.json|live\\.json|live\\.ndjson\\.gz))$`);
const MAX_UPLOAD = 95 * 1024 * 1024;

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extra },
  });

async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

async function serve(env: Env, key: string, extra: Record<string, string> = {}): Promise<Response> {
  const obj = await env.BUCKET.get(key);
  if (!obj) return json({ error: 'not found' }, 404);
  const headers = new Headers({
    'content-type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
    'cache-control': 'public, max-age=300',
    etag: obj.httpEtag,
    ...extra,
  });
  const encoding = obj.httpMetadata?.contentEncoding;
  if (encoding) {
    // Stored pre-compressed; pass the bytes through untouched.
    headers.set('content-encoding', encoding);
    return new Response(obj.body, { headers, encodeBody: 'manual' });
  }
  return new Response(obj.body, { headers });
}

async function ingest(request: Request, env: Env, key: string): Promise<Response> {
  const auth = request.headers.get('authorization') ?? '';
  if (!env.INGEST_TOKEN || !(await sameSecret(auth, `Bearer ${env.INGEST_TOKEN}`))) {
    return json({ error: 'unauthorized' }, 401);
  }
  if (!INGEST_KEY.test(key)) return json({ error: 'key not allowed' }, 400);
  const length = Number(request.headers.get('content-length') ?? 0);
  if (!request.body || !length || length > MAX_UPLOAD) return json({ error: 'bad length' }, 400);
  await env.BUCKET.put(key, request.body, {
    httpMetadata: {
      contentType: request.headers.get('content-type') ?? 'application/octet-stream',
      contentEncoding: request.headers.get('x-content-encoding') === 'gzip' ? 'gzip' : undefined,
    },
  });
  return json({ ok: true, key });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname.startsWith('/ingest/')) {
      if (request.method !== 'PUT') return json({ error: 'method not allowed' }, 405);
      return ingest(request, env, pathname.slice('/ingest/'.length));
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json({ error: 'method not allowed' }, 405);
    }

    if (pathname === '/api/index') {
      const res = await serve(env, 'data/index.json', { 'cache-control': 'public, max-age=60' });
      return res.status === 404 ? json({ days: [] }) : res;
    }
    let m = pathname.match(new RegExp(`^/api/days/(${DATE})/(summary|live)$`));
    if (m) return serve(env, `data/days/${m[1]}/${m[2]}.json`);

    m = pathname.match(new RegExp(`^/dumps/(${DATE})\\.ndjson\\.gz$`));
    if (m) {
      return serve(env, `data/days/${m[1]}/live.ndjson.gz`, {
        'content-disposition': `attachment; filename="webwatchman-${m[1]}.ndjson.gz"`,
      });
    }
    return json({ error: 'not found' }, 404);
  },
} satisfies ExportedHandler<Env>;
