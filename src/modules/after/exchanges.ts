/**
 * Exchanges — a received item the customer wants changed, within Settings.exchangeDays.
 *
 * Flow (one linked REPLACEMENT order, never editing the delivered one — its items, prices, payment and
 * delivery code are history):
 *   1. Customer picks items; per item the reasons fit the product type (exchangeRules.ts) and the form
 *      offers what that reason means: another size, the same item, another product of the category.
 *   2. Owner (Care → Exchanges, or one tap in the bot) sends the replacement → that IS the approval:
 *      stock is reserved and a replacement order `<order>-EX` is created in PACKING, with the re-delivery
 *      fee (Settings, overridable per exchange) + any price difference. Delivery is exactly like a new
 *      order (driver list, statuses, the customer's code, driver cash, rating).
 *      Or: decline with a reason, or resolve without a replacement (other).
 *   3. When the replacement is delivered the driver confirms the old item: good / damaged (photo) /
 *      not returned (delivery/exchangeReturn.ts). Pickups / missed answers: the owner sets it in Care.
 *   4. Good → Restock (once). Damaged / not returned → damage charge: set by the owner, or by the driver
 *      from the shop rate. Trusted drivers may collect cash (driver cash record); otherwise the customer
 *      pays digitally on the order page — auto-verified that the amount matches, or the owner confirms.
 *   5. Restocked, or damage paid / waived → the exchange is done (customer told).
 */
import { Router } from 'express';
import { InlineKeyboard } from 'grammy';
import { z } from 'zod';
import type { ExchangeRequest, Prisma } from '@prisma/client';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { ah, badRequest, conflict, notFound } from '../../lib/http';
import { imageUrls } from '../../lib/storage';
import { limiter } from '../../middleware/rateLimit';
import { requireAuth, requireStaff } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { getSettings } from '../settings/settings.service';
import { canAutoVerify, verifyTransaction } from '../payments/shegerpay';
import { bot, shopUrl } from '../telegram/bot';
import { birr, escapeHtml } from '../telegram/media';
import {
  defaultExchangeFee,
  itemReason,
  modeOf,
  priceDifference,
  REASON_IDS,
  REASONS,
  REASONS_BY_KIND,
  reasonAllowed,
  reasonLabel,
  suggestedDamageFee,
  type ExchangeMode,
  type ExItem,
} from './exchangeRules';

const RECEIVED = ['DELIVERED', 'PICKED_UP'] as const;
const OPEN_STATUSES = ['requested', 'approved'];

// ─── Helpers ─────────────────────────────────────────────

const hasAddress = (o: { deliveryOptionId: string; area: string | null; lat: number | null; landmark: string | null }) =>
  o.deliveryOptionId !== 'pickup' && Boolean(o.area || o.lat || o.landmark);

async function tellCustomer(ex: { userId: string }, orderNumber: string, en: string, am: string) {
  if (!bot) return;
  const u = await prisma.user.findUnique({ where: { id: ex.userId }, select: { telegramId: true, languageCode: true } });
  if (!u?.telegramId) return;
  await bot.api
    .sendMessage(u.telegramId.toString(), u.languageCode === 'am' ? am : en, {
      parse_mode: 'HTML',
      reply_markup: new InlineKeyboard().webApp(u.languageCode === 'am' ? '📦  ትዕዛዝ' : '📦  Order', shopUrl(`/orders/${orderNumber}`)),
    })
    .catch(() => undefined);
}

async function tellShop(text: string, kb?: InlineKeyboard) {
  if (!bot) return;
  const s = await prisma.settings.findUnique({ where: { id: 'default' } });
  if (s?.adminChatId) await bot.api.sendMessage(s.adminChatId, text, { parse_mode: 'HTML', ...(kb ? { reply_markup: kb } : {}) }).catch(() => undefined);
}

/** When the order was received (last status change to delivered / picked up). */
async function receivedAt(orderId: string) {
  const ev = await prisma.orderEvent.findFirst({
    where: { orderId, type: { in: ['status_delivered', 'status_picked_up', 'counter_sale'] } },
    orderBy: { createdAt: 'desc' },
  });
  return ev?.createdAt ?? null;
}

type ExWithOrder = ExchangeRequest & { order: { orderNumber: string } };

/** Customer view: status, what's happening, what (if anything) they need to do. */
async function customerView(e: ExWithOrder) {
  const repl = e.replacementOrderId ? await prisma.order.findUnique({ where: { id: e.replacementOrderId }, select: { orderNumber: true, status: true, total: true } }) : null;
  return {
    id: e.id,
    status: e.status,
    reason: e.reason,
    items: e.items as unknown as ExItem[],
    note: e.note,
    staffNote: e.staffNote,
    resolution: e.resolution,
    replacement: repl,
    returnStatus: e.returnStatus,
    damage: e.damageStatus === 'none' ? null : { status: e.damageStatus, fee: e.damageFee, note: e.damageNote, payMethod: e.damagePayMethod },
    createdAt: e.createdAt,
  };
}

// ─── Completion / hooks called by the order flow ─────────

