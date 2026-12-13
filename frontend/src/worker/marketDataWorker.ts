import { OrderBookManager } from './orderbook';
import type {
  WorkerMessage,
  SubscribePayload,
  OrderBookUpdatePayload,
  TradeUpdatePayload,
  ConnectionStatusPayload,
  LogPayload,
  ConnectionState,
  Trade,
  NetworkEvent,
  NetworkEventType,
  NetworkHealth,
} from '../types/market';

// ===== Configuration =====
// Workers cannot access localStorage, so the token arrives with the first
// outbound frame (AUTH), never in the WebSocket URL.
let authToken: string | null = null;

function getWsUrl(): string {
  const protocol = self.location.protocol === 'https:' ? 'wss:' : 'ws:';
  // The token must never ride in the URL: uvicorn writes the full request path
  // to its access log. Authentication travels as the first in-band frame.
  return `${protocol}//${self.location.host}/ws`;
}

function sendAuth(websocket: WebSocket): void {
  if (!authToken) return;
  websocket.send(JSON.stringify({ action: 'AUTH', token: authToken }));
}

function authHeaders(): Record<string, string> {
  return authToken ? { 'X-Auth-Token': authToken } : {};
}

const RECONNECT_BASE_DELAY_MS = 2000;  // 基础重连延迟
const RECONNECT_MAX_DELAY_MS = 30000;  // 最大重连延迟（缩短）
const HEARTBEAT_INTERVAL_MS = 10000;   // 心跳检测间隔 10 秒
const HEARTBEAT_TIMEOUT_MS = 60000;    // 心跳超时 60 秒
const STALE_CHECK_INTERVAL_MS = 2000;  // 状态检查频率
const STALE_RECONNECT_THRESHOLD_MS = 180000; // 180秒（3分钟）无行情平滑刷新
const METRICS_UPDATE_INTERVAL_MS = 250; // 指标更新频率
const MAX_RECONNECTS_PER_MINUTE = 5;    // 每分钟最大重连次数（放宽）

// ===== State =====
let ws: WebSocket | null = null;
let orderBookManager: OrderBookManager | null = null;
let currentSymbol: string | null = null;
let connectionState: ConnectionState = 'disconnected';
let reconnectAttempts = 0;
let reconnectTimestamps: number[] = [];
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let staleCheckTimer: ReturnType<typeof setInterval> | null = null;
let metricsTimer: ReturnType<typeof setInterval> | null = null;
let tradeBatchTimer: ReturnType<typeof setInterval> | null = null; // 成交批处理定时器
let reconnectMonitorTimer: ReturnType<typeof setInterval> | null = null; // 重连监控定时器
let lastMessageTime = 0;
let gapCount = 0;
let resyncCount = 0;
let snapshotRetryAttempt = 0;
let tradeBatch: Trade[] = []; // 成交批处理队列
let isIntentionalClose = false; // 标记是否为主动关闭（切换币种/取消订阅）
let connectionId = 0; // 连接 ID，用于处理竞态条件
let pendingConnectTimer: ReturnType<typeof setTimeout> | null = null; // 延迟连接定时器
let reconnectTimer: ReturnType<typeof setTimeout> | null = null; // 自动重连定时器
let lastReconnectAttemptTime = 0; // 上次重连尝试时间

// 后台标签页降载：页面隐藏时宿主发 PAUSE（断开 WS，记着订阅的符号），
// 回到前台发 RESUME（原符号原 token 重连）。后台 tab 里的 WS 心跳、
// 250ms 指标批、stale 快照刷新全是无人看的空转。
let paused = false;
let pausedSymbol: string | null = null;

// 消息速率计算：5秒滑动窗口，平滑适应 Coinbase 1.5s 轮询与低频美股时段
const MESSAGE_RATE_WINDOW_MS = 5000;
let messageTimestamps: number[] = [];
const MAX_SEEN_TRADES = 500;
let seenTradeIds: Set<string> = new Set();

// 延迟计算：滑动平均
let latencyHistory: number[] = [];
const MAX_LATENCY_SAMPLES = 50;
// (2026-11-23 review P2-7) 最近一次 PING/PONG RTT。此前 latencyHistory 全
// 文件无 push，CONNECTION_STATUS 的 latencyMs 恒为 0——整条延迟链路是死的。
let lastRttMs = 0;

// ===== 网络健康监测 =====
const MAX_NETWORK_EVENTS = 50;
const SCORE_DECAY_WINDOW_MS = 5 * 60 * 1000; // 5分钟内的事件影响评分

let networkEvents: NetworkEvent[] = [];
let sessionStartTime = Date.now();
let connectedTime = 0;          // 累计连接时间
let lastConnectedStart = 0;     // 上次连接开始时间
let previousLatency = 0;        // 用于检测延迟飙升
let previousMessageRate = 0;    // 用于检测速率下降
let allLatencySamples: number[] = []; // 所有延迟样本（用于统计）
const MAX_ALL_LATENCY_SAMPLES = 500;

