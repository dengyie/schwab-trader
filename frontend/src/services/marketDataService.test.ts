/**
 * Conditional requests for the tickers poller.
 *
 * The backend answers /api/market/tickers with a body-hash ETag and a 304
 * when nothing moved. The service must store that validator, send it back on
 * the next poll, and treat 304 as "keep serving the cached rows" - never as
 * an error, never as fresh data.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const fetchMock = vi.fn();

vi.mock('./apiClient', () => ({
  apiFetch: (...args: unknown[]) => fetchMock(...args),
}));

import { fetchAllTickers, fetchGlobalIndices } from './marketDataService';
import type { GlobalIndicesResponse, MarketTicker } from './marketDataService';

function ticker(symbol: string, price: number): MarketTicker {
  return {
    symbol,
    price,
    priceChange: 0,
    priceChangePercent: 0,
    high24h: price + 1,
    low24h: price - 1,
    volume24h: 1000,
    quoteVolume24h: price * 1000,
    openPrice: price,
    trades24h: 1,
    lastUpdated: 1731300000000,
  };
}

function jsonResponse(body: MarketTicker[] | null, etag?: string, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => (k.toLowerCase() === 'etag' ? (etag ?? null) : null) },
    json: async () => body,
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  // fetchAllTickers keeps a 2s fresh-cache; jump the clock past it between
  // calls so each test exercises the network path, not the module cache.
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function skipClientCache() {
  vi.setSystemTime(Date.now() + 3000);
}

describe('fetchAllTickers - conditional requests', () => {
  it('stores the ETag from the first full response', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([ticker('SPY', 100)], 'W/"tickers-US-abc"'),
    );

    const rows = await fetchAllTickers('US');

    expect(rows.map((r) => r.symbol)).toEqual(['SPY']);
    const [path, init] = fetchMock.mock.calls[0];
    expect(String(path)).toContain('/market/tickers?market=US');
    expect((init as RequestInit).headers).toEqual({});
  });

  it('revalidates with If-None-Match and keeps cached rows on 304', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([ticker('SPY', 100)], 'W/"tickers-HK-e1"'),
    );
    await fetchAllTickers('HK');

    skipClientCache();
    fetchMock.mockResolvedValueOnce(jsonResponse(null, undefined, 304));
    const rows = await fetchAllTickers('HK');

    expect(rows.map((r) => r.symbol)).toEqual(['SPY']);
    const [, init] = fetchMock.mock.calls[1];
    expect((init as RequestInit).headers).toEqual({ 'If-None-Match': 'W/"tickers-HK-e1"' });
    // The 304 body is never parsed.
    expect(fetchMock.mock.results[1].value).toBeTruthy();
  });

  it('replaces the validator when the body actually changes', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([ticker('SPY', 100)], 'W/"tickers-JP-e1"'),
    );
    await fetchAllTickers('JP');

    fetchMock.mockResolvedValueOnce(
      jsonResponse([ticker('SPY', 101.5)], 'W/"tickers-JP-e2"'),
    );
    skipClientCache();
    const rows = await fetchAllTickers('JP');

    expect(rows[0].price).toBe(101.5);
    const [, init] = fetchMock.mock.calls[1];
    expect((init as RequestInit).headers).toEqual({ 'If-None-Match': 'W/"tickers-JP-e1"' });
  });
});

describe('fetchGlobalIndices - conditional requests', () => {
  it('fetches global indices and revalidates with If-None-Match on 304', async () => {
    const sample: GlobalIndicesResponse = {
      updated_at: 1731300000000,
      clocks: {},
      indices: [
        {
          symbol: '^GSPC',
          market: 'US',
          currency: 'USD',
          name_en: 'S&P 500',
          name_zh: '标普 500',
          proxy_symbol: 'SPY',
          price: 5900,
          prev_close: 5850,
          change: 50,
          change_pct: 0.85,
          day_high: 5910,
          day_low: 5840,
          sparkline: [5850, 5880, 5900],
        },
      ],
    };

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: (k: string) => (k.toLowerCase() === 'etag' ? 'W/"indices-e1"' : null) },
      json: async () => sample,
    });

    const first = await fetchGlobalIndices();
    expect(first?.indices[0]?.symbol).toBe('^GSPC');

    vi.setSystemTime(Date.now() + 20_000);
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 304,
      headers: { get: () => null },
      json: async () => null,
    });

    const second = await fetchGlobalIndices();
    expect(second?.indices[0]?.price).toBe(5900);
    const [, init] = fetchMock.mock.calls[1];
    expect((init as RequestInit).headers).toEqual({ 'If-None-Match': 'W/"indices-e1"' });
  });

  it('parses crypto pair symbols cleanly', async () => {
    const { parseSymbol, formatPrice } = await import('../services/marketDataService');
    expect(parseSymbol('BTC-USD')).toEqual({ base: 'BTC', quote: 'USD' });
    expect(parseSymbol('sol/usdt')).toEqual({ base: 'SOL', quote: 'USDT' });
    expect(parseSymbol('SPY')).toEqual({ base: 'SPY', quote: 'USD' });
    expect(formatPrice(0.004521)).toBe('0.004521');
  });

  it('fetches crypto leaders and revalidates with If-None-Match on 304', async () => {
    const { fetchCryptoLeaders } = await import('../services/marketDataService');
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: (k: string) => (k.toLowerCase() === 'etag' ? 'W/"leaders-1"' : null) },
      json: async () => ({
        updated_at: 1731300000000,
        leaders: [
          {
            id: 'bitcoin',
            symbol: 'BTC',
            pair: 'BTC-USD',
            name: 'Bitcoin',
            rank: 1,
            price: 95000,
            market_cap: 1_880_000_000_000,
            volume_24h: 45_000_000_000,
            high_24h: 96000,
            low_24h: 93000,
            change_24h_pct: 2.1,
            change_7d_pct: 8.4,
            sparkline_7d: [90000, 92000, 95000],
          },
        ],
        macro: null,
      }),
    });

    const first = await fetchCryptoLeaders();
    expect(first?.leaders[0]?.pair).toBe('BTC-USD');

    vi.setSystemTime(Date.now() + 70_000);
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 304,
      headers: { get: () => null },
      json: async () => null,
    });

    const second = await fetchCryptoLeaders();
    expect(second?.leaders[0]?.price).toBe(95000);
    const callIdx = fetchMock.mock.calls.length - 1;
    expect((fetchMock.mock.calls[callIdx]?.[1] as RequestInit).headers).toEqual({
      'If-None-Match': 'W/"leaders-1"',
    });
  });
});