/** Done when the replacement arrived and the old item is settled (restocked, or its damage paid / waived). */
export async function maybeCompleteExchange(exchangeId: string) {
  const ex = await prisma.exchangeRequest.findUnique({ where: { id: exchangeId }, include: { order: { select: { orderNumber: true } } } });
  if (!ex || ex.status !== 'approved' || !ex.replacementOrderId) return;
  const repl = await prisma.order.findUnique({ where: { id: ex.replacementOrderId }, select: { status: true } });
  if (!repl || !(RECEIVED as readonly string[]).includes(repl.status)) return;
  const settled =
    ex.returnStatus === 'restocked' || (['returned_damaged', 'not_returned'].includes(ex.returnStatus) && ['paid', 'waived'].includes(ex.damageStatus));
  if (!settled) return;
  const res = await prisma.exchangeRequest.updateMany({ where: { id: ex.id, status: 'approved' }, data: { status: 'done' } });
  if (!res.count) return;
  await prisma.orderEvent.create({ data: { orderId: ex.orderId, type: 'exchange_done', message: 'Exchange completed' } });
  await tellCustomer(ex, ex.order.orderNumber, `🔁 Your exchange for ${ex.order.orderNumber} is complete. Thank you!`, `🔁 የ${ex.order.orderNumber} ልውውጥ ተጠናቋል። እናመሰግናለን!`);
}

/** The replacement order was cancelled → the exchange goes back to "requested" so it can be prepared again. */
export async function onReplacementCancelled(orderId: string) {
  const ex = await prisma.exchangeRequest.findFirst({ where: { replacementOrderId: orderId, status: 'approved' } });
  if (!ex) return;
  await prisma.exchangeRequest.update({
    where: { id: ex.id },
    data: { status: 'requested', replacementOrderId: null, resolution: null, deliveryFee: null, priceDifference: 0 },
  });
  await prisma.orderEvent.create({ data: { orderId: ex.orderId, type: 'exchange_reopened', message: 'Replacement cancelled — exchange open again' } });
}

// ─── Prepare (owner screen + bot one-tap share this) ─────

export interface PrepareInput {
  items: { orderItemId: string; variantId: string }[];
  delivery: 'driver' | 'pickup';
  deliveryFee?: number;
  note?: string;
}

export async function prepareExchange(exchangeId: string, input: PrepareInput, actorId: string | null) {
  const ex = await prisma.exchangeRequest.findUnique({ where: { id: exchangeId }, include: { order: { include: { items: true } } } });
  if (!ex) throw notFound('Exchange not found');
  if (ex.status !== 'requested') throw conflict(ex.status === 'approved' ? 'The replacement is already on its way' : 'This exchange is closed', 'STALE');
  const o = ex.order;
  if (input.delivery === 'driver' && !hasAddress(o)) throw conflict('The original order has no delivery address — choose shop pickup', 'NO_ADDRESS');
  const exItems = ex.items as unknown as ExItem[];
  const settings = await getSettings();

  // Validate the picks: each replaces one requested item, within what its reason allows
  const picks = await Promise.all(
    input.items.map(async (p) => {
      const oi = o.items.find((x) => x.id === p.orderItemId);
      const it = exItems.find((x) => x.orderItemId === p.orderItemId);
      if (!oi || !it) throw badRequest('Pick replacements for the requested items', 'ITEM');
      const v = await prisma.productVariant.findUnique({ where: { id: p.variantId }, include: { product: { include: { images: { orderBy: { sortOrder: 'asc' }, take: 1 } } } } });
      if (!v || !v.isActive || v.product.status !== 'ACTIVE') throw conflict('That replacement is no longer on sale', 'UNAVAILABLE');
      const mode = modeOf(itemReason(it, ex.reason));
      const orig = await prisma.product.findUnique({ where: { id: oi.productId }, select: { categoryId: true } });
      if ((mode === 'variant' || mode === 'same') && v.productId !== oi.productId) throw badRequest(`${oi.productName}: pick a size of the same product`, 'MODE');
      if (mode === 'product' && v.product.categoryId !== orig?.categoryId) throw badRequest(`${oi.productName}: pick a product from the same category`, 'MODE');
      const newUnit = v.price ?? v.product.basePrice;
      return { oi, v, newUnit, diff: priceDifference(oi.unitPrice, newUnit, oi.quantity), reason: itemReason(it, ex.reason) };
    }),
  );
  if (!picks.length) throw badRequest('Pick at least one replacement', 'ITEM');

  const pickup = input.delivery === 'pickup';
  const exchangedValue = picks.reduce((n, p) => n + p.oi.unitPrice * p.oi.quantity, 0);
  const fee = pickup ? 0 : (input.deliveryFee ?? defaultExchangeFee(settings, { reasons: picks.map((p) => p.reason), exchangedValue, pickup }));
  const diff = picks.reduce((n, p) => n + p.diff, 0);
  const total = fee + diff;
  const existing = await prisma.order.count({ where: { orderNumber: { startsWith: `${o.orderNumber}-EX` } } });
  const orderNumber = existing ? `${o.orderNumber}-EX${existing + 1}` : `${o.orderNumber}-EX`;

  const replacement = await prisma.$transaction(async (tx) => {
    const created = await tx.order.create({
      data: {
        orderNumber,
        exchangeId: ex.id,
        userId: o.userId,
        source: 'ADMIN',
        customerName: o.customerName,
        customerPhone: o.customerPhone,
        customerPhoneVerified: o.customerPhoneVerified,
        telegramChatId: o.telegramChatId,
        // Same delivery as the original (a pickup order is never sent to a driver without an address)
        deliveryOptionId: pickup ? 'pickup' : o.deliveryOptionId,
        deliveryLabel: pickup ? 'Pick up at the shop (exchange)' : `${o.deliveryLabel} (exchange)`,
        city: o.city,
        area: o.area,
        landmark: o.landmark,
        lat: o.lat,
        lng: o.lng,
        subtotal: diff,
        deliveryFee: fee,
        total,
        amountDue: total,
        amountPaid: 0,
        costTotal: 0,
        paymentMethodId: 'cash',
        paymentLabel: total > 0 ? 'Pay on delivery (exchange)' : 'Free exchange',
        paymentStatus: total > 0 ? 'UNPAID' : 'PAID',
        status: 'PACKING',
        note: `Exchange for ${o.orderNumber}${input.note ? ` — ${input.note}` : ''}`,
        items: {
          create: picks.map((p) => ({
            variantId: p.v.id,
            productId: p.v.productId,
            productName: p.v.product.nameEn,
            size: p.v.size,
            color: p.v.color,
            imageKey: p.v.product.images[0]?.key ?? p.oi.imageKey,
            // what the customer pays for this line = the price difference (never the full price again)
            unitPrice: Math.max(0, p.newUnit - p.oi.unitPrice),
            costPrice: 0,
            quantity: p.oi.quantity,
          })),
        },
        events: {
          create: {
            type: 'exchange_prepared',
            message: `Replacement for ${o.orderNumber}${fee > 0 ? ` · re-delivery ${birr(fee)}` : pickup ? ' · shop pickup' : ' · free re-delivery'}${diff > 0 ? ` · difference ${birr(diff)}` : ''}`,
            actorId,
          },
        },
      },
    });
    // Reserve stock (conditional: two exchanges can't both take the last piece); movements point at the replacement
    for (const p of picks) {
      const dec = await tx.productVariant.updateMany({ where: { id: p.v.id, stock: { gte: p.oi.quantity } }, data: { stock: { decrement: p.oi.quantity } } });
      if (!dec.count) throw conflict(`${p.v.product.nameEn}${p.v.size ? ` (${p.v.size})` : ''} is out of stock`, 'OUT_OF_STOCK');
      await tx.stockMovement.create({ data: { variantId: p.v.id, delta: -p.oi.quantity, reason: 'ORDER', orderId: created.id, actorId } });
    }
    const claimed = await tx.exchangeRequest.updateMany({
      where: { id: ex.id, status: 'requested' },
      data: { status: 'approved', resolution: 'replacement', replacementOrderId: created.id, deliveryFee: fee, priceDifference: diff, staffNote: input.note || ex.staffNote },
    });
    if (!claimed.count) throw conflict('This exchange was just handled by someone else', 'STALE');
    await tx.orderEvent.create({ data: { orderId: ex.orderId, type: 'exchange_approved', message: `Replacement ${orderNumber} on its way`, actorId } });
    return created;
  });

  const pay = total > 0 ? `\n💵 ${birr(total)} on delivery${diff > 0 ? ` (incl. ${birr(diff)} price difference)` : ''}` : '';
  await tellCustomer(
    ex,
    replacement.orderNumber,
    `✅ Your exchange for ${o.orderNumber} is on its way (${replacement.orderNumber}).${pay}\n${pickup ? 'Bring the old item to the shop when you pick it up.' : 'Please have the old item ready for the driver.'}${input.note ? `\n${input.note}` : ''}`,
    `✅ የ${o.orderNumber} ልውውጥ ተዘጋጅቷል (${replacement.orderNumber})።${pay}\n${pickup ? 'ሲወስዱ የድሮውን ዕቃ ይዘው ይምጡ።' : 'የድሮውን ዕቃ ለአድራሹ ያዘጋጁ።'}`,
  );
  void import('../telegram/notify').then((n) => n.notifyOrderEvent(replacement.id, 'placed')).catch(() => undefined);
  return replacement;
}

