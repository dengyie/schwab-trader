import { useEffect, useState } from 'react';
import { UiIcon } from '../../components/awesome-ui/UiIcon';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import {
  AgentKeysManager,
  AiSafetyBanner,
  AuditAndAttributionPanel,
  GlobalPolicyAndMcpPanel,
  ProposalApprovalQueue,
} from '../../components/AiControl';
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
      <header className={styles.header}>
        <h1 className={styles.title}>
          <UiIcon name="cpu" size={18} />
          {t.aiControl.title}
        </h1>
        <button
          type="button"
          disabled={isLoading}
          onClick={() => {
            void fetchAll();
          }}
          className={controlStyles.btnSecondary}
        >
          <UiIcon name="refresh" size={13} className={isLoading ? 'animate-spin' : ''} />
          {t.aiControl.refresh}
        </button>
      </header>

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

      <div className={styles.tabScroller} role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'proposals'}
          onClick={() => setActiveTab('proposals')}
          className={`${styles.tabPill} ${activeTab === 'proposals' ? styles.tabPillActive : ''}`}
        >
          {t.aiControl.tabs.proposals}
          {pendingCount > 0 && <span className={styles.tabCount}>{pendingCount}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'keys'}
          onClick={() => setActiveTab('keys')}
          className={`${styles.tabPill} ${activeTab === 'keys' ? styles.tabPillActive : ''}`}
        >
          {t.aiControl.tabs.keys}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'audit'}
          onClick={() => setActiveTab('audit')}
          className={`${styles.tabPill} ${activeTab === 'audit' ? styles.tabPillActive : ''}`}
        >
          {t.aiControl.tabs.audit}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'policy'}
          onClick={() => setActiveTab('policy')}
          className={`${styles.tabPill} ${activeTab === 'policy' ? styles.tabPillActive : ''}`}
        >
          {t.aiControl.tabs.policy}
        </button>
      </div>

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
