// Beat the Index - Main JS
// Using Yahoo Finance unofficial API (no API key required)
// const ALPHA_VANTAGE_API_KEY = 'demo'; // No longer needed
// const API_URL = 'https://www.alphavantage.co/query';

const form = document.getElementById('stock-form');
const mainTickerInput = document.getElementById('main-ticker');
const benchmarkBtnGroup = document.getElementById('benchmark-btn-group');
const benchmarkBtns = benchmarkBtnGroup ? benchmarkBtnGroup.querySelectorAll('.benchmark-btn') : [];
const customBenchmarkInput = document.getElementById('custom-benchmark-input');
const customBenchmarkBtn = customBenchmarkInput; // The input itself acts as the custom benchmark button
const scaleToggle = document.getElementById('scale-toggle');
const loadingDiv = document.getElementById('loading');
let errorDiv = null; // Will be created dynamically when needed
const chartCanvas = document.getElementById('performance-chart');
const summaryStatsDiv = document.getElementById('summary-stats');
const intervalGroup = document.getElementById('interval-group');
const darkModeToggle = document.getElementById('dark-mode-toggle');
const yearDropdownContainer = document.getElementById('year-dropdown-container');
const yearSelect = document.getElementById('year-select');
let selectedInterval = '1y'; // Default
let selectedBenchmark = document.querySelector('.benchmark-btn.selected') ? document.querySelector('.benchmark-btn.selected').dataset.value : '';
if (!selectedBenchmark && customBenchmarkInput && customBenchmarkInput.value) {
    selectedBenchmark = 'custom';
    customBenchmarkInput.classList.add('selected');
}
// No longer need to hide custom benchmark input as it's now a button
// if (selectedBenchmark === 'USD') {
//     benchmarkTickerInput.style.display = 'none';
//     benchmarkTickerInput.value = ''; // Ensure it's cleared
// }
let selectedYear = 2017; // Default to 2017
console.log('Initial selectedYear:', selectedYear);
const minSelectableYear = 2016; // The minimum year the user can select
const priceTypeDropdown = document.getElementById('price-type-toggle-dropdown');
const priceTypeToggleBtn = document.getElementById('price-type-toggle');
const priceTypeMenu = priceTypeDropdown ? priceTypeDropdown.querySelector('.dropdown-menu') : null;
let selectedPriceType = 'close';

let chartInstance = null;

const compareBtn = form.querySelector('button[type="submit"]');
const loadingBtnText = document.getElementById('loading-btn-text');
let loadingTimeout = null;

// Cloudflare Worker proxy for Yahoo Finance chart data
const WORKER_PROXY_URL = 'https://beat-the-index-proxy.lokeshyadav0005.workers.dev';

// Map UI interval to Yahoo Finance range/interval
const INTERVAL_MAP = {
    '30d': { range: '1mo', interval: '1d', days: 30 },
    '90d': { range: '3mo', interval: '1d', days: 90 },
    '6mo': { range: '6mo', interval: '1d', days: 182 },
    'ytd': { range: 'ytd', interval: '1d', days: 0 }, // Calculated dynamically from actual dates
    '1y': { range: '1y', interval: '1d', days: 365 },
    '5y': { range: '5y', interval: '1wk', days: 365 * 5 },
    '10y': { range: '10y', interval: '1wk', days: 365 * 10 },
    'since': { range: null, interval: '1wk', days: -1 }, // Uses period1/period2 based on selectedYear
};

