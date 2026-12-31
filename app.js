// Beat the Index - Main JS
// Fetches Yahoo Finance chart data via our Cloudflare Worker proxy

const form = document.getElementById('stock-form');
const mainTickerInput = document.getElementById('main-ticker');
const tickerSuggestionsDiv = document.getElementById('ticker-suggestions');
const benchmarkBtnGroup = document.getElementById('benchmark-btn-group');
const benchmarkBtns = benchmarkBtnGroup ? benchmarkBtnGroup.querySelectorAll('.benchmark-btn') : [];
const customBenchmarkInput = document.getElementById('custom-benchmark-input');
let errorDiv = null; // Created dynamically when needed
const chartCanvas = document.getElementById('performance-chart');
const summaryStatsDiv = document.getElementById('summary-stats');
const intervalGroup = document.getElementById('interval-group');
const darkModeToggle = document.getElementById('dark-mode-toggle');
const yearDropdownContainer = document.getElementById('year-dropdown-container');
const yearSelect = document.getElementById('year-select');
const priceTypeDropdown = document.getElementById('price-type-toggle-dropdown');
const priceTypeToggleBtn = document.getElementById('price-type-toggle');
const priceTypeMenu = priceTypeDropdown ? priceTypeDropdown.querySelector('.dropdown-menu') : null;
const priceTypeHint = document.getElementById('price-type-hint');
const copyLinkBtn = document.getElementById('copy-link-btn');
const copyLinkText = document.getElementById('copy-link-text');

const PRESET_BENCHMARKS = new Set(['VOO', 'QQQ', 'VTI', 'USD']);
const DEFAULT_TICKER_SUGGESTIONS = ['GOOG', 'NVDA', 'AAPL', 'TSLA', 'MSFT', 'AMZN'];
const MAX_TICKER_CHIPS = 6;
const RECENT_TICKERS_STORAGE_KEY = 'beatTheIndex.recentTickers';
const SERIES_CACHE_PREFIX = 'beatTheIndex.series.v1.';
const SERIES_CACHE_INDEX_KEY = 'beatTheIndex.series.v1.index';
const SERIES_FRESH_TTL_MS = 30 * 60 * 1000; // 30 min fresh in browser cache
const SERIES_STALE_TTL_MS = 24 * 60 * 60 * 1000; // 24h stale fallback if Yahoo 429s
const MAX_LOCAL_CACHED_SYMBOLS = 15;
const PRICE_TYPE_META = {
    adjclose: {
        label: 'Adjusted Close',
        hint: 'Includes dividends & splits',
        title: 'Includes dividends and stock splits'
    },
    close: {
        label: 'Close Price',
        hint: 'Price only (excludes dividends)',
        title: 'Unadjusted closing price (excludes dividends)'
    }
};

let selectedInterval = '1y'; // Default
let selectedBenchmark = document.querySelector('.benchmark-btn.selected')
    ? document.querySelector('.benchmark-btn.selected').dataset.value
    : 'VOO';
if (!selectedBenchmark && customBenchmarkInput && customBenchmarkInput.value) {
    selectedBenchmark = 'custom';
    customBenchmarkInput.classList.add('selected');
}
let selectedYear = 2017; // Default to 2017
const minSelectableYear = 2016; // Earliest year in the "Since" selector
let selectedPriceType = 'adjclose'; // Default to total return (Adjusted Close)

let chartInstance = null;
let latestRequestId = 0;
let activeAbortController = null;
let recentTickers = loadRecentTickers();
let pendingRecentTicker = null;
const memorySeriesCache = new Map();
const inFlightSymbolFetches = new Map();

const compareBtn = form.querySelector('button[type="submit"]');
const loadingBtnText = document.getElementById('loading-btn-text');
let loadingTimeout = null;
let copyFeedbackTimeout = null;

// Cloudflare Worker proxy for Yahoo Finance chart data
const WORKER_PROXY_URL = 'https://beat-the-index-proxy.lokeshyadav0005.workers.dev';

// Map UI interval to Yahoo Finance range/interval (always 1d for exact cross-ticker date alignment)
const INTERVAL_MAP = {
    '30d': { range: '1mo', interval: '1d', days: 30 },
    '90d': { range: '3mo', interval: '1d', days: 90 },
    '6mo': { range: '6mo', interval: '1d', days: 182 },
    'ytd': { range: 'ytd', interval: '1d', days: 0 },
    '1y': { range: '1y', interval: '1d', days: 365 },
    '5y': { range: '5y', interval: '1d', days: 365 * 5 },
    '10y': { range: '10y', interval: '1d', days: 365 * 10 },
    'since': { range: null, interval: '1d', days: -1 }, // Uses period1/period2 based on selectedYear
};

// Utility: Show/hide loading in button after 2s delay
function setLoading(isLoading) {
    clearTimeout(loadingTimeout);
    if (isLoading) {
        loadingTimeout = setTimeout(() => {
            if (loadingBtnText) loadingBtnText.textContent = 'Loading...';
            if (compareBtn) compareBtn.disabled = true;
        }, 2000);
    } else {
        if (loadingBtnText) loadingBtnText.textContent = 'Compare';
        if (compareBtn) compareBtn.disabled = false;
    }
}

// Utility: Show error
function showError(msg) {
    if (!errorDiv) {
        errorDiv = document.createElement('div');
        errorDiv.id = 'error-message';
        document.querySelector('.left-pane').appendChild(errorDiv);
    }
    errorDiv.textContent = msg;
}

// Utility: Clear error
function clearError() {
    if (errorDiv) {
        errorDiv.remove();
        errorDiv = null;
    }
}

