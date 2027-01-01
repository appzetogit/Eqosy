import crypto from 'crypto';
import { logger } from '../../../../utils/logger.js';
import { FoodUser } from '../../../../core/users/user.model.js';
import { sendRecipientTrackingSms } from '../../../taxi/services/smsService.js';
import { FoodOrder } from '../models/order.model.js';
import {
  buildRecipientPush,
  buildRecipientShareText,
  buildRecipientSms,
  normalizeRecipientLanguage,
} from '../utils/recipientMessages.js';
import { notifyOwnersSafely } from './order.helpers.js';

const SHARE_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const SHARE_ID_LENGTH = 14;

/** Unguessable (about 81 bits) but short enough for an SMS link: eqosy.com/t/<id>. */
export const createShareTrackingId = () =>
  Array.from({ length: SHARE_ID_LENGTH }, () => SHARE_ID_ALPHABET[crypto.randomInt(SHARE_ID_ALPHABET.length)]).join('');

/** FRONTEND_URL may list several origins; customers need the public https one. */
const publicAppUrl = () => {
  const origins = String(process.env.FRONTEND_URL || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return origins.find((o) => o.startsWith('https://')) || 'https://eqosy.com';
};

const getSenderName = async (userId) => (await FoodUser.findById(userId).select('name').lean())?.name || '';

/** Ready-to-send WhatsApp / share message for the customer's "order placed" screen. */
export async function getRecipientShareText(order, restaurantName = '') {
  return buildRecipientShareText({
    language: normalizeRecipientLanguage(order.recipient?.language),
    senderName: await getSenderName(order.userId),
    recipientName: order.recipient?.name,
    restaurantName,
    link: `${publicAppUrl()}/t/${order.shareTrackingId}`,
  });
}

/**
 * Tells the receiver of an "Order for someone else" order that it was placed, with the live tracking link.
 * SMS for everyone, plus an app notification when the number has an Eqosy account.
 * Safe to call from every place that confirms an order: only the first call sends. Never throws.
 */
export async function notifyRecipientOrderPlaced(orderId) {
  try {
    const order = await FoodOrder.findOneAndUpdate(
      { _id: orderId, 'recipient.isSomeoneElse': true, 'recipient.notifiedAt': null },
      { $set: { 'recipient.notifiedAt': new Date() } },
      { new: true },
    )
      .select('userId recipient shareTrackingId')
      .lean();
    const phone = String(order?.recipient?.phone || '').replace(/\D/g, '').slice(-10);
    if (!order?.shareTrackingId || phone.length !== 10) return;

    const language = normalizeRecipientLanguage(order.recipient.language);
    const senderName = await getSenderName(order.userId);

    const sendSms = sendRecipientTrackingSms({
      phone,
      language,
      buildMessage: (lang, templateText) =>
        buildRecipientSms({ language: lang, senderName, shareId: order.shareTrackingId, templateText }),
    }).catch((err) => logger.warn(`Recipient tracking SMS failed for order ${orderId}: ${err?.message || err}`));

    const sendPush = (async () => {
      const receiver = await FoodUser.findOne({ phone: { $in: [phone, `91${phone}`, `+91${phone}`] } }).select('_id').lean();
      if (!receiver || String(receiver._id) === String(order.userId)) return;
      await notifyOwnersSafely([{ ownerType: 'USER', ownerId: receiver._id }], {
        ...buildRecipientPush({ language, senderName }),
        data: {
          type: 'recipient_order_placed',
          link: `/food/user/track-shared/${order.shareTrackingId}`,
        },
      });
    })();

    await Promise.all([sendSms, sendPush]);
  } catch (err) {
    logger.warn(`Recipient notification failed for order ${orderId}: ${err?.message || err}`);
  }
}