// Utility: Show/hide loading in button after 2s delay
function setLoading(isLoading) {
    if (isLoading) {
        // Set a timeout to show loading after 2 seconds
        loadingTimeout = setTimeout(() => {
            if (loadingBtnText) loadingBtnText.textContent = 'Loading...';
            if (compareBtn) compareBtn.disabled = true;
        }, 2000);
    } else {
        clearTimeout(loadingTimeout);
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

// Fetch historical data from Yahoo Finance via Cloudflare Worker proxy
async function fetchStockData(symbol, intervalKey) {
    const params = new URLSearchParams({ symbol });

    if (intervalKey === 'since') {
        const currentYear = new Date().getFullYear();
        const period1 = Math.floor(Date.UTC(selectedYear, 0, 1) / 1000);
        // Round period2 up to 5-minute buckets so Cloudflare edge caching stays effective
        const period2 = Math.ceil(Date.now() / 300000) * 300;
        const interval = (currentYear - selectedYear) <= 2 ? '1d' : '1wk';
        params.set('period1', String(period1));
        params.set('period2', String(period2));
        params.set('interval', interval);
    } else {
        const { range, interval } = INTERVAL_MAP[intervalKey];
        params.set('range', range);
        params.set('interval', interval);
    }

    const url = `${WORKER_PROXY_URL}/?${params.toString()}`;

    try {
        const resp = await fetch(url);
        const data = await resp.json().catch(() => null);
        if (!resp.ok) {
            const apiError = data?.chart?.error?.description || data?.error || `Network error: ${resp.status}`;
            throw new Error(apiError);
        }
        if (!data || !data.chart || data.chart.error) {
            throw new Error(data?.chart?.error?.description || 'API error');
        }
        const result = data.chart.result?.[0];
        if (!result) throw new Error('No data found for ' + symbol);
        return result;
    } catch (error) {
        console.error('Error fetching data for', symbol, ':', error);
        throw error;
    }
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

// Parse, clean, and deduplicate Yahoo Finance data for charting
function processData(yahooResult, intervalKey, priceType) {
    const timestamps = yahooResult.timestamp || [];
    const quoteClose = yahooResult.indicators?.quote?.[0]?.close || [];
    const adjClose = yahooResult.indicators?.adjclose?.[0]?.adjclose;
    const prices = (priceType === 'adjclose' && Array.isArray(adjClose)) ? adjClose : quoteClose;
    const timeZone = yahooResult.meta?.exchangeTimezoneName || 'America/New_York';

    // Deduplicate same-date timestamps (keep latest bar) and strip invalid/null prices
    const byDate = new Map();
    for (let i = 0; i < timestamps.length; i++) {
        const price = prices[i];
        if (price === null || price === undefined || !Number.isFinite(price) || price <= 0) {
            continue;
        }
        const dateStr = formatTimestampToDate(timestamps[i], timeZone);
        byDate.set(dateStr, price);
    }

    let entries = Array.from(byDate.entries()).sort((a, b) => a[0].localeCompare(b[0]));

    if (intervalKey === 'since') {
        const startOfSelectedYearStr = `${selectedYear}-01-01`;
        const filtered = entries.filter(([date]) => date >= startOfSelectedYearStr);
        if (filtered.length > 0) {
            entries = filtered;
        }
    }

    if (entries.length === 0) {
        throw new Error('No data available for the selected time period. Try selecting a different year or time interval.');
    }

    return {
        dates: entries.map(([date]) => date),
        prices: entries.map(([, price]) => price)
    };
}

// Normalize prices to initial value (for relative growth)
function normalizePrices(prices) {
    const base = prices[0];
    return prices.map(p => (p / base) * 100);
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

// Calculate average daily return
function averageDailyReturn(prices) {
    if (prices.length < 2) return 0;
    let sum = 0;
    for (let i = 1; i < prices.length; i++) {
        sum += (prices[i] - prices[i - 1]) / prices[i - 1];
    }
    return (sum / (prices.length - 1)) * 100;
}

// Utility: Normalize array to start at 1.0
function normalizeToOne(arr) {
    const base = arr[0];
    return arr.map(v => v / base);
}

// Render Chart.js chart (single line: relative price)
function renderChart(labels, relativeData, scaleType, mainLabel, benchmarkLabel, mainPrices, benchPrices) {
    console.log('renderChart called with:', { labels: labels.length, relativeData: relativeData.length, mainPrices: mainPrices.length, benchPrices: benchPrices.length });
    
    if (chartInstance) {
        chartInstance.destroy();
        chartInstance = null;
    }
    // Parse YYYY-MM-DD labels directly into local calendar dates
    const dateObjs = labels.map(parseLocalDate);
    const isAbsolute = benchmarkLabel === 'USD';
    const spanDays = dateObjs.length >= 2
        ? (dateObjs[dateObjs.length - 1] - dateObjs[0]) / (1000 * 60 * 60 * 24)
        : 0;
    const timeUnit = spanDays <= 45 ? 'day' : (spanDays <= 730 ? 'month' : 'year');
    
    // Convert relative data to percentage format (e.g., 1.15 -> 15%, 0.94 -> -6%)
    const percentageData = relativeData.map(value => (value - 1) * 100);
    
    // Determine if we should show points based on data length (for shorter intervals)
    const shouldShowPoints = percentageData.length <= 30; // Show points for 5d and 30d intervals
    
    // Get theme-aware colors
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    const textColor = isDark ? '#e2e8f0' : '#2d3748';
    const gridColor = isDark ? 'rgba(160, 174, 192, 0.2)' : 'rgba(226, 232, 240, 0.5)';
    const pointBorderColor = isDark ? '#2d3748' : '#fff';
    const zeroLineColor = isDark ? '#a0aec0' : '#2d3748';
    const zeroLabelTextColor = isDark ? '#1a202c' : '#fff';
    
    // Get the latest value of growth
    const latestGrowth = percentageData[percentageData.length - 1];
    // Choose a color for the annotation and tick
    const annotationColor = latestGrowth >= 0 ? '#38a169' : '#e53e3e'; // green for positive, red for negative
    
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
                    tension: 0.1,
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
                            // ctx.p0.parsed.y, ctx.p1.parsed.y are the y values of the segment ends
                            const y0 = ctx.p0.parsed.y;
                            const y1 = ctx.p1.parsed.y;
                            // Average value for the segment (convert back to ratio for color logic)
                            const avg = (y0 + y1) / 2;
                            if (avg >= 0) {
                                // Green, darker as value increases
                                // Clamp intensity for safety
                                const intensity = Math.min(1, avg / 50); // 0 at 0%, 1 at 50%+
                                // From #4caf50 (light green) to #145a18 (dark green)
                                const r = Math.round(76 - 62 * intensity); // 76 to 14
                                const g = Math.round(175 - 81 * intensity); // 175 to 94
                                const b = Math.round(80 - 62 * intensity); // 80 to 18
                                return `rgb(${r},${g},${b})`;
                            } else {
                                // Red, darker as value decreases
                                // Clamp intensity for safety
                                const intensity = Math.min(1, Math.abs(avg) / 50); // 0 at 0%, 1 at -50% or less
                                // From #f44336 (light red) to #7a1814 (dark red)
                                const r = Math.round(244 - 122 * intensity); // 244 to 122
                                const g = Math.round(67 - 53 * intensity); // 67 to 14
                                const b = Math.round(54 - 40 * intensity); // 54 to 14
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
                            const growth = context.parsed.y.toFixed(2);
                            const mainPrice = mainPrices[index] ? mainPrices[index].toFixed(2) : 'N/A';
                            if (isAbsolute) {
                                return [
                                    `Absolute Growth: ${growth}%`,
                                    `${mainLabel}: $${mainPrice}`
                                ];
                            }
                            const benchPrice = benchPrices[index] ? benchPrices[index].toFixed(2) : 'N/A';
                            return [
                                `Relative Growth: ${growth}%`,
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
                                content: latestGrowth.toFixed(2) + '%',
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
                            // Highlight the latest value tick in annotationColor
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
                            // Only show the latest growth value
                            if (Math.abs(value - latestGrowth) < 0.01) {
                                return latestGrowth.toFixed(2) + '%';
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
    let years = 0;
    if (main.dates.length >= 2) {
        const firstDate = parseLocalDate(main.dates[0]);
        const lastDate = parseLocalDate(main.dates[main.dates.length - 1]);
        const elapsedDays = Math.max(0, (lastDate - firstDate) / (1000 * 60 * 60 * 24));
        years = elapsedDays / 365.25;
    }

    const mainGrowth = percentGrowth(main.prices).toFixed(2);
    const mainCAGR = calculateCAGR(main.prices, years).toFixed(2);
    const mainGrowthClass = parseFloat(mainGrowth) >= 0 ? 'positive' : 'negative';
    const mainCAGRClass = parseFloat(mainCAGR) >= 0 ? 'positive' : 'negative';

    // Get interval display name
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

    if (benchmarkLabel === 'USD') {
        summaryStatsDiv.innerHTML = `
            <div class="summary-grid single-item">
                <div class="summary-item">
                    <span class="summary-label">${intervalNames[intervalKey]} Performance</span>
                    <span class="summary-ticker">${mainLabel}</span>
                    <span class="summary-value ${mainGrowthClass}">${mainGrowth}%</span>
                    <span class="summary-cagr ${mainCAGRClass}">CAGR: ${mainCAGR}%</span>
                </div>
            </div>
        `;
        return;
    }

    const benchGrowth = percentGrowth(benchmark.prices).toFixed(2);
    const benchCAGR = calculateCAGR(benchmark.prices, years).toFixed(2);
    const benchGrowthClass = parseFloat(benchGrowth) >= 0 ? 'positive' : 'negative';
    const benchCAGRClass = parseFloat(benchCAGR) >= 0 ? 'positive' : 'negative';

    summaryStatsDiv.innerHTML = `
        <div class="summary-grid">
            <div class="summary-item">
                <span class="summary-label">${intervalNames[intervalKey]} Performance</span>
                <span class="summary-ticker">${mainLabel}</span>
                <span class="summary-value ${mainGrowthClass}">${mainGrowth}%</span>
                <span class="summary-cagr ${mainCAGRClass}">CAGR: ${mainCAGR}%</span>
            </div>
            <div class="summary-item">
                <span class="summary-label">${intervalNames[intervalKey]} Performance</span>
                <span class="summary-ticker">${benchmarkLabel}</span>
                <span class="summary-value ${benchGrowthClass}">${benchGrowth}%</span>
                <span class="summary-cagr ${benchCAGRClass}">CAGR: ${benchCAGR}%</span>
            </div>
        </div>
    `;
}

// Populate year dropdown with available years
function populateYearDropdown() {
    console.log('populateYearDropdown called, yearSelect:', yearSelect, 'selectedYear:', selectedYear);
    if (!yearSelect) {
        console.log('yearSelect is null, returning early');
        return;
    }
    
    const currentYear = new Date().getFullYear();
    // Populate with years from minSelectableYear to currentYear
    for (let year = currentYear; year >= minSelectableYear; year--) {
        const option = document.createElement('option');
        option.value = year;
        option.textContent = year;
        if (year === selectedYear) {
            option.selected = true;
        }
        yearSelect.appendChild(option);
    }
    
    // Ensure the selected year is properly set and doesn't go below startYear
    if (selectedYear < minSelectableYear) {
        selectedYear = minSelectableYear;
    }
    yearSelect.value = selectedYear;
    console.log('Year dropdown populated, selected value:', yearSelect.value);
    console.log('Year dropdown options count:', yearSelect.options.length);
    console.log('Year dropdown innerHTML length:', yearSelect.innerHTML.length);
}

// Handle year selection change
function handleYearSelection() {
    console.log('handleYearSelection called!');
    if (yearSelect) {
        const newYear = parseInt(yearSelect.value);
        console.log('Year selection changed from', selectedYear, 'to', newYear);
        selectedYear = newYear;
        console.log('selectedYear updated to:', selectedYear);
        console.log('Current form state:', {
            mainTicker: mainTickerInput.value.trim(),
            selectedBenchmark,
            hasBenchmarkTicker: selectedBenchmark !== 'custom' || selectedBenchmark === 'USD' || !!customBenchmarkInput.value.trim()
        });
        
        // Auto-refresh chart if we have data to work with
        if (mainTickerInput.value.trim() && (selectedBenchmark !== 'custom' || selectedBenchmark === 'USD' || !!customBenchmarkInput.value.trim())) {
            console.log('Triggering chart refresh due to year change');
            form.dispatchEvent(new Event('submit'));
        } else {
            console.log('Not refreshing chart - conditions not met:', {
                hasMainTicker: !!mainTickerInput.value.trim(),
                hasBenchmarkTicker: selectedBenchmark !== 'custom' || selectedBenchmark === 'USD' || !!customBenchmarkInput.value.trim()
            });
        }
    } else {
        console.log('Warning: yearSelect is null in handleYearSelection');
    }
}

// Highlight the default interval button
function updateIntervalButtons() {
    console.log('updateIntervalButtons called, selectedInterval:', selectedInterval);
    console.log('yearDropdownContainer:', yearDropdownContainer);
    console.log('yearSelect:', yearSelect);
    
    document.querySelectorAll('.interval-btn').forEach(btn => {
        if (btn.dataset.value === selectedInterval) {
            btn.classList.add('selected');
        } else {
            btn.classList.remove('selected');
        }
    });
    
    // Show/hide year dropdown based on selected interval
    if (yearDropdownContainer) {
        const shouldShow = selectedInterval === 'since';
        console.log('Should show year dropdown:', shouldShow);
        yearDropdownContainer.style.display = shouldShow ? 'block' : 'none';
        console.log('Year dropdown container display style:', yearDropdownContainer.style.display);
        
        // If showing the dropdown, make sure the selected year is properly set
        if (shouldShow && yearSelect) {
            yearSelect.value = selectedYear;
            console.log('Set yearSelect.value to:', selectedYear);
        }
    } else {
        console.log('yearDropdownContainer is null!');
    }
}

// Set default values and load initial chart
function initializeApp() {
    console.log('Initializing app...');
    
    // Populate year dropdown
    populateYearDropdown();
    
    // Update UI to reflect default selections (main ticker and benchmark are already set in HTML)
    updateIntervalButtons();
    
    // Set up year dropdown event listener once
    if (yearSelect) {
        console.log('Setting up year dropdown event listener in initializeApp');
        // Remove any existing listeners to avoid duplicates
        yearSelect.removeEventListener('change', handleYearSelection);
        yearSelect.addEventListener('change', handleYearSelection);
        console.log('Year dropdown event listener added successfully');
        
        // Ensure the year dropdown is properly set if "Since" is the default interval
        if (selectedInterval === 'since') {
            yearSelect.value = selectedYear;
            console.log('Since is default interval, set year dropdown to:', selectedYear);
        }
    } else {
        console.log('Warning: yearSelect is null in initializeApp');
    }
    
    console.log('About to trigger form submission...');
    // Load the chart with default values after a short delay to ensure everything is ready
    setTimeout(() => {
        console.log('Triggering form submission...');
        form.dispatchEvent(new Event('submit'));
    }, 100);
}

intervalGroup.addEventListener('click', (e) => {
    if (e.target.classList.contains('interval-btn')) {
        console.log('Interval button clicked:', e.target.dataset.value);
        selectedInterval = e.target.dataset.value;
        // Remove 'selected' from all, add to clicked
        document.querySelectorAll('.interval-btn').forEach(btn => btn.classList.remove('selected'));
        e.target.classList.add('selected');
        
        // Update UI to show/hide year dropdown
        updateIntervalButtons();
        
        // Auto-refresh chart if we have data to work with
        if (mainTickerInput.value.trim() && (selectedBenchmark !== 'custom' || selectedBenchmark === 'USD' || !!customBenchmarkInput.value.trim())) {
            // Trigger the form submission to refresh the chart
            form.dispatchEvent(new Event('submit'));
        }
    }
});

// Handle benchmark button selection
if (benchmarkBtnGroup) {
    benchmarkBtnGroup.addEventListener('click', (e) => {
        // Check if the clicked element is one of the predefined benchmark buttons or the custom input
        if (e.target.classList.contains('benchmark-btn')) {
            // Remove 'selected' class from all benchmark buttons, including the custom input
            benchmarkBtns.forEach(btn => btn.classList.remove('selected'));
            if (customBenchmarkInput) customBenchmarkInput.classList.remove('selected');

            // Add 'selected' class to the clicked button/input
            e.target.classList.add('selected');
            selectedBenchmark = e.target.dataset.value;

            // Special handling for the custom input field
            if (selectedBenchmark === 'custom') {
                customBenchmarkInput.focus();
                if (!customBenchmarkInput.value) {
                    customBenchmarkInput.placeholder = ''; // Clear placeholder when selected and empty
                }
            } else {
                // If another benchmark is selected, reset custom input
                if (customBenchmarkInput) {
                    customBenchmarkInput.placeholder = 'Custom';
                    customBenchmarkInput.value = '';
                }
            }
            
            // Auto-refresh chart if we have data to work with
            if (mainTickerInput.value.trim() && (selectedBenchmark !== 'custom' || (selectedBenchmark === 'custom' && customBenchmarkInput.value.trim()) || selectedBenchmark === 'USD')) {
                // Trigger the form submission to refresh the chart
                form.dispatchEvent(new Event('submit'));
            }
        }
    });
}

// Handle input in the custom benchmark field
if (customBenchmarkInput) {
    customBenchmarkInput.addEventListener('input', () => {
        // When user types, ensure 'custom' is selected and other buttons are unselected
        benchmarkBtns.forEach(btn => btn.classList.remove('selected'));
        customBenchmarkInput.classList.add('selected');
        selectedBenchmark = 'custom';
        customBenchmarkInput.placeholder = ''; // Keep placeholder empty while typing
    });

    customBenchmarkInput.addEventListener('blur', () => {
        // If the custom input is blurred and empty, revert placeholder
        if (!customBenchmarkInput.value.trim()) {
            customBenchmarkInput.placeholder = 'Custom';
        }
    });
}

// Main form handler
form.addEventListener('submit', async (e) => {
    console.log('Form submitted with:', {
        mainTicker: mainTickerInput.value.trim(),
        selectedBenchmark,
        selectedInterval,
        selectedPriceType
    });
    
    e.preventDefault();
    clearError();
    setLoading(true);
    
    // Add a timeout to prevent infinite loading
    const requestTimeout = setTimeout(() => {
        console.log('Request timeout reached, clearing loading state');
        setLoading(false);
        showError('Request timed out. Please try again.');
    }, 30000); // 30 second timeout
    
    try {
        const mainTicker = mainTickerInput.value.trim().toUpperCase();
        let benchmarkTicker = selectedBenchmark;
        if (benchmarkTicker === 'custom') {
            benchmarkTicker = customBenchmarkInput.value.trim().toUpperCase();
        }
        const intervalKey = selectedInterval;
        const scaleType = 'linear';
        console.log('Form submission - selectedInterval:', selectedInterval, 'selectedYear:', selectedYear, 'days from INTERVAL_MAP:', INTERVAL_MAP[intervalKey].days);
        console.log('Processing data with selectedYear:', selectedYear);
        if (!mainTicker || (!benchmarkTicker && selectedBenchmark !== 'USD')) throw new Error('Please enter both ticker symbols.');
        // Fetch data in parallel
        const [mainTS, benchTS] = await Promise.all([
            fetchStockData(mainTicker, intervalKey),
            benchmarkTicker === 'USD' ? Promise.resolve(null) : fetchStockData(benchmarkTicker, intervalKey)
        ]);

        const main = processData(mainTS, intervalKey, selectedPriceType);
        const bench = benchmarkTicker === 'USD'
            ? { dates: main.dates, prices: Array(main.dates.length).fill(1) }
            : processData(benchTS, intervalKey, selectedPriceType);

        // Validate that we have data after processing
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

        // Compute relative price (stock / benchmark), normalized to 1.0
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
    } catch (err) {
        console.error('Error in form submission:', err);
        showError(err.message || 'Failed to fetch data.');
        if (chartInstance) {
            chartInstance.destroy();
            chartInstance = null;
        }
    } finally {
        clearTimeout(requestTimeout);
        setLoading(false);
    }
});

// Dark Mode Toggle Functionality
function initDarkMode() {
    // Check for saved theme preference or default to light mode
    const savedTheme = localStorage.getItem('theme') || 'light';
    document.documentElement.setAttribute('data-theme', savedTheme);
    
    // Update chart colors if chart exists
    if (chartInstance) {
        updateChartTheme();
    }
}

function toggleDarkMode() {
    const currentTheme = document.documentElement.getAttribute('data-theme');
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    
    document.documentElement.setAttribute('data-theme', newTheme);
    localStorage.setItem('theme', newTheme);
    
    // Update chart colors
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
    
    // Update chart options while preserving dynamic y-tick callback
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

// Initialize dark mode when page loads
document.addEventListener('DOMContentLoaded', () => {
    console.log('DOMContentLoaded event fired');
    console.log('yearSelect element:', yearSelect);
    console.log('yearDropdownContainer element:', yearDropdownContainer);
    
    initDarkMode();
    
    // Add event listener for dark mode toggle
    if (darkModeToggle) {
        darkModeToggle.addEventListener('click', toggleDarkMode);
    }
    
    // Wait for Chart.js to be available
    if (typeof Chart === 'undefined') {
        console.log('Chart.js not loaded yet, waiting...');
        setTimeout(() => {
            updateIntervalButtons();
            initializeApp();
        }, 500);
    } else {
        console.log('Chart.js is available, initializing...');
        updateIntervalButtons();
        initializeApp();
    }
});

function setPriceType(value, label) {
    selectedPriceType = value;
    priceTypeToggleBtn.textContent = label;
    // Update aria-selected
    priceTypeMenu.querySelectorAll('.dropdown-option').forEach(opt => {
        opt.setAttribute('aria-selected', opt.dataset.value === value ? 'true' : 'false');
    });
    // Close menu
    priceTypeDropdown.setAttribute('aria-expanded', 'false');
    priceTypeMenu.style.display = 'none';
    // Auto-refresh chart if we have data to work with
    if (mainTickerInput.value.trim() && (selectedBenchmark !== 'custom' || (selectedBenchmark === 'custom' && customBenchmarkInput.value.trim()) || selectedBenchmark === 'USD')) {
        form.dispatchEvent(new Event('submit'));
    }
}

if (priceTypeDropdown && priceTypeToggleBtn && priceTypeMenu) {
    priceTypeDropdown.setAttribute('aria-expanded', 'false');
    priceTypeToggleBtn.addEventListener('click', (e) => {
        const expanded = priceTypeDropdown.getAttribute('aria-expanded') === 'true';
        priceTypeDropdown.setAttribute('aria-expanded', String(!expanded));
        priceTypeMenu.style.display = !expanded ? 'block' : 'none';
    });
    // Allow clicking the label to open the dropdown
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
            setPriceType(e.target.dataset.value, e.target.textContent);
        }
    });
    // Keyboard navigation for options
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
                setPriceType(opt.dataset.value, opt.textContent);
            } else if (e.key === 'Escape') {
                priceTypeDropdown.setAttribute('aria-expanded', 'false');
                priceTypeMenu.style.display = 'none';
                priceTypeToggleBtn.focus();
            }
        });
    });
    // Close dropdown on outside click
    document.addEventListener('mousedown', (e) => {
        if (!priceTypeDropdown.contains(e.target)) {
            priceTypeDropdown.setAttribute('aria-expanded', 'false');
            priceTypeMenu.style.display = 'none';
        }
    });
    // Close dropdown on blur
    priceTypeDropdown.addEventListener('blur', () => {
        setTimeout(() => {
            if (!priceTypeDropdown.contains(document.activeElement)) {
                priceTypeDropdown.setAttribute('aria-expanded', 'false');
                priceTypeMenu.style.display = 'none';
            }
        }, 100);
    }, true);
} 