/** Default picks for one-tap: every item has an in-stock choice (the customer's, or the same item). */
async function defaultPicks(ex: ExchangeRequest & { order: { items: { id: string; variantId: string }[] } }) {
  const picks: { orderItemId: string; variantId: string }[] = [];
  for (const it of ex.items as unknown as ExItem[]) {
    const mode = modeOf(itemReason(it, ex.reason));
    const oi = ex.order.items.find((x) => x.id === it.orderItemId);
    const variantId = mode === 'same' ? oi?.variantId : it.wantVariantId;
    if (!variantId || mode === 'manual') return null;
    const v = await prisma.productVariant.findUnique({ where: { id: variantId }, select: { stock: true, isActive: true } });
    if (!v?.isActive || v.stock < 1) return null;
    picks.push({ orderItemId: it.orderItemId, variantId });
  }
  return picks.length ? picks : null;
}

// ─── Customer routes ─────────────────────────────────────

export const exchangesRouter = Router();
exchangesRouter.use(requireAuth);

/** Can this order be exchanged; per item: reasons for its type and the choices each reason offers. */
exchangesRouter.get(
  '/order/:orderNumber',
  ah(async (req, res) => {
    const order = await prisma.order.findFirst({ where: { orderNumber: req.params.orderNumber, userId: req.user!.id }, include: { items: true } });
    if (!order) throw notFound('Order not found');
    const settings = await getSettings();
    const at = await receivedAt(order.id);
    const deadline = at ? new Date(at.getTime() + settings.exchangeDays * 86400_000) : null;
    const requests = await prisma.exchangeRequest.findMany({ where: { orderId: order.id }, orderBy: { createdAt: 'desc' }, include: { order: { select: { orderNumber: true } } } });
    const products = await prisma.product.findMany({ where: { id: { in: order.items.map((i) => i.productId) } }, select: { id: true, categoryId: true, category: { select: { kind: true } } } });
    const byId = new Map(products.map((p) => [p.id, p]));
    const [variants, related, methods] = await Promise.all([
      prisma.productVariant.findMany({ where: { productId: { in: order.items.map((i) => i.productId) }, isActive: true }, include: { product: { select: { basePrice: true } } } }),
      // other in-stock products of the same categories (wrong scent / wrong item)
      prisma.product.findMany({
        where: { status: 'ACTIVE', categoryId: { in: [...new Set(products.map((p) => p.categoryId))] }, variants: { some: { isActive: true, stock: { gt: 0 } } } },
        orderBy: { updatedAt: 'desc' },
        take: 40,
        include: { images: { orderBy: { sortOrder: 'asc' }, take: 1 }, variants: { where: { isActive: true, stock: { gt: 0 } } } },
      }),
      prisma.paymentMethod.findMany({ where: { isEnabled: true, kind: { not: 'cash' } }, orderBy: { sortOrder: 'asc' } }),
    ]);
    const open = requests.some((r) => r.status !== 'declined');
    res.set('Cache-Control', 'no-store');
    res.json({
      canRequest: (RECEIVED as readonly string[]).includes(order.status) && !order.exchangeId && Boolean(deadline && deadline > new Date()) && !open,
      deadline,
      exchangeDays: settings.exchangeDays,
      items: order.items.map((i) => {
        const p = byId.get(i.productId);
        const kind = p?.category.kind ?? 'APPAREL';
        return {
          orderItemId: i.id,
          name: i.productName,
          size: i.size,
          color: i.color,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
          image: i.imageKey ? imageUrls(i.imageKey).sm : null,
          kind,
          reasons: REASONS_BY_KIND[kind].map((r) => ({ id: r, label: REASONS[r]!.label, mode: REASONS[r]!.mode })),
          // same product: other sizes / colours / volumes
          variants: variants
            .filter((v) => v.productId === i.productId && v.id !== i.variantId)
            .map((v) => ({ id: v.id, size: v.size, color: v.color, inStock: v.stock > 0, price: v.price ?? v.product.basePrice })),
          // same category: other products in stock
          alternatives: related
            .filter((r) => r.categoryId === p?.categoryId && r.id !== i.productId)
            .map((r) => ({
              productId: r.id,
              name: r.nameEn,
              image: r.images[0] ? imageUrls(r.images[0].key).sm : null,
              variants: r.variants.map((v) => ({ id: v.id, size: v.size, color: v.color, price: v.price ?? r.basePrice })),
            })),
        };
      }),
      payMethods: methods.map((m) => ({ id: m.id, name: m.name, accountName: m.accountName, accountNumber: m.accountNumber })),
      requests: await Promise.all(requests.map(customerView)),
    });
  }),
);

