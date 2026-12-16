import { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { createChart, IChartApi, ColorType, UTCTimestamp, LineSeries, CandlestickSeries, HistogramSeries, CrosshairMode } from 'lightweight-charts';
import { handleApiError, logError } from '../../utils/errorHandler';
import { apiFetch } from '../../services/apiClient';
import { computeSessionStats, marketTimezoneFor } from '../../utils/sessionStats';
import { useWatchlistStore, selectSelectedSymbol } from '../../store/watchlistStore';
import { useMarketStore } from '../../store/marketStore';
import { useMarketsStore, marketCodeOfSymbol } from '../../store/marketsStore';
import { useAutomationStore } from '../../store/automationStore';
import { useTradingStore } from '../../store/tradingStore';
import { useIsMobile } from '../../hooks/useMediaQuery';
import { useI18n } from '../../i18n';
import { Icon } from '../Icon';
import {
  prependOlderSegment,
  keepHistoryAheadOfWindow,
  computeFitMinBarSpacing,
  isSameMonthlyCandle,
} from '../../services/klineMerge';
import { priceDecimalsFor, formatPriceByDecimals } from '../../utils/money';
import styles from './PriceChart.module.css';

export type ChartType = 'line' | 'candlestick';
export type TimeRange = '1m' | '5m' | '15m' | '1h' | '4h' | '1d' | '1wk' | '1mo';
export type Indicator = 'MA' | 'EMA' | 'BOLL' | 'VOL';

// 图表颜色配置
const CHART_COLORS = {
  accent: '#58A6FF',
  buy: '#3FB950',
  sell: '#F85149',
  text: '#9AA5B1',
  textSecondary: '#6E7681',
  border: '#30363D',
  bg: '#161B22',
  bgSecondary: '#0D1117',
  ma7: '#F0B90B',
  ma25: '#E377C2',
  ma99: '#9467BD',
  ema12: '#00D4AA',
  ema26: '#FF6B9D',
  bollUpper: '#FF6B6B',
  bollMiddle: '#4ECDC4',
  bollLower: '#45B7D1',
  volumeUp: 'rgba(63, 185, 80, 0.5)',
  volumeDown: 'rgba(248, 81, 73, 0.5)',
  grid: 'rgba(48, 54, 61, 0.5)',
};

export interface KlineData {
  time: UTCTimestamp;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface CrosshairData {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  change: number;
  changePercent: number;
}

// K线间隔映射与秒数定义
const INTERVAL_MAP: Record<TimeRange, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '1h': '1h',
  '4h': '4h',
  '1d': '1d',
  // Backend keys are deliberately "1wk"/"1mo" (the API lowercases input, so a
  // bare "1M" would collide with the 1-minute key).
  '1wk': '1wk',
  '1mo': '1mo',
};

const TIMEFRAME_SECONDS: Record<TimeRange, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
  '1wk': 604800,
  '1mo': 2592000,
};

// 计算移动平均线
// 历史补载按后端 timeframe 键请求（后端 1wk/1mo 键刻意避开 "1M" 歧义）。
function tfForHistory(range: TimeRange): string {
  return INTERVAL_MAP[range] || range;
}

// 段 URL 缓存键版本：段响应被 CF 边缘（s-maxage=7d）和浏览器本地缓存
// （max-age=86400）双重缓存，缓存键是完整 URL。缓存语义出过事故时（假边界
// 时代把空 200 钉了 7 天，2026-11-14）把这里 +1 即可整体作废所有旧条目——
// 边缘 purge 清不了浏览器本地缓存，换键是唯一零手动操作的逃生门。
const SEGMENT_URL_CACHE_KEY_VERSION = 4;

// SWR 标的缓存单条上限（根数）：窗口快照远小于补载后的完整序列，全量驻留
// 50 个标的 ≈ 数百 MB。只存窗口尾，恢复时的合并规则见 fetchKlines；
// 日/周/月等无分页全量序列单独保留更宽上限，防止切换标的时裁掉 10–16 年早期日K。
const MAX_CACHED_BARS = 4000;
const MAX_COARSE_CACHED_BARS = 12000;

function calculateMA(data: KlineData[], period: number) {
  const result = [];
  for (let i = period - 1; i < data.length; i++) {
    let sum = 0;
    for (let j = 0; j < period; j++) {
      const item = data[i - j];
      if (item) sum += item.close;
    }
    const current = data[i];
    if (current) result.push({ time: current.time, value: sum / period });
  }
  return result;
}

// 计算 EMA
function calculateEMA(data: KlineData[], period: number) {
  const result = [];
  const multiplier = 2 / (period + 1);
  let ema = data[0]?.close || 0;
  
  for (let i = 0; i < data.length; i++) {
    const current = data[i];
    if (!current) continue;
    ema = i === 0 ? current.close : (current.close - ema) * multiplier + ema;
    if (i >= period - 1) {
      result.push({ time: current.time, value: ema });
    }
  }
  return result;
}

// 计算布林带
function calculateBOLL(data: KlineData[], period: number = 20, stdDev: number = 2) {
  const upper = [], middle = [], lower = [];
  
  for (let i = period - 1; i < data.length; i++) {
    let sum = 0;
    for (let j = 0; j < period; j++) {
      const item = data[i - j];
      if (item) sum += item.close;
    }
    const ma = sum / period;
    
    let squaredDiffSum = 0;
    for (let j = 0; j < period; j++) {
      const item = data[i - j];
      if (item) squaredDiffSum += Math.pow(item.close - ma, 2);
    }
    const std = Math.sqrt(squaredDiffSum / period);
    
    const current = data[i];
    if (current) {
      middle.push({ time: current.time, value: ma });
      upper.push({ time: current.time, value: ma + stdDev * std });
      lower.push({ time: current.time, value: ma - stdDev * std });
    }
  }
  
  return { upper, middle, lower };
}