// 添加网络事件
function addNetworkEvent(type: NetworkEventType, details?: string, value?: number): void {
  const event: NetworkEvent = {
    timestamp: Date.now(),
    type,
    details,
    value,
  };
  
  networkEvents.unshift(event);
  if (networkEvents.length > MAX_NETWORK_EVENTS) {
    networkEvents = networkEvents.slice(0, MAX_NETWORK_EVENTS);
  }
  
  log('info', 'system', `network.${type}`, { details, value });
}

// 计算网络健康评分
function calculateNetworkHealth(): NetworkHealth {
  const now = Date.now();
  
  // 1. 计算延迟分（0-30）
  const avgLatency = latencyHistory.length > 0 
    ? latencyHistory.reduce((a, b) => a + b, 0) / latencyHistory.length 
    : 0;
  
  let latencyScore = 30;
  if (avgLatency > 2000) latencyScore = 0;
  else if (avgLatency > 1000) latencyScore = 10;
  else if (avgLatency > 500) latencyScore = 20;
  else if (avgLatency > 200) latencyScore = 25;
  
  // 2. 计算稳定性分（0-30）- 基于重连和断线事件
  const recentReconnects = networkEvents.filter(
    e => (e.type === 'reconnecting' || e.type === 'disconnected') && 
         (now - e.timestamp) < SCORE_DECAY_WINDOW_MS
  ).length;
  
  let stabilityScore = 30;
  if (recentReconnects >= 5) stabilityScore = 0;
  else if (recentReconnects >= 3) stabilityScore = 10;
  else if (recentReconnects >= 2) stabilityScore = 20;
  else if (recentReconnects >= 1) stabilityScore = 25;
  
  // 3. 计算吞吐量分（0-20）- 基于消息速率（msgs/sec）
  const currentRate = messageTimestamps.length / (MESSAGE_RATE_WINDOW_MS / 1000);
  let throughputScore = 20;
  if (currentRate < 0.5) throughputScore = 5;
  else if (currentRate < 1) throughputScore = 10;
  else if (currentRate < 3) throughputScore = 15;
  
  // 4. 计算可靠性分（0-20）- 基于 gap 和 resync 事件
  const recentGaps = networkEvents.filter(
    e => (e.type === 'gap_detected' || e.type === 'resync_start') && 
         (now - e.timestamp) < SCORE_DECAY_WINDOW_MS
  ).length;
  
  let reliabilityScore = 20;
  if (recentGaps >= 5) reliabilityScore = 0;
  else if (recentGaps >= 3) reliabilityScore = 8;
  else if (recentGaps >= 2) reliabilityScore = 12;
  else if (recentGaps >= 1) reliabilityScore = 16;
  
  // 总分
  const score = latencyScore + stabilityScore + throughputScore + reliabilityScore;
  
  // 计算趋势
  const recentEventsCount = networkEvents.filter(
    e => (now - e.timestamp) < 60000 && 
         ['disconnected', 'reconnecting', 'gap_detected', 'latency_spike', 'rate_drop'].includes(e.type)
  ).length;
  
  const olderEventsCount = networkEvents.filter(
    e => (now - e.timestamp) >= 60000 && (now - e.timestamp) < 120000 &&
         ['disconnected', 'reconnecting', 'gap_detected', 'latency_spike', 'rate_drop'].includes(e.type)
  ).length;
  
  let trend: 'improving' | 'stable' | 'degrading' = 'stable';
  if (recentEventsCount > olderEventsCount + 1) trend = 'degrading';
  else if (recentEventsCount < olderEventsCount - 1) trend = 'improving';
  
  // 延迟统计
  const sortedLatencies = [...allLatencySamples].sort((a, b) => a - b);
  const p95Index = Math.floor(sortedLatencies.length * 0.95);
  
  // 连接时间计算
  let totalConnectedTime = connectedTime;
  if (lastConnectedStart > 0 && connectionState === 'connected') {
    totalConnectedTime += now - lastConnectedStart;
  }
  const sessionDuration = now - sessionStartTime;
  const uptimePercent = sessionDuration > 0 ? (totalConnectedTime / sessionDuration) * 100 : 0;
  
  return {
    score,
    scoreComponents: {
      latency: latencyScore,
      stability: stabilityScore,
      throughput: throughputScore,
      reliability: reliabilityScore,
    },
    trend,
    recentEvents: networkEvents.slice(0, 20), // 只发送最近20个事件
    stats: {
      avgLatency,
      maxLatency: sortedLatencies.length > 0 ? sortedLatencies[sortedLatencies.length - 1]! : 0,
      minLatency: sortedLatencies.length > 0 ? sortedLatencies[0]! : 0,
      latencyP95: sortedLatencies.length > 0 ? sortedLatencies[p95Index] ?? 0 : 0,
      uptimePercent,
      totalReconnects: reconnectAttempts,
      totalGaps: gapCount,
      sessionStartTime,
    },
  };
}

// ===== Message Handlers =====
function sendMessage<T>(type: WorkerMessage<T>['type'], payload: T): void {
  const message: WorkerMessage<T> = {
    type,
    payload,
    timestamp: performance.now(),
  };
  self.postMessage(message);
}

function log(level: LogPayload['level'], category: LogPayload['category'], event: string, data: Record<string, unknown> = {}): void {
  sendMessage<LogPayload>('LOG', { level, category, event, data });
}