exchangesRouter.post(
  '/',
  limiter({ windowMs: 60 * 60_000, limit: 10 }),
  validate(
    z.object({
      orderNumber: z.string().min(3).max(40),
      items: z.array(z.object({ orderItemId: z.string().min(1).max(40), reason: z.enum(REASON_IDS), wantVariantId: z.string().max(40).nullish() })).min(1).max(20),
      note: z.string().trim().max(500).optional(),
    }),
  ),
  ah(async (req, res) => {
    const body = req.body as { orderNumber: string; items: { orderItemId: string; reason: string; wantVariantId?: string | null }[]; note?: string };
    const order = await prisma.order.findFirst({ where: { orderNumber: body.orderNumber, userId: req.user!.id }, include: { items: true, exchanges: true } });
    if (!order) throw notFound('Order not found');
    if (!(RECEIVED as readonly string[]).includes(order.status)) throw conflict('You can ask for an exchange after you receive the order', 'NOT_RECEIVED');
    if (order.exchangeId) throw conflict('This is already an exchange — contact the shop for help', 'IS_EXCHANGE');
    const settings = await getSettings();
    const at = await receivedAt(order.id);
    if (!at || at.getTime() + settings.exchangeDays * 86400_000 < Date.now()) throw conflict(`Exchanges are possible within ${settings.exchangeDays} days of receiving the order`, 'TOO_LATE');
    if (order.exchanges.some((e) => e.status !== 'declined')) throw conflict('This order already has an exchange', 'ALREADY');
    if (new Set(body.items.map((i) => i.orderItemId)).size !== body.items.length) throw badRequest('Each item once', 'ITEM');

    const items: ExItem[] = [];
    for (const it of body.items) {
      const oi = order.items.find((x) => x.id === it.orderItemId);
      if (!oi) throw badRequest('Choose items from this order', 'ITEM');
      const product = await prisma.product.findUnique({ where: { id: oi.productId }, select: { categoryId: true, category: { select: { kind: true } } } });
      const kind = product?.category.kind ?? 'APPAREL';
      if (!reasonAllowed(kind, it.reason)) throw badRequest(`“${reasonLabel(it.reason)}” doesn’t fit ${oi.productName}`, 'REASON');
      const mode = modeOf(it.reason);
      let want: { id: string; size: string; name: string } | null = null;
      if ((mode === 'variant' || mode === 'product') && it.wantVariantId) {
        const v = await prisma.productVariant.findUnique({ where: { id: it.wantVariantId }, include: { product: { select: { nameEn: true, categoryId: true } } } });
        const ok = v?.isActive && (mode === 'variant' ? v.productId === oi.productId : v.product.categoryId === product?.categoryId && v.productId !== oi.productId);
        if (!v || !ok) throw badRequest('That choice isn’t available for this item', 'WANT');
        want = { id: v.id, size: v.size, name: v.product.nameEn };
      }
      if (mode === 'same') want = { id: oi.variantId, size: oi.size, name: oi.productName };
      items.push({ orderItemId: oi.id, name: oi.productName, size: oi.size, color: oi.color, reason: it.reason, wantVariantId: want?.id ?? null, wantSize: want?.size ?? null, wantName: want?.name ?? null });
    }
    const ex = await prisma.exchangeRequest.create({
      data: { orderId: order.id, userId: req.user!.id, items: items as unknown as Prisma.InputJsonValue, reason: items[0]!.reason!, note: body.note || null },
    });
    await prisma.orderEvent.create({ data: { orderId: order.id, type: 'exchange_requested', message: `Exchange requested: ${[...new Set(items.map((i) => reasonLabel(i.reason!)))].join(', ')}`, actorId: req.user!.id } });
    void notifyShop(ex.id).catch((err) => logger.warn({ err }, 'exchange notice failed'));
    res.status(201).json({ request: await customerView({ ...ex, order: { orderNumber: order.orderNumber } }) });
  }),
);

