import { useState, useCallback, useEffect, useMemo } from 'react';
import { useMarketStore, selectActiveSymbol, selectMid, selectBestBid, selectBestAsk, selectDataConfidence } from '../../store/marketStore';
import { useTradingStore } from '../../store/tradingStore';
import { useWalletStore, selectBalances } from '../../store/walletStore';
import { useMarketsStore, marketCodeOfSymbol } from '../../store/marketsStore';
import { currencyDecimals } from '../../utils/money';
import { useI18n, formatMessage } from '../../i18n';
import {
  parseBaseAsset,
  stepQuantityFromMax,
  isQuantityInvalidForMarket,
  getLotQuantityError,
  computePriceBand,
  isPriceOutOfBand,
  snapPriceToMarketTick,
  computeOrderCostUsd,
  evaluateBuyingPowerTier,
  isShortSellWarning,
  formatClosedQueuedMessage,
  orderBlockToMessage,
} from '../../utils/orderValidation';
import { toast } from '../../components/Toast';
import { notification, type ToastKey } from '../../store/notificationStore';
import { Icon } from '../../components/Icon';
import { useHapticFeedback } from '../../hooks/useHapticFeedback';
import type { OrderSide, OrderType } from '../../types/trading';
import styles from './MobileOrderEntry.module.css';

interface MobileOrderEntryProps {
  side: OrderSide;
  onSideChange: (side: OrderSide) => void;
  priceFromOrderBook?: string;
  onSuccess?: () => void;
}

