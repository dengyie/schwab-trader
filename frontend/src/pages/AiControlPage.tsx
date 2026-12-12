import { useEffect, useState } from 'react';
import { UiIcon } from '../components/awesome-ui/UiIcon';
import { ErrorBoundary } from '../components/ErrorBoundary';
import {
  AgentKeysManager,
  AiSafetyBanner,
  AuditAndAttributionPanel,
  GlobalPolicyAndMcpPanel,
  ProposalApprovalQueue,
} from '../components/AiControl';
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
        <header className={styles.header}>
          <div className={styles.titleWrap}>
            <h1 className={styles.title}>
              <UiIcon name="cpu" size={22} />
              {t.aiControl.title}
            </h1>
            <p className={styles.subtitle}>{t.aiControl.subtitle}</p>
          </div>
          <button
            type="button"
            disabled={isLoading}
            onClick={() => {
              void fetchAll();
            }}
            className={controlStyles.btnSecondary}
          >
            <UiIcon name="refresh" size={14} className={isLoading ? 'animate-spin' : ''} />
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

        <nav className={styles.tabs} role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'proposals'}
            onClick={() => setActiveTab('proposals')}
            className={`${styles.tabBtn} ${activeTab === 'proposals' ? styles.tabBtnActive : ''}`}
          >
            <UiIcon name="check-circle" size={14} />
            {t.aiControl.tabs.proposals}
            {pendingCount > 0 && <span className={styles.tabCount}>{pendingCount}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'keys'}
            onClick={() => setActiveTab('keys')}
            className={`${styles.tabBtn} ${activeTab === 'keys' ? styles.tabBtnActive : ''}`}
          >
            <UiIcon name="lock" size={14} />
            {t.aiControl.tabs.keys}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'audit'}
            onClick={() => setActiveTab('audit')}
            className={`${styles.tabBtn} ${activeTab === 'audit' ? styles.tabBtnActive : ''}`}
          >
            <UiIcon name="clock" size={14} />
            {t.aiControl.tabs.audit}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'policy'}
            onClick={() => setActiveTab('policy')}
            className={`${styles.tabBtn} ${activeTab === 'policy' ? styles.tabBtnActive : ''}`}
          >
            <UiIcon name="sliders" size={14} />
            {t.aiControl.tabs.policy}
          </button>
        </nav>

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
