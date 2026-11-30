/**
 * Exchange returns at the door (drivers) + damage charges.
 *
 *  • Replacement delivered → the driver who delivered it (only them, only once) reports the old item:
 *    ✅ Good · ⚠️ Damaged (photo) · ❌ Not returned.  Shop pickups / missed answers: owner in Care.
 *  • Damaged: photo first (the bot keeps waiting until a photo is saved), then the amount — the shop rate
 *    is suggested; the driver confirms it, types another, or leaves it to the owner.
 *  • Paying: a TRUSTED driver (Driver.canPriceDamage) may collect cash → it joins their cash record
 *    (Holding → Received). Otherwise the customer pays digitally on the order page (amount-checked).
 */
import { InlineKeyboard } from 'grammy';
import { conflict, notFound } from '../../lib/http';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { saveImage } from '../../lib/storage';
import { bot, shopUrl, telegramDownload } from '../telegram/bot';
import { birr, escapeHtml } from '../telegram/media';
import { suggestedDamageFee } from '../after/exchangeRules';
import { maybeCompleteExchange } from '../after/exchanges';
import { driverKeyboard, driverSend } from './driverChat';

type ReturnStatus = 'returned_good' | 'returned_damaged' | 'not_returned';
const LABEL: Record<ReturnStatus, string> = { returned_good: 'good condition', returned_damaged: 'DAMAGED', not_returned: 'NOT returned' };

async function tellShop(text: string, kb?: InlineKeyboard, photoFileId?: string) {
  if (!bot) return;
  const s = await prisma.settings.findUnique({ where: { id: 'default' } });
  if (!s?.adminChatId) return;
  const extra = { parse_mode: 'HTML' as const, ...(kb ? { reply_markup: kb } : {}) };
  await (photoFileId ? bot.api.sendPhoto(s.adminChatId, photoFileId, { caption: text, ...extra }) : bot.api.sendMessage(s.adminChatId, text, extra)).catch(() => undefined);
}

async function tellCustomer(userId: string, orderNumber: string, en: string, am: string) {
  if (!bot) return;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { telegramId: true, languageCode: true } });
  if (!u?.telegramId) return;
  await bot.api
    .sendMessage(u.telegramId.toString(), u.languageCode === 'am' ? am : en, {
      parse_mode: 'HTML',
      reply_markup: new InlineKeyboard().webApp(u.languageCode === 'am' ? '📦  ትዕዛዝ' : '📦  Order', shopUrl(`/orders/${orderNumber}`)),
    })
    .catch(() => undefined);
}

const careLink = (label: string) => new InlineKeyboard().url(label, shopUrl('/admin/care?tab=exchanges'));

/** The exchange this replacement order belongs to, with the delivering driver. */
async function exchangeForDriver(exchangeId: string, telegramId: number) {
  const [ex, driver] = await Promise.all([
    prisma.exchangeRequest.findUnique({ where: { id: exchangeId }, include: { order: { include: { items: true } } } }),
    prisma.driver.findUnique({ where: { telegramId: BigInt(telegramId) } }),
  ]);
  if (!ex || !driver || !ex.replacementOrderId) return null;
  const repl = await prisma.order.findUnique({ where: { id: ex.replacementOrderId }, select: { driverId: true, orderNumber: true } });
  if (repl?.driverId !== driver.id) return null; // only the driver who delivered it
  return { ex, driver, replNumber: repl.orderNumber };
}

// ─── Called by the order flow ────────────────────────────

/** Replacement received: ask its driver about the old item (pickup: the shop checks it in Care). */
export async function onReplacementReceived(orderId: string, status: 'DELIVERED' | 'PICKED_UP') {
  const o = await prisma.order.findUnique({ where: { id: orderId }, include: { driver: true } });
  if (!o?.exchangeId) return;
  const ex = await prisma.exchangeRequest.findUnique({ where: { id: o.exchangeId }, include: { order: { select: { orderNumber: true } } } });
  if (!ex) return;
  if (status === 'DELIVERED' && o.driver && ex.returnStatus === 'pending') {
    await driverSend(o.driver, `🔁 <b>${escapeHtml(o.orderNumber)}</b> — did you get the old item back? How is it?`, {
      parse_mode: 'HTML',
      reply_markup: new InlineKeyboard()
        .text('✅ Got it · good condition', `xr:${ex.id}:good`)
        .row()
        .text('⚠️ Got it · damaged (photo)', `xr:${ex.id}:damaged`)
        .row()
        .text('❌ Customer didn’t give it back', `xr:${ex.id}:missing`),
    });
  } else if (status === 'PICKED_UP') {
    await tellShop(`🔁 <b>${escapeHtml(o.orderNumber)}</b> picked up — check the returned item from ${escapeHtml(ex.order.orderNumber)} in Care.`, careLink('Check the return'));
  }
  await maybeCompleteExchange(ex.id);
}