// Session-scoped recent tickers (stored only after successful lookups)
function loadRecentTickers() {
    try {
        const raw = sessionStorage.getItem(RECENT_TICKERS_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter(item => typeof item === 'string' && item.trim())
            .map(item => item.trim().toUpperCase())
            .slice(0, MAX_TICKER_CHIPS);
    } catch {
        return [];
    }
}

function saveRecentTickers(tickers) {
    try {
        sessionStorage.setItem(RECENT_TICKERS_STORAGE_KEY, JSON.stringify(tickers));
    } catch {
        // Ignore storage errors in restricted browsing contexts
    }
}

function recordRecentTicker(symbol) {
    const normalized = (symbol || '').trim().toUpperCase();
    if (!normalized) return;
    recentTickers = [normalized, ...recentTickers.filter(t => t !== normalized)].slice(0, MAX_TICKER_CHIPS);
    saveRecentTickers(recentTickers);
    renderTickerSuggestions();
}

function renderTickerSuggestions() {
    if (!tickerSuggestionsDiv) return;

    const currentTicker = mainTickerInput.value.trim().toUpperCase();
    const recentSet = new Set(recentTickers);
    const combined = [...recentTickers];

    for (const suggestion of DEFAULT_TICKER_SUGGESTIONS) {
        if (combined.length >= MAX_TICKER_CHIPS) break;
        if (!recentSet.has(suggestion)) {
            combined.push(suggestion);
        }
    }

    const clockIcon = '<svg class="ticker-chip-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>';

    tickerSuggestionsDiv.innerHTML = combined.slice(0, MAX_TICKER_CHIPS).map(ticker => {
        const isRecent = recentSet.has(ticker);
        const isSelected = ticker === currentTicker;
        const classes = ['ticker-chip'];
        if (isRecent) classes.push('recent');
        if (isSelected) classes.push('selected');
        const title = isRecent ? `Recent in this session: ${ticker}` : `Compare ${ticker}`;
        return `<button type="button" class="${classes.join(' ')}" data-ticker="${ticker}" title="${title}" aria-pressed="${isSelected}">${isRecent ? clockIcon : ''}<span>${ticker}</span></button>`;
    }).join('');
}

// Utility: Check whether enough inputs exist to trigger an auto-refresh
function hasValidInputs() {
    return Boolean(
        mainTickerInput.value.trim() &&
        (selectedBenchmark !== 'custom' || selectedBenchmark === 'USD' || customBenchmarkInput.value.trim())
    );
}

// Apply benchmark selection to DOM controls
function applyBenchmarkSelection(value) {
    benchmarkBtns.forEach(btn => btn.classList.remove('selected'));
    if (customBenchmarkInput) customBenchmarkInput.classList.remove('selected');

    const normalized = (value || '').trim().toUpperCase();
    if (PRESET_BENCHMARKS.has(normalized)) {
        selectedBenchmark = normalized;
        benchmarkBtns.forEach(btn => {
            if (btn.dataset.value === normalized) {
                btn.classList.add('selected');
            }
        });
        if (customBenchmarkInput) {
            customBenchmarkInput.placeholder = 'Custom';
            customBenchmarkInput.value = '';
        }
    } else if (normalized) {
        selectedBenchmark = 'custom';
        if (customBenchmarkInput) {
            customBenchmarkInput.value = normalized;
            customBenchmarkInput.classList.add('selected');
            customBenchmarkInput.placeholder = '';
        }
    }
}

// Update Price Type dropdown UI without triggering a refetch
function applyPriceTypeUI(value) {
    const validValue = PRICE_TYPE_META[value] ? value : 'adjclose';
    const meta = PRICE_TYPE_META[validValue];
    selectedPriceType = validValue;

    if (priceTypeToggleBtn) {
        priceTypeToggleBtn.textContent = meta.label;
        priceTypeToggleBtn.title = meta.title;
    }
    if (priceTypeHint) {
        priceTypeHint.textContent = meta.hint;
    }
    if (priceTypeMenu) {
        priceTypeMenu.querySelectorAll('.dropdown-option').forEach(opt => {
            opt.setAttribute('aria-selected', opt.dataset.value === validValue ? 'true' : 'false');
        });
    }
}

// Read shareable query parameters from the URL on initial load
function applyStateFromURL() {
    const params = new URLSearchParams(window.location.search);

    const stockParam = (params.get('stock') || params.get('ticker') || '').trim().toUpperCase();
    if (stockParam) {
        mainTickerInput.value = stockParam;
    }

    const benchParam = (params.get('bench') || params.get('benchmark') || '').trim().toUpperCase();
    if (benchParam) {
        applyBenchmarkSelection(benchParam);
    }

    const intervalParam = (params.get('interval') || '').trim().toLowerCase();
    if (intervalParam && INTERVAL_MAP[intervalParam]) {
        selectedInterval = intervalParam;
    }

    const yearParam = parseInt(params.get('year') || '', 10);
    const currentYear = new Date().getFullYear();
    if (!Number.isNaN(yearParam) && yearParam >= minSelectableYear && yearParam <= currentYear) {
        selectedYear = yearParam;
        if (yearSelect) {
            yearSelect.value = String(selectedYear);
        }
    }

    const priceParam = (params.get('price') || '').trim().toLowerCase();
    if (priceParam && PRICE_TYPE_META[priceParam]) {
        applyPriceTypeUI(priceParam);
    } else {
        applyPriceTypeUI(selectedPriceType);
    }
}

// Keep the browser URL and document title in sync with the current comparison
function syncStateToURL(mainTicker, benchmarkTicker, intervalKey, priceType) {
    const params = new URLSearchParams();
    params.set('stock', mainTicker);
    params.set('bench', benchmarkTicker);
    params.set('interval', intervalKey);
    if (intervalKey === 'since') {
        params.set('year', String(selectedYear));
    }
    params.set('price', priceType);

    const nextUrl = `${window.location.pathname}?${params.toString()}`;
    window.history.replaceState(null, '', nextUrl);

    const intervalLabel = intervalKey === 'since' ? `Since ${selectedYear}` : intervalKey.toUpperCase();
    document.title = benchmarkTicker === 'USD'
        ? `${mainTicker} (${intervalLabel}) · Relative Growth`
        : `${mainTicker} vs ${benchmarkTicker} (${intervalLabel}) · Relative Growth`;
}

// Browser-side canonical series cache (memory + localStorage, 30m fresh / 24h stale fallback)
function getCanonicalStartYear() {
    return Math.min(minSelectableYear, new Date().getFullYear() - 10);
}

function readCachedSeries(symbol) {
    const now = Date.now();
    const mem = memorySeriesCache.get(symbol);
    if (mem) {
        const age = now - mem.fetchedAt;
        if (age <= SERIES_STALE_TTL_MS) {
            return { series: mem, isFresh: age <= SERIES_FRESH_TTL_MS };
        }
        memorySeriesCache.delete(symbol);
    }

    try {
        const raw = localStorage.getItem(SERIES_CACHE_PREFIX + symbol);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || !Array.isArray(parsed.dates) || !Array.isArray(parsed.close) || !parsed.fetchedAt) {
            return null;
        }
        const age = now - parsed.fetchedAt;
        if (age > SERIES_STALE_TTL_MS) {
            localStorage.removeItem(SERIES_CACHE_PREFIX + symbol);
            return null;
        }
        memorySeriesCache.set(symbol, parsed);
        return { series: parsed, isFresh: age <= SERIES_FRESH_TTL_MS };
    } catch {
        return null;
    }
}

