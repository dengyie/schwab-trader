import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiFetch } from '../services/apiClient';
import { useAiControlStore } from './aiControlStore';
import { mapBackendTrigger } from './automationStore';
import type { AiAuditResponse, AiControlStatus, AiKeySummary, AiProposal } from '../types/ai';

vi.mock('../services/apiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/apiClient')>();
  return {
    ...actual,
    apiFetch: vi.fn(),
  };
});

const mockedFetch = vi.mocked(apiFetch);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const sampleStatus: AiControlStatus = {
  kill_switch_active: false,
  kill_switch_reason: null,
  kill_switch_updated_at: null,
  circuit_state: 'CLOSED',
  circuit_reason: null,
  circuit_opened_at: null,
  consecutive_rejections: 0,
  day_start_equity: 100000,
  pending_proposals: 1,
  daily_ai_volume_usd: 450,
  keys_total: 1,
  keys_active: 1,
  policy: {
    kill_switch_active: false,
    max_daily_drawdown_pct: 5,
    max_consecutive_rejections: 5,
    circuit_state: 'CLOSED',
    consecutive_rejections: 0,
    proposal_ttl_seconds: 300,
    max_price_drift_pct: 2,
  },
};

const sampleKey: AiKeySummary = {
  key_id: 'key-1',
  key_prefix: 'stk_agent_aabbccdd',
  name: 'claude-bot',
  description: 'Test bot',
  scopes: ['market:read', 'portfolio:read', 'trade:propose'],
  policy: {
    execution_mode: 'hitl',
    allowed_markets: ['US', 'CRYPTO'],
    allowed_symbols: [],
    blocked_symbols: [],
    allow_short_sell: false,
    allow_margin: false,
    allow_triggers: true,
    require_reason: true,
    max_order_usd: 1000,
    hitl_threshold_usd: 500,
    max_daily_volume_usd: 5000,
    max_position_pct: 0.2,
    max_open_triggers: 10,
    max_orders_per_hour: 20,
    cooldown_seconds: 5,
  },
  status: 'active',
  created_at: '2026-12-12T00:00:00Z',
  updated_at: '2026-12-12T00:00:00Z',
  daily_orders: 1,
  daily_volume_usd: 450,
};

const sampleProposal: AiProposal = {
  proposal_id: 'prop-1',
  ai_key_id: 'key-1',
  key_name: 'claude-bot',
  action_type: 'order',
  symbol: 'NVDA',
  market: 'US',
  currency: 'USD',
  payload: { symbol: 'NVDA', side: 'BUY', order_type: 'MARKET', quantity: 2 },
  ref_price: 140,
  estimated_usd: 280,
  ai_reason: 'Momentum breakout',
  confidence: 0.85,
  status: 'PENDING',
  created_at: '2026-12-12T00:00:00Z',
  expires_at: '2026-12-12T00:05:00Z',
};

const sampleAudit: AiAuditResponse = {
  items: [],
  stats: {
    human: { label: 'human', orders_count: 1, volume_usd: 500, realized_pnl_usd: 12 },
    ai_total: { label: 'ai_total', orders_count: 1, volume_usd: 450, realized_pnl_usd: 25 },
    by_key: [],
  },
};