/** Records the condition of the returned item — once (driver or shop). */
export async function recordReturn(exchangeId: string, status: ReturnStatus, by: string) {
  const ex = await prisma.exchangeRequest.findUnique({ where: { id: exchangeId }, include: { order: { select: { orderNumber: true } } } });
  if (!ex) throw notFound('Exchange not found');
  if (ex.status !== 'approved') throw conflict('The replacement hasn’t been sent yet', 'STALE');
  const claimed = await prisma.exchangeRequest.updateMany({
    where: { id: ex.id, returnStatus: 'pending' },
    data: { returnStatus: status, returnCheckedBy: by, returnCheckedAt: new Date() },
  });
  if (!claimed.count) throw conflict('The return was already recorded', 'STALE');
  const who = by === 'shop' ? 'the shop' : ((await prisma.driver.findUnique({ where: { id: by }, select: { name: true } }))?.name ?? 'the driver');
  await prisma.orderEvent.create({ data: { orderId: ex.orderId, type: `exchange_${status}`, message: `Returned item: ${LABEL[status]} (checked by ${who})` } });
  if (status === 'returned_good') await tellShop(`📦 <b>${escapeHtml(ex.order.orderNumber)}</b> · old item back in good condition (${escapeHtml(who)}).`, careLink('Restock in Care'));
  if (status === 'not_returned') {
    await tellShop(`❌ <b>${escapeHtml(ex.order.orderNumber)}</b> · the customer did NOT give the old item back (${escapeHtml(who)}). Set a charge or waive it in Care.`, careLink('Decide in Care'));
  }
  return ex;
}

/** Sets the damage charge. 0 = no charge (waived). Tells the customer how to pay, and the driver what to do. */
export async function setDamage(exchangeId: string, amount: number, setBy: 'owner' | 'driver', note?: string) {
  const ex = await prisma.exchangeRequest.findUnique({ where: { id: exchangeId }, include: { order: { select: { orderNumber: true } } } });
  if (!ex) throw notFound('Exchange not found');
  if (!['returned_damaged', 'not_returned'].includes(ex.returnStatus)) throw conflict('Record the returned item as damaged / not returned first', 'STALE');
  if (['paid'].includes(ex.damageStatus)) throw conflict('Already paid', 'STALE');
  if (ex.damageStatus === 'submitted') throw conflict('The customer already sent a payment — confirm or reject it first', 'STALE');
  await prisma.exchangeRequest.update({
    where: { id: ex.id },
    data: amount > 0 ? { damageStatus: 'due', damageFee: amount, damageSetBy: setBy, damageNote: note ?? ex.damageNote } : { damageStatus: 'waived', damageFee: 0, damageSetBy: setBy },
  });
  await prisma.orderEvent.create({ data: { orderId: ex.orderId, type: 'exchange_damage_set', message: amount > 0 ? `Damage charge ${birr(amount)} (set by ${setBy})${note ? ` — ${note}` : ''}` : `No damage charge (${setBy})` } });
  if (amount <= 0) return void (await maybeCompleteExchange(ex.id));

  // Who is at the door? (a trusted driver can collect cash)
  const repl = ex.replacementOrderId ? await prisma.order.findUnique({ where: { id: ex.replacementOrderId }, include: { driver: true } }) : null;
  const trusted = repl?.driver?.canPriceDamage ? repl.driver : null;
  await tellCustomer(
    ex.userId,
    ex.order.orderNumber,
    `⚠️ <b>Damage charge for the returned item (${ex.order.orderNumber}): ${birr(amount)}</b>${note ? `\n${escapeHtml(note)}` : ''}\n\n${trusted ? 'Pay the driver in cash, or ' : ''}pay with telebirr / bank on your order page.`,
    `⚠️ <b>ለተመለሰው ዕቃ የጉዳት ክፍያ (${ex.order.orderNumber}): ${birr(amount)}</b>\n\n${trusted ? 'ለአድራሹ በጥሬ ገንዘብ ይክፈሉ ወይም ' : ''}በትዕዛዝ ገጽዎ በቴሌብር / በባንክ ይክፈሉ።`,
  );
  if (trusted) {
    await driverSend(trusted, `💵 Damage charge for <b>${escapeHtml(ex.order.orderNumber)}</b>: <b>${birr(amount)}</b>. If the customer pays you cash, tap below.`, {
      parse_mode: 'HTML',
      reply_markup: new InlineKeyboard().text(`💵 Collected ${birr(amount)} cash`, `xc:${ex.id}`),
    });
  } else if (repl?.driver && setBy === 'driver') {
    await driverSend(repl.driver, `📲 ${birr(amount)} — the customer pays digitally on their order page (no cash).`, { reply_markup: driverKeyboard() });
  }
  if (setBy === 'driver') await tellShop(`⚠️ <b>${escapeHtml(ex.order.orderNumber)}</b> · driver set a damage charge of ${birr(amount)}. You can change or waive it in Care.`, careLink('Open in Care'));
}

