import { useEffect, useState } from 'react';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import {
  AgentKeysManager,
  AiSafetyBanner,
  AuditAndAttributionPanel,
  GlobalPolicyAndMcpPanel,
  ProposalApprovalQueue,
} from '../../components/AiControl';
import { PageHeader, SegmentedTabs } from '../../components/ui';
import controlStyles from '../../components/AiControl/AiControl.module.css';
import { useI18n } from '../../i18n';
import { useAiControlStore } from '../../store/aiControlStore';
import styles from './AiControlPage.mobile.module.css';

type ControlTab = 'proposals' | 'keys' | 'audit' | 'policy';

export function AiControlPageMobile() {
  const { t } = useI18n();
  const [activeTab, setActiveTab] = useState<ControlTab>('proposals');
  const fetchAll = useAiControlStore((s) => s.fetchAll);
  const status = useAiControlStore((s) => s.status);
  const isLoading = useAiControlStore((s) => s.isLoading);
  const error = useAiControlStore((s) => s.error);
  const clearError = useAiControlStore((s) => s.clearError);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll]);

  const pendingCount = status?.pending_proposals ?? 0;

  return (
    <div className={styles.container}>
      <PageHeader
        uiIcon="cpu"
        title={t.aiControl.title}
        onRefresh={() => {
          void fetchAll();
        }}
        refreshing={isLoading}
        refreshLabel={t.aiControl.refresh}
      />

      {error && (
        <div className={controlStyles.driftAlert} role="alert">
          <span>{error}</span>
          <button
            type="button"
            onClick={clearError}
            className={controlStyles.btnSecondary}
          >
            {t.aiControl.dismissError}
          </button>
        </div>
      )}

      <AiSafetyBanner />

      <SegmentedTabs
        variant="pills"
        size="sm"
        scrollable
        items={[
          {
            id: 'proposals' as ControlTab,
            label: t.aiControl.tabs.proposals,
            badge: pendingCount > 0 ? pendingCount : undefined,
          },
          { id: 'keys' as ControlTab, label: t.aiControl.tabs.keys },
          { id: 'audit' as ControlTab, label: t.aiControl.tabs.audit },
          { id: 'policy' as ControlTab, label: t.aiControl.tabs.policy },
        ]}
        value={activeTab}
        onChange={setActiveTab}
        ariaLabel={t.aiControl.title}
      />

      <ErrorBoundary name={`AiControlMobile-${activeTab}`}>
        {activeTab === 'proposals' && <ProposalApprovalQueue />}
        {activeTab === 'keys' && <AgentKeysManager />}
        {activeTab === 'audit' && <AuditAndAttributionPanel />}
        {activeTab === 'policy' && <GlobalPolicyAndMcpPanel />}
      </ErrorBoundary>
    </div>
  );
}

export default AiControlPageMobile;
