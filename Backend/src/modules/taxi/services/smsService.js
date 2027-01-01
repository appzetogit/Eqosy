import { env } from '../../../config/env.js';
import { ApiError } from '../../../utils/ApiError.js';
import { AdminBusinessSetting } from '../admin/models/AdminBusinessSetting.js';

// Direct address disabled: the live server cannot connect to SMS India Hub.
// const SMS_INDIA_HUB_ENDPOINT = 'https://cloud.smsindiahub.in/api/mt/SendSMS';
// SMS_INDIA_HUB_URL (.env) holds the Cloudflare Worker address that relays the request.
const SMS_INDIA_HUB_PATH = '/api/mt/SendSMS';
const SMS_SEND_FAILED_MESSAGE = 'We could not send the OTP. Please try again.';
const DLT_TEMPLATE_TEXT =
  process.env.SMS_DLT_TEMPLATE_TEXT ||
  'Welcome to Eqosy. Your OTP for registration is ##var##.BGADEC';
const DEFAULT_BRAND_NAME = 'Eqosy';

const isTruthy = (value) => ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());

const readValue = (...values) => {
  for (const value of values) {
    if (typeof value === 'string') {
      const trimmedValue = value.trim();
      if (trimmedValue) {
        return trimmedValue;
      }
    }
  }

  return '';
};

const normalizeIndianPhone = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '').trim();

  if (digits.length === 12 && digits.startsWith('91')) {
    return digits;
  }

  if (digits.length === 11 && digits.startsWith('0')) {
    return `91${digits.slice(1)}`;
  }

  if (digits.length === 10) {
    return `91${digits}`;
  }

  return digits;
};

const maskSecret = (value) => {
  const stringValue = String(value || '');

  if (!stringValue) {
    return '';
  }

  if (stringValue.length <= 6) {
    return `${'*'.repeat(Math.max(stringValue.length - 2, 0))}${stringValue.slice(-2)}`;
  }

  return `${stringValue.slice(0, 3)}${'*'.repeat(stringValue.length - 6)}${stringValue.slice(-3)}`;
};

const getSmsIndiaHubConfig = () => {
  const user = readValue(env.sms?.indiaHub?.username, process.env.SMS_INDIA_HUB_USERNAME);
  const password = readValue(env.sms?.indiaHub?.password, process.env.SMS_INDIA_HUB_PASSWORD);
  const apiKey = readValue(
    env.sms?.indiaHub?.apiKeyOverride,
    env.sms?.indiaHub?.apiKey,
    process.env.SMS_INDIA_HUB_API_KEY_OVERRIDE,
    process.env.SMS_INDIA_HUB_API_KEY,
  );
  const senderId = readValue(env.sms?.indiaHub?.senderId, process.env.SMS_INDIA_HUB_SENDER_ID, 'BGADEC');
  const peId = readValue(env.sms?.indiaHub?.peId, process.env.SMS_INDIA_HUB_PE_ID, '1001164203633432409');
  const templateId = readValue(
    env.sms?.indiaHub?.dltTemplateId,
    process.env.SMS_INDIA_HUB_DLT_TEMPLATE_ID,
    '1007282516644508833',
  );

  return {
    user,
    password,
    apiKey,
    senderId,
    peId,
    templateId,
  };
};

const getSmsIndiaHubEndpoint = () => {
  const baseUrl = readValue(process.env.SMS_INDIA_HUB_URL);
  if (!baseUrl) {
    throw new ApiError(500, 'SMS_INDIA_HUB_URL is not configured');
  }
  return new URL(SMS_INDIA_HUB_PATH, baseUrl);
};

const logSmsConfigDebug = (config) => {
  if (process.env.NODE_ENV === 'production') {
    return;
  }

  console.log('[smsService] resolved SMS auth config =', {
    user: config.user || '',
    passwordPresent: Boolean(config.password),
    passwordMasked: maskSecret(config.password),
    apiKeyPresent: Boolean(config.apiKey),
    apiKeyMasked: maskSecret(config.apiKey),
    senderId: config.senderId || '',
    templateId: config.templateId || '',
  });
};

const logSmsPayloadDebug = (payload) => {
  if (process.env.NODE_ENV === 'production') {
    return;
  }

  const debugPayload = {};
  for (const [key, value] of payload.entries()) {
    debugPayload[key] = ['password'].includes(key) ? maskSecret(value) : value;
  }

  console.log('[smsService] final payload before request =', debugPayload);
};

const parseProviderResponse = (responseText) => {
  try {
    return JSON.parse(responseText);
  } catch {
    return null;
  }
};

const getConfiguredBrandName = async () => {
  return DEFAULT_BRAND_NAME;
};

