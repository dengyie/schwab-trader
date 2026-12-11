import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import Decimal from 'decimal.js';
import { useAutomationStore, mapBackendTrigger, type BackendTriggerDTO } from './automationStore';
import { useAuthStore } from './authStore';
import { hasLiveRiskOrders } from './trading/triggerRunner';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const makeOrderTriggerParams = (symbol = 'BTC-USD') => ({
  symbol,
  type: 'conditional' as const,
  enabled: true,
  condition: {
    priceSource: 'last' as const,
    operator: 'gte' as const,
    threshold: '95000',
    direction: 'up' as const,
    debounceMs: 1000,
    cooldownMs: 60000,
  },
  action: {
    type: 'order' as const,
    side: 'buy' as const,
    orderType: 'market' as const,
    quantityMode: 'fixed' as const,
    quantityValue: '0.1',
    timeInForce: 'GTC' as const,
  },
  allowDegraded: false,
  repeat: false,
});

describe('automationStore server trigger sync', () => {
  beforeEach(() => {
    useAutomationStore.getState().resetForLogout();
    useAuthStore.setState({ isAuthenticated: false });
    vi.restoreAllMocks();
  });

  afterEach(() => {
    useAutomationStore.getState().resetForLogout();
    useAuthStore.setState({ isAuthenticated: false });
    vi.restoreAllMocks();
  });

  it('syncs order triggers to /api/triggers when authenticated and skips browser processTriggers', async () => {
    useAuthStore.setState({ isAuthenticated: true });
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/triggers') && init?.method === 'POST') {
        const payload = JSON.parse(String(init.body));
        const dto: BackendTriggerDTO = {
          id: payload.id,
          symbol: payload.symbol,
          market: 'CRYPTO',
          trigger_type: payload.trigger_type,
          price_source: payload.price_source,
          operator: payload.operator,
          threshold: payload.threshold,
          side: payload.side,
          order_type: payload.order_type,
          limit_price: payload.limit_price,
          quantity_mode: payload.quantity_mode,
          quantity_value: payload.quantity_value,
          time_in_force: payload.time_in_force,
          linked_trigger_id: payload.linked_trigger_id,
          status: 'armed',
          status_reason: null,
          triggered_order_id: null,
          trigger_count: 0,
          created_at: '2026-12-12T00:00:00Z',
          updated_at: '2026-12-12T00:00:00Z',
          triggered_at: null,
        };
        return jsonResponse(dto, 200);
      }
      return jsonResponse([], 200);
    });
    vi.stubGlobal('fetch', fetchMock);

    useAutomationStore.getState().startEngine();
    const created = useAutomationStore.getState().addTrigger(makeOrderTriggerParams('BTC-USD'));

    expect(created.serverManaged).toBe(true);
    // Browser tab must not treat a serverManaged trigger as blocking tab WS pause
    expect(hasLiveRiskOrders()).toBe(false);

    // Wait for async POST settlement
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/triggers',
      expect.objectContaining({ method: 'POST' })
    );

    // Browser processTriggers must NOT locally fire a serverManaged trigger
    useAutomationStore.getState().processTriggers('BTC-USD', {
      current: new Decimal(96000),
      previous: new Decimal(94000),
      source: 'last',
    });
    const afterTick = useAutomationStore.getState().getTrigger(created.id);
    expect(afterTick?.status).toBe('armed');
  });

  it('keeps local evaluation for unauthenticated sessions or alert triggers', () => {
    const localTrigger = useAutomationStore.getState().addTrigger(makeOrderTriggerParams('NVDA'));
    expect(localTrigger.serverManaged).toBe(false);
    expect(hasLiveRiskOrders()).toBe(true);

    useAuthStore.setState({ isAuthenticated: true });
    const alertTrigger = useAutomationStore.getState().addTrigger({
      symbol: 'NVDA',
      type: 'alert',
      enabled: true,
      condition: {
        priceSource: 'last',
        operator: 'gte',
        threshold: '150',
        direction: 'up',
        debounceMs: 1000,
        cooldownMs: 60000,
      },
      action: {
        type: 'alert',
        quantityMode: 'fixed',
        quantityValue: '1',
      },
      allowDegraded: false,
      repeat: false,
    });
    expect(alertTrigger.serverManaged).toBe(false);
    expect(hasLiveRiskOrders()).toBe(true);
  });

  it('forwards pause, resume, and remove to /api/triggers/{id} for serverManaged triggers', async () => {
    useAuthStore.setState({ isAuthenticated: true });
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), method: init?.method, body: init?.body ? String(init.body) : undefined });
        const id = 'trg-123';
        const baseDto: BackendTriggerDTO = {
          id,
          symbol: 'ETH-USD',
          trigger_type: 'conditional',
          price_source: 'last',
          operator: 'lte',
          threshold: 3000,
          side: 'SELL',
          order_type: 'MARKET',
          quantity_mode: 'fixed',
          quantity_value: 1,
          status: init?.body?.includes('paused') ? 'paused' : 'armed',
          created_at: '2026-12-12T00:00:00Z',
          updated_at: '2026-12-12T00:00:01Z',
        };
        return jsonResponse(baseDto, 200);
      })
    );

    const created = useAutomationStore.getState().addTrigger({
      ...makeOrderTriggerParams('ETH-USD'),
      id: 'trg-123',
      condition: {
        priceSource: 'last',
        operator: 'lte',
        threshold: '3000',
        direction: 'down',
        debounceMs: 1000,
        cooldownMs: 60000,
      },
      action: {
        type: 'order',
        side: 'sell',
        orderType: 'market',
        quantityMode: 'fixed',
        quantityValue: '1',
      },
    });
    expect(created.serverManaged).toBe(true);

    useAutomationStore.getState().pauseTrigger('trg-123');
    expect(useAutomationStore.getState().getTrigger('trg-123')?.status).toBe('paused');

    useAutomationStore.getState().resumeTrigger('trg-123');
    expect(useAutomationStore.getState().getTrigger('trg-123')?.status).toBe('armed');

    useAutomationStore.getState().removeTrigger('trg-123');
    expect(useAutomationStore.getState().getTrigger('trg-123')).toBeUndefined();

    await Promise.resolve();
    await Promise.resolve();
    expect(calls.some((c) => c.method === 'PATCH' && c.url.endsWith('/api/triggers/trg-123') && c.body?.includes('paused'))).toBe(true);
    expect(calls.some((c) => c.method === 'PATCH' && c.url.endsWith('/api/triggers/trg-123') && c.body?.includes('armed'))).toBe(true);
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/api/triggers/trg-123'))).toBe(true);
  });

  it('applies TRIGGER_FIRED backend events cleanly and records execution log once', () => {
    const dto: BackendTriggerDTO = {
      id: 'srv-1',
      symbol: 'BTC-USD',
      trigger_type: 'takeProfit',
      price_source: 'last',
      operator: 'gte',
      threshold: 100000,
      side: 'SELL',
      order_type: 'LIMIT',
      limit_price: 99950,
      quantity_mode: 'percent',
      quantity_value: 100,
      status: 'completed',
      status_reason: 'Triggered at 100010',
      triggered_order_id: 'ord-999',
      trigger_count: 1,
      created_at: '2026-12-12T00:00:00Z',
      updated_at: '2026-12-12T00:05:00Z',
      triggered_at: '2026-12-12T00:05:00Z',
    };

    const mapped = mapBackendTrigger(dto);
    expect(mapped.serverManaged).toBe(true);
    expect(mapped.action.orderType).toBe('limit');
    expect(mapped.action.limitPrice).toBe('99950');
    expect(mapped.triggeredOrderId).toBe('ord-999');

    useAutomationStore.getState().applyBackendTriggerEvent(dto, 'ord-999');
    useAutomationStore.getState().applyBackendTriggerEvent(dto, 'ord-999');

    const stored = useAutomationStore.getState().getTrigger('srv-1');
    expect(stored?.status).toBe('completed');
    expect(stored?.enabled).toBe(false);
    expect(useAutomationStore.getState().executionLogs.length).toBe(1);
    expect(useAutomationStore.getState().executionLogs[0]?.orderId).toBe('ord-999');
  });
});