function sendConnectionStatus(): void {
  const now = performance.now();
  
  // 计算消息速率：清理过期时间戳，统计窗口内每秒平均消息数
  messageTimestamps = messageTimestamps.filter(t => now - t < MESSAGE_RATE_WINDOW_MS);
  const messageRate = Number((messageTimestamps.length / (MESSAGE_RATE_WINDOW_MS / 1000)).toFixed(2));
  
  // 计算平均延迟
  const avgLatency = latencyHistory.length > 0 
    ? latencyHistory.reduce((a, b) => a + b, 0) / latencyHistory.length 
    : 0;
  
  // 检测延迟飙升/恢复
  if (previousLatency > 0) {
    if (avgLatency > 1000 && previousLatency <= 1000) {
      addNetworkEvent('latency_spike', `${Math.round(avgLatency)}ms`, avgLatency);
    } else if (avgLatency <= 500 && previousLatency > 1000) {
      addNetworkEvent('latency_normal', `${Math.round(avgLatency)}ms`, avgLatency);
    }
  }
  previousLatency = avgLatency;
  
  // 检测消息速率下降/恢复
  if (previousMessageRate > 0) {
    if (messageRate < 0.5 && previousMessageRate >= 1) {
      addNetworkEvent('rate_drop', `${messageRate.toFixed(1)}/s`, messageRate);
    } else if (messageRate >= 1 && previousMessageRate < 0.5) {
      addNetworkEvent('rate_normal', `${messageRate.toFixed(1)}/s`, messageRate);
    }
  }
  previousMessageRate = messageRate;
  
  // 计算网络健康评分
  const networkHealth = calculateNetworkHealth();
  
  sendMessage<ConnectionStatusPayload>('CONNECTION_STATUS', {
    state: connectionState,
    // (2026-11-23 review P2-7) latencyMs 取最近一次 PING/PONG RTT（此前恒
    // 0）；滑动平均仍供延迟飙升检测与健康评分使用。
    latencyMs: lastRttMs,
    lastMessageTime: lastMessageTime > 0 ? Date.now() - (now - lastMessageTime) : 0,
    reconnectCount: reconnectAttempts,
    gapCount,
    resyncCount,
    messageRate,
    isStale: orderBookManager?.checkStale() ?? true,
    networkHealth,
  });
}

function sendOrderBookUpdate(): void {
  if (!orderBookManager || !orderBookManager.isInitialized) return;

  const orderBook = orderBookManager.getOrderBook();
  // A symbol switch swaps the manager asynchronously; never let the previous
  // symbol's snapshot cross into the main thread under the new symbol.
  if (currentSymbol && orderBook.symbol !== currentSymbol) return;

  const metrics = orderBookManager.getMetrics();
  
  // 计算最新消息时间戳（转换为 Date.now() 格式）
  const now = performance.now();
  const lastMsgTime = lastMessageTime > 0 ? Date.now() - (now - lastMessageTime) : 0;

  sendMessage<OrderBookUpdatePayload>('ORDERBOOK_UPDATE', {
    orderBook,
    metrics,
    lastMessageTime: lastMsgTime,
  });
}