/** Customer pays a damage charge digitally (telebirr / bank): verified automatically when possible. */
exchangesRouter.post(
  '/:id/damage-payment',
  limiter({ windowMs: 15 * 60_000, limit: 10 }),
  validate(z.object({ methodId: z.string().min(1).max(40), ref: z.string().trim().min(4).max(60) })),
  ah(async (req, res) => {
    const ex = await prisma.exchangeRequest.findFirst({ where: { id: req.params.id, userId: req.user!.id }, include: { order: { select: { orderNumber: true } } } });
    if (!ex) throw notFound('Exchange not found');
    if (ex.damageStatus !== 'due') throw conflict(ex.damageStatus === 'submitted' ? 'Your payment is being checked' : 'Nothing to pay', 'STALE');
    const method = await prisma.paymentMethod.findFirst({ where: { id: req.body.methodId, isEnabled: true, kind: { not: 'cash' } } });
    if (!method) throw badRequest('Choose a payment method', 'METHOD');
    const ref = String(req.body.ref).trim().toUpperCase();
    const dup =
      (await prisma.order.findFirst({ where: { transactionRef: { equals: ref, mode: 'insensitive' }, status: { not: 'CANCELLED' } }, select: { id: true } })) ??
      (await prisma.exchangeRequest.findFirst({ where: { id: { not: ex.id }, damageRef: { equals: ref, mode: 'insensitive' } }, select: { id: true } }));
    if (dup) throw conflict('This transaction number was already used', 'DUPLICATE_REF');

    const settings = await getSettings();
    let verified = false;
    if (canAutoVerify(settings, method.id)) {
      // The payment must match the charge exactly (amount set = amount transferred)
      const r = await verifyTransaction({ apiKey: settings.paymentVerifyKey, paymentMethodId: method.id, transactionRef: ref, amount: ex.damageFee, merchantName: settings.storeName });
      verified = r.verified && (r.amount === undefined || r.amount >= ex.damageFee);
    }
    await prisma.exchangeRequest.update({
      where: { id: ex.id },
      data: { damagePayMethod: method.id, damageRef: ref, damageSubmittedAt: new Date(), ...(verified ? { damageStatus: 'paid', damagePaidAt: new Date() } : { damageStatus: 'submitted' }) },
    });
    await prisma.orderEvent.create({ data: { orderId: ex.orderId, type: 'exchange_damage_payment', message: `Damage payment ${verified ? 'verified automatically' : 'sent — to check'} (${method.name}, ${ref})` } });
    if (!verified) await tellShop(`💳 <b>Damage payment to check · ${escapeHtml(ex.order.orderNumber)}</b>\n${birr(ex.damageFee)} · ${escapeHtml(method.name)} · <code>${escapeHtml(ref)}</code>`, new InlineKeyboard().url('Check in Care', shopUrl('/admin/care?tab=exchanges')));
    else await maybeCompleteExchange(ex.id);
    res.json({ status: verified ? 'paid' : 'submitted' });
  }),
);

// ─── Shop: new request notice (one-tap when everything is in stock) ───

async function notifyShop(exchangeId: string) {
  if (!bot) return;
  const ex = await prisma.exchangeRequest.findUnique({ where: { id: exchangeId }, include: { order: { include: { items: true } } } });
  if (!ex) return;
  const lines = (ex.items as unknown as ExItem[]).map((i) => {
    const mode = modeOf(itemReason(i, ex.reason));
    const want = mode === 'same' ? 'same item' : i.wantName && i.wantName !== i.name ? `${i.wantName}${i.wantSize ? ` · ${i.wantSize}` : ''}` : i.wantSize;
    return `• ${escapeHtml(i.name)}${i.size ? ` · ${escapeHtml(i.size)}` : ''} — ${escapeHtml(reasonLabel(itemReason(i, ex.reason)))}${want ? ` → <b>${escapeHtml(want)}</b>` : ''}`;
  });
  const picks = await defaultPicks(ex);
  const kb = new InlineKeyboard();
  if (picks) kb.text(hasAddress(ex.order) ? '✅ Send replacement (driver)' : '✅ Ready for pickup', `xp:${ex.id}`).row();
  kb.url('🔁 Open in Care', shopUrl('/admin/care?tab=exchanges'));
  await tellShop(
    [`🔁 <b>Exchange request · ${escapeHtml(ex.order.orderNumber)}</b>`, '', ...lines, ex.note ? `\n“${escapeHtml(ex.note)}”` : '', picks ? '' : '\nNeeds your choice (stock / reason) — open Care.']
      .filter(Boolean)
      .join('\n'),
    kb,
  );
}