const renderOtpMessage = ({ otp }) => {
  return `Welcome to Eqosy. Your OTP for registration is ${otp}.BGADEC`;
};

const isSuccessfulProviderResponse = (response, responseText) => {
  const parsed = parseProviderResponse(responseText);

  if (parsed && typeof parsed === 'object') {
    return response.ok && String(parsed.ErrorCode || '') === '000';
  }

  return response.ok && !/error|invalid|failed|unauthor|reject|blank/i.test(responseText);
};

const isAuthParsingError = (response, responseText) => {
  const parsed = parseProviderResponse(responseText);
  const errorMessage = String(parsed?.ErrorMessage || responseText || '').toLowerCase();
  const errorCode = String(parsed?.ErrorCode || '');

  return !response.ok || errorCode === '1' || errorCode === '2' || errorMessage.includes('login details cannot be blank');
};

const buildSmsPayload = ({ phone, otp, appName, authMode = 'apiKey' }) => {
  const config = getSmsIndiaHubConfig();

  logSmsConfigDebug(config);

  const useApiKey = authMode === 'apiKey';
  if (useApiKey) {
    if (!config.apiKey) {
      throw new ApiError(500, 'SMS India Hub API key is not configured');
    }
  } else {
    if (!config.user) {
      throw new ApiError(500, 'SMS India Hub user is not configured');
    }

    if (!config.password) {
      throw new ApiError(500, 'SMS India Hub password is not configured');
    }
  }

  if (!config.senderId) {
    throw new ApiError(500, 'SMS sender ID is not configured');
  }

  const normalizedPhone = normalizeIndianPhone(phone);
  if (!/^91\d{10}$/.test(normalizedPhone)) {
    throw new ApiError(400, 'A valid Indian mobile number is required for OTP');
  }

  const payload = new URLSearchParams({
    senderid: config.senderId,
    channel: 'Trans',
    DCS: '0',
    flashsms: '0',
    number: normalizedPhone,
    text: renderOtpMessage({ appName, otp }),
    TemplateId: config.templateId,
    PEID: config.peId || '1001164203633432409',
  });

  if (useApiKey) {
    payload.set('APIKey', config.apiKey);
  } else {
    payload.set('user', config.user);
    payload.set('password', config.password);
  }

  logSmsPayloadDebug(payload);

  return payload;
};

const dispatchSmsIndiaHub = async ({ phone, message, templateId, purpose = 'otp' }) => {
  if (isTruthy(env.sms.useDefaultOtp)) {
    return {
      mode: 'debug',
      message: 'Default OTP mode enabled',
    };
  }

  const msisdn = normalizeIndianPhone(phone);
  if (!/^91\d{10}$/.test(msisdn)) {
    throw new ApiError(400, 'A valid Indian mobile number is required for OTP');
  }

  const config = getSmsIndiaHubConfig();
  const resolvedTemplateId = readValue(templateId, config.templateId, '1007282516644508833');
  if (!config.apiKey) {
    throw new ApiError(500, 'SMS India Hub API key is not configured');
  }

  console.log(`[SMS] Dispatching ${purpose} SMS to ******${msisdn.slice(-4)} via SMS India Hub...`);

  const sendUrl = getSmsIndiaHubEndpoint();
  sendUrl.searchParams.append('APIKey', config.apiKey);
  sendUrl.searchParams.append('senderid', config.senderId);
  sendUrl.searchParams.append('channel', 'Trans');
  // 8 = Unicode: required for Hindi and other non-English text, which arrives as "????" with 0.
  sendUrl.searchParams.append('DCS', /[^\x00-\x7F]/.test(message) ? '8' : '0');
  sendUrl.searchParams.append('flashsms', '0');
  sendUrl.searchParams.append('number', msisdn);
  sendUrl.searchParams.append('text', message);
  sendUrl.searchParams.append('TemplateId', resolvedTemplateId);
  sendUrl.searchParams.append('PEID', config.peId);

  const maskedPhone = `******${msisdn.slice(-4)}`;
  let response;
  let finalResponseText = '';

  // No automatic retry: after a timeout the customer could receive two messages.
  try {
    response = await fetch(sendUrl.toString(), { signal: AbortSignal.timeout(15000) });
    finalResponseText = (await response.text()).trim();
  } catch (err) {
    console.warn(`[SMS] ${purpose} to ${maskedPhone} failed: ${err.cause?.code || err.name}`);
    throw new ApiError(502, SMS_SEND_FAILED_MESSAGE);
  }

  // SMS India Hub answers HTTP 200 even when it refuses an SMS; only ErrorCode 000 means accepted.
  const parsed = parseProviderResponse(finalResponseText);
  const errorCode = String(parsed?.ErrorCode ?? '') || 'none';
  console.log(`[SMS] ${purpose} to ${maskedPhone}: HTTP ${response.status}, code ${errorCode}`);
  if (!response.ok || errorCode !== '000') {
    throw new ApiError(502, SMS_SEND_FAILED_MESSAGE);
  }

  return {
    mode: 'live',
    message: 'OTP sent successfully',
    providerResponse: finalResponseText,
    jobId: parsed.JobId || null,
  };
};