describe('aiControlStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useAiControlStore.getState().reset();
  });

  it('fetchAll hydrates status, keys, proposals, and audit attribution', async () => {
    mockedFetch.mockImplementation(async (path) => {
      if (path.startsWith('/ai/status')) return jsonResponse(sampleStatus);
      if (path.startsWith('/ai/keys')) return jsonResponse([sampleKey]);
      if (path.startsWith('/ai/proposals')) return jsonResponse([sampleProposal]);
      if (path.startsWith('/ai/audit')) return jsonResponse(sampleAudit);
      return jsonResponse({});
    });

    await useAiControlStore.getState().fetchAll();
    const s = useAiControlStore.getState();
    expect(s.status?.keys_active).toBe(1);
    expect(s.keys).toHaveLength(1);
    expect(s.proposals[0].proposal_id).toBe('prop-1');
    expect(s.attribution?.ai_total.realized_pnl_usd).toBe(25);
    expect(s.isLoading).toBe(false);
  });

  it('stores newlyCreatedRawKey in RAM only and never persists raw secrets to localStorage', async () => {
    mockedFetch.mockImplementation(async (path) => {
      if (path === '/ai/keys') {
        return jsonResponse({ key: sampleKey, raw_key: 'stk_agent_aabbccdd.supersecret999' }, 201);
      }
      if (path.startsWith('/ai/status')) return jsonResponse(sampleStatus);
      if (path.startsWith('/ai/audit')) return jsonResponse(sampleAudit);
      return jsonResponse({});
    });

    await useAiControlStore.getState().createKey({
      name: 'claude-bot',
      scopes: ['market:read', 'trade:propose'],
    });

    expect(useAiControlStore.getState().newlyCreatedRawKey?.rawKey).toBe(
      'stk_agent_aabbccdd.supersecret999',
    );
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)!;
      expect(localStorage.getItem(k)).not.toContain('supersecret999');
    }

    useAiControlStore.getState().dismissNewlyCreatedKey();
    expect(useAiControlStore.getState().newlyCreatedRawKey).toBeNull();
  });

  it('surfaces 409 price drift detail on approveProposal and allows force override', async () => {
    useAiControlStore.setState({ proposals: [sampleProposal], status: sampleStatus });
    mockedFetch.mockImplementation(async (path, init) => {
      if (path.includes('/approve')) {
        const parsed = JSON.parse(String(init?.body || '{}'));
        if (!parsed.force_ignore_drift) {
          return jsonResponse({ detail: 'Price drifted 4.50% (limit 2.00%)' }, 409);
        }
        return jsonResponse({
          status: 'EXECUTED',
          proposal: { ...sampleProposal, status: 'EXECUTED' },
          order: { order_id: 'ord-99' },
        });
      }
      if (path.startsWith('/ai/status')) return jsonResponse({ ...sampleStatus, pending_proposals: 0 });
      if (path.startsWith('/ai/audit')) return jsonResponse(sampleAudit);
      return jsonResponse([]);
    });

    await expect(useAiControlStore.getState().approveProposal('prop-1', false)).rejects.toMatchObject({
      status: 409,
    });
    try {
      await useAiControlStore.getState().approveProposal('prop-1', false);
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).message).toContain('Price drifted');
    }

    const res = await useAiControlStore.getState().approveProposal('prop-1', true);
    expect(res.status).toBe('EXECUTED');
    expect(useAiControlStore.getState().proposals).toHaveLength(0);
  });

  it('applies WebSocket AI events and resets cleanly on logout', () => {
    useAiControlStore.setState({
      status: sampleStatus,
      newlyCreatedRawKey: { keyId: 'k', keyName: 'k', rawKey: 'stk_agent_12345678.secretsecret' },
    });

    const newProp: AiProposal = { ...sampleProposal, proposal_id: 'prop-ws-2' };
    useAiControlStore.getState().applyWsProposalPending(newProp);
    expect(useAiControlStore.getState().proposals[0].proposal_id).toBe('prop-ws-2');

    useAiControlStore.getState().applyWsKillSwitch({
      active: true,
      reason: 'Emergency halt',
      updated_at: '2026-12-12T01:00:00Z',
    });
    expect(useAiControlStore.getState().status?.kill_switch_active).toBe(true);
    expect(useAiControlStore.getState().status?.kill_switch_reason).toBe('Emergency halt');

    useAiControlStore.getState().applyWsCircuitOpened({
      circuit_state: 'OPEN',
      reason: 'Drawdown breached',
    });
    expect(useAiControlStore.getState().status?.circuit_state).toBe('OPEN');

    useAiControlStore.getState().applyWsProposalResolved({
      proposal_id: 'prop-ws-2',
      status: 'REJECTED',
      note: 'Kill switch activated',
    });
    expect(useAiControlStore.getState().proposals).toHaveLength(0);

    useAiControlStore.getState().reset();
    const afterReset = useAiControlStore.getState();
    expect(afterReset.status).toBeNull();
    expect(afterReset.keys).toEqual([]);
    expect(afterReset.newlyCreatedRawKey).toBeNull();
  });

  it('prevents duplicate concurrent approveProposal calls for the same proposal', async () => {
    useAiControlStore.setState({ proposals: [sampleProposal], proposalsLoaded: true, status: sampleStatus });
    let resolveApprove!: (resp: Response) => void;
    const approvePromise = new Promise<Response>((resolve) => {
      resolveApprove = resolve;
    });
    let approveCalls = 0;
    mockedFetch.mockImplementation(async (path) => {
      if (path.includes('/approve')) {
        approveCalls += 1;
        return approvePromise;
      }
      if (path.startsWith('/ai/status')) return jsonResponse({ ...sampleStatus, pending_proposals: 0 });
      if (path.startsWith('/ai/audit')) return jsonResponse(sampleAudit);
      return jsonResponse([]);
    });

    const first = useAiControlStore.getState().approveProposal('prop-1', false);
    await expect(useAiControlStore.getState().approveProposal('prop-1', false)).rejects.toThrow(
      'Proposal action already in progress',
    );
    expect(approveCalls).toBe(1);

    resolveApprove(
      jsonResponse({
        status: 'EXECUTED',
        proposal: { ...sampleProposal, status: 'EXECUTED' },
        order: { order_id: 'ord-single' },
      }),
    );
    await expect(first).resolves.toMatchObject({ status: 'EXECUTED' });
    expect(useAiControlStore.getState().pendingProposalIds['prop-1']).toBeUndefined();
  });

  it('preserves pending_proposals count on WS resolve before proposals are loaded and guards session reset', async () => {
    useAiControlStore.setState({
      status: { ...sampleStatus, pending_proposals: 3 },
      proposals: [],
      proposalsLoaded: false,
    });
    mockedFetch.mockImplementation(async (path) => {
      if (path.startsWith('/ai/status')) return jsonResponse({ ...sampleStatus, pending_proposals: 2 });
      return jsonResponse([]);
    });

    useAiControlStore.getState().applyWsProposalResolved({
      proposal_id: 'unloaded-prop-1',
      status: 'EXECUTED',
    });
    expect(useAiControlStore.getState().status?.pending_proposals).toBe(2);

    // Silent fetchStatus must not overwrite existing visible error banner
    useAiControlStore.setState({ error: 'Explicit error' });
    mockedFetch.mockRejectedValueOnce(new Error('Background blip'));
    expect(await useAiControlStore.getState().fetchStatus({ silent: true })).toBeNull();
    expect(useAiControlStore.getState().error).toBe('Explicit error');

    // In-flight fetchAll completed AFTER reset must be discarded cleanly
    let resolveSlowKeys!: (r: Response) => void;
    mockedFetch.mockImplementation(async (path) => {
      if (path.startsWith('/ai/keys')) {
        return new Promise<Response>((res) => {
          resolveSlowKeys = res;
        });
      }
      if (path.startsWith('/ai/status')) return jsonResponse(sampleStatus);
      if (path.startsWith('/ai/audit')) return jsonResponse(sampleAudit);
      return jsonResponse([]);
    });
    const staleFetch = useAiControlStore.getState().fetchKeys();
    useAiControlStore.getState().reset();
    resolveSlowKeys(jsonResponse([sampleKey]));
    await staleFetch;
    expect(useAiControlStore.getState().keys).toEqual([]);
  });

  it('maps AI trigger attribution fields from BackendTriggerDTO', () => {
    const trg = mapBackendTrigger({
      id: 'trg-ai-1',
      symbol: 'SPY',
      market: 'US',
      trigger_type: 'conditional',
      price_source: 'last',
      operator: 'gte',
      threshold: 550,
      side: 'BUY',
      order_type: 'MARKET',
      quantity_mode: 'fixed',
      quantity_value: 2,
      status: 'armed',
      source: 'ai',
      ai_key_id: 'key-1',
      ai_proposal_id: 'prop-99',
      ai_reason: 'Breakout entry',
      created_at: '2026-12-12T00:00:00Z',
      updated_at: '2026-12-12T00:00:00Z',
    });
    expect(trg.source).toBe('ai');
    expect(trg.aiKeyId).toBe('key-1');
    expect(trg.aiProposalId).toBe('prop-99');
    expect(trg.aiReason).toBe('Breakout entry');
  });
});