// ===== WebSocket Management =====
async function connect(symbol: string): Promise<void> {
  // 取消任何待处理的连接请求（防抖，避免 React StrictMode 双重挂载问题）
  if (pendingConnectTimer) {
    clearTimeout(pendingConnectTimer);
    pendingConnectTimer = null;
  }

  // 1. 如果已有活跃连接，直接多路复用订阅，无需断开重连！
  if (ws && ws.readyState === WebSocket.OPEN) {
    if (currentSymbol === symbol) {
      return;
    }
    const prevSymbol = currentSymbol;
    currentSymbol = symbol;
    orderBookManager = new OrderBookManager(symbol);
    tradeBatch = [];
    seenTradeIds.clear();

    try {
      if (prevSymbol) {
        ws.send(JSON.stringify({ action: 'UNSUBSCRIBE', symbol: prevSymbol }));
      }
      ws.send(JSON.stringify({ action: 'SUBSCRIBE', symbol }));
    } catch (err) {
      log('warn', 'ws', 'ws.symbol_switch_error', { error: String(err) });
    }

    fetchSnapshot(symbol);
    sendConnectionStatus();
    log('info', 'ws', 'ws.symbol_switched_multiplexed', { from: prevSymbol, to: symbol });
    return;
  }
  
  // 关闭旧连接（标记为主动关闭，避免记录错误）
  if (ws) {
    isIntentionalClose = true;
    ws.close();
    ws = null;
  }
  
  // 递增连接 ID，使之前的回调失效
  connectionId++;
  const thisConnectionId = connectionId;

  // 重置所有状态（切换币种时很重要）
  currentSymbol = symbol;
  orderBookManager = new OrderBookManager(symbol);
  seenTradeIds.clear();
  connectionState = 'connecting';
  reconnectAttempts = 0;
  gapCount = 0;
  resyncCount = 0;
  lastMessageTime = 0;
  lastReconnectAttemptTime = 0;
  messageTimestamps = [];
  latencyHistory = [];
  lastRttMs = 0; // (2026-11-23 review P2-7) 重置时清掉最近 RTT

  // 启动重连监控器
  startReconnectMonitor();
  
  // 重置网络健康统计（但保留事件历史）
  sessionStartTime = Date.now();
  connectedTime = 0;
  lastConnectedStart = 0;
  previousLatency = 0;
  previousMessageRate = 0;
  allLatencySamples = [];
  // 保留网络事件历史，不重置 networkEvents
  
  sendConnectionStatus();

  // 延迟创建 WebSocket，避免 React StrictMode 双重挂载导致的竞态条件
  // 如果在延迟期间 connect 被再次调用，定时器会被取消
  pendingConnectTimer = setTimeout(() => {
    pendingConnectTimer = null;
    
    // 再次检查连接 ID，确保这次连接请求仍然有效
    if (thisConnectionId !== connectionId) {
      return;
    }
    
    const wsUrl = getWsUrl();
    log('info', 'ws', 'ws.connecting', { symbol, url: wsUrl });

    try {
      isIntentionalClose = false; // 重置主动关闭标志
      ws = new WebSocket(wsUrl);
      
      ws.onopen = () => {
        // 检查连接 ID，如果已被新连接取代则忽略
        if (thisConnectionId !== connectionId) {
          return;
        }
        
        connectionState = 'connected';
        reconnectAttempts = 0;
        lastConnectedStart = Date.now(); // 记录连接开始时间
        addNetworkEvent('connected', symbol);
        log('info', 'ws', 'ws.connected', { symbol });
        sendConnectionStatus();
        
        // Authenticate first, then subscribe to the backend stream.
        try {
          sendAuth(ws!);
          ws?.send(JSON.stringify({ action: 'SUBSCRIBE', symbol }));
        } catch {}

        // Fetch initial snapshot
        fetchSnapshot(symbol);
        
        // Start heartbeat
        startHeartbeat();
      };

      ws.onmessage = (event) => {
        // 检查连接 ID，如果已被新连接取代则忽略
        if (thisConnectionId !== connectionId) {
          return;
        }
        
        const now = performance.now();
        lastMessageTime = now;
        messageTimestamps.push(now); // 记录消息时间戳用于速率计算

        try {
          const data = JSON.parse(event.data as string);
          handleMessage(data);
        } catch (err) {
          log('error', 'ws', 'ws.parse_error', { error: String(err) });
        }
      };

      ws.onerror = (event) => {
        // 检查连接 ID，如果已被新连接取代则忽略
        if (thisConnectionId !== connectionId) {
          return;
        }
        
        // 如果是主动关闭导致的错误，不记录为错误
        if (isIntentionalClose) {
          log('info', 'ws', 'ws.closed_intentionally', { type: event.type });
          return;
        }
        
        // WebSocket error event 不包含详细错误信息
        // 真正的错误原因会在 onclose 事件中通过 code 和 reason 提供
        log('error', 'ws', 'ws.error', { 
          type: event.type,
          message: 'WebSocket connection error (see onclose for details)',
        });
      };

      ws.onclose = (event) => {
        // 检查连接 ID，如果已被新连接取代则忽略（不重连）
        if (thisConnectionId !== connectionId) {
          return;
        }
        
        // 更新连接时间统计
        if (lastConnectedStart > 0) {
          connectedTime += Date.now() - lastConnectedStart;
          lastConnectedStart = 0;
        }
        
        connectionState = 'disconnected';
        
        // 如果是主动关闭，不记录警告也不触发重连
        if (isIntentionalClose) {
          log('info', 'ws', 'ws.closed_intentionally', { code: event.code });
          sendConnectionStatus();
          stopHeartbeat();
          return;
        }

        if (handleAuthRejection(event.code, event.reason)) return;

        addNetworkEvent('disconnected', `code: ${event.code}`, event.code);
        log('warn', 'ws', 'ws.disconnected', { 
          code: event.code, 
          reason: event.reason || 'No reason provided',
          wasClean: event.wasClean,
        });
        sendConnectionStatus();
        stopHeartbeat();
        
        // Attempt reconnect
        scheduleReconnect();
      };
    } catch (err) {
      log('error', 'ws', 'ws.connect_error', { error: String(err) });
      connectionState = 'disconnected';
      sendConnectionStatus();
      scheduleReconnect();
    }
  }, 50); // 50ms 延迟足以处理 StrictMode 的快速卸载-挂载周期
}