export function PriceChart() {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const mainChartRef = useRef<HTMLDivElement>(null);
  const mainChartApiRef = useRef<IChartApi | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mainSeriesRef = useRef<any>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const volumeSeriesRef = useRef<any>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const indicatorSeriesRef = useRef<Map<string, any>>(new Map());
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const priceLinesRef = useRef<any[]>([]);
  
  const selectedSymbol = useWatchlistStore(selectSelectedSymbol);
  const selectedSymbolRef = useRef<string | null>(null);
  selectedSymbolRef.current = selectedSymbol;
  // 收盘降频依据：/markets payload 每市场自带 clock（Watchlist 轮询同一依据）。
  const markets = useMarketsStore((s) => s.markets);
  const selectedMarketCode = useMemo(
    () => marketCodeOfSymbol(selectedSymbol || '', markets),
    [markets, selectedSymbol]
  );
  const marketOpen = useMemo(() => {
    const def = markets.find((m) => m.code === selectedMarketCode);
    return def?.clock?.is_open !== false; // 时钟缺失保守按开盘（多轮询好过漏更新）
  }, [markets, selectedMarketCode]);
  const triggers = useAutomationStore((state) => state.triggers);
  // useShallow: the filter builds a new array each store set — without it
  // every unrelated order update re-renders the chart subtree.
  const openOrders = useTradingStore(useShallow((state) => state.orders.filter(o => o.status === 'open')));
  
  const [chartType, setChartType] = useState<ChartType>('candlestick');
  const [timeRange, setTimeRange] = useState<TimeRange>('15m');
  const timeRangeRef = useRef<TimeRange>('15m');
  timeRangeRef.current = timeRange;
  const [klines, setKlines] = useState<KlineData[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeIndicators, setActiveIndicators] = useState<Set<Indicator>>(new Set(['MA', 'VOL']));
  const [crosshairData, setCrosshairData] = useState<CrosshairData | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [chartReady, setChartReady] = useState(false);
  const [livePrice, setLivePrice] = useState<number | null>(null);
  const isInitialFitRef = useRef<boolean>(true);

  // 切换指标
  const toggleIndicator = useCallback((indicator: Indicator) => {
    setActiveIndicators(prev => {
      const newSet = new Set(prev);
      if (newSet.has(indicator)) newSet.delete(indicator);
      else newSet.add(indicator);
      return newSet;
    });
  }, []);

  // K线数据缓存与引用
  const klinesRef = useRef<KlineData[]>([]);
  const klinesCacheRef = useRef<Map<string, { data: KlineData[]; timestamp: number; etag?: string }>>(new Map()); // etag: 后端弱校验器，命中则 304 免下载整段K线
  const CACHE_FRESH_TTL = 15000; // 15秒内视为极速新鲜缓存，直接返回
  const MAX_CACHE_ENTRIES = 50; // 最大缓存条目数，防止无界增长

  // 历史补载（左边界懒加载）：滑到图表左侧时按 before 游标拉更早的不可变段。
  // 段数据永不过期（历史不会改变），本次会话内看过的 K 线永久保留。
  const loadingMoreRef = useRef(false);
  // 当前序列键（symbol-tf）：fetchKlines 用它区分同序列轮询与换标的换血。
  const currentSeqKeyRef = useRef('');  const hasMoreRef = useRef(true);
  const loadOlderRef = useRef<(() => void) | null>(null);
  const segmentsCacheRef = useRef<Map<string, { data: KlineData[]; hasMore: boolean }>>(new Map());
  const MAX_SEGMENT_ENTRIES = 60; // 段缓存上限（不可变数据，仅防内存失控）
  const HISTORY_CAPABLE: Record<string, boolean> = {
    '1m': false,  // Yahoo 1m 物理上限即 7 天，初始拉取已是全量
    '5m': true, '15m': true, '1h': true, '4h': true,
    '1d': false, '1wk': false, '1mo': false, // 日级三键后端整段供给，不分页
  };

  // 获取历史K线数据（带 SWR 零延迟双层缓存和重试）
  const fetchKlines = useCallback(async (symbol: string, interval: string, retryCount = 0) => {
    const tf = INTERVAL_MAP[interval as TimeRange] || interval || '15m';
    const cacheKey = `${symbol}-${tf}`;
    // 同序列判定：轮询/304 与换标的走不同合并规则——前者绝不许丢已补载的
    // 历史（SWR 缓存只是整窗快照），后者必须整段换血（上个标的的历史段
    // 绝不能接进新标的的图）。
    const sameSeq = currentSeqKeyRef.current === cacheKey;
    currentSeqKeyRef.current = cacheKey;
    const cached = klinesCacheRef.current.get(cacheKey);
    const now = Date.now();

    // SWR 策略：如果有历史缓存，瞬时展示，切股票/切周期零延迟！
    if (cached) {
      const restored = sameSeq
        ? keepHistoryAheadOfWindow(klinesRef.current, cached.data)
        : cached.data;
      klinesRef.current = restored;
      setKlines(restored);
      setLoading(false);
      setError(null);
      // 如果处于极度新鲜期（15秒内），免去网络请求
      if (now - cached.timestamp < CACHE_FRESH_TTL) {
        return;
      }
    } else {
      // 全新未缓存标的才展示 loading 骨架
      setLoading(true);
    }
    
    try {
      const url = `/market/bars?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(tf)}`;
      // 后端为每段K线发弱 ETag；带上一次的值，未变化时整段下载变 304。
      const condHeaders: Record<string, string> = {};
      if (cached?.etag) condHeaders['If-None-Match'] = cached.etag;
      const response = await apiFetch(url, { headers: condHeaders });

      if (response.status === 304) {
        // 数据未变：续鲜 SWR 缓存即可，画面保持当前内容。
        if (cached) {
          klinesCacheRef.current.set(cacheKey, { ...cached, timestamp: now });
        }
        return;
      }

      if (!response.ok) throw response;
      
      const data = await response.json();
      const formattedData: KlineData[] = data.map((k: any) => ({
        time: (typeof k.time === 'number' ? k.time : Math.floor(new Date(k.time).getTime() / 1000)) as UTCTimestamp,
        open: parseFloat(k.open),
        high: parseFloat(k.high),
        low: parseFloat(k.low),
        close: parseFloat(k.close),
        volume: parseFloat(k.volume || 0),
      }));
      
      // 竞态保护：请求期间用户切走了标的，丢弃过期响应
      if (selectedSymbolRef.current !== symbol) return;
      // 周期同款守卫（loadOlder 在下方已有）：请求期间切了周期，15m 的
      // 响应绝不能并进已切到 1h 的序列——keepHistoryAheadOfWindow 的
      // 只增不减合并会让两种周期的 bar 交织并在 SWR 缓存里自续
      // （2026-11-16 review 实测路径）。
      if (tfForHistory(timeRangeRef.current) !== tf) return;

      // 只增不减（仅限同序列）：轮询的新鲜窗接到已补载的历史段后面，而
      // 不是整段替换；换标的/换周期则整段换血，杜绝跨标的串数据。
      const finalData = sameSeq
        ? keepHistoryAheadOfWindow(klinesRef.current, formattedData)
        : formattedData;

      // 更新瞬时缓存，并实施 LRU 简单淘汰
      if (klinesCacheRef.current.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = klinesCacheRef.current.keys().next().value;
        if (oldestKey) klinesCacheRef.current.delete(oldestKey);
      }
      const etag = response.headers.get('etag') || undefined;
      // SWR 缓存只存窗口尾（窗口 + 少量余量）：prefill 后的序列可达 166k 根，
      // 全量驻留 × 50 个标的 ≈ 数百 MB（2026-11-14 review 实测风险）。被裁掉
      // 的历史由两层兜底：同序列恢复时 keepHistoryAheadOfWindow 从 klinesRef
      // 取回完整历史；跨标的/刷新后由 segmentsCacheRef 的段缓存重建；
      // 无分页的 1d/1wk/1mo 直接保留 up to 12000 根完整序列。
      const cacheCap = HISTORY_CAPABLE[tf] ? MAX_CACHED_BARS : MAX_COARSE_CACHED_BARS;
      const dataForCache = finalData.length > cacheCap
        ? finalData.slice(-cacheCap)
        : finalData;
      klinesCacheRef.current.set(cacheKey, { data: dataForCache, timestamp: now, etag });

      klinesRef.current = finalData;
      setKlines(finalData);
      setError(null);
      setLoading(false);
    } catch (err) {
      const appError = handleApiError(err);
      logError(appError);
      
      // 有缓存数据时使用旧缓存兜底。缓存里只存了窗口尾（MAX_CACHED_BARS
      // 上限），所以必须按同序列规则从 klinesRef 取回已补载的历史——直接
      // `klinesRef.current = cached.data` 会把窗口前的历史静默裁掉。
      if (cached) {
        const restored = keepHistoryAheadOfWindow(klinesRef.current, cached.data);
        klinesRef.current = restored;
        setKlines(restored);
        setError(null);
        setLoading(false);
        return;
      }
      
      // 重试最多3次
      if (retryCount < 3) {
        setTimeout(() => fetchKlines(symbol, interval, retryCount + 1), 2000 * (retryCount + 1));
        return;
      }

      setError(appError.message);
      setLoading(false);
    }
  }, []);

  // 数据获取（切换标的或时间周期时标记初次视口自适应）
  useEffect(() => {
    isInitialFitRef.current = true;
    setLivePrice(null);
    // 换标的/换周期 = 新的序列：重置补载状态（段缓存仍保留，切回不重拉）
    hasMoreRef.current = HISTORY_CAPABLE[tfForHistory(timeRange)] ?? false;
    if (selectedSymbol) void (async () => {
      await fetchKlines(selectedSymbol, INTERVAL_MAP[timeRange]);
      // 初始窗只是 Yahoo range 给的种子（15m ≈ 一个月）：序列就绪后把
      // 该周期可用的历史一次性补齐（预取走分段接口，段已在 CF 边缘缓存，
      // 后续访问者 ~300ms 命中），而不是等用户拖到最左才逐页补。
      await prefillRef.current?.();
    })();
  }, [selectedSymbol, timeRange, fetchKlines]);

  // 左边界历史补载：请求 time < 最旧一根 的不可变段，prepend 后整段重画。
  const loadOlder = useCallback(async () => {
    const symbol = selectedSymbolRef.current;
    const tf = tfForHistory(timeRange);
    if (!symbol || loadingMoreRef.current || !hasMoreRef.current) return;
    const list = klinesRef.current;
    if (!list.length) return;

    const oldest = list[0].time;
    const segKey = `${symbol}-${tf}-h${oldest}`;
    const segCached = segmentsCacheRef.current.get(segKey);
    if (segCached) {
      // 段缓存永不失效（不可变数据）：直接合并，零网络。
      mergeOlderSegment(segCached.data, segCached.hasMore);
      return;
    }

    loadingMoreRef.current = true;
    try {
      // page_size 显式进 URL：段响应的 CF 缓存键是完整 URL（auth 头不在键
      // 内），历史空响应（假边界时代）会以 s-maxage=7d 存活——带参 URL 与
      // 旧键不同，天然绕开毒缓存；同时把分段契约显式化。
      // v=SEGMENT_URL_CACHE_KEY_VERSION：浏览器本地 HTTP 缓存（max-age=86400）
      // 也存了 bug 时期的空 200，CF purge 管不到它——换键让旧键整体作废。
      const url = `/market/bars?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(tf)}&before=${oldest}&page_size=2000&v=${SEGMENT_URL_CACHE_KEY_VERSION}`;
      // 冷段首次拉取要跑整条上游档案链（15-20s），远超 apiFetch 的 10s
      // 超时——服务端预跑若还没走到该段，请求会 AbortError。段是不可变
      // 的，重试命中的是同一份将来必在的数据：静默重试 3 次（退避），服务
      // 端预跑每页 1s，三次重试足以等到 walker 把该段写盘。
      // 503 带源站的 Retry-After（冷却窗口 30s，源站建议 10s）：按它退避
      // 而不是固定 3s——3s 重试大概率再吃一个 503，白耗重试预算。
      let response: Response | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = await apiFetch(url);
          if (r.ok) { response = r; break; }
          if (r.status >= 500 && attempt < 2) {
            const retryAfter = parseInt(r.headers.get('Retry-After') || '', 10);
            const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(retryAfter * 1000, 15000)
              : 3000 * (attempt + 1);
            await new Promise(res => setTimeout(res, waitMs));
            continue;
          }
          response = r; break;  // 4xx 等：不重试，走统一错误路径
        } catch (err) {
          if (attempt >= 2) throw err;   // 末次失败交给 catch 静默
          await new Promise(res => setTimeout(res, 3000 * (attempt + 1)));
        }
      }
      if (!response) throw new Error('segment fetch exhausted');
      if (!response.ok) throw response;
      // 竞态保护：请求期间用户切走了标的或周期，丢弃过期响应
      // （在途 15m 段绝不许落进已切到 1h 的序列）
      if (selectedSymbolRef.current !== symbol) return;
      if (tfForHistory(timeRangeRef.current) !== tf) return;

      const data = await response.json();
      const more: KlineData[] = data.map((k: any) => ({
        time: (typeof k.time === 'number' ? k.time : Math.floor(new Date(k.time).getTime() / 1000)) as UTCTimestamp,
        open: parseFloat(k.open),
        high: parseFloat(k.high),
        low: parseFloat(k.low),
        close: parseFloat(k.close),
        volume: parseFloat(k.volume || 0),
      }));
      const hasMore = response.headers.get('X-Bars-Has-More') === '1';

      if (segmentsCacheRef.current.size >= MAX_SEGMENT_ENTRIES) {
        const oldestSeg = segmentsCacheRef.current.keys().next().value;
        if (oldestSeg) segmentsCacheRef.current.delete(oldestSeg);
      }
      segmentsCacheRef.current.set(segKey, { data: more, hasMore });
      mergeOlderSegment(more, hasMore);
    } catch (err) {
      // 补载失败不打扰主图：静默降级，下个滑动手势可重试。
      logError(handleApiError(err));
    } finally {
      loadingMoreRef.current = false;
    }
  }, [timeRange]);
  // 图表初始化订阅持此 ref：回调永远调用最新的 loadOlder，不受 render 时序影响。
  loadOlderRef.current = loadOlder;

  // 序列预取：loadOlder 连续翻页直到该周期的可用历史补齐（或预算耗尽）。
  // 每页 loadOlder 自带竞态守卫；这里再守两道——最旧一根没前移说明整页
  // 重复（段缓存合并零新增），停；页数预算兜底防御上游契约意外。
  // 补齐后要重适配：预取的新增段在序列头部，[klines] effect 的 setData
  // 会把视口重置成右锚默认缩放——不重适配的话用户看到的仍是"一个月"，
  // older 数据只是藏在视口左侧（正是本次用户反馈的现象）。fit 不能在这
  // 里命令式调用：它跑在 React 刷新之前，随后的 setData 会把它抹掉——
  // 用标志位让 [klines] effect 在 setData 之后执行 fit。
  // 竞态陷阱（线上首载实测）：网络页合并触发的 [klines] effect 在循环
  // 进行中就已跑完，此时标志位还是 false；循环结束后置位，若之后不再有
  // flush（终页 hasMore=0、无更多合并），标志位永远无人消费——视口停在
  // 默认右锚。置位后追加一次受控 flush（tick 进 effect deps），保证
  // effect 必然在标志位生效后再跑一次。
  const prefillRef = useRef<(() => Promise<void>) | null>(null);
  const prefillFitPendingRef = useRef(false);
  const [prefillFitTick, setPrefillFitTick] = useState(0);
  // 预取提示：慢网/多页补载（1h 首屏 6 个月 → 2 年）时让用户知道更早的
  // 历史正在到位，而不是误以为当前窗口就是全部。快路径（段缓存命中）
  // <500ms 完成则不显示，避免角标闪烁。token 守卫并发：切标的/周期会
  // 叠出第二个 prefill，旧循环的 finally 绝不许清掉新循环的定时器
  // （否则新序列补载期间角标丢失）。
  const [prefillVisible, setPrefillVisible] = useState(false);
  const prefillHintTimerRef = useRef<number | null>(null);
  const prefillTokenRef = useRef(0);
  // 各周期预取页预算：后端有深史预跑（15m/5m 全档案逐段落盘），prefill
  // 只是把已落盘的段增量画上（段命中 ~300ms；个别未落盘段走重试）。
  // 预算=该周期全档案页数上限（实测 2026-11-14：QQQ 15m 40 页到 2021-09、
  // 全档案到 2016-01 需 ~110 页），预算上限同时兜底防上游契约意外。
  // 1m/日级三键不补载（Yahoo 7d / 整段供给）。
  const PREFILL_PAGE_BUDGETS: Record<string, number> = {
    '5m': 120, '15m': 120, '1h': 20, '4h': 20,
  };
  const currentHistoryTf = tfForHistory(timeRange);
  const prefillBudget =
    selectedMarketCode === 'CRYPTO' && currentHistoryTf === '4h'
      ? 80
      : (PREFILL_PAGE_BUDGETS[currentHistoryTf] ?? 0);
  // prefill 批量刷帧：prefill 循环内 defer 开关打开，mergeOlderSegment 只
  // 更新 klinesRef（序列真相源），每 PREFILL_FLUSH_EVERY 页才 setKlines 一次——
  // 每页一次全量 setData（166k 根 × ~110 页 ≈ 900 万根推给图表）是 prefill
  // 期间的主卡顿源（2026-11-14 review）。手动翻页路径不 defer，仍逐段即时上屏。
  const deferChartFlushRef = useRef(false);
  const deferredSetKlinesRef = useRef(false);
  const PREFILL_FLUSH_EVERY = 10;
  prefillRef.current = async () => {
    if (!hasMoreRef.current) return;
    let lastOldest = klinesRef.current[0]?.time ?? 0;
    let grew = false;
    const token = ++prefillTokenRef.current;
    if (prefillHintTimerRef.current !== null) window.clearTimeout(prefillHintTimerRef.current);
    prefillHintTimerRef.current = window.setTimeout(() => {
      if (prefillTokenRef.current === token) setPrefillVisible(true);
    }, 500);
    deferChartFlushRef.current = true;
    try {
      let sinceFlush = 0;
      for (let page = 0; page < prefillBudget && hasMoreRef.current; page++) {
        await loadOlderRef.current?.();
        sinceFlush++;
        // 批量刷帧：每 PREFILL_FLUSH_EVERY 页把 klinesRef 的最新长度推给
        // 图表一次（用户能看到进度），而不是每页全量 setData。
        if (sinceFlush >= PREFILL_FLUSH_EVERY) {
          sinceFlush = 0;
          deferredSetKlinesRef.current = false;
          setKlines(klinesRef.current);
        }
        const oldest = klinesRef.current[0]?.time ?? 0;
        if (oldest === lastOldest) break; // 到边（或重复页）：停止翻页，但已补的段仍要重适配
        lastOldest = oldest;
        grew = true;
      }
    } finally {
      deferChartFlushRef.current = false;
      // 终帧兜底：循环结束/中断时把最后未刷的页推上去（含预算耗尽、
      // 到边提前 break、loadOlder 抛错中断三种路径）。
      if (deferredSetKlinesRef.current) {
        deferredSetKlinesRef.current = false;
        setKlines(klinesRef.current);
      }
      if (prefillTokenRef.current === token) {
        if (prefillHintTimerRef.current !== null) {
          window.clearTimeout(prefillHintTimerRef.current);
          prefillHintTimerRef.current = null;
        }
        setPrefillVisible(false);
      }
    }
    if (grew) {
      prefillFitPendingRef.current = true;
      setPrefillFitTick(t => t + 1);
    }
    // 右缘空闲预取：prefill 只往左爬，用户往右滚（回到"现在"之后的段，
    // 5m/15m 的 fresh 窗口右边界外仍有归档段）时才第一次付网络。窗口
    // 就绪后空闲取一段 newer 段进段缓存，滚动即命中。只取一段：这是
    // 概率性方向的保险，不是预算消费方。
    if (hasMoreRef.current) {
      const symbol = selectedSymbolRef.current;
      const tf = tfForHistory(timeRangeRef.current);
      const list = klinesRef.current;
      const newest = list[list.length - 1]?.time;
      if (symbol && newest && document.visibilityState !== 'hidden') {
        const lead = 2000 * 60 * (tf === '5m' ? 5 : tf === '15m' ? 15 : tf === '1h' ? 60 : 240);
        const cursor = newest + lead;
        const key = `${symbol}-${tf}-h${cursor}`;
        if (!segmentsCacheRef.current.has(key)) {
          void (async () => {
            try {
              const r = await apiFetch(`/market/bars?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(tf)}&before=${cursor}&page_size=2000&v=${SEGMENT_URL_CACHE_KEY_VERSION}`);
              if (!r.ok) return;
              if (selectedSymbolRef.current !== symbol || tfForHistory(timeRangeRef.current) !== tf) return;
              const data = await r.json();
              const more: KlineData[] = data.map((k: any) => ({
                time: (typeof k.time === 'number' ? k.time : Math.floor(new Date(k.time).getTime() / 1000)) as UTCTimestamp,
                open: parseFloat(k.open), high: parseFloat(k.high),
                low: parseFloat(k.low), close: parseFloat(k.close),
                volume: parseFloat(k.volume || 0),
              }));
              if (!more.length) return;
              if (segmentsCacheRef.current.size >= MAX_SEGMENT_ENTRIES) {
                const oldestSeg = segmentsCacheRef.current.keys().next().value;
                if (oldestSeg) segmentsCacheRef.current.delete(oldestSeg);
              }
              segmentsCacheRef.current.set(key, { data: more, hasMore: r.headers.get('X-Bars-Has-More') === '1' });
            } catch { /* 空闲预取失败静默：真滚动时 loadOlder 会正常拉 */ }
          })();
        }
      }
    }
  };

  // 合并更早的段到当前序列：按 time 去重、只增不减（纯函数在 klineMerge.ts，测试钉住）。
  const mergeOlderSegment = useCallback((older: KlineData[], hasMore: boolean) => {
    if (!older.length) {
      hasMoreRef.current = false;
      return;
    }
    hasMoreRef.current = hasMore;
    const merged = prependOlderSegment(klinesRef.current, older);
    if (merged === klinesRef.current) return; // 无新增（全部重复）
    klinesRef.current = merged;
    if (deferChartFlushRef.current) {
      deferredSetKlinesRef.current = true;
    } else {
      setKlines(merged);
    }
    // 常驻轻量诊断：线上核对"历史是否真的进了序列"用（/trade 控制台读
    // window.__mergeLog）。不可变段合并频率极低，日志开销可忽略。
    if (typeof window !== 'undefined') {
      // Capped at 50 entries: a long-lived tab paging deep history all day
      // would otherwise grow this diagnostic array without bound
      // (2026-11-16 review).
      const logSoFar: any[] = (window as any).__mergeLog || [];
      (window as any).__mergeLog = logSoFar.concat([{
        at: new Date().toISOString().slice(11, 19),
        page: older.length,
        total: merged.length,
        first: merged[0]?.time,
      }]).slice(-50);
    }
  }, []);

  // 定时刷新：后台标签页不刷（visibilitychange 回前台立即补一次）；收盘后
  // 降频到 180s——K 线是定格数据，60s 一次的整窗拉取纯属空转。实时跳动
  // 由 WS 的 TRADE/BAR 推送承担，不受此节奏影响。
  useEffect(() => {
    if (!selectedSymbol) return;
    const refresh = () => {
      if (document.hidden) return;
      void fetchKlines(selectedSymbol, INTERVAL_MAP[timeRange]);
    };
    const interval = setInterval(refresh, marketOpen ? 60000 : 180000);
    const onVisible = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [selectedSymbol, timeRange, fetchKlines, marketOpen]);

  // 格式化时间
  const formatTime = useCallback((timestamp: number) => {
    const date = new Date(timestamp * 1000);
    return date.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }, []);

  // 初始化主图表
  useEffect(() => {
    if (!mainChartRef.current) return;

    // 等待布局稳定后初始化图表
    const initChart = () => {
      if (!mainChartRef.current) return null;
      
      const containerWidth = mainChartRef.current.clientWidth || mainChartRef.current.offsetWidth;
      const containerHeight = mainChartRef.current.clientHeight || mainChartRef.current.offsetHeight || 350;

      const chart = createChart(mainChartRef.current, {
        layout: {
          background: { type: ColorType.Solid, color: 'transparent' },
          textColor: CHART_COLORS.text,
          attributionLogo: false,
        },
        width: containerWidth,
        height: containerHeight,
        grid: {
          vertLines: { color: CHART_COLORS.grid, style: 1 },
          horzLines: { color: CHART_COLORS.grid, style: 1 },
        },
        timeScale: {
          timeVisible: true,
          secondsVisible: false,
          borderColor: CHART_COLORS.border,
          rightOffset: 12,
          // 允许缩放下探至 0.05px/根，使 10–16+ 年日K (~6000 根) 可在单屏全览。
          minBarSpacing: 0.05,
          fixLeftEdge: false,
          fixRightEdge: false,
        },
        rightPriceScale: {
          borderColor: CHART_COLORS.border,
          scaleMargins: { top: 0.05, bottom: 0.05 },
          autoScale: true,
        },
        crosshair: {
          mode: CrosshairMode.Normal,
          vertLine: {
            color: CHART_COLORS.accent,
            width: 1,
            style: 2,
            labelBackgroundColor: CHART_COLORS.bg,
          },
          horzLine: {
            color: CHART_COLORS.accent,
            width: 1,
            style: 2,
            labelBackgroundColor: CHART_COLORS.bg,
          },
        },
        handleScroll: {
          mouseWheel: true,
          pressedMouseMove: true,
          horzTouchDrag: true,
          vertTouchDrag: false,
        },
        handleScale: {
          axisPressedMouseMove: {
            time: true,
            price: true,
          },
          mouseWheel: true,
          pinch: true,
        },
      });

      return chart;
    };

    // 使用 requestAnimationFrame 确保布局完成后初始化
    const rafId = requestAnimationFrame(() => {
      const chart = initChart();
      if (!chart) return;

      mainChartApiRef.current = chart;
      // 常驻轻量诊断：线上核对视口状态用（/trade 控制台读
      // window.__chartApi.timeScale().getVisibleLogicalRange() / fitContent()）。
      if (typeof window !== 'undefined') {
        (window as any).__chartApi = chart;
        (window as any).__mainSeries = mainSeriesRef.current;
      }

      // 左边界历史补载：可见区间左缘越过 <10 根剩余时触发一次补载。
      // subscribe 回调持有 ref，不随 render 重建；节流由 loadingMoreRef 保证。
      chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
        if (!range || range.from > 10) return;
        void loadOlderRef.current?.();
      });

      // 创建初始 series
      const candlestickSeries = chart.addSeries(CandlestickSeries, {
        upColor: CHART_COLORS.buy,
        downColor: CHART_COLORS.sell,
        borderVisible: false,
        wickUpColor: CHART_COLORS.buy,
        wickDownColor: CHART_COLORS.sell,
        priceLineVisible: true,
        lastValueVisible: true,
      });
      mainSeriesRef.current = candlestickSeries;

      // 十字光标订阅 (兼容蜡烛图与折线图模式)
      chart.subscribeCrosshairMove((param) => {
        if (!param.time || !param.seriesData || !mainSeriesRef.current) {
          setCrosshairData(null);
          return;
        }
        
        const data = param.seriesData.get(mainSeriesRef.current);
        const matchingKline = klinesRef.current.find(k => k.time === param.time);
        
        if (data && 'open' in data) {
          const kline = data as { open: number; high: number; low: number; close: number };
          setCrosshairData({
            time: formatTime(param.time as number),
            open: kline.open,
            high: kline.high,
            low: kline.low,
            close: kline.close,
            volume: matchingKline?.volume || 0,
            change: kline.close - kline.open,
            changePercent: ((kline.close - kline.open) / kline.open) * 100,
          });
        } else if (matchingKline) {
          // 折线图模式下同样完整展示 OHLC 及变动数据
          setCrosshairData({
            time: formatTime(param.time as number),
            open: matchingKline.open,
            high: matchingKline.high,
            low: matchingKline.low,
            close: matchingKline.close,
            volume: matchingKline.volume || 0,
            change: matchingKline.close - matchingKline.open,
            changePercent: ((matchingKline.close - matchingKline.open) / matchingKline.open) * 100,
          });
        }
      });

      setChartReady(true);
    });

    // 使用 ResizeObserver 监听容器大小变化
    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (mainChartApiRef.current && entry.target === mainChartRef.current) {
          const { width, height } = entry.contentRect;
          if (width > 0 && height > 0) {
            mainChartApiRef.current.applyOptions({ 
              width: Math.floor(width),
              height: Math.floor(height),
            });
          }
        }
      }
    });

    if (mainChartRef.current) {
      resizeObserver.observe(mainChartRef.current);
    }

    const handleResize = () => {
      if (mainChartRef.current && mainChartApiRef.current) {
        mainChartApiRef.current.applyOptions({ 
          width: mainChartRef.current.clientWidth,
          height: mainChartRef.current.clientHeight || 350,
        });
      }
    };

    window.addEventListener('resize', handleResize);

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      window.removeEventListener('resize', handleResize);
      mainSeriesRef.current = null;
      priceLinesRef.current = [];
      indicatorSeriesRef.current.clear();
      if (mainChartApiRef.current) {
        mainChartApiRef.current.remove();
        mainChartApiRef.current = null;
      }
      setChartReady(false);
    };
  }, [formatTime]);

  // fitContent 在数据根数超过容器宽度时会被 minBarSpacing 钳制：
  // 10–16+ 年加密日K 可达 ~6000 根，若钉死 0.5 在 900px 视口内只能显示 ~1800 根（~5 年）。
  // 按容器宽度与当前根数动态计算放行下限（不低于 0.05），保证 fitContent() 一屏看全史。
  const fitFullSpan = useCallback(() => {
    const ts = mainChartApiRef.current?.timeScale();
    if (!ts) return;
    const width = mainChartRef.current?.clientWidth || 800;
    const dynamicMin = computeFitMinBarSpacing(width, klinesRef.current.length, 12);
    ts.applyOptions({ minBarSpacing: dynamicMin });
    ts.fitContent();
  }, []);

  // 切换图表类型 (仅在 chartType 或 chartReady 变化时触发，不依赖 klines，消除频繁重建)
  useEffect(() => {
    const chart = mainChartApiRef.current;
    if (!chart || !chartReady) return;

    // 移除旧 series 及附着的价格线句柄
    if (mainSeriesRef.current) {
      priceLinesRef.current = [];
      try { chart.removeSeries(mainSeriesRef.current); } catch { /* ignore */ }
      mainSeriesRef.current = null;
    }

    // 创建新 series
    try {
      const lastClose = klines[klines.length - 1]?.close;
      const prec = priceDecimalsFor(lastClose);
      if (chartType === 'line') {
        mainSeriesRef.current = chart.addSeries(LineSeries, {
          color: CHART_COLORS.accent,
          lineWidth: 2,
          priceLineVisible: true,
          lastValueVisible: true,
          crosshairMarkerVisible: true,
          crosshairMarkerRadius: 4,
        });
      } else {
        mainSeriesRef.current = chart.addSeries(CandlestickSeries, {
          upColor: CHART_COLORS.buy,
          downColor: CHART_COLORS.sell,
          borderVisible: false,
          wickUpColor: CHART_COLORS.buy,
          wickDownColor: CHART_COLORS.sell,
          priceLineVisible: true,
          lastValueVisible: true,
        });
      }
      mainSeriesRef.current.applyOptions({
        priceFormat: { type: 'price', precision: prec, minMove: Number((10 ** -prec).toFixed(prec)) },
      });

      // 立即填充已有数据，并平滑保留用户的缩放视图区间
      if (klinesRef.current.length > 0) {
        const latestClose = klinesRef.current[klinesRef.current.length - 1]?.close;
        const latestPrec = priceDecimalsFor(latestClose);
        mainSeriesRef.current.applyOptions({
          priceFormat: { type: 'price', precision: latestPrec, minMove: Number((10 ** -latestPrec).toFixed(latestPrec)) },
        });
        const prevRange = chart.timeScale().getVisibleLogicalRange();
        if (chartType === 'line') {
          mainSeriesRef.current.setData(klinesRef.current.map(k => ({ time: k.time, value: k.close })));
        } else {
          mainSeriesRef.current.setData(klinesRef.current);
        }
        if (prevRange) {
          chart.timeScale().setVisibleLogicalRange(prevRange);
        } else if (isInitialFitRef.current) {
          fitFullSpan();
          isInitialFitRef.current = false;
        }
      }
    } catch (err) {
      console.error('Failed to create series:', err);
    }
  }, [chartType, chartReady, fitFullSpan]);

  // 更新主数据 (仅在首度加载或主动重置时调用 fitContent，保护用户缩放与手势操作)
  useEffect(() => {
    if (!mainSeriesRef.current || !chartReady || klines.length === 0) return;

    try {
      const lastClose = klines[klines.length - 1]?.close;
      const prec = priceDecimalsFor(lastClose);
      mainSeriesRef.current.applyOptions({
        priceFormat: { type: 'price', precision: prec, minMove: Number((10 ** -prec).toFixed(prec)) },
      });
      if (chartType === 'line') {
        mainSeriesRef.current.setData(klines.map(k => ({ time: k.time, value: k.close })));
      } else {
        mainSeriesRef.current.setData(klines);
      }
      if (isInitialFitRef.current) {
        fitFullSpan();
        isInitialFitRef.current = false;
      }
      // 预取补齐后的重适配：必须在本次 setData 之后执行（命令式 fit 会被
      // 这里的 setData 重置抹掉，见 prefillFitPendingRef 注释）。
      // prefillFitTick 在内：循环结束时已无更多合并 flush，靠它驱动重跑。
      if (prefillFitPendingRef.current) {
        fitFullSpan();
        prefillFitPendingRef.current = false;
      }
    } catch (err) {
      console.error('Failed to update chart data:', err);
    }
  }, [klines, chartReady, chartType, prefillFitTick, fitFullSpan]);

  // 初始化成交量
  useEffect(() => {
    const chart = mainChartApiRef.current;
    if (!chart || !chartReady || !activeIndicators.has('VOL')) {
      if (volumeSeriesRef.current) {
        try { chart?.removeSeries(volumeSeriesRef.current); } catch { /* ignore */ }
        volumeSeriesRef.current = null;
      }
      return;
    }

    try {
      // 在主图表上添加成交量作为叠加层
      const volumeSeries = chart.addSeries(HistogramSeries, {
        color: CHART_COLORS.volumeUp,
        priceFormat: { type: 'volume' },
        priceScaleId: '', // 叠加模式
      });
      
      // 设置成交量在底部的边距
      volumeSeries.priceScale().applyOptions({
        scaleMargins: {
          top: 0.8, // 成交量占底部 20%
          bottom: 0,
        },
      });

      volumeSeriesRef.current = volumeSeries;

      if (klines.length > 0) {
        const volumeData = klines.map(k => ({
          time: k.time,
          value: k.volume,
          color: k.close >= k.open ? CHART_COLORS.volumeUp : CHART_COLORS.volumeDown,
        }));
        volumeSeries.setData(volumeData);
      }
    } catch (err) {
      console.error('Failed to init volume series:', err);
    }

    return () => {
      if (volumeSeriesRef.current) {
        try { chart.removeSeries(volumeSeriesRef.current); } catch { /* ignore */ }
        volumeSeriesRef.current = null;
      }
    };
  }, [activeIndicators, chartReady]);

  // 更新成交量数据
  useEffect(() => {
    if (!volumeSeriesRef.current || klines.length === 0 || !activeIndicators.has('VOL')) return;

    try {
      const volumeData = klines.map(k => ({
        time: k.time,
        value: k.volume,
        color: k.close >= k.open ? CHART_COLORS.volumeUp : CHART_COLORS.volumeDown,
      }));
      volumeSeriesRef.current.setData(volumeData);
    } catch { /* ignore */ }
  }, [klines, activeIndicators]);

  // 维护长寿命指示器 series 实例，仅通过 setData 更新，彻底消除 Canvas/WebGL 销毁重建卡顿
  useEffect(() => {
    const chart = mainChartApiRef.current;
    if (!chart || !chartReady || klines.length === 0) return;

    // Helper: 获取或创建 LineSeries
    const getOrCreate = (key: string, options: any) => {
      let series = indicatorSeriesRef.current.get(key);
      if (!series) {
        series = chart.addSeries(LineSeries, options);
        indicatorSeriesRef.current.set(key, series);
      }
      return series;
    };

    // Helper: 移除某 key 的 series
    const removeIfPresent = (key: string) => {
      const series = indicatorSeriesRef.current.get(key);
      if (series) {
        try { chart.removeSeries(series); } catch { /* ignore */ }
        indicatorSeriesRef.current.delete(key);
      }
    };

    // 1. MA
    const maPeriods = [7, 25, 99];
    const maColors = [CHART_COLORS.ma7, CHART_COLORS.ma25, CHART_COLORS.ma99];
    if (activeIndicators.has('MA')) {
      maPeriods.forEach((period, i) => {
        const key = `ma${period}`;
        const data = calculateMA(klines, period);
        const series = getOrCreate(key, {
          color: maColors[i],
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
        });
        series.setData(data);
      });
    } else {
      maPeriods.forEach(period => removeIfPresent(`ma${period}`));
    }

    // 2. EMA
    const emaPeriods = [12, 26];
    const emaColors = [CHART_COLORS.ema12, CHART_COLORS.ema26];
    if (activeIndicators.has('EMA')) {
      emaPeriods.forEach((period, i) => {
        const key = `ema${period}`;
        const data = calculateEMA(klines, period);
        const series = getOrCreate(key, {
          color: emaColors[i],
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
        });
        series.setData(data);
      });
    } else {
      emaPeriods.forEach(period => removeIfPresent(`ema${period}`));
    }

    // 3. BOLL
    const bollKeys = ['bollUpper', 'bollMiddle', 'bollLower'];
    if (activeIndicators.has('BOLL')) {
      const boll = calculateBOLL(klines);
      const bollConfigs = [
        { key: 'bollUpper', color: CHART_COLORS.bollUpper, style: 2, data: boll.upper },
        { key: 'bollMiddle', color: CHART_COLORS.bollMiddle, style: 0, data: boll.middle },
        { key: 'bollLower', color: CHART_COLORS.bollLower, style: 2, data: boll.lower },
      ];
      bollConfigs.forEach(({ key, color, style, data }) => {
        const series = getOrCreate(key, {
          color,
          lineWidth: 1,
          lineStyle: style,
          priceLineVisible: false,
          lastValueVisible: false,
        });
        series.setData(data);
      });
    } else {
      bollKeys.forEach(k => removeIfPresent(k));
    }
  }, [klines, activeIndicators, chartReady]);

  // 添加价格线（触发器和挂单）
  useEffect(() => {
    if (!mainSeriesRef.current || !chartReady) return;

    try {
      const series = mainSeriesRef.current;
      
      // 清除旧价格线，避免叠加泄露
      priceLinesRef.current.forEach(line => {
        try { series.removePriceLine(line); } catch { /* ignore */ }
      });
      priceLinesRef.current = [];

      // 添加触发器价格线（仅展示处于活跃/阻塞态的触发器）
      triggers.filter(t => t.enabled && (t.status === 'armed' || t.status === 'blocked') && t.symbol === selectedSymbol).forEach(trigger => {
        const triggerPrice = trigger.triggerPrice || trigger.condition.threshold;
        const side = trigger.action.side;
        const type = trigger.action.type;
        
        const line = series.createPriceLine({
          price: parseFloat(triggerPrice),
          color: side === 'buy' ? CHART_COLORS.buy : CHART_COLORS.sell,
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: `T: ${type.toUpperCase()}${side ? ` ${side.toUpperCase()}` : ''}`,
        });
        priceLinesRef.current.push(line);
      });

      // 添加挂单价格线
      openOrders.filter(o => o.symbol === selectedSymbol && o.price).forEach(order => {
        const line = series.createPriceLine({
          price: parseFloat(order.price!),
          color: order.side === 'buy' ? CHART_COLORS.buy : CHART_COLORS.sell,
          lineWidth: 1,
          lineStyle: 1,
          axisLabelVisible: true,
          title: `${order.side.toUpperCase()} @ ${order.price}`,
        });
        priceLinesRef.current.push(line);
      });
    } catch { /* ignore */ }
  }, [triggers, openOrders, selectedSymbol, chartReady]);

  // 实时增量更新最新 K 线与价格线 (通过 series.update 进行 O(1) 增量推流，不触发全图重建或重置缩放)
  useEffect(() => {
    if (!chartReady || !mainSeriesRef.current || !selectedSymbol) return;

    const intervalSec = TIMEFRAME_SECONDS[timeRange] || 900;
    let lastLivePriceTs = 0;

    // 辅助函数：根据实时 tick (price, timestamp, volume) 增量更新当前 K 线
    // volumeMode: 'add' 用于逐笔成交累加，'set' 用于后端权威 bar 覆盖
    const applyRealtimeTick = (
      price: number,
      timeMs: number,
      volume: number = 0,
      volumeMode: 'add' | 'set' = 'add',
    ) => {
      if (!mainSeriesRef.current || !price || isNaN(price) || price <= 0) return;

      const tradeSec = Math.floor(timeMs / 1000);
      const bucketTime = (Math.floor(tradeSec / intervalSec) * intervalSec) as UTCTimestamp;
      const klinesList = klinesRef.current;

      if (klinesList.length === 0) return;

      const lastIndex = klinesList.length - 1;
      const lastKline = klinesList[lastIndex];

      const inCurrentBucket =
        timeRange === '1mo'
          ? isSameMonthlyCandle(lastKline.time, tradeSec, marketTimezoneFor(selectedSymbol))
          : tradeSec >= lastKline.time && tradeSec < lastKline.time + intervalSec;

      // 情况 1: 该 tick 仍在当前蜡烛周期内（包含美股开盘与 28–31 天月度桶）
      if (lastKline && (bucketTime === lastKline.time || inCurrentBucket)) {
        lastKline.high = Math.max(lastKline.high, price);
        lastKline.low = Math.min(lastKline.low, price);
        lastKline.close = price;
        lastKline.volume = volumeMode === 'set' ? volume : (lastKline.volume || 0) + (volume || 0);

        if (chartType === 'line') {
          mainSeriesRef.current.update({ time: lastKline.time, value: price });
        } else {
          mainSeriesRef.current.update({
            time: lastKline.time,
            open: lastKline.open,
            high: lastKline.high,
            low: lastKline.low,
            close: lastKline.close,
          });
        }

        if (volumeSeriesRef.current && activeIndicators.has('VOL')) {
          volumeSeriesRef.current.update({
            time: lastKline.time,
            value: lastKline.volume,
            color: lastKline.close >= lastKline.open ? CHART_COLORS.volumeUp : CHART_COLORS.volumeDown,
          });
        }
      } 
      // 情况 2: 时间跨入新的蜡烛周期，顺延对齐追加新蜡烛。
      // 仅限分钟/小时桶：日/周/月的日历边界不等长（31 天月 ≠ 30 天），
      // 固定秒数顺延会画出错位蜡烛；这些视图由 60s 轮询整段刷新兜底。
      else if (lastKline && intervalSec < 86400 && tradeSec >= lastKline.time + intervalSec) {
        const offsetBuckets = Math.floor((tradeSec - lastKline.time) / intervalSec);
        const newBarTime = (lastKline.time + offsetBuckets * intervalSec) as UTCTimestamp;
        const newKline: KlineData = {
          time: newBarTime,
          open: price,
          high: price,
          low: price,
          close: price,
          volume: volume || 0,
        };
        klinesList.push(newKline);

        if (chartType === 'line') {
          mainSeriesRef.current.update({ time: newKline.time, value: price });
        } else {
          mainSeriesRef.current.update({
            time: newKline.time,
            open: newKline.open,
            high: newKline.high,
            low: newKline.low,
            close: newKline.close,
          });
        }

        if (volumeSeriesRef.current && activeIndicators.has('VOL')) {
          volumeSeriesRef.current.update({
            time: newKline.time,
            value: newKline.volume,
            color: CHART_COLORS.volumeUp,
          });
        }
      }

      // 更新顶部实时现价（节流到 4Hz，避免每笔成交都触发整树重渲染）
      const now = performance.now();
      if (now - lastLivePriceTs >= 250) {
        lastLivePriceTs = now;
        setLivePrice(price);
      }
    };

    // 1. 订阅实时成交推流 (TRADE_UPDATE)
    const unsubTrade = useMarketStore.subscribe(
      (state) => state.latestTrade,
      (trade) => {
        if (!trade || trade.symbol?.toUpperCase() !== selectedSymbol.toUpperCase()) return;
        const p = parseFloat(trade.price);
        const v = parseFloat(trade.quantity || '0');
        if (p > 0) {
          applyRealtimeTick(p, trade.time || Date.now(), v);
        }
      }
    );

    const applyRealtimeBar = (
      barObj: { time: number; open?: number; high?: number; low?: number; close: number; volume?: number },
    ) => {
      if (!mainSeriesRef.current || !(barObj.close > 0)) return;
      const barSec = Math.floor(barObj.time);
      const klinesList = klinesRef.current;
      if (klinesList.length === 0) return;

      const lastIndex = klinesList.length - 1;
      const lastKline = klinesList[lastIndex];
      const o = barObj.open && barObj.open > 0 ? barObj.open : barObj.close;
      const h = barObj.high && barObj.high > 0 ? barObj.high : barObj.close;
      const l = barObj.low && barObj.low > 0 ? barObj.low : barObj.close;
      const v = barObj.volume || 0;

      if (lastKline && (Math.floor(barSec / intervalSec) * intervalSec === lastKline.time || (barSec >= lastKline.time && barSec < lastKline.time + intervalSec))) {
        lastKline.high = Math.max(lastKline.high, h);
        lastKline.low = Math.min(lastKline.low, l);
        lastKline.close = barObj.close;
        lastKline.volume = v;
        if (chartType === 'line') {
          mainSeriesRef.current.update({ time: lastKline.time, value: barObj.close });
        } else {
          mainSeriesRef.current.update({
            time: lastKline.time,
            open: lastKline.open,
            high: lastKline.high,
            low: lastKline.low,
            close: lastKline.close,
          });
        }
        if (volumeSeriesRef.current && activeIndicators.has('VOL')) {
          volumeSeriesRef.current.update({
            time: lastKline.time,
            value: lastKline.volume,
            color: lastKline.close >= lastKline.open ? CHART_COLORS.volumeUp : CHART_COLORS.volumeDown,
          });
        }
      } else if (lastKline && intervalSec < 86400 && barSec >= lastKline.time + intervalSec) {
        const offsetBuckets = Math.floor((barSec - lastKline.time) / intervalSec);
        const newBarTime = (lastKline.time + offsetBuckets * intervalSec) as UTCTimestamp;
        const newKline: KlineData = { time: newBarTime, open: o, high: h, low: l, close: barObj.close, volume: v };
        klinesList.push(newKline);
        if (chartType === 'line') {
          mainSeriesRef.current.update({ time: newKline.time, value: barObj.close });
        } else {
          mainSeriesRef.current.update(newKline);
        }
        if (volumeSeriesRef.current && activeIndicators.has('VOL')) {
          volumeSeriesRef.current.update({
            time: newKline.time,
            value: newKline.volume,
            color: newKline.close >= newKline.open ? CHART_COLORS.volumeUp : CHART_COLORS.volumeDown,
          });
        }
      }
      const now = performance.now();
      if (now - lastLivePriceTs >= 250) {
        lastLivePriceTs = now;
        setLivePrice(barObj.close);
      }
    };

    // 2. 订阅后端推送的实时 Bar (BAR_UPDATE)
    const unsubBar = useMarketStore.subscribe(
      (state) => state.latestBar,
      (bar) => {
        if (!bar || bar.symbol?.toUpperCase() !== selectedSymbol.toUpperCase()) return;
        const barTime = (typeof bar.time === 'number' ? bar.time : Math.floor(new Date(bar.time).getTime() / 1000)) as UTCTimestamp;
        const barClose = parseFloat(bar.close as any);
        if (barClose > 0) {
          applyRealtimeBar({
            time: barTime,
            open: parseFloat(bar.open as any) || barClose,
            high: parseFloat(bar.high as any) || barClose,
            low: parseFloat(bar.low as any) || barClose,
            close: barClose,
            volume: parseFloat((bar.volume as any) || 0),
          });
        }
      }
    );

    return () => {
      unsubTrade();
      unsubBar();
    };
  }, [chartReady, chartType, timeRange, selectedSymbol, activeIndicators]);

  // 价格信息计算：只统计最近一个交易日的 K 线，涨跌对照前一日收盘。
  // 旧实现把整个 K 线窗口（15m 约 10 个交易日）当成"24H"，高低点和
  // 涨跌幅都是窗口口径，收盘后还把 Yahoo 的 forming 尾根算进去。
  const priceInfo = useMemo(() => {
    const list = klinesRef.current.length > 0 ? klinesRef.current : klines;
    if (list.length === 0) return null;
    return computeSessionStats(list, marketTimezoneFor(selectedSymbol), livePrice ?? null);
  }, [klines, livePrice, selectedSymbol]);

  // 重置图表视图
  const handleReset = useCallback(() => {
    fitFullSpan();
  }, []);

  // 切换全屏
  const toggleFullscreen = useCallback(() => {
    setIsFullscreen(prev => !prev);
  }, []);

  const indicators: Indicator[] = ['MA', 'EMA', 'BOLL', 'VOL'];

  return (
    <div className={`card ${styles.container} ${isFullscreen ? styles.fullscreen : ''} ${isMobile ? styles.mobile : ''}`}>
      {/* 头部工具栏 */}
      <div className={styles.toolbar}>
        <div className={styles.toolbarScrollArea}>
          {/* 指标按钮 */}
          <div className={styles.indicatorGroup}>
            {indicators.map((indicator) => (
              <button
                key={indicator}
                className={`${styles.indicatorBtn} ${activeIndicators.has(indicator) ? styles.active : ''}`}
                onClick={() => toggleIndicator(indicator)}
              >
                {indicator}
              </button>
            ))}
          </div>
          
          {/* 图表类型 */}
          <div className={styles.chartTypeGroup}>
            <button
              className={`${styles.chartTypeBtn} ${chartType === 'line' ? styles.active : ''}`}
              onClick={() => setChartType('line')}
              title={t.chart?.lineChart || 'Line Chart'}
            >
              <Icon name="activity" size="sm" />
            </button>
            <button
              className={`${styles.chartTypeBtn} ${chartType === 'candlestick' ? styles.active : ''}`}
              onClick={() => setChartType('candlestick')}
              title={t.chart?.candlestickChart || 'Candlestick Chart'}
            >
              <Icon name="bar-chart-2" size="sm" />
            </button>
          </div>

          {/* 时间周期 */}
          <div className={styles.timeRangeGroup}>
            {(['1m', '5m', '15m', '1h', '4h', '1d', '1wk', '1mo'] as TimeRange[]).map((range) => (
              <button
                key={range}
                className={`${styles.timeRangeBtn} ${timeRange === range ? styles.active : ''}`}
                onClick={() => setTimeRange(range)}
                title={t.chart?.rangeHints?.[range]}
              >
                {range === '1wk' ? (t.chart?.rangeLabel1wk ?? '1wk')
                  : range === '1mo' ? (t.chart?.rangeLabel1mo ?? '1mo')
                  : range}
              </button>
            ))}
          </div>
        </div>

        <div className={styles.toolbarRight}>
          <button className={styles.toolBtn} onClick={handleReset} title="Reset">
            <Icon name="refresh-cw" size="sm" />
          </button>
          <button className={styles.toolBtn} onClick={toggleFullscreen} title="Fullscreen">
            <Icon name={isFullscreen ? 'minimize-2' : 'maximize-2'} size="sm" />
          </button>
        </div>
      </div>

      {/* OHLC 信息栏 */}
      {(!isMobile || crosshairData) && (
        <div className={styles.ohlcBar}>
          <div className={styles.symbolInfo}>
            {!isMobile && <span className={styles.symbolName}>{selectedSymbol}</span>}
            {priceInfo && (
              <>
                <span className={styles.currentPrice}>
                  {formatPriceByDecimals(priceInfo.current, priceDecimalsFor(priceInfo.current))}
                </span>
                <span className={`${styles.priceChange} ${priceInfo.change >= 0 ? styles.up : styles.down}`}>
                  {priceInfo.change >= 0 ? '+' : ''}{priceInfo.changePercent.toFixed(2)}%
                </span>
              </>
            )}
          </div>
          
          {/* OHLCV 数据 */}
          <div className={styles.ohlcData}>
            {crosshairData ? (
              <>
                <span className={styles.ohlcItem}><label>O</label>{formatPriceByDecimals(crosshairData.open, priceDecimalsFor(crosshairData.open))}</span>
                <span className={styles.ohlcItem}><label>H</label>{formatPriceByDecimals(crosshairData.high, priceDecimalsFor(crosshairData.high))}</span>
                <span className={styles.ohlcItem}><label>L</label>{formatPriceByDecimals(crosshairData.low, priceDecimalsFor(crosshairData.low))}</span>
                <span className={`${styles.ohlcItem} ${crosshairData.change >= 0 ? styles.up : styles.down}`}>
                  <label>C</label>{formatPriceByDecimals(crosshairData.close, priceDecimalsFor(crosshairData.close))}
                </span>
                <span className={styles.ohlcItem}><label>V</label>{(crosshairData.volume / 1000).toFixed(2)}K</span>
              </>
            ) : priceInfo && (
              <>
                <span className={styles.ohlcItem}><label>{isMobile ? 'H' : (t.chart?.dayHigh ?? 'Day High')}</label>{formatPriceByDecimals(priceInfo.high, priceDecimalsFor(priceInfo.high))}</span>
                <span className={styles.ohlcItem}><label>{isMobile ? 'L' : (t.chart?.dayLow ?? 'Day Low')}</label>{formatPriceByDecimals(priceInfo.low, priceDecimalsFor(priceInfo.low))}</span>
                {!isMobile && (
                  <>
                    <span className={styles.ohlcItem}><label>{t.chart?.dayVol ?? 'Day Vol'}</label>{(priceInfo.volume / 1000000).toFixed(2)}M</span>
                    <span className={styles.ohlcItem}><label>Amp</label>{priceInfo.amplitude.toFixed(2)}%</span>
                  </>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* 指标图例 */}
      {(activeIndicators.has('MA') || activeIndicators.has('EMA') || activeIndicators.has('BOLL')) && (
        <div className={styles.legend}>
          {activeIndicators.has('MA') && (
            <>
              <span style={{ color: CHART_COLORS.ma7 }}>●MA(7)</span>
              <span style={{ color: CHART_COLORS.ma25 }}>●MA(25)</span>
              <span style={{ color: CHART_COLORS.ma99 }}>●MA(99)</span>
            </>
          )}
          {activeIndicators.has('EMA') && (
            <>
              <span style={{ color: CHART_COLORS.ema12 }}>●EMA(12)</span>
              <span style={{ color: CHART_COLORS.ema26 }}>●EMA(26)</span>
            </>
          )}
          {activeIndicators.has('BOLL') && (
            <span style={{ color: CHART_COLORS.bollMiddle }}>●BOLL(20,2)</span>
          )}
        </div>
      )}

      {/* 主图表 */}
      <div className={styles.mainChart} ref={mainChartRef}>
        {prefillVisible && !loading && (
          <div className={styles.historyHint}>
            <div className={styles.miniSpinner} />
            <span>{t.chart?.historyLoading ?? '正在加载更早历史…'}</span>
          </div>
        )}
        {loading && (
          <div className={styles.loadingOverlay}>
            <div className={styles.spinner} />
            <span>加载中...</span>
          </div>
        )}
        {error && !loading && (
          <div className={styles.errorOverlay}>
            <Icon name="alert-circle" size="lg" />
            <span>{error}</span>
            <button className={styles.retryBtn} onClick={() => fetchKlines(selectedSymbol, INTERVAL_MAP[timeRange])}>
              重试
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