function writeCachedSeries(symbol, series) {
    memorySeriesCache.set(symbol, series);
    try {
        let index = [];
        try {
            const parsedIndex = JSON.parse(localStorage.getItem(SERIES_CACHE_INDEX_KEY) || '[]');
            if (Array.isArray(parsedIndex)) index = parsedIndex;
        } catch {
            index = [];
        }
        index = [symbol, ...index.filter(s => s !== symbol)];
        while (index.length > MAX_LOCAL_CACHED_SYMBOLS) {
            const evicted = index.pop();
            localStorage.removeItem(SERIES_CACHE_PREFIX + evicted);
        }
        localStorage.setItem(SERIES_CACHE_PREFIX + symbol, JSON.stringify(series));
        localStorage.setItem(SERIES_CACHE_INDEX_KEY, JSON.stringify(index));
    } catch {
        // Ignore quota/storage errors; memory cache still works
    }
}

function roundPrice(value) {
    return Math.round(value * 10000) / 10000;
}

// Parse Yahoo Finance chart result into a single canonical series storing both close & adjclose
function parseYahooSeries(yahooResult) {
    const timestamps = yahooResult.timestamp || [];
    const quoteClose = yahooResult.indicators?.quote?.[0]?.close || [];
    const adjCloseRaw = yahooResult.indicators?.adjclose?.[0]?.adjclose;
    const hasAdj = Array.isArray(adjCloseRaw);
    const timeZone = yahooResult.meta?.exchangeTimezoneName || 'America/New_York';

    const byDate = new Map();
    for (let i = 0; i < timestamps.length; i++) {
        const c = quoteClose[i];
        const a = hasAdj ? adjCloseRaw[i] : c;
        const validClose = Number.isFinite(c) && c > 0 ? roundPrice(c) : null;
        const validAdj = Number.isFinite(a) && a > 0 ? roundPrice(a) : validClose;
        if (validClose === null && validAdj === null) continue;
        const dateStr = formatTimestampToDate(timestamps[i], timeZone);
        byDate.set(dateStr, {
            close: validClose !== null ? validClose : validAdj,
            adjclose: validAdj !== null ? validAdj : validClose
        });
    }

    const entries = Array.from(byDate.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    if (entries.length === 0) {
        throw new Error('No historical price data found.');
    }

    return {
        dates: entries.map(([d]) => d),
        close: entries.map(([, v]) => v.close),
        adjclose: entries.map(([, v]) => v.adjclose),
        fetchedAt: Date.now()
    };
}

// Fetch canonical daily series once per symbol via Cloudflare Worker (with caching & 429 retry/stale fallback)
async function fetchSymbolSeries(symbol, signal) {
    const cached = readCachedSeries(symbol);
    if (cached && cached.isFresh) {
        return cached.series;
    }

    // Deduplicate concurrent fetches for the same symbol (e.g., rapid interval switches)
    let fetchPromise = inFlightSymbolFetches.get(symbol);
    if (!fetchPromise) {
        const period1 = Math.floor(Date.UTC(getCanonicalStartYear(), 0, 1) / 1000);
        const params = new URLSearchParams({
            symbol,
            period1: String(period1),
            interval: '1d'
        });
        const url = `${WORKER_PROXY_URL}/?${params.toString()}`;

        fetchPromise = (async () => {
            let lastError = null;
            for (let attempt = 0; attempt < 2; attempt++) {
                if (attempt > 0) {
                    await new Promise(resolve => setTimeout(resolve, 650));
                }
                const resp = await fetch(url);
                const data = await resp.json().catch(() => null);
                if (resp.ok && data && data.chart && !data.chart.error) {
                    const result = data.chart.result?.[0];
                    if (!result) throw new Error('No data found for ' + symbol);
                    const series = parseYahooSeries(result);
                    writeCachedSeries(symbol, series);
                    return series;
                }
                const apiError = data?.chart?.error?.description || data?.error || `Network error: ${resp.status}`;
                lastError = new Error(apiError);
                // Only retry on 429 or 5xx
                if (resp.status !== 429 && resp.status < 500) {
                    throw lastError;
                }
            }
            // Fall back to stale cached series if Yahoo temporarily rate-limits
            if (cached) {
                return cached.series;
            }
            throw lastError || new Error('Failed to fetch data for ' + symbol);
        })().finally(() => {
            inFlightSymbolFetches.delete(symbol);
        });

        inFlightSymbolFetches.set(symbol, fetchPromise);
    }

    if (!signal) return fetchPromise;
    if (signal.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
    }

    return new Promise((resolve, reject) => {
        const onAbort = () => {
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        fetchPromise.then(
            val => {
                signal.removeEventListener('abort', onAbort);
                resolve(val);
            },
            err => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            }
        );
    });
}

// Compute the YYYY-MM-DD cutoff date for local slicing of any UI interval
function getIntervalStartDateStr(intervalKey, latestDateStr) {
    if (intervalKey === 'since') {
        return `${selectedYear}-01-01`;
    }
    const last = parseLocalDate(latestDateStr);
    const start = new Date(last.getFullYear(), last.getMonth(), last.getDate());
    switch (intervalKey) {
        case '30d':
            start.setDate(start.getDate() - 30);
            break;
        case '90d':
            start.setDate(start.getDate() - 90);
            break;
        case '6mo':
            start.setMonth(start.getMonth() - 6);
            break;
        case 'ytd':
            start.setMonth(0, 1);
            break;
        case '1y':
            start.setFullYear(start.getFullYear() - 1);
            break;
        case '5y':
            start.setFullYear(start.getFullYear() - 5);
            break;
        case '10y':
            start.setFullYear(start.getFullYear() - 10);
            break;
        default:
            start.setFullYear(start.getFullYear() - 1);
            break;
    }
    const y = start.getFullYear();
    const m = String(start.getMonth() + 1).padStart(2, '0');
    const d = String(start.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

// Slice cached canonical series locally for any interval and priceType (0 network calls)
function sliceSeries(series, intervalKey, priceType) {
    const pricesArr = priceType === 'close' ? series.close : series.adjclose;
    const latestDateStr = series.dates[series.dates.length - 1];
    const startStr = getIntervalStartDateStr(intervalKey, latestDateStr);

    const dates = [];
    const prices = [];
    for (let i = 0; i < series.dates.length; i++) {
        if (series.dates[i] >= startStr) {
            dates.push(series.dates[i]);
            prices.push(pricesArr[i]);
        }
    }

    if (dates.length === 0) {
        return { dates: series.dates.slice(), prices: pricesArr.slice() };
    }
    return { dates, prices };
}

// Convert UNIX timestamp to YYYY-MM-DD in the exchange's timezone
function formatTimestampToDate(ts, timeZone) {
    const d = new Date(ts * 1000);
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: timeZone || 'America/New_York',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).formatToParts(d);
        const year = parts.find(p => p.type === 'year').value;
        const month = parts.find(p => p.type === 'month').value;
        const day = parts.find(p => p.type === 'day').value;
        return `${year}-${month}-${day}`;
    } catch {
        return d.toISOString().slice(0, 10);
    }
}

// Parse YYYY-MM-DD into a local Date without UTC midnight timezone shifting
function parseLocalDate(dateStr) {
    const [year, month, day] = dateStr.split('-').map(Number);
    return new Date(year, month - 1, day);
}

// Format YYYY-MM-DD for display (e.g., "Mar 21, 2024")
function formatDisplayDate(dateStr) {
    return new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
    }).format(parseLocalDate(dateStr));
}

