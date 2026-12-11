import { create } from 'zustand';
import { ApiError, apiFetch } from '../services/apiClient';
import type {
  AiAttributionSummary,
  AiAuditEvent,
  AiAuditResponse,
  AiControlStatus,
  AiGlobalControlConfig,
  AiKeyCreateRequest,
  AiKeyCreateResponse,
  AiKeyPatchRequest,
  AiKeySummary,
  AiProposal,
  ProposalStatus,
} from '../types/ai';

export interface NewlyCreatedKeyBanner {
  keyId: string;
  keyName: string;
  rawKey: string;
}

export interface KillSwitchPayload {
  active: boolean;
  reason?: string;
  cancel_open_ai_orders?: boolean;
  cancel_armed_ai_triggers?: boolean;
}

export interface ApproveProposalResponse {
  status: string;
  proposal: AiProposal;
  order?: Record<string, unknown>;
  trigger?: Record<string, unknown>;
}

async function requestAiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const resp = await apiFetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...((init.headers as Record<string, string>) || {}),
    },
  });
  if (!resp.ok) {
    let msg = `HTTP ${resp.status} for ${path}`;
    try {
      const body = await resp.json();
      if (typeof body?.detail === 'string' && body.detail) {
        msg = body.detail;
      }
    } catch {
      // ignore non-JSON body
    }
    throw new ApiError(resp.status, msg);
  }
  return (await resp.json()) as T;
}

export interface AiControlState {
  status: AiControlStatus | null;
  keys: AiKeySummary[];
  proposals: AiProposal[];
  auditEvents: AiAuditEvent[];
  attribution: AiAttributionSummary | null;
  /** Security invariant: one-time plaintext raw key lives ONLY in RAM, never in localStorage. */
  newlyCreatedRawKey: NewlyCreatedKeyBanner | null;
  isLoading: boolean;
  isActionLoading: boolean;
  error: string | null;
  proposalFilter: 'PENDING' | 'ALL';
  auditKeyFilter: string | null;
  auditOutcomeFilter: string | null;

  fetchAll: () => Promise<void>;
  fetchStatus: () => Promise<AiControlStatus | null>;
  fetchKeys: () => Promise<AiKeySummary[]>;
  fetchProposals: (status?: ProposalStatus | 'ALL') => Promise<AiProposal[]>;
  fetchAudit: (opts?: { keyId?: string | null; outcome?: string | null }) => Promise<void>;
  setProposalFilter: (filter: 'PENDING' | 'ALL') => void;
  setAuditFilters: (keyId: string | null, outcome: string | null) => void;

  createKey: (req: AiKeyCreateRequest) => Promise<AiKeyCreateResponse>;
  dismissNewlyCreatedKey: () => void;
  patchKey: (keyId: string, req: AiKeyPatchRequest) => Promise<AiKeySummary>;
  revokeKey: (keyId: string) => Promise<void>;

  patchPolicy: (req: Partial<AiGlobalControlConfig>) => Promise<AiGlobalControlConfig>;
  toggleKillSwitch: (payload: KillSwitchPayload) => Promise<void>;
  resetCircuit: (targetState: 'CLOSED' | 'HALF_OPEN', note?: string) => Promise<void>;

  approveProposal: (
    proposalId: string,
    forceIgnoreDrift?: boolean,
    note?: string,
  ) => Promise<ApproveProposalResponse>;
  rejectProposal: (proposalId: string, reason?: string) => Promise<AiProposal>;

  applyWsProposalPending: (proposal: AiProposal) => void;
  applyWsProposalResolved: (evt: {
    proposal_id: string;
    status: ProposalStatus;
    resolved_by?: string;
    note?: string;
    result_order_id?: string;
  }) => void;
  applyWsKillSwitch: (evt: {
    active: boolean;
    reason?: string;
    updated_at?: string;
  }) => void;
  applyWsCircuitOpened: (evt: {
    circuit_state?: 'OPEN' | 'CLOSED' | 'HALF_OPEN';
    reason?: string;
    opened_at?: string;
  }) => void;