if (bot) {
  // One tap from the shop chat: prepare with the customer's choice and the default fee
  bot.callbackQuery(/^xp:([a-z0-9]+)$/, async (ctx) => {
    const settings = await prisma.settings.findUnique({ where: { id: 'default' } });
    if (!settings?.adminChatId || String(ctx.chat?.id) !== settings.adminChatId) return void (await ctx.answerCallbackQuery({ text: 'Not allowed here' }));
    try {
      const ex = await prisma.exchangeRequest.findUnique({ where: { id: ctx.match[1] }, include: { order: { include: { items: true } } } });
      if (!ex) throw notFound('Exchange not found');
      const picks = await defaultPicks(ex);
      if (!picks) throw conflict('Stock changed — choose in Care', 'STOCK');
      const staff = ctx.from ? await prisma.user.findFirst({ where: { staffTelegramId: BigInt(ctx.from.id), role: { in: ['OWNER', 'ADMIN'] }, isActive: true } }) : null;
      const r = await prepareExchange(ex.id, { items: picks, delivery: hasAddress(ex.order) ? 'driver' : 'pickup' }, staff?.id ?? null);
      await ctx.answerCallbackQuery({ text: `✅ ${r.orderNumber} created` });
      await ctx.editMessageReplyMarkup({ reply_markup: new InlineKeyboard().url(`📦 ${r.orderNumber}`, shopUrl(`/admin/orders/${r.id}`)) }).catch(() => undefined);
    } catch (err) {
      await ctx.answerCallbackQuery({ text: (err as Error).message.slice(0, 190), show_alert: true });
    }
  });
}

// ─── Staff routes ────────────────────────────────────────

export const adminExchangesRouter = Router();
adminExchangesRouter.use(requireStaff);

adminExchangesRouter.get(
  '/',
  validate(z.object({ status: z.enum(['requested', 'approved', 'declined', 'done']).optional() }), 'query'),
  ah(async (req, res) => {
    const { status } = req.query as { status?: string };
    const [list, settings] = await Promise.all([
      prisma.exchangeRequest.findMany({
        where: status ? { status } : {},
        orderBy: [{ updatedAt: 'desc' }],
        take: 100,
        include: { order: { include: { items: true } } },
      }),
      getSettings(),
    ]);
    const productIds = [...new Set(list.flatMap((e) => e.order.items.map((i) => i.productId)))];
    const products = await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, categoryId: true, category: { select: { kind: true, nameEn: true } } } });
    const byProduct = new Map(products.map((p) => [p.id, p]));
    const [variants, related, repls, drivers] = await Promise.all([
      prisma.productVariant.findMany({ where: { productId: { in: productIds }, isActive: true }, include: { product: { select: { basePrice: true, nameEn: true } } } }),
      prisma.product.findMany({
        where: { status: 'ACTIVE', categoryId: { in: [...new Set(products.map((p) => p.categoryId))] } },
        take: 80,
        orderBy: { updatedAt: 'desc' },
        include: { variants: { where: { isActive: true, stock: { gt: 0 } } } },
      }),
      prisma.order.findMany({ where: { id: { in: list.map((e) => e.replacementOrderId).filter((x): x is string => Boolean(x)) } }, select: { id: true, orderNumber: true, status: true, total: true, driverId: true } }),
      prisma.driver.findMany({ select: { id: true, name: true, canPriceDamage: true } }),
    ]);
    const driverName = (id: string | null) => (id && id !== 'shop' ? drivers.find((d) => d.id === id)?.name ?? 'Driver' : id === 'shop' ? 'Shop' : null);
    res.set('Cache-Control', 'no-store');
    // open = new requests waiting for the shop (the admin's Customer care badge)
    const open = await prisma.exchangeRequest.count({ where: { status: 'requested' } });
    res.json({
      open,
      requests: list.map((e) => {
        const items = (e.items as unknown as ExItem[]).map((it) => {
          const oi = e.order.items.find((x) => x.id === it.orderItemId);
          const p = oi ? byProduct.get(oi.productId) : undefined;
          const reason = itemReason(it, e.reason);
          const mode: ExchangeMode = modeOf(reason);
          const sameProduct = variants
            .filter((v) => v.productId === oi?.productId)
            .map((v) => ({ id: v.id, label: [v.size, v.color].filter(Boolean).join(' · ') || 'One size', productName: v.product.nameEn, stock: v.stock, price: v.price ?? v.product.basePrice, same: v.id === oi?.variantId }));
          const otherProducts = related
            .filter((r) => r.categoryId === p?.categoryId && r.id !== oi?.productId)
            .flatMap((r) => r.variants.map((v) => ({ id: v.id, label: [v.size, v.color].filter(Boolean).join(' · ') || 'One size', productName: r.nameEn, stock: v.stock, price: v.price ?? r.basePrice, same: false })));
          return {
            ...it,
            reason,
            reasonLabel: reasonLabel(reason),
            mode,
            kind: p?.category.kind ?? 'APPAREL',
            quantity: oi?.quantity ?? 1,
            paidUnit: oi?.unitPrice ?? 0,
            originalVariantId: oi?.variantId ?? null,
            image: oi?.imageKey ? imageUrls(oi.imageKey).sm : null,
            // what the owner can choose from: the reason's options first; "manual" may use either list
            // variant = a DIFFERENT size/colour (not the one they have); same = exactly the original; manual = anything
            choices:
              mode === 'product'
                ? otherProducts
                : mode === 'same'
                  ? sameProduct.filter((c) => c.same)
                  : mode === 'variant'
                    ? sameProduct.filter((c) => !c.same)
                    : [...sameProduct, ...otherProducts],
          };
        });
        const repl = repls.find((r) => r.id === e.replacementOrderId) ?? null;
        const exchangedValue = items.reduce((n, i) => n + i.paidUnit * i.quantity, 0);
        return {
          id: e.id,
          status: e.status,
          resolution: e.resolution,
          note: e.note,
          staffNote: e.staffNote,
          createdAt: e.createdAt,
          updatedAt: e.updatedAt,
          items,
          order: {
            id: e.order.id,
            orderNumber: e.order.orderNumber,
            customerName: e.order.customerName,
            customerPhone: e.order.customerPhone,
            delivery: e.order.deliveryLabel,
            canDeliver: hasAddress(e.order),
          },
          defaultFee: defaultExchangeFee(settings, { reasons: items.map((i) => i.reason), exchangedValue, pickup: false }),
          replacement: repl,
          deliveryFee: e.deliveryFee,
          priceDifference: e.priceDifference,
          returnStatus: e.returnStatus,
          returnCheckedBy: driverName(e.returnCheckedBy),
          returnCheckedAt: e.returnCheckedAt,
          damage: {
            status: e.damageStatus,
            fee: e.damageFee,
            note: e.damageNote,
            setBy: e.damageSetBy,
            payMethod: e.damagePayMethod,
            ref: e.damageRef,
            photoUrl: e.damagePhotoKey ? imageUrls(e.damagePhotoKey).md : null,
            collectedBy: driverName(e.damageCashDriverId),
          },
          suggestedDamage: suggestedDamageFee(settings, exchangedValue),
        };
      }),
    });
  }),
);