// Format percentage with explicit sign for positive values
function formatSignedPercent(value) {
    if (!Number.isFinite(value)) return '0.00%';
    const rounded = Math.abs(value) < 0.005 ? 0 : value;
    const prefix = rounded > 0 ? '+' : '';
    return `${prefix}${rounded.toFixed(2)}%`;
}

// Calculate percentage growth
function percentGrowth(prices) {
    if (prices.length < 2) return 0;
    return ((prices[prices.length - 1] - prices[0]) / prices[0]) * 100;
}

// Calculate CAGR
function calculateCAGR(prices, years) {
    if (prices.length < 2 || years <= 0) return 0;
    return (Math.pow(prices[prices.length - 1] / prices[0], 1 / years) - 1) * 100;
}

// Utility: Normalize array to start at 1.0
function normalizeToOne(arr) {
    const base = arr[0];
    return arr.map(v => v / base);
}

// Render Chart.js chart (single line: relative price)
function renderChart(labels, relativeData, scaleType, mainLabel, benchmarkLabel, mainPrices, benchPrices) {
    if (chartInstance) {
        chartInstance.destroy();
        chartInstance = null;
    }

    const dateObjs = labels.map(parseLocalDate);
    const isAbsolute = benchmarkLabel === 'USD';
    const spanDays = dateObjs.length >= 2
        ? (dateObjs[dateObjs.length - 1] - dateObjs[0]) / (1000 * 60 * 60 * 24)
        : 0;
    const timeUnit = spanDays <= 45 ? 'day' : (spanDays <= 730 ? 'month' : 'year');

    const percentageData = relativeData.map(value => (value - 1) * 100);
    const shouldShowPoints = percentageData.length <= 30;

    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const textColor = isDark ? '#e2e8f0' : '#2d3748';
    const gridColor = isDark ? 'rgba(160, 174, 192, 0.2)' : 'rgba(226, 232, 240, 0.5)';
    const pointBorderColor = isDark ? '#2d3748' : '#fff';
    const zeroLineColor = isDark ? '#a0aec0' : '#2d3748';
    const zeroLabelTextColor = isDark ? '#1a202c' : '#fff';

    const latestGrowth = percentageData[percentageData.length - 1];
    const annotationColor = latestGrowth >= 0 ? '#38a169' : '#e53e3e';

    chartInstance = new Chart(chartCanvas, {
        type: 'line',
        data: {
            labels: dateObjs,
            datasets: [
                {
                    label: '',
                    data: percentageData,
                    backgroundColor: 'rgba(25, 118, 210, 0.1)',
                    fill: false,
                    tension: percentageData.length > 500 ? 0 : 0.1,
                    pointRadius: shouldShowPoints ? 7 : 0,
                    pointHoverRadius: 6,
                    hoverRadius: 6,
                    pointBackgroundColor: '#1976d2',
                    pointBorderColor: pointBorderColor,
                    pointBorderWidth: 2,
                    pointHitRadius: 8,
                    pointHoverBackgroundColor: '#1976d2',
                    segment: {
                        borderColor: ctx => {
                            const y0 = ctx.p0.parsed.y;
                            const y1 = ctx.p1.parsed.y;
                            const avg = (y0 + y1) / 2;
                            if (avg >= 0) {
                                const intensity = Math.min(1, avg / 50);
                                const r = Math.round(76 - 62 * intensity);
                                const g = Math.round(175 - 81 * intensity);
                                const b = Math.round(80 - 62 * intensity);
                                return `rgb(${r},${g},${b})`;
                            } else {
                                const intensity = Math.min(1, Math.abs(avg) / 50);
                                const r = Math.round(244 - 122 * intensity);
                                const g = Math.round(67 - 53 * intensity);
                                const b = Math.round(54 - 40 * intensity);
                                return `rgb(${r},${g},${b})`;
                            }
                        }
                    }
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            hover: { mode: 'nearest', intersect: false },
            plugins: {
                legend: { display: false },
                tooltip: {
                    mode: 'nearest',
                    intersect: false,
                    titleFont: {
                        size: 16,
                        weight: 'bold'
                    },
                    bodyFont: {
                        size: 16,
                        weight: '600'
                    },
                    callbacks: {
                        label: function(context) {
                            const index = context.dataIndex;
                            const growth = formatSignedPercent(context.parsed.y);
                            const mainPrice = mainPrices[index] ? mainPrices[index].toFixed(2) : 'N/A';
                            if (isAbsolute) {
                                return [
                                    `Absolute Growth: ${growth}`,
                                    `${mainLabel}: $${mainPrice}`
                                ];
                            }
                            const benchPrice = benchPrices[index] ? benchPrices[index].toFixed(2) : 'N/A';
                            return [
                                `Relative Growth: ${growth}`,
                                `${mainLabel}: $${mainPrice}`,
                                `${benchmarkLabel}: $${benchPrice}`
                            ];
                        }
                    }
                },
                annotation: {
                    annotations: {
                        latestGrowthLine: {
                            type: 'line',
                            yMin: latestGrowth,
                            yMax: latestGrowth,
                            borderColor: annotationColor,
                            borderWidth: 2,
                            borderDash: [6, 6],
                            label: {
                                display: true,
                                content: formatSignedPercent(latestGrowth),
                                position: 'end',
                                backgroundColor: annotationColor,
                                color: '#fff',
                                font: {
                                    weight: 'bold',
                                    size: 12
                                },
                                xAdjust: 10,
                                yAdjust: 0,
                                padding: 6,
                                borderRadius: 6
                            }
                        },
                        zeroLine: {
                            type: 'line',
                            yMin: 0,
                            yMax: 0,
                            borderColor: zeroLineColor,
                            borderWidth: 2,
                            borderDash: [],
                            label: {
                                display: true,
                                content: '0%',
                                position: 'end',
                                backgroundColor: zeroLineColor,
                                color: zeroLabelTextColor,
                                font: {
                                    weight: 'bold',
                                    size: 12
                                },
                                xAdjust: 10,
                                yAdjust: 0,
                                padding: 6,
                                borderRadius: 6
                            }
                        }
                    }
                }
            },
            scales: {
                y: {
                    type: scaleType,
                    title: {
                        display: true,
                        text: isAbsolute ? 'Absolute Growth (%)' : 'Relative Growth (%)',
                        font: {
                            size: 16,
                            weight: 'bold'
                        },
                        color: textColor
                    },
                    ticks: {
                        font: {
                            size: 14,
                            weight: '600'
                        },
                        color: function(context) {
                            const currentTextColor = document.documentElement.getAttribute('data-theme') === 'dark' ? '#e2e8f0' : '#2d3748';
                            if (context.tick && context.tick.value === Math.round(latestGrowth * 100) / 100) {
                                return annotationColor;
                            }
                            return currentTextColor;
                        },
                        callback: function(value) {
                            return value.toFixed(2) + '%';
                        }
                    },
                    min: function(context) {
                        const min = context.chart.data.datasets[0].data.reduce((a, b) => Math.min(a, b), Infinity);
                        return Math.min(min, -5);
                    },
                    max: function(context) {
                        const max = context.chart.data.datasets[0].data.reduce((a, b) => Math.max(a, b), -Infinity);
                        return Math.max(max, 5);
                    },
                    grid: {
                        color: gridColor
                    }
                },
                y2: {
                    position: 'right',
                    display: true,
                    grid: { drawOnChartArea: false, display: false },
                    ticks: {
                        color: annotationColor,
                        font: { size: 14, weight: 'bold' },
                        callback: function(value) {
                            if (Math.abs(value - latestGrowth) < 0.01) {
                                return formatSignedPercent(latestGrowth);
                            }
                            return '';
                        },
                        major: { enabled: true },
                        minRotation: 0,
                        maxRotation: 0,
                        autoSkip: false,
                        padding: 8
                    },
                    min: function(context) {
                        const min = context.chart.data.datasets[0].data.reduce((a, b) => Math.min(a, b), Infinity);
                        return Math.min(min, -5);
                    },
                    max: function(context) {
                        const max = context.chart.data.datasets[0].data.reduce((a, b) => Math.max(a, b), -Infinity);
                        return Math.max(max, 5);
                    },
                    title: { display: false },
                    border: { display: false },
                    afterBuildTicks: function(axis) {
                        axis.ticks = [{ value: latestGrowth }];
                    }
                },
                x: {
                    type: 'time',
                    time: {
                        unit: timeUnit,
                        displayFormats: {
                            month: 'MMM yyyy',
                            quarter: 'MMM yyyy',
                            year: 'yyyy',
                            day: 'MMM d'
                        },
                        tooltipFormat: 'MMM d, yyyy'
                    },
                    title: {
                        display: true,
                        text: 'Date',
                        font: {
                            size: 16,
                            weight: 'bold'
                        },
                        color: textColor
                    },
                    ticks: {
                        autoSkip: true,
                        maxTicksLimit: 8,
                        major: { enabled: true },
                        font: {
                            size: 14,
                            weight: '600'
                        },
                        color: textColor,
                        maxRotation: 0,
                        minRotation: 0
                    },
                    grid: {
                        drawOnChartArea: false,
                        color: gridColor
                    }
                }
            }
        }
    });
}

// Render summary statistics using the aligned date series
function renderSummaryStats(main, benchmark, intervalKey, mainLabel, benchmarkLabel) {
    const firstDateStr = main.dates[0];
    const lastDateStr = main.dates[main.dates.length - 1];
    let years = 0;
    if (main.dates.length >= 2) {
        const firstDate = parseLocalDate(firstDateStr);
        const lastDate = parseLocalDate(lastDateStr);
        const elapsedDays = Math.max(0, (lastDate - firstDate) / (1000 * 60 * 60 * 24));
        years = elapsedDays / 365.25;
    }

    const mainGrowthNum = percentGrowth(main.prices);
    const mainCAGRNum = calculateCAGR(main.prices, years);
    const mainGrowthClass = mainGrowthNum >= 0 ? 'positive' : 'negative';
    const mainCAGRClass = mainCAGRNum >= 0 ? 'positive' : 'negative';

    const intervalNames = {
        '30d': '30 Days',
        '90d': '90 Days',
        '6mo': '6 Months',
        'ytd': 'Year to Date',
        '1y': '1 Year',
        '5y': '5 Years',
        '10y': '10 Years',
        'since': `Since ${selectedYear}`
    };

    const dateRangeText = `${formatDisplayDate(firstDateStr)} – ${formatDisplayDate(lastDateStr)}`;
    const priceLabel = PRICE_TYPE_META[selectedPriceType]?.label || 'Adjusted Close';

    // Call out when actual overlapping data starts noticeably later than the requested window
    let partialDataNote = '';
    if (intervalKey === 'since' && firstDateStr > `${selectedYear}-01-31`) {
        partialDataNote = `<span class="summary-date-note">Data starts ${formatDisplayDate(firstDateStr)}</span>`;
    } else if (intervalKey === '10y' && years < 9.5) {
        partialDataNote = `<span class="summary-date-note">${years.toFixed(1)}y available</span>`;
    } else if (intervalKey === '5y' && years < 4.5) {
        partialDataNote = `<span class="summary-date-note">${years.toFixed(1)}y available</span>`;
    }

    const headerHtml = `
        <div class="summary-date-range">
            ${intervalNames[intervalKey]} &middot; ${dateRangeText} &middot; ${priceLabel}${partialDataNote}
        </div>
    `;

    if (benchmarkLabel === 'USD') {
        summaryStatsDiv.innerHTML = `
            ${headerHtml}
            <div class="summary-grid single-item">
                <div class="summary-item">
                    <span class="summary-label">Total Return</span>
                    <span class="summary-ticker">${mainLabel}</span>
                    <span class="summary-value ${mainGrowthClass}">${formatSignedPercent(mainGrowthNum)}</span>
                    <span class="summary-cagr ${mainCAGRClass}">CAGR: ${formatSignedPercent(mainCAGRNum)}</span>
                </div>
            </div>
        `;
        return;
    }

    const benchGrowthNum = percentGrowth(benchmark.prices);
    const benchCAGRNum = calculateCAGR(benchmark.prices, years);
    const benchGrowthClass = benchGrowthNum >= 0 ? 'positive' : 'negative';
    const benchCAGRClass = benchCAGRNum >= 0 ? 'positive' : 'negative';

    const mainRatio = main.prices[main.prices.length - 1] / main.prices[0];
    const benchRatio = benchmark.prices[benchmark.prices.length - 1] / benchmark.prices[0];
    const relativeOutperfNum = ((mainRatio / benchRatio) - 1) * 100;
    const cagrSpreadNum = mainCAGRNum - benchCAGRNum;
    const relClass = relativeOutperfNum >= 0 ? 'positive' : 'negative';
    const spreadClass = cagrSpreadNum >= 0 ? 'positive' : 'negative';

    summaryStatsDiv.innerHTML = `
        ${headerHtml}
        <div class="summary-grid three-col">
            <div class="summary-item">
                <span class="summary-label">Stock</span>
                <span class="summary-ticker">${mainLabel}</span>
                <span class="summary-value ${mainGrowthClass}">${formatSignedPercent(mainGrowthNum)}</span>
                <span class="summary-cagr ${mainCAGRClass}">CAGR: ${formatSignedPercent(mainCAGRNum)}</span>
            </div>
            <div class="summary-item">
                <span class="summary-label">Benchmark</span>
                <span class="summary-ticker">${benchmarkLabel}</span>
                <span class="summary-value ${benchGrowthClass}">${formatSignedPercent(benchGrowthNum)}</span>
                <span class="summary-cagr ${benchCAGRClass}">CAGR: ${formatSignedPercent(benchCAGRNum)}</span>
            </div>
            <div class="summary-item outperformance-item">
                <span class="summary-label">Relative Performance</span>
                <span class="summary-ticker">${mainLabel} vs ${benchmarkLabel}</span>
                <span class="summary-value ${relClass}">${formatSignedPercent(relativeOutperfNum)}</span>
                <span class="summary-cagr ${spreadClass}">CAGR spread: ${formatSignedPercent(cagrSpreadNum)}</span>
            </div>
        </div>
    `;
}

// Populate year dropdown with available years
function populateYearDropdown() {
    if (!yearSelect) return;

    yearSelect.innerHTML = '';
    const currentYear = new Date().getFullYear();
    for (let year = currentYear; year >= minSelectableYear; year--) {
        const option = document.createElement('option');
        option.value = year;
        option.textContent = year;
        if (year === selectedYear) {
            option.selected = true;
        }
        yearSelect.appendChild(option);
    }

    if (selectedYear < minSelectableYear) {
        selectedYear = minSelectableYear;
    }
    yearSelect.value = String(selectedYear);
}

// Handle year selection change
function handleYearSelection() {
    if (!yearSelect) return;
    selectedYear = parseInt(yearSelect.value, 10);
    if (hasValidInputs()) {
        form.dispatchEvent(new Event('submit'));
    }
}

// Highlight the active interval button and toggle year dropdown
function updateIntervalButtons() {
    document.querySelectorAll('.interval-btn').forEach(btn => {
        btn.classList.toggle('selected', btn.dataset.value === selectedInterval);
    });

    if (yearDropdownContainer) {
        const shouldShow = selectedInterval === 'since';
        yearDropdownContainer.style.display = shouldShow ? 'block' : 'none';
        if (shouldShow && yearSelect) {
            yearSelect.value = String(selectedYear);
        }
    }
}

// Set default values (applying any shareable URL params) and load initial chart
function initializeApp() {
    populateYearDropdown();
    applyStateFromURL();
    updateIntervalButtons();
    renderTickerSuggestions();

    if (yearSelect) {
        yearSelect.removeEventListener('change', handleYearSelection);
        yearSelect.addEventListener('change', handleYearSelection);
        if (selectedInterval === 'since') {
            yearSelect.value = String(selectedYear);
        }
    }

    setTimeout(() => {
        form.dispatchEvent(new Event('submit'));
    }, 100);
}

// Handle quick-pick ticker chip clicks and manual ticker input
if (tickerSuggestionsDiv) {
    tickerSuggestionsDiv.addEventListener('click', (e) => {
        const chip = e.target.closest('.ticker-chip');
        if (!chip) return;
        const ticker = chip.dataset.ticker;
        if (!ticker) return;
        mainTickerInput.value = ticker;
        pendingRecentTicker = null;
        renderTickerSuggestions();
        if (hasValidInputs()) {
            form.dispatchEvent(new Event('submit'));
        }
    });
}

if (mainTickerInput) {
    mainTickerInput.addEventListener('input', () => {
        pendingRecentTicker = mainTickerInput.value.trim().toUpperCase() || null;
        renderTickerSuggestions();
    });
}

intervalGroup.addEventListener('click', (e) => {
    if (e.target.classList.contains('interval-btn')) {
        selectedInterval = e.target.dataset.value;
        updateIntervalButtons();

        if (hasValidInputs()) {
            form.dispatchEvent(new Event('submit'));
        }
    }
});

// Handle benchmark button selection
if (benchmarkBtnGroup) {
    benchmarkBtnGroup.addEventListener('click', (e) => {
        if (e.target.classList.contains('benchmark-btn')) {
            benchmarkBtns.forEach(btn => btn.classList.remove('selected'));
            if (customBenchmarkInput) customBenchmarkInput.classList.remove('selected');

            e.target.classList.add('selected');
            selectedBenchmark = e.target.dataset.value;

            if (selectedBenchmark === 'custom') {
                customBenchmarkInput.focus();
                if (!customBenchmarkInput.value) {
                    customBenchmarkInput.placeholder = '';
                }
            } else if (customBenchmarkInput) {
                customBenchmarkInput.placeholder = 'Custom';
                customBenchmarkInput.value = '';
            }

            if (hasValidInputs()) {
                form.dispatchEvent(new Event('submit'));
            }
        }
    });
}

// Handle input in the custom benchmark field
if (customBenchmarkInput) {
    customBenchmarkInput.addEventListener('input', () => {
        benchmarkBtns.forEach(btn => btn.classList.remove('selected'));
        customBenchmarkInput.classList.add('selected');
        selectedBenchmark = 'custom';
        customBenchmarkInput.placeholder = '';
    });

    customBenchmarkInput.addEventListener('blur', () => {
        if (!customBenchmarkInput.value.trim()) {
            customBenchmarkInput.placeholder = 'Custom';
        }
    });
}

// Copy shareable link button
if (copyLinkBtn) {
    copyLinkBtn.addEventListener('click', async () => {
        const shareUrl = window.location.href;
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(shareUrl);
            } else {
                const temp = document.createElement('textarea');
                temp.value = shareUrl;
                temp.style.position = 'fixed';
                temp.style.opacity = '0';
                document.body.appendChild(temp);
                temp.select();
                document.execCommand('copy');
                temp.remove();
            }
            copyLinkBtn.classList.add('copied');
            if (copyLinkText) copyLinkText.textContent = 'Copied!';
            clearTimeout(copyFeedbackTimeout);
            copyFeedbackTimeout = setTimeout(() => {
                copyLinkBtn.classList.remove('copied');
                if (copyLinkText) copyLinkText.textContent = 'Copy link';
            }, 2000);
        } catch (err) {
            console.error('Failed to copy link:', err);
        }
    });
}

