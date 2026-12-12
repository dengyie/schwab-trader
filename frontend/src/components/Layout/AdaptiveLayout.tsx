import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { useIsMobile } from '../../hooks/useMediaQuery';
import { useWalletStore } from '../../store/walletStore';
import { useMarketStore } from '../../store/marketStore';
import { useAiControlStore } from '../../store/aiControlStore';
import { hasLiveRiskOrders, useTriggerRunner } from '../../store/trading/triggerRunner';
import { MobileLayout } from './MobileLayout';
import { DesktopLayout } from './DesktopLayout';

/**
 * AdaptiveLayout - Root layout component that switches between Mobile and Desktop layouts
 * This component completely decouples the mobile and desktop DOM trees for optimal performance
 */
export function AdaptiveLayout() {
  const isMobile = useIsMobile();
  const location = useLocation();
  const fetchPortfolio = useWalletStore((state) => state.fetchPortfolio);
  const fetchMarketClock = useMarketStore((state) => state.fetchMarketClock);
  const fetchAiStatus = useAiControlStore((state) => state.fetchStatus);
  const fetchAiProposals = useAiControlStore((state) => state.fetchProposals);
  // 收盘判定用市场时钟；时钟缺失时保守按"开盘"节奏（多轮询好过漏更新）。
  const marketOpen = useMarketStore((s) => s.marketClock?.is_open !== false);

  // 应用级触发器引擎：条件单/止盈止损的评估不再依赖 /trade 页面挂载
  // （2026-11-16 review P1——离开页面后止损静默失效）。挂载即启动。
  useTriggerRunner();

  // 后台标签页降载：隐藏时掐断 WS 行情流（心跳/指标批/stale 快照在
  // 无人看的页面全是空转），回到前台原符号原 token 重连。HTTP 轮询
  // 各自已有 document.hidden 门控；这里统一管 WS 这一条。
  // 例外：存在待触发的风险单（本地止损/条件单/自动化触发器）时保持
  // 连接——这类订单只在浏览器里评估，"没人看"不能等于"没人盯"。
  useEffect(() => {
    const { pauseFeed, resumeFeed } = useMarketStore.getState();
    const onVisibility = () => {
      if (document.hidden && !hasLiveRiskOrders()) pauseFeed();
      else resumeFeed();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      // 卸载时若还停在后台，恢复订阅避免 worker 永久挂起。
      if (document.hidden) useMarketStore.getState().resumeFeed();
    };
  }, []);

  // Portfolio 轮询双节奏（与 Watchlist 行情轮询同一时钟依据）：开盘中
  // 30s；收盘 120s——收盘后持仓是定格快照，每 30s 打一次 ~1s 的
  // /api/portfolio（Alpaca + 汇率链）是纯空转。
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const pace = () => (marketOpen ? 30000 : 120000);
    const tick = async () => {
      await fetchPortfolio();
      if (!stopped) timer = setTimeout(tick, pace());
    };
    void tick();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, [fetchPortfolio, marketOpen]);

  // Session clock decides "market closed" vs "feed broken". The broker flips
  // it at most twice a day, so a slow poll is plenty.
  useEffect(() => {
    fetchMarketClock();
    const interval = setInterval(fetchMarketClock, 60000);
    return () => clearInterval(interval);
  }, [fetchMarketClock]);

  // AI Control Plane visibility-aware sync: reconciles Kill Switch / Circuit /
  // HITL badge counts even if WebSocket events are delayed or tab was backgrounded.
  useEffect(() => {
    const syncAi = () => {
      if (document.hidden) return;
      void fetchAiStatus({ silent: true }).then((next) => {
        if (!next) return;
        const prevCount = useAiControlStore.getState().proposals.filter((p) => p.status === 'PENDING').length;
        if (location.pathname === '/ai' || next.pending_proposals !== prevCount) {
          void fetchAiProposals();
        }
      });
    };
    const interval = setInterval(syncAi, 15000);
    const onVisible = () => {
      if (!document.hidden) syncAi();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [fetchAiStatus, fetchAiProposals, location.pathname]);

  // Render completely different component trees for mobile vs desktop
  // This prevents unnecessary re-renders and allows for optimized layouts
  if (isMobile) {
    return <MobileLayout />;
  }

  return <DesktopLayout />;
}

