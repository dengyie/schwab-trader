import { roundToTick } from './money';
import { formatClockMoment } from './timeFormat';
import { formatMessage } from '../i18n';
import type { OrderSide } from '../types/trading';

export interface PriceBand {
  low: number;
  high: number;
}

export interface MarketLotPolicy {
  supportsFractional: boolean;
  lotSize: number;
}

export type BuyingPowerTier =
  | { status: 'ok' }
  | { status: 'margin'; totalStr: string; cashStr: string; powerStr: string }
  | { status: 'exceeds'; totalStr: string; powerStr: string };

/**
 * Strip standard quote suffixes from spot/crypto symbols (`BTC-USD` -> `BTC`).
 */
export function parseBaseAsset(symbol: string): string {
  return symbol
    .replace(/-(USD|USDT|USDC|BTC|ETH)$/i, '')
    .replace(/\/(USD|USDT|USDC)$/i, '')
    .replace(/USDT$/i, '');
}

/**
 * Compute stepped order quantity from a percentage of max affordable/held size.
 */
export function stepQuantityFromMax(
  max: number,
  pct: number,
  policy: MarketLotPolicy
): number | null {
  if (!Number.isFinite(max) || max <= 0 || !Number.isFinite(pct) || pct <= 0) {
    return null;
  }
  const raw = (max * pct) / 100;
  if (policy.supportsFractional) {
    const dec = raw >= 10 ? 3 : raw >= 0.1 ? 4 : 6;
    const stepped = Number(raw.toFixed(dec));
    return stepped > 0 ? stepped : null;
  }
  const lot = Math.max(1, policy.lotSize);
  const stepped = Math.floor(raw / lot) * lot;
  return stepped > 0 ? stepped : null;
}

/**
 * Non-fractional markets require integer shares and lot-size multiples (HK/JP/CN).
 */
export function isQuantityInvalidForMarket(value: string, policy: MarketLotPolicy): boolean {
  if (!value) return false;
  const q = parseFloat(value);
  if (!(q > 0) || !Number.isFinite(q)) return false;
  if (policy.supportsFractional) return false;
  if (Math.abs(q - Math.round(q)) > 1e-9) return true;
  const lot = Math.max(1, policy.lotSize);
  if (lot > 1) {
    return Math.abs(q / lot - Math.round(q / lot)) > 1e-9;
  }
  return false;
}

export function getLotQuantityError(lotSize: number, lotErrorText?: string): string {
  return lotSize > 1
    ? lotErrorText || `Quantity must be a multiple of ${lotSize}`
    : 'Order quantity must be a whole number of shares';
}

export function computePriceBand(
  priceLimitPct: number | undefined | null,
  refMid: number
): PriceBand | null {
  if (!priceLimitPct || !Number.isFinite(refMid) || refMid <= 0) return null;
  const pct = priceLimitPct / 100;
  return { low: refMid * (1 - pct), high: refMid * (1 + pct) };
}

export function isPriceOutOfBand(value: string, band: PriceBand | null): boolean {
  if (!band || !value) return false;
  const p = parseFloat(value);
  if (!Number.isFinite(p) || p <= 0) return false;
  return p < band.low - 1e-9 || p > band.high + 1e-9;
}

/**
 * Return snapped decimal price string when a foreign-market price violates the tick ladder.
 */
export function snapPriceToMarketTick(
  priceStr: string,
  tickFor: (value: number) => number,
  priceDecimals: number
): { snapped: string; tick: number } | null {
  if (!priceStr) return null;
  const p = parseFloat(priceStr);
  if (!Number.isFinite(p) || p <= 0) return null;
  const tick = tickFor(p);
  if (!Number.isFinite(tick) || tick <= 0) return null;
  const rounded = roundToTick(p, tick);
  if (Math.abs(rounded - p) <= 1e-9) return null;
  const tickDec = Math.max(priceDecimals, (String(tick).split('.')[1] || '').length);
  return { snapped: rounded.toFixed(tickDec), tick };
}

export function computeOrderCostUsd(
  effectivePrice: number,
  quantity: number,
  isForeignMarket: boolean,
  usdPerUnit: number
): number {
  if (!Number.isFinite(effectivePrice) || !Number.isFinite(quantity)) return 0;
  if (effectivePrice <= 0 || quantity <= 0) return 0;
  const fx = isForeignMarket && Number.isFinite(usdPerUnit) && usdPerUnit > 0 ? usdPerUnit : 1;
  return effectivePrice * quantity * fx;
}

export function evaluateBuyingPowerTier(params: {
  side: OrderSide;
  costUsd: number;
  buyingPower: number;
  cashAvailable: number;
}): BuyingPowerTier {
  const { side, costUsd, buyingPower, cashAvailable } = params;
  if (side !== 'buy' || !(costUsd > 0)) return { status: 'ok' };
  const totalStr = `$${costUsd.toFixed(2)}`;
  const powerStr = `$${buyingPower.toFixed(2)}`;
  if (costUsd > buyingPower + 1e-6) {
    return { status: 'exceeds', totalStr, powerStr };
  }
  if (costUsd > cashAvailable + 1e-6) {
    return { status: 'margin', totalStr, cashStr: `$${cashAvailable.toFixed(2)}`, powerStr };
  }
  return { status: 'ok' };
}

export function isShortSellWarning(params: {
  side: OrderSide;
  baseAvailable?: string | number | null;
  quantity: number;
}): boolean {
  const { side, baseAvailable, quantity } = params;
  if (side !== 'sell' || baseAvailable == null || baseAvailable === '') return false;
  const held = typeof baseAvailable === 'number' ? baseAvailable : parseFloat(baseAvailable);
  if (!Number.isFinite(held) || !Number.isFinite(quantity)) return false;
  return quantity > held + 1e-9;
}

export function formatClosedQueuedMessage(
  nextOpen: string | undefined | null,
  timezone: string | undefined | null,
  templates: { queuedForOpen?: string; queued?: string }
): string {
  const formatted = formatClockMoment(nextOpen, timezone ?? undefined);
  if (formatted) {
    return formatMessage(
      templates.queuedForOpen || '订单已提交，将在下次开盘后生效：{time}',
      { time: formatted }
    );
  }
  return templates.queued || '订单已提交，将在下次开盘后生效';
}

export interface OrderBlockMessages {
  resyncingBlock?: string;
  invalidAmount?: string;
  invalidPrice?: string;
  invalidTriggerPrice?: string;
  lotError?: string;
  marketsLoading?: string;
}

export function orderBlockToMessage(
  blockedCode: string,
  messages?: OrderBlockMessages
): string {
  const blockMap: Record<string, string | undefined> = {
    data_confidence: messages?.resyncingBlock,
    invalid_quantity: messages?.invalidAmount,
    invalid_params: messages?.invalidPrice,
    missing_price: messages?.invalidPrice,
    missing_trigger: messages?.invalidTriggerPrice,
    lot_floor_zero: messages?.lotError,
    markets_loading: messages?.marketsLoading,
  };
  return blockMap[blockedCode] || messages?.invalidAmount || 'Order could not be created';
}