// ─── Bot (drivers) ───────────────────────────────────────

function amountKeyboard(exchangeId: string, suggested: number) {
  const kb = new InlineKeyboard();
  if (suggested > 0) kb.text(`💵 Charge ${birr(suggested)} (shop rate)`, `xa:${exchangeId}:${suggested}`).row();
  return kb.text('✏️ Different amount', `xa:${exchangeId}:other`).row().text('🤷 Let the shop decide', `xa:${exchangeId}:shop`);
}

async function askAmount(
  ex: { id: string; items: unknown; order: { items: { id: string; unitPrice: number; quantity: number }[]; orderNumber: string } },
  driver: { id: string; telegramId: bigint | null; topicId: number | null },
) {
  const s = await prisma.settings.findUniqueOrThrow({ where: { id: 'default' } });
  // value of the RETURNED items only (not the whole original order)
  const returned = new Set((ex.items as { orderItemId: string }[]).map((i) => i.orderItemId));
  const value = ex.order.items.filter((i) => returned.has(i.id)).reduce((n, i) => n + i.unitPrice * i.quantity, 0);
  const suggested = suggestedDamageFee(s, value);
  await driverSend(driver, `💰 Damage charge for <b>${escapeHtml(ex.order.orderNumber)}</b>?${suggested ? ` Shop rate: <b>${birr(suggested)}</b>.` : ''}`, {
    parse_mode: 'HTML',
    reply_markup: amountKeyboard(ex.id, suggested),
  });
}

