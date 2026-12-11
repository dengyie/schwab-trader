import { describe, it, expect } from 'vitest';
import {
  parseBaseAsset,
  stepQuantityFromMax,
  isQuantityInvalidForMarket,
  computePriceBand,
  isPriceOutOfBand,
  snapPriceToMarketTick,
  computeOrderCostUsd,
  evaluateBuyingPowerTier,
  isShortSellWarning,
  orderBlockToMessage,
} from './orderValidation';

describe('orderValidation utilities', () => {
  it('extracts base asset cleanly across US/Crypto/Foreign symbols', () => {
    expect(parseBaseAsset('BTC-USD')).toBe('BTC');
    expect(parseBaseAsset('ETH/USDT')).toBe('ETH');
    expect(parseBaseAsset('NVDA')).toBe('NVDA');
    expect(parseBaseAsset('0700.HK')).toBe('0700.HK');
  });

  it('steps quantities for fractional vs whole/lot markets', () => {
    expect(stepQuantityFromMax(2, 50, { supportsFractional: true, lotSize: 1 })).toBe(1);
    expect(stepQuantityFromMax(0.25, 50, { supportsFractional: true, lotSize: 1 })).toBe(0.125);
    expect(stepQuantityFromMax(350, 50, { supportsFractional: false, lotSize: 100 })).toBe(100);
    expect(stepQuantityFromMax(90, 50, { supportsFractional: false, lotSize: 100 })).toBeNull();
  });

  it('validates whole-share and lot-size constraints', () => {
    expect(isQuantityInvalidForMarket('0.5', { supportsFractional: true, lotSize: 1 })).toBe(false);
    expect(isQuantityInvalidForMarket('0.5', { supportsFractional: false, lotSize: 1 })).toBe(true);
    expect(isQuantityInvalidForMarket('150', { supportsFractional: false, lotSize: 100 })).toBe(true);
    expect(isQuantityInvalidForMarket('200', { supportsFractional: false, lotSize: 100 })).toBe(false);
  });

  it('checks price bands and snaps foreign ticks', () => {
    const band = computePriceBand(10, 100);
    expect(band).not.toBeNull();
    expect(band!.low).toBeCloseTo(90);
    expect(band!.high).toBeCloseTo(110);
    expect(isPriceOutOfBand('89.9', band)).toBe(true);
    expect(isPriceOutOfBand('110', band)).toBe(false);

    const snapped = snapPriceToMarketTick('350.03', () => 0.2, 2);
    expect(snapped).toEqual({ snapped: '350.00', tick: 0.2 });
    expect(snapPriceToMarketTick('350.20', () => 0.2, 2)).toBeNull();
  });

  it('evaluates tiered buying power and short-sell warnings', () => {
    const usdCost = computeOrderCostUsd(400, 100, true, 0.13);
    expect(usdCost).toBeCloseTo(5200);

    expect(
      evaluateBuyingPowerTier({ side: 'buy', costUsd: 500, buyingPower: 2000, cashAvailable: 1000 })
    ).toEqual({ status: 'ok' });

    expect(
      evaluateBuyingPowerTier({ side: 'buy', costUsd: 1500, buyingPower: 2000, cashAvailable: 1000 })
    ).toMatchObject({ status: 'margin', totalStr: '$1500.00', cashStr: '$1000.00' });

    expect(
      evaluateBuyingPowerTier({ side: 'buy', costUsd: 2500, buyingPower: 2000, cashAvailable: 1000 })
    ).toMatchObject({ status: 'exceeds', totalStr: '$2500.00', powerStr: '$2000.00' });

    expect(isShortSellWarning({ side: 'sell', baseAvailable: '5', quantity: 6 })).toBe(true);
    expect(isShortSellWarning({ side: 'sell', baseAvailable: '5', quantity: 5 })).toBe(false);
    expect(isShortSellWarning({ side: 'buy', baseAvailable: '5', quantity: 6 })).toBe(false);
  });

  it('maps blocked order reasons accurately', () => {
    expect(
      orderBlockToMessage('invalid_params', { invalidPrice: 'Bad price', invalidAmount: 'Bad qty' })
    ).toBe('Bad price');
    expect(
      orderBlockToMessage('markets_loading', { marketsLoading: 'Markets loading' })
    ).toBe('Markets loading');
    expect(orderBlockToMessage('unknown', { invalidAmount: 'Fallback qty' })).toBe('Fallback qty');
  });
});