adminExchangesRouter.post(
  '/:id/prepare',
  validate(
    z.object({
      items: z.array(z.object({ orderItemId: z.string().min(1).max(40), variantId: z.string().min(1).max(40) })).min(1).max(20),
      delivery: z.enum(['driver', 'pickup']),
      deliveryFee: z.number().int().min(0).max(100_000).optional(),
      note: z.string().trim().max(500).optional(),
    }),
  ),
  ah(async (req, res) => {
    const r = await prepareExchange(req.params.id!, req.body as PrepareInput, req.user!.id);
    res.json({ replacementOrderId: r.id, replacementOrderNumber: r.orderNumber });
  }),
);

/** Decline with a reason (the customer sees it). */
adminExchangesRouter.post(
  '/:id/decline',
  validate(z.object({ reason: z.string().trim().min(3).max(500) })),
  ah(async (req, res) => {
    const ex = await prisma.exchangeRequest.findUnique({ where: { id: req.params.id }, include: { order: { select: { orderNumber: true } } } });
    if (!ex) throw notFound('Exchange not found');
    const r = await prisma.exchangeRequest.updateMany({ where: { id: ex.id, status: 'requested' }, data: { status: 'declined', staffNote: req.body.reason } });
    if (!r.count) throw conflict('Only a request that is not yet prepared can be declined', 'STALE');
    await prisma.orderEvent.create({ data: { orderId: ex.orderId, type: 'exchange_declined', message: `Exchange declined: ${req.body.reason}`, actorId: req.user!.id } });
    await tellCustomer(ex, ex.order.orderNumber, `Your exchange for ${ex.order.orderNumber} wasn’t accepted.\n${escapeHtml(req.body.reason)}`, `የ${ex.order.orderNumber} ልውውጥ ጥያቄ አልተቀበለም።\n${escapeHtml(req.body.reason)}`);
    res.json({ ok: true });
  }),
);

/** "Other" handled outside the app (repaired, credit given…): close with a note. */
adminExchangesRouter.post(
  '/:id/resolve',
  validate(z.object({ note: z.string().trim().min(3).max(500) })),
  ah(async (req, res) => {
    const ex = await prisma.exchangeRequest.findUnique({ where: { id: req.params.id }, include: { order: { select: { orderNumber: true } } } });
    if (!ex) throw notFound('Exchange not found');
    const r = await prisma.exchangeRequest.updateMany({ where: { id: ex.id, status: 'requested' }, data: { status: 'done', resolution: 'manual', staffNote: req.body.note } });
    if (!r.count) throw conflict('This exchange is already being handled', 'STALE');
    await prisma.orderEvent.create({ data: { orderId: ex.orderId, type: 'exchange_resolved', message: `Exchange resolved: ${req.body.note}`, actorId: req.user!.id } });
    await tellCustomer(ex, ex.order.orderNumber, `🔁 Your exchange for ${ex.order.orderNumber} is resolved.\n${escapeHtml(req.body.note)}`, `🔁 የ${ex.order.orderNumber} ልውውጥ ተፈቷል።\n${escapeHtml(req.body.note)}`);
    res.json({ ok: true });
  }),
);

/** Shop checks the returned item itself (shop pickup, or the driver didn't answer). */
adminExchangesRouter.post(
  '/:id/return',
  validate(z.object({ status: z.enum(['returned_good', 'returned_damaged', 'not_returned']) })),
  ah(async (req, res) => {
    const { recordReturn } = await import('../delivery/exchangeReturn');
    await recordReturn(req.params.id!, req.body.status, 'shop');
    res.json({ ok: true });
  }),
);

