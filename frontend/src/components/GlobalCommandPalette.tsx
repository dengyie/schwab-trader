import { useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { CommandPalette, type CommandItem } from './awesome-ui/CommandPalette';
import { useI18n } from '../i18n';
import { marketCodeOfSymbol, useMarketsStore } from '../store/marketsStore';
import { useWatchlistStore } from '../store/watchlistStore';
import { useWalletStore } from '../store/walletStore';
import { useAiControlStore } from '../store/aiControlStore';
import { toggleResolvedTheme } from '../utils/theme';

interface GlobalCommandPaletteProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}

export function GlobalCommandPalette({ isOpen, onOpenChange }: GlobalCommandPaletteProps) {
  const { t, locale, setLocale } = useI18n();
  const navigate = useNavigate();
  const markets = useMarketsStore((s) => s.markets);
  const watchlist = useWatchlistStore((s) => s.symbols);
  const setSelectedSymbol = useWatchlistStore((s) => s.setSelectedSymbol);
  const fetchPortfolio = useWalletStore((s) => s.fetchPortfolio);
  const aiKillActive = useAiControlStore((s) => Boolean(s.status?.kill_switch_active));
  const toggleKillSwitch = useAiControlStore((s) => s.toggleKillSwitch);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        onOpenChange(!isOpen);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onOpenChange]);

  const items = useMemo<CommandItem[]>(() => {
    const isZh = locale === 'zh-CN';
    const navGroup = isZh ? '页面导航' : 'Navigation';
    const tickerGroup = isZh ? '快速交易标的' : 'Jump to Ticker';
    const actionGroup = isZh ? '快捷操作' : 'Quick Actions';

    const navItems: CommandItem[] = [
      { id: 'nav:/overview', label: t.nav.overview || 'Overview', hint: isZh ? '全球市场大盘与收益总览' : 'Global indices & portfolio overview', icon: 'globe', group: navGroup },
      { id: 'nav:/trade', label: t.nav.trade || 'Trade', hint: isZh ? '专业 K 线与盘口交易终端' : 'Pro charts, depth & order entry', icon: 'terminal', group: navGroup },
      { id: 'nav:/markets', label: t.nav.markets || 'Markets', hint: isZh ? 'US / HK / JP / CN / Crypto 全市场行情表' : 'Cross-market & Crypto screener', icon: 'layers', group: navGroup },
      { id: 'nav:/wallet', label: t.nav.wallet || 'Wallet', hint: isZh ? '多币种资产与资金流水' : 'Balances & ledger summary', icon: 'sparkles', group: navGroup },
      { id: 'nav:/orders', label: t.nav.orders || 'Orders', hint: isZh ? '挂单、成交历史与触发器' : 'Working orders, fills & triggers', icon: 'clock', group: navGroup },
      { id: 'nav:/ai', label: t.nav.aiControl || 'AI Control', hint: isZh ? 'Agent API Key、HITL 审批与紧急制动' : 'Scoped Agent Keys, HITL queue & Kill Switch', icon: 'cpu', group: navGroup },
      { id: 'nav:/settings', label: t.settings.title || 'Settings', hint: isZh ? '界面偏好与系统诊断' : 'Preferences & diagnostics', icon: 'sliders', group: navGroup },
    ];

    const seenSymbols = new Set<string>();
    const tickerItems: CommandItem[] = [];
    const addTicker = (symbol: string, marketCode: string, hint: string) => {
      const upper = symbol.toUpperCase();
      if (seenSymbols.has(upper)) return;
      seenSymbols.add(upper);
      tickerItems.push({
        id: `sym:${upper}`,
        label: upper,
        hint: `${marketCode} · ${hint}`,
        icon: 'zap',
        group: tickerGroup,
      });
    };

    for (const row of watchlist) {
      addTicker(
        row.symbol,
        marketCodeOfSymbol(row.symbol, markets),
        isZh ? '自选关注' : 'Watchlist',
      );
    }
    for (const m of markets) {
      for (const sym of m.catalog) {
        addTicker(sym, m.code, m.exchange);
      }
    }

    const actions: CommandItem[] = [
      {
        id: 'act:kill-switch',
        label: aiKillActive ? t.aiControl.killSwitchRelease : t.aiControl.killSwitchActivate,
        hint: t.aiControl.triggerKillSwitchHint,
        icon: 'lock',
        group: actionGroup,
      },
      {
        id: 'act:theme',
        label: isZh ? '切换深色 / 浅色主题' : 'Toggle Dark / Light Theme',
        hint: isZh ? '即时切换终端外观' : 'Switch color theme',
        shortcut: 'T',
        icon: 'moon',
        group: actionGroup,
      },
      {
        id: 'act:lang',
        label: isZh ? 'Switch to English' : '切换为简体中文',
        hint: isZh ? '切换界面语言' : 'Switch display language',
        icon: 'globe',
        group: actionGroup,
      },
      {
        id: 'act:refresh',
        label: isZh ? '刷新账户与持仓' : 'Sync Portfolio & Balances',
        hint: isZh ? '从券商拉取最新快照' : 'Fetch latest broker snapshot',
        icon: 'refresh',
        group: actionGroup,
      },
    ];

    return [...navItems, ...tickerItems, ...actions];
  }, [locale, markets, watchlist, t, aiKillActive]);

  const handleSelect = (item: CommandItem) => {
    if (item.id.startsWith('nav:')) {
      navigate(item.id.slice(4));
      return;
    }
    if (item.id.startsWith('sym:')) {
      const symbol = item.id.slice(4);
      const currency = useMarketsStore.getState().currencyOf(symbol);
      const targetMarket = marketCodeOfSymbol(symbol, markets);
      useMarketsStore.getState().setActiveMarket(targetMarket);
      const wl = useWatchlistStore.getState();
      wl.addSymbol({
        symbol,
        baseAsset: symbol,
        quoteAsset: currency,
      });
      wl.setSelectedSymbol(symbol);
      navigate('/trade');
      return;
    }
    if (item.id === 'act:kill-switch') {
      if (!aiKillActive) {
        void toggleKillSwitch({
          active: true,
          reason: 'Engaged via Command Palette',
          cancel_open_ai_orders: true,
          cancel_armed_ai_triggers: true,
        });
      }
      navigate('/ai');
      return;
    }
    if (item.id === 'act:theme') {
      toggleResolvedTheme();
      return;
    }
    if (item.id === 'act:lang') {
      setLocale(locale === 'zh-CN' ? 'en-US' : 'zh-CN');
      return;
    }
    if (item.id === 'act:refresh') {
      void fetchPortfolio();
    }
  };

  return (
    <CommandPalette
      items={items}
      isOpen={isOpen}
      onClose={() => onOpenChange(false)}
      onSelect={handleSelect}
      placeholder={locale === 'zh-CN' ? '搜索股票代码、页面或快捷操作…' : 'Search tickers, pages, or commands…'}
      className="z-[250]"
    />
  );
}
