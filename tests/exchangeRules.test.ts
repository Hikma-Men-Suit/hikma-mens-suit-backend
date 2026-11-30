import { describe, expect, it } from 'vitest';
import { defaultExchangeFee, modeOf, priceDifference, reasonAllowed, REASONS_BY_KIND, suggestedDamageFee } from '../src/modules/after/exchangeRules';

describe('exchange rules', () => {
  it('offers reasons that fit the product type', () => {
    expect(REASONS_BY_KIND.APPAREL).toContain('too_small');
    expect(REASONS_BY_KIND.FRAGRANCE).toContain('wrong_scent');
    expect(REASONS_BY_KIND.FRAGRANCE).not.toContain('too_small');
    expect(reasonAllowed('FOOTWEAR', 'wrong_scent')).toBe(false);
    expect(reasonAllowed('ACCESSORY', 'wrong_item')).toBe(true);
  });

  it('maps each reason to what is offered', () => {
    expect(modeOf('too_big')).toBe('variant');
    expect(modeOf('other_size')).toBe('variant');
    expect(modeOf('wrong_scent')).toBe('product');
    expect(modeOf('defect')).toBe('same');
    expect(modeOf('other')).toBe('manual');
    expect(modeOf('nonsense')).toBe('manual');
  });

  it('computes the re-delivery fee from settings', () => {
    const fixed = { exchangeFeeType: 'fixed', exchangeFeeValue: 150 };
    const pct = { exchangeFeeType: 'percent', exchangeFeeValue: 10 };
    expect(defaultExchangeFee(fixed, { reasons: ['too_small'], exchangedValue: 4000, pickup: false })).toBe(150);
    expect(defaultExchangeFee(pct, { reasons: ['too_small'], exchangedValue: 4000, pickup: false })).toBe(400);
    // shop's fault → free; pickup → free
    expect(defaultExchangeFee(fixed, { reasons: ['defect'], exchangedValue: 4000, pickup: false })).toBe(0);
    expect(defaultExchangeFee(fixed, { reasons: ['defect', 'too_big'], exchangedValue: 4000, pickup: false })).toBe(150);
    expect(defaultExchangeFee(fixed, { reasons: ['too_small'], exchangedValue: 4000, pickup: true })).toBe(0);
    // percent capped at 100 %
    expect(defaultExchangeFee({ exchangeFeeType: 'percent', exchangeFeeValue: 5000 }, { reasons: ['too_small'], exchangedValue: 4000, pickup: false })).toBe(4000);
    expect(defaultExchangeFee({ exchangeFeeType: 'free', exchangeFeeValue: 99 }, { reasons: ['too_small'], exchangedValue: 4000, pickup: false })).toBe(0);
  });

  it('charges only a positive price difference', () => {
    expect(priceDifference(4000, 5500, 1)).toBe(1500);
    expect(priceDifference(4000, 3000, 2)).toBe(0);
    expect(priceDifference(4000, 4500, 2)).toBe(1000);
  });

  it('suggests a damage fee from the shop rate', () => {
    expect(suggestedDamageFee({ damageFeeType: 'fixed', damageFeeValue: 300 }, 4000)).toBe(300);
    expect(suggestedDamageFee({ damageFeeType: 'percent', damageFeeValue: 25 }, 4000)).toBe(1000);
    expect(suggestedDamageFee({ damageFeeType: 'percent', damageFeeValue: 900 }, 4000)).toBe(4000);
    expect(suggestedDamageFee({ damageFeeType: 'fixed', damageFeeValue: 0 }, 4000)).toBe(0);
  });
});