/** Good return back on the shelf — only once. */
adminExchangesRouter.post(
  '/:id/restock',
  ah(async (req, res) => {
    const ex = await prisma.exchangeRequest.findUnique({ where: { id: req.params.id }, include: { order: { include: { items: true } } } });
    if (!ex) throw notFound('Exchange not found');
    await prisma.$transaction(async (tx) => {
      // Claim first: a second click (or a stale screen) can't add the stock twice
      const claimed = await tx.exchangeRequest.updateMany({ where: { id: ex.id, returnStatus: 'returned_good' }, data: { returnStatus: 'restocked' } });
      if (!claimed.count) throw conflict(ex.returnStatus === 'restocked' ? 'Already restocked' : 'Only an item returned in good condition can be restocked', 'STALE');
      for (const it of ex.items as unknown as ExItem[]) {
        const oi = ex.order.items.find((x) => x.id === it.orderItemId);
        if (!oi) continue;
        await tx.productVariant.update({ where: { id: oi.variantId }, data: { stock: { increment: oi.quantity } } });
        await tx.stockMovement.create({ data: { variantId: oi.variantId, delta: oi.quantity, reason: 'RESTOCK', orderId: ex.orderId, actorId: req.user!.id } });
      }
      await tx.orderEvent.create({ data: { orderId: ex.orderId, type: 'exchange_restocked', message: 'Returned item back in stock', actorId: req.user!.id } });
    });
    await maybeCompleteExchange(ex.id);
    res.json({ ok: true });
  }),
);

/** Owner sets / adjusts the damage charge (0 = no charge). Customer and the driver are told. */
adminExchangesRouter.post(
  '/:id/damage',
  validate(z.object({ amount: z.number().int().min(0).max(1_000_000), note: z.string().trim().max(300).optional() })),
  ah(async (req, res) => {
    const { setDamage } = await import('../delivery/exchangeReturn');
    await setDamage(req.params.id!, req.body.amount, 'owner', req.body.note);
    res.json({ ok: true });
  }),
);

/** Confirm a digital payment the customer sent, or that the customer paid at the shop. */
adminExchangesRouter.post(
  '/:id/damage/confirm',
  ah(async (req, res) => {
    const ex = await prisma.exchangeRequest.findUnique({ where: { id: req.params.id }, include: { order: { select: { orderNumber: true } } } });
    if (!ex) throw notFound('Exchange not found');
    const r = await prisma.exchangeRequest.updateMany({
      where: { id: ex.id, damageStatus: { in: ['due', 'submitted'] } },
      data: { damageStatus: 'paid', damagePaidAt: new Date(), ...(ex.damageStatus === 'due' ? { damagePayMethod: 'shop' } : {}) },
    });
    if (!r.count) throw conflict('Nothing to confirm', 'STALE');
    await prisma.orderEvent.create({ data: { orderId: ex.orderId, type: 'exchange_damage_paid', message: `Damage charge paid (${birr(ex.damageFee)})`, actorId: req.user!.id } });
    await tellCustomer(ex, ex.order.orderNumber, `✅ Payment received for the damage charge on ${ex.order.orderNumber}. Thank you!`, `✅ የ${ex.order.orderNumber} የጉዳት ክፍያ ደርሷል። እናመሰግናለን!`);
    await maybeCompleteExchange(ex.id);
    res.json({ ok: true });
  }),
);

/** The transaction number didn't check out → back to "to pay", customer told. */
adminExchangesRouter.post(
  '/:id/damage/reject',
  ah(async (req, res) => {
    const ex = await prisma.exchangeRequest.findUnique({ where: { id: req.params.id }, include: { order: { select: { orderNumber: true } } } });
    if (!ex) throw notFound('Exchange not found');
    const r = await prisma.exchangeRequest.updateMany({ where: { id: ex.id, damageStatus: 'submitted' }, data: { damageStatus: 'due', damageRef: null, damageSubmittedAt: null } });
    if (!r.count) throw conflict('Nothing to reject', 'STALE');
    await prisma.orderEvent.create({ data: { orderId: ex.orderId, type: 'exchange_damage_rejected', message: 'Damage payment not found — asked again', actorId: req.user!.id } });
    await tellCustomer(ex, ex.order.orderNumber, `⚠️ We couldn’t find your payment for the damage charge on ${ex.order.orderNumber} (${birr(ex.damageFee)}). Please check and send it again.`, `⚠️ የ${ex.order.orderNumber} የጉዳት ክፍያዎን ማግኘት አልቻልንም (${birr(ex.damageFee)})። እባክዎ እንደገና ይላኩ።`);
    res.json({ ok: true });
  }),
);

/** No charge after all. */
adminExchangesRouter.post(
  '/:id/damage/waive',
  ah(async (req, res) => {
    const ex = await prisma.exchangeRequest.findUnique({ where: { id: req.params.id } });
    if (!ex) throw notFound('Exchange not found');
    const r = await prisma.exchangeRequest.updateMany({ where: { id: ex.id, damageStatus: { in: ['none', 'due', 'submitted'] }, returnStatus: { in: ['returned_damaged', 'not_returned'] } }, data: { damageStatus: 'waived' } });
    if (!r.count) throw conflict('Nothing to waive', 'STALE');
    await prisma.orderEvent.create({ data: { orderId: ex.orderId, type: 'exchange_damage_waived', message: 'Damage charge waived', actorId: req.user!.id } });
    await maybeCompleteExchange(ex.id);
    res.json({ ok: true });
  }),
);

export { OPEN_STATUSES };
