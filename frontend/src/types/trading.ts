// ===== 仿真交易类型 =====

export type OrderStatus =
  | 'pending'      // 本地创建，未提交
  | 'submitted'    // 已提交到仿真引擎
  | 'open'         // 挂单中
  | 'partial'      // 部分成交
  | 'filled'       // 完全成交
  | 'cancelled'    // 已撤销
  | 'rejected'     // 被拒绝（余额不足等）
  | 'triggered'    // 条件单触发
  | 'expired';     // 已过期

export type OrderSide = 'buy' | 'sell';

export type OrderType =
  | 'limit'
  | 'market'
  | 'stop_limit'
  | 'take_profit_limit'
  | 'trailing_stop'
  | 'stop_market'
  | 'take_profit_market';

export type TriggerDirection = 'above' | 'below' | 'up' | 'down';
export type TrailingType = 'percent' | 'absolute' | 'rate' | 'distance';

export interface PaperOrder {
  clientOrderId: string;   // 客户端生成的UUID
  symbol: string;
  side: OrderSide;
  type: OrderType;
  price: string | null;    // 限价单必填，市价单为null
  quantity: string;        // 下单数量
  filledQty: string;       // 已成交数量
  avgPrice: string;        // 平均成交价格
  status: OrderStatus;
  createdAt: number;
  updatedAt: number;
  fills: Fill[];           // 成交明细
  rejectReason?: string;   // 拒绝原因
  takeProfitPrice?: string; // 止盈触发价
  stopLossPrice?: string;   // 止损触发价
  triggerPrice?: string;
  triggerDirection?: TriggerDirection;
  isTriggered?: boolean;
  triggeredAt?: number;
  isOcoOrder?: boolean;
  ocoGroupId?: string;
  ocoLinkedOrderId?: string;
  backendId?: string;
  /** 计价币种（USD/HKD/JPY/CNY）；金额列据此显示，不假设全部为美元。 */
  currency?: string;
  frozenAmount?: string;
  frozenAsset?: string;
  trailingActivationPrice?: string;
  trailingHighestPrice?: string;
  trailingLowestPrice?: string;
  trailingType?: TrailingType;
  trailingValue?: string;
  trailingStopPrice?: string;
  source?: 'human' | 'ai';
  aiKeyId?: string;
  aiProposalId?: string;
  aiReason?: string;
}

export interface Fill {
  fillId: string;
  price: string;
  quantity: string;
  fee: string;             // 手续费（模拟 0.1%）
  feeAsset: string;        // 手续费币种
  time: number;
  triggerTradeId?: string; // 触发成交的市场 Trade ID
}

export interface Position {
  symbol: string;
  side: 'long' | 'flat';   // 仅支持现货多头，不支持做空（无借币机制）
  quantity: string;        // 持仓数量（base asset）
  avgEntryPrice: string;   // 平均开仓价格
  unrealizedPnl: string;   // 未实现盈亏（基于 mid 价格）
  realizedPnl: string;     // 已实现盈亏（卖出时结算）
  updatedAt: number;
  takeProfitPrice?: string; // 止盈价
  stopLossPrice?: string;   // 止损价
  /** 所属市场与计价币种：金额列据此显示 HK$/¥/CN¥。 */
  market?: string;
  currency?: string;
  /** 券商快照里该标的的最近成交价（已折算为本地货币计价）。 */
  currentPrice?: string;
  /** 持仓市值 = quantity × currentPrice，计价币种为 currency。 */
  marketValue?: string;
  /** 同一市值折算成 USD；跨市场汇总时用它。 */
  marketValueUsd?: string;
  /** 未实现盈亏折算成 USD。 */
  unrealizedPnlUsd?: string;
}

export interface AccountBalance {
  asset: string;           // 币种，如 "USD", "BTC"
  free: string;            // 可用余额
  locked: string;          // 冻结余额（挂单占用）
  total: string;           // 总余额 = free + locked
}

export interface CreateOCOParams {
  symbol: string;
  side: OrderSide;
  quantity: string;
  limitPrice: string;
  stopPrice: string;
  stopLimitPrice: string;
}

export interface CreateTrailingStopParams {
  symbol: string;
  side: OrderSide;
  quantity: string;
  trailingType: TrailingType;
  trailingValue: string;
  activationPrice?: string;
}

export interface OCOOrder {
  ocoGroupId: string;
  symbol: string;
  side: OrderSide;
  quantity: string;
  limitPrice: string;
  stopPrice: string;
  stopLimitPrice: string;
  status: 'active' | 'triggered' | 'cancelled' | 'filled' | 'partially_filled';
  limitOrderId: string;
  stopOrderId: string;
  createdAt: number;
  updatedAt: number;
}

// ===== 订单状态机有效转换 =====

export const VALID_ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ['submitted', 'cancelled'],
  submitted: ['open', 'rejected'],
  open: ['partial', 'filled', 'cancelled'],
  partial: ['filled', 'cancelled'],
  filled: [],
  cancelled: [],
  rejected: [],
  triggered: ['open', 'partial', 'filled', 'cancelled'],
  expired: [],
};

// ===== 订单 UI 约束 =====

export interface OrderUIConstraints {
  canCancel: boolean;
  canModify: boolean;
  displayStyle: 'pending' | 'processing' | 'active' | 'success' | 'cancelled' | 'error';
}

export const ORDER_UI_CONSTRAINTS: Record<OrderStatus, OrderUIConstraints> = {
  pending: { canCancel: true, canModify: true, displayStyle: 'pending' },
  submitted: { canCancel: false, canModify: false, displayStyle: 'processing' },
  open: { canCancel: true, canModify: false, displayStyle: 'active' },
  partial: { canCancel: true, canModify: false, displayStyle: 'active' },
  filled: { canCancel: false, canModify: false, displayStyle: 'success' },
  cancelled: { canCancel: false, canModify: false, displayStyle: 'cancelled' },
  rejected: { canCancel: false, canModify: false, displayStyle: 'error' },
  triggered: { canCancel: true, canModify: false, displayStyle: 'active' },
  expired: { canCancel: false, canModify: false, displayStyle: 'cancelled' },
};
