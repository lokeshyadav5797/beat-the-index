const ALLOWED_RANGES = new Set([
  '1d', '5d', '1mo', '3mo', '6mo', '1y', '2y', '5y', '10y', 'ytd', 'max'
]);
const ALLOWED_INTERVALS = new Set(['1d', '5d', '1wk', '1mo', '3mo']);
const SYMBOL_REGEX = /^[A-Za-z0-9.\-^=]{1,20}$/;

const FRESH_TTL_MS = 30 * 60 * 1000; // 30 minutes
const STALE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours stale-if-error
const MAX_MEM_CACHE_ENTRIES = 100;

// In-isolate memory cache (works reliably on *.workers.dev without extra bindings)
// Only stores verified HTTP 200 responses — never 429/5xx errors
const memoryCache = new Map();

function isAllowedOrigin(origin) {
  if (!origin) return true;
  if (origin === 'https://lokeshyadav5797.github.io') return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return false;
}

function corsHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function jsonError(message, status, origin, extra = {}) {
  return new Response(JSON.stringify({ error: message, ...extra }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(origin),
    },
  });
}

function readMemoryCache(key) {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  const age = Date.now() - entry.storedAt;
  if (age > STALE_TTL_MS) {
    memoryCache.delete(key);
    return null;
  }
  return {
    body: entry.body,
    isFresh: age <= FRESH_TTL_MS,
  };
}

function writeMemoryCache(key, body) {
  if (memoryCache.has(key)) {
    memoryCache.delete(key);
  }
  memoryCache.set(key, { body, storedAt: Date.now() });
  while (memoryCache.size > MAX_MEM_CACHE_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    memoryCache.delete(oldestKey);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin');

    if (origin && !isAllowedOrigin(origin)) {
      return jsonError('Origin not allowed', 403, null);
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (request.method !== 'GET') {
      return jsonError('Method not allowed', 405, origin);
    }

    const url = new URL(request.url);
    const symbol = (url.searchParams.get('symbol') || '').trim().toUpperCase();
    const range = url.searchParams.get('range');
    const period1 = url.searchParams.get('period1');
    const period2Param = url.searchParams.get('period2');
    const interval = url.searchParams.get('interval') || '1d';

    if (!symbol || !SYMBOL_REGEX.test(symbol)) {
      return jsonError('Invalid or missing symbol parameter', 400, origin, {
        usage: '?symbol=GOOG&period1=1451606400&interval=1d',
      });
    }

    if (!ALLOWED_INTERVALS.has(interval)) {
      return jsonError('Invalid interval parameter', 400, origin);
    }

    const upstreamParams = new URLSearchParams({
      interval,
      includeAdjustedClose: 'true',
    });

    let cacheKey;
    if (period1) {
      if (!/^\d+$/.test(period1)) {
        return jsonError('Invalid period1 parameter', 400, origin);
      }
      const period2 = period2Param
        ? period2Param
        : String(Math.ceil(Date.now() / 1800000) * 1800);
      if (!/^\d+$/.test(period2) || Number(period1) >= Number(period2)) {
        return jsonError('Invalid period1/period2 parameters', 400, origin);
      }
      upstreamParams.set('period1', period1);
      upstreamParams.set('period2', period2);
      cacheKey = `${symbol}|p1:${period1}|${interval}`;
    } else if (range && ALLOWED_RANGES.has(range)) {
      upstreamParams.set('range', range);
      cacheKey = `${symbol}|r:${range}|${interval}`;
    } else {
      return jsonError('Provide a valid range or period1', 400, origin);
    }

    // 1. Return immediately if we have a fresh 200 in memory
    const cached = readMemoryCache(cacheKey);
    if (cached && cached.isFresh) {
      return new Response(cached.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=1800',
          'X-Cache': 'HIT',
          ...corsHeaders(origin),
        },
      });
    }

    const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
    const userAgents = [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
    ];

    let upstreamResp = null;
    let upstreamBody = '';

    for (let i = 0; i < hosts.length; i++) {
      const host = hosts[i];
      if (i > 0) await sleep(250);

      const upstreamUrl = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?${upstreamParams.toString()}`;
      try {
        const resp = await fetch(upstreamUrl, {
          headers: {
            'User-Agent': userAgents[i % userAgents.length],
            'Accept': 'application/json, text/plain, */*',
            'Accept-Language': 'en-US,en;q=0.9',
            'Referer': 'https://finance.yahoo.com/',
          },
          cf: {
            // CRITICAL: Only cache 2xx responses — never cache 429 or 5xx errors!
            cacheTtlByStatus: {
              '200-299': 1800,
              '400-599': 0,
            },
          },
        });

        upstreamResp = resp;
        upstreamBody = await resp.text();

        if (resp.ok) {
          writeMemoryCache(cacheKey, upstreamBody);
          return new Response(upstreamBody, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'public, max-age=1800',
              'X-Cache': 'MISS',
              ...corsHeaders(origin),
            },
          });
        }

        // Non-retryable client error (e.g., 404 invalid ticker) — return immediately
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 429) {
          return new Response(upstreamBody, {
            status: resp.status,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Cache': 'BYPASS',
              ...corsHeaders(origin),
            },
          });
        }
      } catch (err) {
        if (i === hosts.length - 1 && !cached) {
          return jsonError(`Upstream fetch failed: ${err.message}`, 502, origin);
        }
      }
    }

    // 2. If Yahoo rate-limited (429) or failed (5xx), serve stale cached 200 if available
    if (cached) {
      return new Response(cached.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
          'X-Cache': 'STALE',
          ...corsHeaders(origin),
        },
      });
    }

    // 3. Otherwise return clean, uncached JSON error
    if (upstreamResp && upstreamResp.status === 429) {
      return jsonError(
        'Yahoo Finance is temporarily rate-limiting requests. Please wait a few seconds and try again.',
        429,
        origin
      );
    }

    return new Response(upstreamBody || JSON.stringify({ error: 'Upstream error' }), {
      status: upstreamResp ? upstreamResp.status : 502,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Cache': 'ERROR',
        ...corsHeaders(origin),
      },
    });
  },
};