async function fetchSnapshot(symbol: string): Promise<void> {
  snapshotRetryAttempt = 0;
  const url = `/api/market/quote?symbol=${encodeURIComponent(symbol)}`;
  
  log('info', 'orderbook', 'ob.snapshot_start', { symbol, url });
  
  try {
    const response = await fetch(url, {
      headers: authHeaders(),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    
    const quote = await response.json();
    // The user may have switched symbols while this snapshot was in flight.
    // Applying it would paint the old symbol's quote into the new manager.
    if (currentSymbol !== symbol) {
      log('warn', 'orderbook', 'ob.snapshot_discarded', { symbol, current: currentSymbol });
      return;
    }
    orderBookManager?.applyQuote(quote);
    
    addNetworkEvent('resync_complete', `quote: ${quote.last || quote.bid}`);
    log('info', 'orderbook', 'ob.snapshot_complete', { 
      symbol, 
      last: quote.last,
      bid: quote.bid,
      ask: quote.ask,
    });
    
    sendOrderBookUpdate();

    // Hydrate L2 depth & recent prints on crypto spot pairs immediately.
    if (symbol.includes('-') || symbol.includes('/')) {
      try {
        const [depthResp, tradesResp] = await Promise.all([
          fetch(`/api/market/depth?symbol=${encodeURIComponent(symbol)}`, {
            headers: authHeaders(),
            signal: AbortSignal.timeout(5_000),
          }),
          fetch(`/api/market/trades?symbol=${encodeURIComponent(symbol)}`, {
            headers: authHeaders(),
            signal: AbortSignal.timeout(5_000),
          }),
        ]);
        if (currentSymbol !== symbol) return;
        if (depthResp.ok) {
          const depth = await depthResp.json();
          if (depth?.bids?.length || depth?.asks?.length) {
            orderBookManager?.applyDepth({ bids: depth.bids, asks: depth.asks });
            sendOrderBookUpdate();
          }
        }
        if (tradesResp.ok) {
          const rows = await tradesResp.json();
          if (Array.isArray(rows) && rows.length > 0) {
            const chronological = rows.slice(0, 25).reverse();
            const mapped: Trade[] = [];
            for (const t of chronological) {
              const p = Number(t.price);
              const q = Number(t.quantity);
              const tradeId = String(t.trade_id || `${t.timestamp || ''}-${p}-${q}`);
              if (p > 0 && !seenTradeIds.has(tradeId)) {
                if (seenTradeIds.size >= MAX_SEEN_TRADES) seenTradeIds.clear();
                seenTradeIds.add(tradeId);
                const tradeTs = t.timestamp ? new Date(t.timestamp).getTime() : Date.now();
                orderBookManager?.addTrade(p, q > 0 ? q : 0, tradeTs);
                mapped.push({
                  id: tradeId,
                  symbol: t.symbol,
                  price: String(p),
                  quantity: String(q > 0 ? q : 0),
                  quoteQty: String(p * (q > 0 ? q : 0)),
                  time: tradeTs,
                  isBuyerMaker: t.side === 'SELL',
                  localReceiveTime: performance.now(),
                });
              }
            }
            if (mapped.length > 0) {
              // UI recentTrades expects newest first at index 0
              sendMessage<TradeUpdatePayload>('TRADE_UPDATE', { trades: [...mapped].reverse() });
            }
          }
        }
      } catch {
        // Non-fatal: quote snapshot already rendered.
      }
    }
  } catch (err) {
    log('error', 'orderbook', 'ob.snapshot_error', { 
      error: String(err),
      symbol,
      url,
    });
    
    // Retry with capped exponential backoff (2026-11-16 review): the fixed
    // 2.5s retry hammered a persistently failing endpoint forever.
    snapshotRetryAttempt += 1;
    const delay = Math.min(2500 * 2 ** (snapshotRetryAttempt - 1), 60_000);
    setTimeout(() => {
      if (currentSymbol === symbol && connectionState === 'connected') {
        fetchSnapshot(symbol);
      }
    }, delay);
  }
}

function handleMessage(data: unknown): void {
  if (!data || typeof data !== 'object') return;

  const msg = data as Record<string, any>;
  
  // 1. FastAPI Backend Message Handling
  if (msg.type === 'QUOTE_UPDATE') {
    const quote = msg.data;
    if (quote && (!currentSymbol || quote.symbol?.toUpperCase() === currentSymbol.toUpperCase())) {
      orderBookManager?.applyQuote(quote);
      sendOrderBookUpdate();
    }
    return;
  }

  if (msg.type === 'DEPTH_UPDATE') {
    const d = msg.data;
    if (d && (!currentSymbol || String(d.symbol || '').toUpperCase() === currentSymbol.toUpperCase())) {
      if ((d.bids && d.bids.length > 0) || (d.asks && d.asks.length > 0)) {
        orderBookManager?.applyDepth({ bids: d.bids || [], asks: d.asks || [] });
        sendOrderBookUpdate();
      }
    }
    return;
  }

  // Real executed trades from the backend feed. Never synthesize a trade from
  // a quote: a quote is an intent to trade, not a trade.
  if (msg.type === 'TRADE_UPDATE') {
    const t = msg.data;
    if (t && (!currentSymbol || String(t.symbol || '').toUpperCase() === currentSymbol.toUpperCase())) {
      const price = Number(t.price);
      const quantity = Number(t.quantity);
      const tradeId = String(t.trade_id || `${t.timestamp || ''}-${price}-${quantity}`);
      if (price > 0 && !seenTradeIds.has(tradeId)) {
        if (seenTradeIds.size >= MAX_SEEN_TRADES) seenTradeIds.clear();
        seenTradeIds.add(tradeId);
        const tradeTs = t.timestamp ? new Date(t.timestamp).getTime() : Date.now();
        orderBookManager?.addTrade(price, quantity > 0 ? quantity : 0, tradeTs);
        const trade: Trade = {
          id: tradeId,
          symbol: t.symbol,
          price: String(price),
          quantity: String(quantity > 0 ? quantity : 0),
          quoteQty: String(price * (quantity > 0 ? quantity : 0)),
          time: tradeTs,
          isBuyerMaker: t.side === 'SELL',
          localReceiveTime: performance.now(),
        };
        tradeBatch.push(trade);
      }
    }
    return;
  }

  if (msg.type === 'BAR_UPDATE') {
    self.postMessage({
      type: 'BAR_UPDATE',
      payload: msg,
      timestamp: performance.now(),
    });
    return;
  }

  // Backend event whitelist: forward all real-time account, order, trigger, and
  // AI control-plane notifications from backend main.py / ai_guard / trigger_service.
  const BACKEND_EVENT_TYPES = new Set([
    'PORTFOLIO_SNAPSHOT',
    'ORDER_FILLED',
    'TRIGGER_FIRED',
    'AI_PROPOSAL_PENDING',
    'AI_PROPOSAL_RESOLVED',
    'AI_KILL_SWITCH_CHANGED',
    'AI_CIRCUIT_OPENED',
  ]);
  if (BACKEND_EVENT_TYPES.has(msg.type)) {
    self.postMessage({
      type: 'BACKEND_EVENT',
      payload: msg,
      timestamp: performance.now(),
    });
    return;
  }

  if (msg.type === 'PONG') {
    // (2026-11-23 review P2-7) RTT 采样：后端把 PING 帧携带的 ts 原样带回，
    // 以 Date.now() 粗粒度计算往返耗时；负值/超时样本视为无效丢弃。
    const ts = Number(msg.ts);
    if (Number.isFinite(ts) && ts > 0) {
      const rtt = Date.now() - ts;
      if (rtt >= 0 && rtt < 60000) {
        lastRttMs = rtt;
        latencyHistory.push(rtt);
        if (latencyHistory.length > MAX_LATENCY_SAMPLES) latencyHistory.shift();
        allLatencySamples.push(rtt);
        if (allLatencySamples.length > MAX_ALL_LATENCY_SAMPLES) allLatencySamples.shift();
      }
    }
    return;
  }
}

function sendTradeBatch(): void {
  if (tradeBatch.length === 0) return;
  
  sendMessage<TradeUpdatePayload>('TRADE_UPDATE', { trades: tradeBatch });
  tradeBatch = [];
}


/**
 * A rejected token is terminal: every retry would present the same token, so
 * stop instead of hammering the server every few seconds. The old version
 * only stopped the heartbeat — the reconnect monitor kept firing every 2s
 * and re-established the socket after 10s, looping 4401 at the rate limit
 * forever while the UI never learned auth was dead (2026-11-16 review).
 * Post a terminal AUTH_REJECTED so the app can clear the token and route to
 * the login gate.
 */
function handleAuthRejection(code: number, reason: string): boolean {
  if (code !== 4401) return false;
  log('error', 'ws', 'ws.auth_rejected', { code, reason });
  connectionState = 'disconnected';
  sendConnectionStatus();
  stopHeartbeat();
  stopReconnectMonitor();
  self.postMessage({
    type: 'AUTH_REJECTED',
    payload: { code, reason },
    timestamp: performance.now(),
  });
  return true;
}

function scheduleReconnect(): void {
  const now = Date.now();
  lastReconnectAttemptTime = now;
  
  // Track reconnect attempts per minute
  reconnectTimestamps = reconnectTimestamps.filter(t => now - t < 60000);
  
  if (reconnectTimestamps.length >= MAX_RECONNECTS_PER_MINUTE) {
    log('warn', 'ws', 'ws.reconnect_rate_limited', { 
      attempts: reconnectTimestamps.length,
      maxPerMinute: MAX_RECONNECTS_PER_MINUTE
    });
    // 即使被限流，也保持 reconnecting 状态而不是立即切换到 stale
    // 这样 UI 会显示"重连中"而不是"已过期"
    if (connectionState !== 'reconnecting') {
      connectionState = 'reconnecting';
      sendConnectionStatus();
    }
    // 在限流期间，延迟后重试（延迟时间根据限流窗口动态计算）
    const oldestTimestamp = reconnectTimestamps[0] || now;
    const waitTime = Math.max(60000 - (now - oldestTimestamp) + 1000, 5000); // 等到限流窗口过期 + 1秒
    log('info', 'ws', 'ws.waiting_for_rate_limit', { waitTime });
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
    }
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (currentSymbol && (connectionState === 'reconnecting' || connectionState === 'disconnected')) {
        scheduleReconnect();
      }
    }, waitTime);
    return;
  }

  reconnectAttempts++;
  reconnectTimestamps.push(now);
  
  // Reconnection backoff with jitter
  const baseDelay = Math.min(
    RECONNECT_BASE_DELAY_MS * Math.pow(1.3, reconnectAttempts - 1), // 使用 1.3 倍增，更快重连
    RECONNECT_MAX_DELAY_MS
  );
  // 添加随机抖动 (±20%)
  const jitter = baseDelay * 0.2 * (Math.random() * 2 - 1);
  const delay = Math.round(baseDelay + jitter);

  connectionState = 'reconnecting';
  addNetworkEvent('reconnecting', `attempt #${reconnectAttempts}`, reconnectAttempts);
  sendConnectionStatus();
  
  log('info', 'ws', 'ws.reconnect_scheduled', { delay, attempt: reconnectAttempts });

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (currentSymbol && (connectionState === 'reconnecting' || connectionState === 'disconnected')) {
      reconnectWithRetainedData(currentSymbol);
    }
  }, delay);
}