if (bot) {
  bot.callbackQuery(/^xr:([a-z0-9]+):(good|damaged|missing)$/, async (ctx) => {
    const [, exchangeId, a] = ctx.match;
    const found = await exchangeForDriver(exchangeId!, ctx.from.id);
    if (!found) return void (await ctx.answerCallbackQuery({ text: 'This isn’t your delivery', show_alert: true }));
    const status: ReturnStatus = a === 'good' ? 'returned_good' : a === 'damaged' ? 'returned_damaged' : 'not_returned';
    try {
      await recordReturn(found.ex.id, status, found.driver.id);
    } catch (err) {
      await ctx.answerCallbackQuery({ text: (err as Error).message.slice(0, 190) });
      return void (await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined));
    }
    await ctx.answerCallbackQuery({ text: '✅ Recorded' });
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
    if (status === 'returned_good') return void (await driverSend(found.driver, `✅ Thanks — bring the old item for <b>${escapeHtml(found.ex.order.orderNumber)}</b> back to the shop.`, { parse_mode: 'HTML', reply_markup: driverKeyboard() }));
    if (status === 'not_returned') return void (await driverSend(found.driver, '📝 Noted — the shop will contact the customer.', { reply_markup: driverKeyboard() }));
    await prisma.driver.update({ where: { id: found.driver.id }, data: { awaitingPhotoOrderId: found.ex.id } });
    await driverSend(found.driver, `📸 Send 1 clear photo of the damage on the returned item (<b>${escapeHtml(found.ex.order.orderNumber)}</b>):`, {
      parse_mode: 'HTML',
      reply_markup: { force_reply: true, input_field_placeholder: 'Photo of the damage' },
    });
  });

  // Damage photo from the driver (the bot keeps waiting until one is saved)
  bot.on('message:photo', async (ctx, next) => {
    if (ctx.chat.type !== 'private' || !ctx.from) return next();
    const driver = await prisma.driver.findUnique({ where: { telegramId: BigInt(ctx.from.id) } });
    if (!driver?.awaitingPhotoOrderId) return next();
    const ex = await prisma.exchangeRequest.findUnique({ where: { id: driver.awaitingPhotoOrderId }, include: { order: { include: { items: true } } } });
    if (!ex) {
      await prisma.driver.update({ where: { id: driver.id }, data: { awaitingPhotoOrderId: null } });
      return next();
    }
    const largest = ctx.message.photo[ctx.message.photo.length - 1]!;
    try {
      const saved = await saveImage(await telegramDownload(largest.file_id), 'proofs');
      await prisma.exchangeRequest.update({ where: { id: ex.id }, data: { damagePhotoKey: saved.key } });
      await prisma.driver.update({ where: { id: driver.id }, data: { awaitingPhotoOrderId: null } }); // only now: a failed save can be retried
      await tellShop(`⚠️ <b>Damaged return · ${escapeHtml(ex.order.orderNumber)}</b>\nDriver: ${escapeHtml(driver.name)}`, careLink('Open in Care'), largest.file_id);
      await askAmount(ex, driver);
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'damage photo save failed');
      await driverSend(driver, '⚠️ Couldn’t save the photo — please send it again.');
    }
  });

  bot.callbackQuery(/^xa:([a-z0-9]+):(\d{1,7}|other|shop)$/, async (ctx) => {
    const [, exchangeId, a] = ctx.match;
    const found = await exchangeForDriver(exchangeId!, ctx.from.id);
    if (!found) return void (await ctx.answerCallbackQuery({ text: 'This isn’t your delivery', show_alert: true }));
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
    if (a === 'shop') {
      await ctx.answerCallbackQuery({ text: 'The shop will set it' });
      await tellShop(`⚠️ <b>${escapeHtml(found.ex.order.orderNumber)}</b> · damaged return — please set the charge.`, careLink('Set in Care'));
      return;
    }
    if (a === 'other') {
      await prisma.driver.update({ where: { id: found.driver.id }, data: { awaitingDamageAmountId: found.ex.id } });
      await ctx.answerCallbackQuery();
      await driverSend(found.driver, 'Type the amount in ETB (numbers only):', { reply_markup: { force_reply: true, input_field_placeholder: 'e.g. 500' } });
      return;
    }
    try {
      await setDamage(found.ex.id, Number(a), 'driver');
      await ctx.answerCallbackQuery({ text: `✅ ${birr(Number(a))} set` });
    } catch (err) {
      await ctx.answerCallbackQuery({ text: (err as Error).message.slice(0, 190), show_alert: true });
    }
  });

  // Typed damage amount
  bot.on('message:text', async (ctx, next) => {
    if (ctx.chat.type !== 'private' || !ctx.from) return next();
    const driver = await prisma.driver.findUnique({ where: { telegramId: BigInt(ctx.from.id) } });
    if (!driver?.awaitingDamageAmountId) return next();
    const amount = Number(ctx.message.text.replace(/[^\d]/g, ''));
    if (!amount || amount > 1_000_000) return void (await driverSend(driver, 'Numbers only, e.g. 500', { reply_markup: { force_reply: true } }));
    const exchangeId = driver.awaitingDamageAmountId;
    await prisma.driver.update({ where: { id: driver.id }, data: { awaitingDamageAmountId: null } });
    try {
      await setDamage(exchangeId, amount, 'driver');
      await driverSend(driver, `✅ Damage charge ${birr(amount)} set.`, { reply_markup: driverKeyboard() });
    } catch (err) {
      await driverSend(driver, `⚠️ ${(err as Error).message}`);
    }
  });

  // Trusted driver collected the damage cash → their cash record
  bot.callbackQuery(/^xc:([a-z0-9]+)$/, async (ctx) => {
    const found = await exchangeForDriver(ctx.match[1]!, ctx.from.id);
    if (!found) return void (await ctx.answerCallbackQuery({ text: 'This isn’t your delivery', show_alert: true }));
    if (!found.driver.canPriceDamage) return void (await ctx.answerCallbackQuery({ text: 'The customer pays this digitally', show_alert: true }));
    const r = await prisma.exchangeRequest.updateMany({
      where: { id: found.ex.id, damageStatus: 'due' },
      data: { damageStatus: 'paid', damagePayMethod: 'cash', damagePaidAt: new Date(), damageCashDriverId: found.driver.id },
    });
    await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
    if (!r.count) return void (await ctx.answerCallbackQuery({ text: 'Already settled' }));
    await prisma.orderEvent.create({ data: { orderId: found.ex.orderId, type: 'exchange_damage_paid', message: `Damage charge ${birr(found.ex.damageFee)} collected in cash by ${found.driver.name}` } });
    await ctx.answerCallbackQuery({ text: '✅ Recorded — hand it to the shop' });
    await tellShop(`💵 <b>${escapeHtml(found.ex.order.orderNumber)}</b> · ${escapeHtml(found.driver.name)} collected the damage charge (${birr(found.ex.damageFee)}).`);
    await maybeCompleteExchange(found.ex.id);
  });
}