// Main form handler with request-ID and AbortController race-condition guards
form.addEventListener('submit', async (e) => {
    e.preventDefault();

    const requestId = ++latestRequestId;
    if (activeAbortController) {
        activeAbortController.abort();
    }
    const controller = new AbortController();
    activeAbortController = controller;
    let didTimeout = false;

    clearError();
    setLoading(true);

    const requestTimeout = setTimeout(() => {
        if (requestId === latestRequestId) {
            didTimeout = true;
            controller.abort();
        }
    }, 30000);

    try {
        const mainTicker = mainTickerInput.value.trim().toUpperCase();
        let benchmarkTicker = selectedBenchmark;
        if (benchmarkTicker === 'custom') {
            benchmarkTicker = customBenchmarkInput.value.trim().toUpperCase();
        }
        const intervalKey = selectedInterval;
        const priceType = selectedPriceType;
        const scaleType = 'linear';

        if (!mainTicker || (!benchmarkTicker && selectedBenchmark !== 'USD')) {
            throw new Error('Please enter both ticker symbols.');
        }

        // Sync URL right away so sharing works even while loading
        syncStateToURL(mainTicker, benchmarkTicker, intervalKey, priceType);

        // Fetch canonical series in parallel (instant cache hits for already-loaded tickers)
        const [mainSeries, benchSeries] = await Promise.all([
            fetchSymbolSeries(mainTicker, controller.signal),
            benchmarkTicker === 'USD'
                ? Promise.resolve(null)
                : fetchSymbolSeries(benchmarkTicker, controller.signal)
        ]);

        // Ignore stale responses if a newer submission has started
        if (requestId !== latestRequestId) return;

        const main = sliceSeries(mainSeries, intervalKey, priceType);
        const bench = benchmarkTicker === 'USD'
            ? { dates: main.dates, prices: Array(main.dates.length).fill(1) }
            : sliceSeries(benchSeries, intervalKey, priceType);

        if (main.dates.length === 0 || bench.dates.length === 0) {
            throw new Error(`No data available for ${main.dates.length === 0 ? mainTicker : benchmarkTicker} in the selected time period. Try selecting a different year or time interval.`);
        }

        // Align dates (1:1 intersection using Map)
        const benchByDate = new Map(bench.dates.map((d, i) => [d, bench.prices[i]]));
        const commonDates = [];
        const mainPrices = [];
        const benchPrices = [];
        for (let i = 0; i < main.dates.length; i++) {
            const d = main.dates[i];
            if (benchByDate.has(d)) {
                commonDates.push(d);
                mainPrices.push(main.prices[i]);
                benchPrices.push(benchByDate.get(d));
            }
        }

        if (commonDates.length === 0) {
            throw new Error('No overlapping dates found between the two stocks. Try selecting a different time period.');
        }

        const relativePricesRaw = mainPrices.map((p, i) => p / benchPrices[i]);
        const relativePrices = normalizeToOne(relativePricesRaw);

        renderChart(commonDates, relativePrices, scaleType, mainTicker, benchmarkTicker, mainPrices, benchPrices);
        renderSummaryStats(
            { dates: commonDates, prices: mainPrices },
            { dates: commonDates, prices: benchPrices },
            intervalKey,
            mainTicker,
            benchmarkTicker
        );
        if (pendingRecentTicker === mainTicker) {
            pendingRecentTicker = null;
            recordRecentTicker(mainTicker);
        } else {
            renderTickerSuggestions();
        }
    } catch (err) {
        if (requestId !== latestRequestId) return;
        if (err && err.name === 'AbortError' && !didTimeout) return;

        const message = didTimeout
            ? 'Request timed out. Please try again.'
            : (err.message || 'Failed to fetch data.');
        console.error('Error in form submission:', err);
        showError(message);
        if (chartInstance) {
            chartInstance.destroy();
            chartInstance = null;
        }
    } finally {
        clearTimeout(requestTimeout);
        if (requestId === latestRequestId) {
            if (activeAbortController === controller) {
                activeAbortController = null;
            }
            setLoading(false);
        }
    }
});

