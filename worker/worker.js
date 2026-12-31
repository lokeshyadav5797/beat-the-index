const ALLOWED_RANGES = new Set([
  '1d', '5d', '1mo', '3mo', '6mo', '1y', '2y', '5y', '10y', 'ytd', 'max'
]);
const ALLOWED_INTERVALS = new Set(['1d', '5d', '1wk', '1mo', '3mo']);
const SYMBOL_REGEX = /^[A-Za-z0-9.\-^=]{1,20}$/;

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
      ...corsHeaders(origin),
    },
  });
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
    const period2 = url.searchParams.get('period2');
    const interval = url.searchParams.get('interval') || '1d';

    if (!symbol || !SYMBOL_REGEX.test(symbol)) {
      return jsonError('Invalid or missing symbol parameter', 400, origin, {
        usage: '?symbol=GOOG&range=1y&interval=1d',
      });
    }

    if (!ALLOWED_INTERVALS.has(interval)) {
      return jsonError('Invalid interval parameter', 400, origin);
    }

    const upstreamParams = new URLSearchParams({
      interval,
      includeAdjustedClose: 'true',
    });

    if (period1 && period2) {
      if (!/^\d+$/.test(period1) || !/^\d+$/.test(period2) || Number(period1) >= Number(period2)) {
        return jsonError('Invalid period1/period2 parameters', 400, origin);
      }
      upstreamParams.set('period1', period1);
      upstreamParams.set('period2', period2);
    } else if (range && ALLOWED_RANGES.has(range)) {
      upstreamParams.set('range', range);
    } else {
      return jsonError('Provide a valid range or period1/period2', 400, origin);
    }

    const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
    let upstreamResp = null;

    for (const host of hosts) {
      const upstreamUrl = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?${upstreamParams.toString()}`;
      try {
        const resp = await fetch(upstreamUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Accept': 'application/json',
          },
          cf: {
            cacheTtl: 300,
            cacheEverything: true,
          },
        });
        upstreamResp = resp;
        if (resp.ok || (resp.status >= 400 && resp.status < 500 && resp.status !== 429)) {
          break;
        }
      } catch (err) {
        if (host === hosts[hosts.length - 1]) {
          return jsonError(`Upstream fetch failed: ${err.message}`, 502, origin);
        }
      }
    }

    const body = await upstreamResp.text();
    return new Response(body, {
      status: upstreamResp.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': upstreamResp.ok ? 'public, max-age=300' : 'no-store',
        ...corsHeaders(origin),
      },
    });
  },
};
