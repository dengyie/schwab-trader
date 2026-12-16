import { useEffect, useState } from 'react';
import { ErrorBoundary } from '../components/ErrorBoundary';
import {
  AgentKeysManager,
  AiSafetyBanner,
  AuditAndAttributionPanel,
  GlobalPolicyAndMcpPanel,
  ProposalApprovalQueue,
} from '../components/AiControl';
import { PageHeader, SegmentedTabs } from '../components/ui';
import { useI18n } from '../i18n';
import { useAiControlStore } from '../store/aiControlStore';
import controlStyles from '../components/AiControl/AiControl.module.css';
import styles from './AiControlPage.module.css';

type ControlTab = 'proposals' | 'keys' | 'audit' | 'policy';

export function AiControlPage() {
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
      <div className={styles.inner}>
        <PageHeader
          uiIcon="cpu"
          title={t.aiControl.title}
          subtitle={t.aiControl.subtitle}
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
          variant="underline"
          size="md"
          items={[
            {
              id: 'proposals' as ControlTab,
              label: t.aiControl.tabs.proposals,
              uiIcon: 'check-circle',
              badge: pendingCount > 0 ? pendingCount : undefined,
            },
            { id: 'keys' as ControlTab, label: t.aiControl.tabs.keys, uiIcon: 'lock' },
            { id: 'audit' as ControlTab, label: t.aiControl.tabs.audit, uiIcon: 'clock' },
            { id: 'policy' as ControlTab, label: t.aiControl.tabs.policy, uiIcon: 'sliders' },
          ]}
          value={activeTab}
          onChange={setActiveTab}
          ariaLabel={t.aiControl.title}
        />

        <ErrorBoundary name={`AiControl-${activeTab}`}>
          {activeTab === 'proposals' && <ProposalApprovalQueue />}
          {activeTab === 'keys' && <AgentKeysManager />}
          {activeTab === 'audit' && <AuditAndAttributionPanel />}
          {activeTab === 'policy' && <GlobalPolicyAndMcpPanel />}
        </ErrorBoundary>
      </div>
    </div>
  );
}

export default AiControlPage;