// Dark Mode Toggle Functionality
function initDarkMode() {
    const savedTheme = localStorage.getItem('theme') || 'light';
    document.documentElement.setAttribute('data-theme', savedTheme);
    if (chartInstance) {
        updateChartTheme();
    }
}

function toggleDarkMode() {
    const currentTheme = document.documentElement.getAttribute('data-theme');
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', newTheme);
    localStorage.setItem('theme', newTheme);
    if (chartInstance) {
        updateChartTheme();
    }
}

function updateChartTheme() {
    if (!chartInstance) return;

    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const textColor = isDark ? '#e2e8f0' : '#2d3748';
    const gridColor = isDark ? 'rgba(160, 174, 192, 0.2)' : 'rgba(226, 232, 240, 0.5)';
    const pointBorderColor = isDark ? '#2d3748' : '#fff';
    const zeroLineColor = isDark ? '#a0aec0' : '#2d3748';
    const zeroLabelTextColor = isDark ? '#1a202c' : '#fff';

    chartInstance.options.scales.x.ticks.color = textColor;
    chartInstance.options.scales.x.title.color = textColor;
    chartInstance.options.scales.y.title.color = textColor;
    chartInstance.options.scales.x.grid.color = gridColor;
    chartInstance.options.scales.y.grid.color = gridColor;
    if (chartInstance.data.datasets[0]) {
        chartInstance.data.datasets[0].pointBorderColor = pointBorderColor;
    }
    const zeroLine = chartInstance.options.plugins?.annotation?.annotations?.zeroLine;
    if (zeroLine) {
        zeroLine.borderColor = zeroLineColor;
        if (zeroLine.label) {
            zeroLine.label.backgroundColor = zeroLineColor;
            zeroLine.label.color = zeroLabelTextColor;
        }
    }

    chartInstance.update('none');
}