// 重连时保留数据的连接函数
async function reconnectWithRetainedData(symbol: string): Promise<void> {
  // 保留现有的 orderBookManager 和数据，不重置
  // 只是重新建立 WebSocket 连接
  
  // 取消任何待处理的连接请求
  if (pendingConnectTimer) {
    clearTimeout(pendingConnectTimer);
    pendingConnectTimer = null;
  }
  
  // 关闭旧连接
  if (ws) {
    isIntentionalClose = true;
    ws.close();
    ws = null;
  }
  
  // 递增连接 ID
  connectionId++;
  const thisConnectionId = connectionId;
  
  // 保留 symbol 和 orderBookManager（不重置数据）
  currentSymbol = symbol;
  connectionState = 'reconnecting'; // 保持 reconnecting 状态
  
  // 不重置这些统计（保持连续性）：
  // - gapCount, resyncCount（累计值）
  // - networkEvents（事件历史）
  
  // 重置连接相关的临时状态
  lastMessageTime = 0;
  messageTimestamps = [];
  latencyHistory = [];
  lastRttMs = 0; // (2026-11-23 review P2-7)
  
  sendConnectionStatus();
  
  // 延迟创建 WebSocket
  pendingConnectTimer = setTimeout(() => {
    pendingConnectTimer = null;
    
    if (thisConnectionId !== connectionId) {
      return;
    }
    
    const wsUrl = getWsUrl();
    
    log('info', 'ws', 'ws.reconnecting', { symbol, url: wsUrl });
    
    try {
      isIntentionalClose = false;
      ws = new WebSocket(wsUrl);
      
      ws.onopen = () => {
        if (thisConnectionId !== connectionId) return;
        
        connectionState = 'connected';
        reconnectAttempts = 0;
        lastConnectedStart = Date.now();
        addNetworkEvent('connected', `reconnected: ${symbol}`);
        log('info', 'ws', 'ws.reconnected', { symbol });
        sendConnectionStatus();
        
        try {
          sendAuth(ws!);
          ws?.send(JSON.stringify({ action: 'SUBSCRIBE', symbol }));
        } catch {}

        if (!orderBookManager || !orderBookManager.isInitialized) {
          if (!orderBookManager) {
            orderBookManager = new OrderBookManager(symbol);
          }
          fetchSnapshot(symbol);
        }
        
        startHeartbeat();
      };
      
      ws.onmessage = (event) => {
        if (thisConnectionId !== connectionId) return;
        
        const now = performance.now();
        lastMessageTime = now;
        messageTimestamps.push(now);
        
        try {
          const data = JSON.parse(event.data as string);
          handleMessage(data);
        } catch (err) {
          log('error', 'ws', 'ws.parse_error', { error: String(err) });
        }
      };
      
      ws.onerror = (event) => {
        if (thisConnectionId !== connectionId) return;
        if (isIntentionalClose) {
          log('info', 'ws', 'ws.closed_intentionally', { type: event.type });
          return;
        }
        log('error', 'ws', 'ws.error', { 
          type: event.type,
          message: 'WebSocket connection error',
        });
      };
      
      ws.onclose = (event) => {
        if (thisConnectionId !== connectionId) return;
        
        if (lastConnectedStart > 0) {
          connectedTime += Date.now() - lastConnectedStart;
          lastConnectedStart = 0;
        }
        
        connectionState = 'disconnected';
        
        if (isIntentionalClose) {
          log('info', 'ws', 'ws.closed_intentionally', { code: event.code });
          sendConnectionStatus();
          stopHeartbeat();
          return;
        }

        if (handleAuthRejection(event.code, event.reason)) return;

        addNetworkEvent('disconnected', `code: ${event.code}`, event.code);
        log('warn', 'ws', 'ws.disconnected', { 
          code: event.code, 
          reason: event.reason || 'No reason provided',
          wasClean: event.wasClean,
        });
        sendConnectionStatus();
        stopHeartbeat();
        
        scheduleReconnect();
      };
    } catch (err) {
      log('error', 'ws', 'ws.reconnect_error', { error: String(err) });
      connectionState = 'disconnected';
      sendConnectionStatus();
      scheduleReconnect();
    }
  }, 50);
}