export const formatDeliveryDropOtpMessage = ({ otp, orderId = '', templateText = '' }) => {
  const code = String(otp || '').trim();
  const displayOrderId = String(orderId || '').trim();
  const rawTemplate = String(templateText || '').trim();
  if (!rawTemplate) {
    return `Welcome to the Eqosy powered by Appzeto.Your OTP for registration is ${code}.BGADEC`;
  }

  if (/##otp##|\{otp\}|##order_id##|\{orderId\}/i.test(rawTemplate)) {
    return rawTemplate
      .replace(/##otp##|\{otp\}/gi, code)
      .replace(/##order_id##|\{orderId\}/gi, displayOrderId || 'Eqosy');
  }

  const varMatches = rawTemplate.match(/##var##/gi) || [];
  if (varMatches.length >= 2) {
    let idx = 0;
    return rawTemplate.replace(/##var##/gi, () => {
      idx += 1;
      return idx === 1 ? (displayOrderId || 'Eqosy') : code;
    });
  }
  if (varMatches.length === 1) {
    return rawTemplate.replace(/##var##/gi, code);
  }
  return rawTemplate;
};

export const sendOtpSms = async ({ phone, otp, purpose = 'otp' }) => {
  const message = `Welcome to the Eqosy powered by Appzeto.Your OTP for registration is ${otp}.BGADEC`;
  return dispatchSmsIndiaHub({ phone, message, purpose });
};

/**
 * Tracking-link SMS to the receiver of an "Order for someone else" order, in the customer's language.
 * Operators only deliver DLT-approved text, so a language is used only once its template id is configured:
 *   SMS_TRACKING_TEMPLATE_ID_HI=...            (EN, HI, BN, MR, GU, TA, TE, KN, ML, PA, OR, UR)
 *   SMS_TRACKING_TEMPLATE_TEXT_HI=...          (optional, when the approved wording differs from ours)
 * Without one for the chosen language the English template is used; without either, no SMS is sent.
 */
export const sendRecipientTrackingSms = async ({ phone, language, buildMessage }) => {
  const resolved = [language, 'en'].find((lang) =>
    readValue(process.env[`SMS_TRACKING_TEMPLATE_ID_${lang.toUpperCase()}`]),
  );
  if (!resolved) {
    console.warn('[SMS] recipient tracking SMS skipped: SMS_TRACKING_TEMPLATE_ID_EN is not configured');
    return { mode: 'skipped' };
  }

  const suffix = resolved.toUpperCase();
  return dispatchSmsIndiaHub({
    phone,
    message: buildMessage(resolved, readValue(process.env[`SMS_TRACKING_TEMPLATE_TEXT_${suffix}`])),
    templateId: readValue(process.env[`SMS_TRACKING_TEMPLATE_ID_${suffix}`]),
    purpose: 'recipient_tracking',
  });
};

/**
 * Send handover OTP SMS to the recipient of an "Order for someone else" food order.
 * Uses dedicated delivery DLT env vars when present, falling back to the approved registration template.
 */
export const sendDeliveryDropOtpSms = async ({ phone, otp, orderId = '' }) => {
  const code = String(otp || '').trim();
  if (!code) {
    throw new ApiError(400, 'Delivery OTP is required');
  }

  const config = getSmsIndiaHubConfig();
  const deliveryTemplateId = readValue(process.env.SMS_INDIA_HUB_DELIVERY_OTP_TEMPLATE_ID);
  const deliveryTemplateText = readValue(process.env.SMS_DELIVERY_OTP_DLT_TEMPLATE_TEXT);

  const templateId = deliveryTemplateId || config.templateId;
  const message = deliveryTemplateId
    ? formatDeliveryDropOtpMessage({
        otp: code,
        orderId,
        templateText:
          deliveryTemplateText ||
          `Your Eqosy delivery OTP is ${code}. Share with delivery partner.BGADEC`,
      })
    : `Welcome to the Eqosy powered by Appzeto.Your OTP for registration is ${code}.BGADEC`;

  return dispatchSmsIndiaHub({
    phone,
    message,
    templateId,
    purpose: 'delivery_drop_otp',
  });
};