// Initialize app when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
    initDarkMode();

    if (darkModeToggle) {
        darkModeToggle.addEventListener('click', toggleDarkMode);
    }

    if (typeof Chart === 'undefined') {
        setTimeout(() => {
            initializeApp();
        }, 500);
    } else {
        initializeApp();
    }
});

function setPriceType(value) {
    applyPriceTypeUI(value);
    if (priceTypeDropdown && priceTypeMenu) {
        priceTypeDropdown.setAttribute('aria-expanded', 'false');
        priceTypeMenu.style.display = 'none';
    }
    if (hasValidInputs()) {
        form.dispatchEvent(new Event('submit'));
    }
}

if (priceTypeDropdown && priceTypeToggleBtn && priceTypeMenu) {
    priceTypeDropdown.setAttribute('aria-expanded', 'false');
    priceTypeToggleBtn.addEventListener('click', () => {
        const expanded = priceTypeDropdown.getAttribute('aria-expanded') === 'true';
        priceTypeDropdown.setAttribute('aria-expanded', String(!expanded));
        priceTypeMenu.style.display = !expanded ? 'block' : 'none';
    });
    const priceTypeLabel = document.querySelector('label[for="price-type-toggle-dropdown"]');
    if (priceTypeLabel) {
        priceTypeLabel.addEventListener('click', () => {
            priceTypeDropdown.setAttribute('aria-expanded', 'true');
            priceTypeMenu.style.display = 'block';
            priceTypeMenu.querySelector('.dropdown-option[aria-selected="true"]').focus();
        });
    }
    priceTypeToggleBtn.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            priceTypeDropdown.setAttribute('aria-expanded', 'true');
            priceTypeMenu.style.display = 'block';
            priceTypeMenu.querySelector('.dropdown-option[aria-selected="true"]').focus();
        }
    });
    priceTypeMenu.addEventListener('click', (e) => {
        if (e.target.classList.contains('dropdown-option')) {
            setPriceType(e.target.dataset.value);
        }
    });
    priceTypeMenu.querySelectorAll('.dropdown-option').forEach(opt => {
        opt.tabIndex = 0;
        opt.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                (opt.nextElementSibling || priceTypeMenu.firstElementChild).focus();
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                (opt.previousElementSibling || priceTypeMenu.lastElementChild).focus();
            } else if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setPriceType(opt.dataset.value);
            } else if (e.key === 'Escape') {
                priceTypeDropdown.setAttribute('aria-expanded', 'false');
                priceTypeMenu.style.display = 'none';
                priceTypeToggleBtn.focus();
            }
        });
    });
    document.addEventListener('mousedown', (e) => {
        if (!priceTypeDropdown.contains(e.target)) {
            priceTypeDropdown.setAttribute('aria-expanded', 'false');
            priceTypeMenu.style.display = 'none';
        }
    });
    priceTypeDropdown.addEventListener('blur', () => {
        setTimeout(() => {
            if (!priceTypeDropdown.contains(document.activeElement)) {
                priceTypeDropdown.setAttribute('aria-expanded', 'false');
                priceTypeMenu.style.display = 'none';
            }
        }, 100);
    }, true);
}