function startHeartbeat(): void {
  stopHeartbeat();
  
  heartbeatTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        // (2026-11-23 review P2-7) PING 携带发送时间戳，后端 PONG 原样带回
        // 用于 RTT 采样（见 handleMessage 的 PONG 分支）。
        ws.send(JSON.stringify({ action: 'PING', ts: Date.now() }));
      } catch {}
      const timeSinceLastMessage = performance.now() - lastMessageTime;
      
      // 如果超过心跳超时时间没收到消息，关闭连接触发重连
      if (lastMessageTime > 0 && timeSinceLastMessage > HEARTBEAT_TIMEOUT_MS) {
        log('warn', 'ws', 'ws.heartbeat_timeout', { 
          timeSinceLastMessage: Math.round(timeSinceLastMessage),
          threshold: HEARTBEAT_TIMEOUT_MS 
        });
        ws.close();
      }
    }
  }, HEARTBEAT_INTERVAL_MS);

  // Stale check timer - 检测数据状态
  staleCheckTimer = setInterval(() => {
    sendConnectionStatus();
    
    // 主动检测 stale 状态并静默刷新快照，避免粗暴掐断 WebSocket
    if (lastMessageTime > 0 && connectionState === 'connected') {
      const timeSinceLastMessage = performance.now() - lastMessageTime;
      if (timeSinceLastMessage > STALE_RECONNECT_THRESHOLD_MS) {
        log('info', 'ws', 'ws.stale_detected_refreshing', { 
          timeSinceLastMessage: Math.round(timeSinceLastMessage),
          threshold: STALE_RECONNECT_THRESHOLD_MS 
        });
        if (currentSymbol) {
          fetchSnapshot(currentSymbol);
        }
      }
    }
  }, STALE_CHECK_INTERVAL_MS);

  // Metrics update timer
  metricsTimer = setInterval(() => {
    sendOrderBookUpdate();
  }, METRICS_UPDATE_INTERVAL_MS);

  // Trade batch timer
  tradeBatchTimer = setInterval(() => {
    sendTradeBatch();
  }, 100); // Send trade batch every 100ms
}

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (staleCheckTimer) {
    clearInterval(staleCheckTimer);
    staleCheckTimer = null;
  }
  if (metricsTimer) {
    clearInterval(metricsTimer);
    metricsTimer = null;
  }
  if (tradeBatchTimer) {
    clearInterval(tradeBatchTimer);
    tradeBatchTimer = null;
  }
}