export function MobileOrderEntry({
  side,
  onSideChange,
  priceFromOrderBook,
  onSuccess,
}: MobileOrderEntryProps) {
  const { t } = useI18n();
  const { trigger } = useHapticFeedback();
  const [type, setType] = useState<OrderType>('limit');
  const [price, setPrice] = useState(priceFromOrderBook || '');
  const [quantity, setQuantity] = useState('');
  const [quantityPercent, setQuantityPercent] = useState(0);

  // Scalar selectors prevent orderbook L2 ticks from re-rendering the entire form.
  const orderBookSymbol = useMarketStore(selectActiveSymbol);
  const mid = useMarketStore(selectMid);
  const bestBid = useMarketStore(selectBestBid);
  const bestAsk = useMarketStore(selectBestAsk);
  const dataConfidence = useMarketStore(selectDataConfidence);
  const balances = useWalletStore(selectBalances);
  const createOrder = useTradingStore((state) => state.createOrder);
  const markets = useMarketsStore((s) => s.markets);
  const currencyOf = useMarketsStore((s) => s.currencyOf);
  const supportsFractionalFor = useMarketsStore((s) => s.supportsFractionalFor);
  const lotSizeFor = useMarketsStore((s) => s.lotSizeFor);
  const priceLimitPct = useMarketsStore((s) => s.priceLimitPctFor(orderBookSymbol ?? 'SPY'));

  const symbol = orderBookSymbol ?? 'SPY';
  const baseAsset = parseBaseAsset(symbol);
  // 币种随标的市场变化：港股 HKD、日股 JPY、A 股 CNY、加密 USD。
  const market = marketCodeOfSymbol(symbol, markets);
  const marketDef = markets.find((m) => m.code === market);
  const quoteAsset = currencyOf(symbol);
  const isForeignMarket = market !== 'US' && market !== 'CRYPTO';
  const supportsFractional = supportsFractionalFor(symbol);
  const lotSize = Math.max(1, lotSizeFor(symbol));
  const priceDecimals = marketDef?.decimals ?? 2;
  const marketClock = marketDef?.clock;
  const marketClosed = marketClock ? !marketClock.is_open : false;
  const priceBand = computePriceBand(priceLimitPct, parseFloat(mid || '0'));
  const baseBalance = balances.find(b => b.asset === symbol || b.asset === baseAsset);
  const quoteBalance = balances.find(b => b.asset === quoteAsset) || balances.find(b => b.asset === 'USD');
  // F2 (2026-11-28 GUI test): venue purchasing power — Alpaca margin ≈ 2x
  // cash (RegT); falls back to cash when the field hasn't synced yet.
  const buyingPower = useWalletStore((s) => s.brokerMetrics?.buyingPower
    ?? s.brokerMetrics?.cash
    ?? parseFloat(quoteBalance?.available || '0'));

  // Sync price from orderbook
  useEffect(() => {
    if (priceFromOrderBook) setPrice(priceFromOrderBook);
  }, [priceFromOrderBook]);

  // Auto-fill price when switching to limit
  useEffect(() => {
    if (type === 'limit' && !price && mid) {
      setPrice(side === 'buy' ? (bestAsk?.price || mid) : (bestBid?.price || mid));
    }
  }, [type, price, mid, side, bestAsk, bestBid]);

  const totalDecimals = currencyDecimals(quoteAsset, 2);

  const total = useMemo(() => {
    if (type === 'limit' && price && quantity) {
      const p = parseFloat(price);
      const q = parseFloat(quantity);
      // F7 (2026-11-28 GUI test): NaN/negative must render as $0.
      return Number.isFinite(p) && Number.isFinite(q) && p * q >= 0 ? (p * q).toFixed(totalDecimals) : '0';
    } else if (type === 'market' && quantity && mid) {
      const q = parseFloat(quantity);
      const midVal = parseFloat(mid);
      return Number.isFinite(q) && Number.isFinite(midVal) && midVal * q >= 0 ? (midVal * q).toFixed(totalDecimals) : '0';
    }
    return '0';
  }, [price, quantity, type, mid, totalDecimals]);

  const getMaxQuantity = useCallback(() => {
    if (side === 'buy' && (quoteBalance || (isForeignMarket && balances?.length)) && mid) {
      // F2：口径改为券商购买力（保证金账户 ≈ 2x cash），未同步时回退 cash。
      const usdAv = buyingPower;
      const rate = isForeignMarket ? useMarketsStore.getState().usdPerUnit(quoteAsset) : 1;
      const av = rate > 0 ? usdAv / rate : usdAv;
      const p = type === 'limit' && price ? parseFloat(price) : parseFloat(mid);
      return p > 0 ? av / p : 0;
    } else if (side === 'sell' && baseBalance) {
      return parseFloat(baseBalance.available);
    }
    return 0;
  }, [side, type, price, quoteBalance, baseBalance, mid, buyingPower, isForeignMarket, balances, quoteAsset]);

  const updateQuantityFromPercent = useCallback((pct: number) => {
    const max = getMaxQuantity();
    const stepped = stepQuantityFromMax(max, pct, { supportsFractional, lotSize });
    if (stepped !== null) {
      setQuantity(String(stepped));
      setQuantityPercent(pct);
      trigger('selection');
    }
  }, [getMaxQuantity, supportsFractional, lotSize, trigger]);

  const handleSubmit = () => {
    if (dataConfidence.level === 'stale') {
      toast.warning(t.dataConfidence?.staleDesc || 'Data is stale');
      return;
    }
    // 收盘时市价单无法成交：直接给出解释而不是让交易所报错
    if ((dataConfidence.level === 'closed' || marketClosed) && type === 'market') {
      toast.warning(t.dataConfidence?.closedDesc || 'Market closed');
      return;
    }
    // Number.isFinite guards (2026-11-23 review P2)
    const qtyNum = parseFloat(quantity);
    if (!quantity || !Number.isFinite(qtyNum) || qtyNum <= 0 || qtyNum > 1e9) {
      toast.warning(t.orderEntry?.invalidAmount || 'Invalid amount');
      return;
    }
    // 非美股且非小数市场按整手/整股交易，与桌面端共享校验逻辑。
    if (isQuantityInvalidForMarket(quantity, { supportsFractional, lotSize })) {
      toast.warning(getLotQuantityError(lotSize, t.orderEntry?.lotError));
      trigger('error');
      return;
    }
    const limitNum = price ? parseFloat(price) : NaN;
    if (type === 'limit' && (!price || !Number.isFinite(limitNum) || limitNum <= 0 || limitNum > 1e9)) {
      toast.warning(t.orderEntry?.invalidPrice || 'Invalid price');
      return;
    }
    // A 股涨跌停校验 + 港/日/A 股最小跳动对齐（与桌面端对齐）
    if (type === 'limit' && isPriceOutOfBand(price, priceBand)) {
      toast.warning(
        t.orderEntry?.priceBandError ||
          `Price outside ${priceLimitPct}% band (${priceBand!.low.toFixed(priceDecimals)}–${priceBand!.high.toFixed(priceDecimals)})`,
      );
      trigger('error');
      return;
    }
    if (isForeignMarket && type === 'limit' && price) {
      const snappedResult = snapPriceToMarketTick(
        price,
        (v) => useMarketsStore.getState().tickSizeFor(symbol, v),
        priceDecimals,
      );
      if (snappedResult) {
        setPrice(snappedResult.snapped);
        toast.warning(t.orderEntry?.tickError || `Price snapped to the ${snappedResult.tick} tick`);
        return;
      }
    }
    // F2 (2026-11-28 GUI test): tiered buying-power check, same policy as
    // the desktop OrderEntry — hard-block above buying power, warn on margin.
    const effectivePrice = type === 'limit' ? parseFloat(price) : parseFloat(mid || '0');
    const usdPerUnit = isForeignMarket ? useMarketsStore.getState().usdPerUnit(quoteAsset) : 1;
    const costUsd = computeOrderCostUsd(effectivePrice, qtyNum, isForeignMarket, usdPerUnit);
    const cashAvail = parseFloat(quoteBalance?.available || '0');
    const bpTier = evaluateBuyingPowerTier({ side, costUsd, buyingPower, cashAvailable: cashAvail });
    if (bpTier.status === 'exceeds') {
      toast.error(
        formatMessage(t.toast?.insufficientBuyingPower || '购买力不足：订单总额 {total} 超过购买力 {power}', {
          total: bpTier.totalStr,
          power: bpTier.powerStr,
        }),
      );
      return;
    }
    if (bpTier.status === 'margin') {
      toast.warning(
        formatMessage(t.toast?.marginWarning || '订单将动用保证金（总额 {total} > 现金 {cash}），成交依赖购买力 {power}', {
          total: bpTier.totalStr,
          cash: bpTier.cashStr,
          power: bpTier.powerStr,
        }),
      );
    }
    // F1 (2026-11-28 GUI test): warn on naked short, don't block.
    if (isShortSellWarning({ side, baseAvailable: baseBalance?.available, quantity: qtyNum })) {
      toast.warning(t.toast?.shortSellWarning || '卖出数量超过持仓：超出部分将做空（Alpaca 保证金账户支持，虚拟账本成交时会拒绝）');
    }

    const order = createOrder({
      symbol,
      side,
      type,
      price: type === 'limit' ? price : undefined,
      quantity,
    }, mid);

    if (order && !('blocked' in order)) {
      if (marketClosed && type === 'limit') {
        toast.warning(
          formatClosedQueuedMessage(marketClock?.next_open, marketClock?.timezone, {
            queuedForOpen: t.toast?.orderQueuedForOpen,
            queued: t.toast?.orderQueued,
          }),
          6000,
        );
      } else {
        notification.success(`order:submit:${order.clientOrderId}` as ToastKey, t.toast?.orderSubmitted || 'Order submitted');
      }
      trigger('success');
      setQuantity('');
      setQuantityPercent(0);
      onSuccess?.();
    } else if (order && 'blocked' in order) {
      toast.warning(orderBlockToMessage(order.blocked, t.orderEntry));
      trigger('error');
    } else {
      toast.error(t.orderEntry?.insufficientBalance || 'Insufficient balance');
      trigger('error');
    }
  };

  const availableBalance = side === 'buy'
    ? `${parseFloat(quoteBalance?.available ?? '0').toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${quoteAsset}`
    : `${Number(parseFloat(baseBalance?.available ?? '0').toFixed(6)).toString()} ${baseAsset}`;

  return (
    <div className={styles.container}>
      {/* Side Toggle */}
      <div className={styles.sideToggle}>
        <button
          className={`${styles.sideBtn} ${styles.buyBtn} ${side === 'buy' ? styles.active : ''}`}
          onClick={() => onSideChange('buy')}
        >
          {t.orderEntry?.buy || 'Buy'}
        </button>
        <button
          className={`${styles.sideBtn} ${styles.sellBtn} ${side === 'sell' ? styles.active : ''}`}
          onClick={() => onSideChange('sell')}
        >
          {t.orderEntry?.sell || 'Sell'}
        </button>
      </div>

      {/* Type Toggle */}
      <div className={styles.typeToggle}>
        <button
          className={`${styles.typeBtn} ${type === 'limit' ? styles.active : ''}`}
          onClick={() => setType('limit')}
        >
          {t.orderEntry?.limit || 'Limit'}
        </button>
        <button
          className={`${styles.typeBtn} ${type === 'market' ? styles.active : ''}`}
          onClick={() => setType('market')}
        >
          {t.orderEntry?.market || 'Market'}
        </button>
      </div>

      {/* Price Input */}
      {type === 'limit' && (
        <div className={styles.inputGroup}>
          <label className={styles.label}>{t.orderEntry?.price || 'Price'}</label>
          <div className={styles.inputWrapper}>
            <input
              type="text"
              inputMode="decimal"
              className={styles.input}
              value={price}
              onChange={(e) => setPrice(e.target.value)}
              placeholder="0.00"
            />
            <span className={styles.inputSuffix}>{quoteAsset}</span>
          </div>
          <div className={styles.quickPriceRow}>
            <button
              className={styles.quickPriceBtn}
              onClick={() => bestBid && setPrice(bestBid.price)}
            >
              Bid
            </button>
            <button
              className={styles.quickPriceBtn}
              onClick={() => mid && setPrice(mid)}
            >
              Mid
            </button>
            <button
              className={styles.quickPriceBtn}
              onClick={() => bestAsk && setPrice(bestAsk.price)}
            >
              Ask
            </button>
          </div>
        </div>
      )}

      {/* Quantity Input */}
      <div className={styles.inputGroup}>
        <div className={styles.labelRow}>
          <label className={styles.label}>{t.orderEntry?.amount || 'Amount'}</label>
          <span className={styles.availableHint}>
            {t.orderEntry?.available || 'Available'}: {availableBalance}
          </span>
        </div>
        <div className={styles.inputWrapper}>
          <input
            type="text"
            inputMode="decimal"
            className={styles.input}
            value={quantity}
            onChange={(e) => {
              setQuantity(e.target.value);
              const val = parseFloat(e.target.value);
              const max = getMaxQuantity();
              if (!isNaN(val) && max > 0) {
                setQuantityPercent(Math.min(100, Math.max(0, (val / max) * 100)));
              } else {
                setQuantityPercent(0);
              }
            }}
            placeholder="0.00"
          />
          <span className={styles.inputSuffix}>{baseAsset}</span>
        </div>

        {/* Quantity Slider */}
        <div className={styles.sliderContainer}>
          <div className={styles.sliderWrapper}>
            <div className={styles.sliderSteps}>
              {[0, 25, 50, 75, 100].map(step => (
                <div 
                  key={step} 
                  className={`${styles.sliderStep} ${quantityPercent >= step ? styles.active : ''}`}
                  style={{ left: `${step}%` }}
                />
              ))}
            </div>
            <div 
              className={styles.sliderTrack} 
              style={{ width: `${quantityPercent}%` }}
            />
            <input
              type="range"
              min="0"
              max="100"
              step="1"
              value={quantityPercent}
              onChange={(e) => updateQuantityFromPercent(parseInt(e.target.value))}
              className={styles.slider}
            />
          </div>
          <div className={styles.percentRow}>
            {[0, 25, 50, 75, 100].map((pct) => (
              <span
                key={pct}
                className={`${styles.percentLabel} ${Math.round(quantityPercent) === pct ? styles.active : ''}`}
                onClick={() => updateQuantityFromPercent(pct)}
              >
                {pct}%
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* Total */}
      <div className={styles.totalRow}>
        <span className={styles.totalLabel}>{t.orderEntry?.total || 'Total'}</span>
        <span className={`${styles.totalValue} tabular-nums`}>
          ≈ {total} {quoteAsset}
        </span>
      </div>

      {/* Data Confidence Warning */}
      {dataConfidence.level !== 'live' && (
        <div className={`${styles.warning} ${styles[dataConfidence.level]}`}>
          <Icon name="alert-triangle" size="sm" />
          <span>{dataConfidence.reason}</span>
        </div>
      )}

      {/* Submit Button */}
      <button
        className={`${styles.submitBtn} ${side === 'buy' ? styles.buySubmit : styles.sellSubmit}`}
        onClick={handleSubmit}
        disabled={
          dataConfidence.level === 'stale' ||
          ((dataConfidence.level === 'closed' || marketClosed) && type === 'market') ||
          !quantity ||
          isQuantityInvalidForMarket(quantity, { supportsFractional, lotSize }) ||
          (type === 'limit' && isPriceOutOfBand(price, priceBand))
        }
      >
        {side === 'buy'
          ? formatMessage(t.orderEntry?.placeBuyOrder || 'Buy {symbol}', { symbol: baseAsset })
          : formatMessage(t.orderEntry?.placeSellOrder || 'Sell {symbol}', { symbol: baseAsset })
        }
      </button>
    </div>
  );
}

