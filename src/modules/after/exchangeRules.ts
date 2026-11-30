/**
 * Exchange rules — which reasons a product type allows, and what each reason offers as the replacement.
 * Pure (no database), shared by the customer form, the owner's screen and the bot; unit-tested.
 *
 *   mode "variant"  → the same product in another size / colour / volume (in stock)
 *   mode "same"     → the identical item again (defect, damaged bottle)
 *   mode "product"  → another product from the same category (wrong scent, wrong item)
 *   mode "manual"   → nothing automatic; the owner decides (other)
 */
import type { ProductKind } from '@prisma/client';

export type ExchangeMode = 'variant' | 'same' | 'product' | 'manual';

export const REASONS: Record<string, { label: string; mode: ExchangeMode; free: boolean }> = {
  too_small: { label: 'Too small', mode: 'variant', free: false },
  too_big: { label: 'Too big', mode: 'variant', free: false },
  other_size: { label: 'Different size (ml)', mode: 'variant', free: false },
  wrong_scent: { label: 'Wrong scent', mode: 'product', free: false },
  wrong_item: { label: 'Wrong item', mode: 'product', free: false },
  damaged_bottle: { label: 'Damaged bottle / leak', mode: 'same', free: true },
  defect: { label: 'Defect / damage', mode: 'same', free: true },
  other: { label: 'Other', mode: 'manual', free: false },
};
export type ReasonId = keyof typeof REASONS;
export const REASON_IDS = Object.keys(REASONS) as [ReasonId, ...ReasonId[]];

export const REASONS_BY_KIND: Record<ProductKind, ReasonId[]> = {
  APPAREL: ['too_small', 'too_big', 'defect', 'other'],
  FOOTWEAR: ['too_small', 'too_big', 'defect', 'other'],
  FRAGRANCE: ['wrong_scent', 'other_size', 'damaged_bottle', 'other'],
  ACCESSORY: ['wrong_item', 'defect', 'other'],
};

export const modeOf = (reason: string): ExchangeMode => REASONS[reason]?.mode ?? 'manual';
export const reasonLabel = (reason: string) => REASONS[reason]?.label ?? reason;
export const reasonAllowed = (kind: ProductKind, reason: string) => (REASONS_BY_KIND[kind] as string[]).includes(reason);

/** One item of a request, as stored in ExchangeRequest.items (JSON). Old requests have no per-item reason. */
export interface ExItem {
  orderItemId: string;
  name: string;
  size: string;
  color?: string;
  /** per-item reason (falls back to the request's reason for older requests) */
  reason?: string;
  /** what the customer would like (variant id), when the mode offers a choice */
  wantVariantId?: string | null;
  wantSize?: string | null;
  wantName?: string | null;
}

export const itemReason = (it: ExItem, requestReason: string) => it.reason ?? requestReason;

/**
 * Re-delivery fee from Settings. Free when every item is a shop fault (defect / damaged bottle) or for
 * shop pickup. Percent is of the items being exchanged (what the customer paid for them), capped at 100 %.
 */
export function defaultExchangeFee(
  s: { exchangeFeeType: string; exchangeFeeValue: number },
  opts: { reasons: string[]; exchangedValue: number; pickup: boolean },
): number {
  if (opts.pickup) return 0;
  if (opts.reasons.length && opts.reasons.every((r) => REASONS[r]?.free)) return 0;
  if (s.exchangeFeeType === 'fixed') return Math.max(0, Math.round(s.exchangeFeeValue));
  if (s.exchangeFeeType === 'percent') return Math.max(0, Math.round((opts.exchangedValue * Math.min(100, s.exchangeFeeValue)) / 100));
  return 0;
}

/** The customer pays the difference when the replacement costs more; a cheaper one is never refunded here. */
export const priceDifference = (paidUnit: number, newUnit: number, qty: number) => Math.max(0, newUnit - paidUnit) * qty;

/** Damage charge suggested to a driver from the shop's rate (percent of the returned item's paid price, capped at 100 %). */
export function suggestedDamageFee(s: { damageFeeType: string; damageFeeValue: number }, returnedValue: number): number {
  if (s.damageFeeValue <= 0) return 0;
  if (s.damageFeeType === 'percent') return Math.round((returnedValue * Math.min(100, s.damageFeeValue)) / 100);
  return Math.round(s.damageFeeValue);
}