// 启动重连监控定时器（在连接断开期间持续运行）
function startReconnectMonitor(): void {
  stopReconnectMonitor();
  
  reconnectMonitorTimer = setInterval(() => {
    // 持续发送状态更新（即使断开连接）
    sendConnectionStatus();
    
    // 如果处于断开或重连状态，检查是否需要触发重连
    if (currentSymbol && (connectionState === 'disconnected' || connectionState === 'reconnecting')) {
      const now = Date.now();
      const timeSinceLastReconnect = now - lastReconnectAttemptTime;
      
      // 如果距离上次重连尝试超过 10 秒且没有活跃的 WebSocket，主动触发重连
      if (timeSinceLastReconnect > 10000 && (!ws || ws.readyState === WebSocket.CLOSED)) {
        log('info', 'ws', 'ws.reconnect_monitor_trigger', { 
          timeSinceLastReconnect,
          connectionState 
        });
        scheduleReconnect();
      }
    }
  }, 2000); // 每 2 秒检查一次
}

function stopReconnectMonitor(): void {
  if (reconnectMonitorTimer) {
    clearInterval(reconnectMonitorTimer);
    reconnectMonitorTimer = null;
  }
}

function disconnect(): void {
  // 取消待处理的连接与重连请求
  if (pendingConnectTimer) {
    clearTimeout(pendingConnectTimer);
    pendingConnectTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  
  stopHeartbeat();
  stopReconnectMonitor(); // 停止重连监控
  
  if (ws) {
    isIntentionalClose = true; // 标记为主动关闭
    ws.close();
    ws = null;
  }
  
  // 重置所有状态
  currentSymbol = null;
  orderBookManager = null;
  connectionState = 'disconnected';
  reconnectAttempts = 0;
  gapCount = 0;
  resyncCount = 0;
  lastMessageTime = 0;
  lastReconnectAttemptTime = 0;
  messageTimestamps = [];
  latencyHistory = [];
  lastRttMs = 0; // (2026-11-23 review P2-7)

  sendConnectionStatus();

  log('info', 'ws', 'ws.manual_disconnect', {});
}

// ===== Worker Message Handler =====
self.onmessage = (event: MessageEvent<WorkerMessage>) => {
  const { type, payload } = event.data;

  switch (type) {
    case 'SUBSCRIBE': {
      const { symbol, token } = payload as SubscribePayload;
      authToken = token ?? null;
      pausedSymbol = symbol;
      if (paused) {
        // 暂停期间切换符号：只记目标，等 RESUME 再连。
        log('info', 'ws', 'ws.paused_subscribe_deferred', { symbol });
        break;
      }
      connect(symbol);
      break;
    }
    case 'UNSUBSCRIBE': {
      pausedSymbol = null;
      disconnect();
      break;
    }
    case 'PAUSE': {
      if (paused) break;
      paused = true;
      // 只掐连接，不忘记号：RESUME 靠 pausedSymbol 原样恢复。
      disconnect();
      log('info', 'ws', 'ws.paused', { symbol: pausedSymbol });
      break;
    }
    case 'RESUME': {
      if (!paused) break;
      paused = false;
      if (pausedSymbol) connect(pausedSymbol);
      log('info', 'ws', 'ws.resumed', { symbol: pausedSymbol });
      break;
    }
    default:
      log('warn', 'system', 'unknown_message_type', { type });
  }
};

// Initial status
sendConnectionStatus();
log('info', 'system', 'worker.initialized', {});

// 移除启动时的网络测试，减少 API 请求