  reset: () => void;
}

const initialState = {
  status: null,
  keys: [] as AiKeySummary[],
  proposals: [] as AiProposal[],
  auditEvents: [] as AiAuditEvent[],
  attribution: null as AiAttributionSummary | null,
  newlyCreatedRawKey: null as NewlyCreatedKeyBanner | null,
  isLoading: false,
  isActionLoading: false,
  error: null as string | null,
  proposalFilter: 'PENDING' as const,
  auditKeyFilter: null as string | null,
  auditOutcomeFilter: null as string | null,
};

export const useAiControlStore = create<AiControlState>((set, get) => ({
  ...initialState,

  fetchStatus: async () => {
    try {
      const status = await requestAiJson<AiControlStatus>('/ai/status');
      set({ status, error: null });
      return status;
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  },

  fetchKeys: async () => {
    const keys = await requestAiJson<AiKeySummary[]>('/ai/keys');
    set({ keys });
    return keys;
  },

  fetchProposals: async (statusOverride) => {
    const filter = statusOverride ?? get().proposalFilter;
    const qs = filter && filter !== 'ALL' ? `?status=${encodeURIComponent(filter)}&limit=100` : '?limit=100';
    const proposals = await requestAiJson<AiProposal[]>(`/ai/proposals${qs}`);
    set({ proposals });
    return proposals;
  },

  fetchAudit: async (opts) => {
    const keyId = opts && 'keyId' in opts ? opts.keyId : get().auditKeyFilter;
    const outcome = opts && 'outcome' in opts ? opts.outcome : get().auditOutcomeFilter;
    const params = new URLSearchParams({ limit: '100' });
    if (keyId) params.set('key_id', keyId);
    if (outcome) params.set('outcome', outcome);
    const data = await requestAiJson<AiAuditResponse>(`/ai/audit?${params.toString()}`);
    set({ auditEvents: data.items, attribution: data.stats });
  },

  fetchAll: async () => {
    set({ isLoading: true, error: null });
    try {
      const [status, keys, proposals] = await Promise.all([
        requestAiJson<AiControlStatus>('/ai/status'),
        requestAiJson<AiKeySummary[]>('/ai/keys'),
        requestAiJson<AiProposal[]>(
          get().proposalFilter === 'ALL'
            ? '/ai/proposals?limit=100'
            : `/ai/proposals?status=${encodeURIComponent(get().proposalFilter)}&limit=100`,
        ),
      ]);
      const params = new URLSearchParams({ limit: '100' });
      const { auditKeyFilter, auditOutcomeFilter } = get();
      if (auditKeyFilter) params.set('key_id', auditKeyFilter);
      if (auditOutcomeFilter) params.set('outcome', auditOutcomeFilter);
      const audit = await requestAiJson<AiAuditResponse>(`/ai/audit?${params.toString()}`);
      set({
        status,
        keys,
        proposals,
        auditEvents: audit.items,
        attribution: audit.stats,
        isLoading: false,
      });
    } catch (err) {
      set({
        isLoading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  setProposalFilter: (proposalFilter) => {
    set({ proposalFilter });
    void get().fetchProposals(proposalFilter);
  },

  setAuditFilters: (auditKeyFilter, auditOutcomeFilter) => {
    set({ auditKeyFilter, auditOutcomeFilter });
    void get().fetchAudit({ keyId: auditKeyFilter, outcome: auditOutcomeFilter });
  },

  createKey: async (req) => {
    set({ isActionLoading: true, error: null });
    try {
      const res = await requestAiJson<AiKeyCreateResponse>('/ai/keys', {
        method: 'POST',
        body: JSON.stringify(req),
      });
      set((state) => ({
        keys: [res.key, ...state.keys],
        newlyCreatedRawKey: {
          keyId: res.key.key_id,
          keyName: res.key.name,
          rawKey: res.raw_key,
        },
        isActionLoading: false,
      }));
      void get().fetchStatus();
      void get().fetchAudit();
      return res;
    } catch (err) {
      set({
        isActionLoading: false,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  },

  dismissNewlyCreatedKey: () => set({ newlyCreatedRawKey: null }),

  patchKey: async (keyId, req) => {
    set({ isActionLoading: true, error: null });
    try {
      const updated = await requestAiJson<AiKeySummary>(`/ai/keys/${encodeURIComponent(keyId)}`, {
        method: 'PATCH',
        body: JSON.stringify(req),
      });
      set((state) => ({
        keys: state.keys.map((k) => (k.key_id === keyId ? updated : k)),
        isActionLoading: false,
      }));
      void get().fetchStatus();
      return updated;
    } catch (err) {
      set({
        isActionLoading: false,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  },

  revokeKey: async (keyId) => {
    set({ isActionLoading: true, error: null });
    try {
      await requestAiJson(`/ai/keys/${encodeURIComponent(keyId)}`, {
        method: 'DELETE',
      });
      set((state) => ({
        keys: state.keys.map((k) => (k.key_id === keyId ? { ...k, status: 'revoked' } : k)),
        newlyCreatedRawKey:
          state.newlyCreatedRawKey?.keyId === keyId ? null : state.newlyCreatedRawKey,
        isActionLoading: false,
      }));
      void get().fetchStatus();
      void get().fetchAudit();
    } catch (err) {
      set({
        isActionLoading: false,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  },

  patchPolicy: async (req) => {
    set({ isActionLoading: true, error: null });
    try {
      const cfg = await requestAiJson<AiGlobalControlConfig>('/ai/policy', {
        method: 'PATCH',
        body: JSON.stringify(req),
      });
      set((state) => ({
        status: state.status ? { ...state.status, policy: cfg } : state.status,
        isActionLoading: false,
      }));
      return cfg;
    } catch (err) {
      set({
        isActionLoading: false,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  },

  toggleKillSwitch: async (payload) => {
    set({ isActionLoading: true, error: null });
    try {
      const res = await requestAiJson<{
        active: boolean;
        reason?: string;
        updated_at?: string;
      }>('/ai/kill-switch', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      set((state) => ({
        status: state.status
          ? {
              ...state.status,
              kill_switch_active: res.active,
              kill_switch_reason: res.reason ?? null,
              kill_switch_updated_at: res.updated_at ?? null,
            }
          : state.status,
        isActionLoading: false,
      }));
      await Promise.all([get().fetchStatus(), get().fetchProposals(), get().fetchAudit()]);
      if (payload.cancel_open_ai_orders) {
        void import('./tradingStore').then(({ useTradingStore }) => {
          void useTradingStore.getState().fetchOrders();
        });
      }
      if (payload.cancel_armed_ai_triggers) {
        void import('./automationStore').then(({ useAutomationStore }) => {
          void useAutomationStore.getState().fetchTriggers();
        });
      }
    } catch (err) {
      set({
        isActionLoading: false,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  },

  resetCircuit: async (targetState, note) => {
    set({ isActionLoading: true, error: null });
    try {
      const cfg = await requestAiJson<AiGlobalControlConfig>('/ai/circuit-breaker/reset', {
        method: 'POST',
        body: JSON.stringify({ target_state: targetState, note }),
      });
      set((state) => ({
        status: state.status
          ? {
              ...state.status,
              circuit_state: cfg.circuit_state,
              circuit_reason: cfg.circuit_reason,
              circuit_opened_at: cfg.circuit_opened_at,
              consecutive_rejections: cfg.consecutive_rejections,
              policy: cfg,
            }
          : state.status,
        isActionLoading: false,
      }));
      void get().fetchAudit();
    } catch (err) {
      set({
        isActionLoading: false,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  },

  approveProposal: async (proposalId, forceIgnoreDrift = false, note) => {
    set({ isActionLoading: true, error: null });
    try {
      const res = await requestAiJson<ApproveProposalResponse>(
        `/ai/proposals/${encodeURIComponent(proposalId)}/approve`,
        {
          method: 'POST',
          body: JSON.stringify({ force_ignore_drift: forceIgnoreDrift, note }),
        },
      );
      set((state) => {
        const updated = state.proposals.map((p) =>
          p.proposal_id === proposalId ? res.proposal : p,
        );
        const filtered =
          state.proposalFilter === 'PENDING'
            ? updated.filter((p) => p.status === 'PENDING')
            : updated;
        return {
          proposals: filtered,
          isActionLoading: false,
        };
      });
      void get().fetchStatus();
      void get().fetchAudit();
      void import('./tradingStore').then(({ useTradingStore }) => {
        void useTradingStore.getState().fetchOrders();
      });
      void import('./walletStore').then(({ useWalletStore }) => {
        void useWalletStore.getState().fetchPortfolio();
      });
      void import('./automationStore').then(({ useAutomationStore }) => {
        void useAutomationStore.getState().fetchTriggers();
      });
      return res;
    } catch (err) {
      set({
        isActionLoading: false,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  },

  rejectProposal: async (proposalId, reason) => {
    set({ isActionLoading: true, error: null });
    try {
      const updatedProp = await requestAiJson<AiProposal>(
        `/ai/proposals/${encodeURIComponent(proposalId)}/reject`,
        {
          method: 'POST',
          body: JSON.stringify({ reason }),
        },
      );
      set((state) => {
        const updated = state.proposals.map((p) =>
          p.proposal_id === proposalId ? updatedProp : p,
        );
        const filtered =
          state.proposalFilter === 'PENDING'
            ? updated.filter((p) => p.status === 'PENDING')
            : updated;
        return {
          proposals: filtered,
          isActionLoading: false,
        };
      });
      void get().fetchStatus();
      void get().fetchAudit();
      return updatedProp;
    } catch (err) {
      set({
        isActionLoading: false,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  },

  applyWsProposalPending: (proposal) => {
    set((state) => {
      const exists = state.proposals.some((p) => p.proposal_id === proposal.proposal_id);
      const nextList = exists
        ? state.proposals.map((p) => (p.proposal_id === proposal.proposal_id ? proposal : p))
        : [proposal, ...state.proposals];
      const pendingCount = nextList.filter((p) => p.status === 'PENDING').length;
      return {
        proposals: nextList,
        status: state.status
          ? {
              ...state.status,
              pending_proposals: Math.max(
                pendingCount,
                exists ? state.status.pending_proposals : state.status.pending_proposals + 1,
              ),
            }
          : state.status,
      };
    });
  },

  applyWsProposalResolved: (evt) => {
    set((state) => {
      const updated = state.proposals.map((p) =>
        p.proposal_id === evt.proposal_id
          ? {
              ...p,
              status: evt.status,
              resolved_by: evt.resolved_by ?? p.resolved_by,
              resolution_note: evt.note ?? p.resolution_note,
              result_order_id: evt.result_order_id ?? p.result_order_id,
            }
          : p,
      );
      const filtered =
        state.proposalFilter === 'PENDING'
          ? updated.filter((p) => p.status === 'PENDING')
          : updated;
      const pendingCount = updated.filter((p) => p.status === 'PENDING').length;
      return {
        proposals: filtered,
        status: state.status
          ? { ...state.status, pending_proposals: pendingCount }
          : state.status,
      };
    });
  },

  applyWsKillSwitch: (evt) => {
    set((state) => ({
      status: state.status
        ? {
            ...state.status,
            kill_switch_active: evt.active,
            kill_switch_reason: evt.reason ?? null,
            kill_switch_updated_at: evt.updated_at ?? state.status.kill_switch_updated_at,
          }
        : state.status,
    }));
    if (evt.active) {
      void get().fetchProposals();
    }
  },

  applyWsCircuitOpened: (evt) => {
    set((state) => ({
      status: state.status
        ? {
            ...state.status,
            circuit_state: evt.circuit_state ?? 'OPEN',
            circuit_reason: evt.reason ?? state.status.circuit_reason,
            circuit_opened_at: evt.opened_at ?? state.status.circuit_opened_at,
          }
        : state.status,
    }));
  },

  reset: () => set({ ...initialState }),
}));
