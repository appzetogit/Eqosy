/**
 * Texts for the person receiving an "Order for someone else" order, in every language the app offers
 * (Frontend/src/shared/language/languages.js). {sender} is the person who placed the order.
 *
 * The SMS text is registered with DLT word for word. After changing `ordered`, `track` or smsTemplate(),
 * the new text must be approved on the DLT portal again, otherwise operators drop the SMS.
 */
const TEXTS = {
  en: { stop: '.', hello: 'Hi', someone: 'Someone', title: 'An order is coming for you', ordered: '{sender} has placed an order for you on Eqosy', track: 'Track it live', noLogin: 'No app or login needed.' },
  hi: { stop: '।', hello: 'नमस्ते', someone: 'किसी अपने', title: 'आपके लिए ऑर्डर आ रहा है', ordered: '{sender} ने Eqosy से आपके लिए ऑर्डर किया है', track: 'लाइव ट्रैक करें', noLogin: 'ऐप या लॉगिन की ज़रूरत नहीं है।' },
  bn: { stop: '।', hello: 'নমস্কার', someone: 'আপনার পরিচিত কেউ', title: 'আপনার জন্য একটি অর্ডার আসছে', ordered: '{sender} Eqosy থেকে আপনার জন্য অর্ডার করেছেন', track: 'লাইভ ট্র্যাক করুন', noLogin: 'অ্যাপ বা লগইন লাগবে না।' },
  mr: { stop: '.', hello: 'नमस्कार', someone: 'तुमच्या ओळखीच्या व्यक्ती', title: 'तुमच्यासाठी ऑर्डर येत आहे', ordered: '{sender} यांनी Eqosy वरून तुमच्यासाठी ऑर्डर केली आहे', track: 'लाइव्ह ट्रॅक करा', noLogin: 'अ‍ॅप किंवा लॉगिनची गरज नाही.' },
  gu: { stop: '.', hello: 'નમસ્તે', someone: 'તમારા કોઈ પરિચિત', title: 'તમારા માટે ઓર્ડર આવી રહ્યો છે', ordered: '{sender} એ Eqosy પરથી તમારા માટે ઓર્ડર કર્યો છે', track: 'લાઇવ ટ્રૅક કરો', noLogin: 'ઍપ કે લૉગિનની જરૂર નથી.' },
  ta: { stop: '.', hello: 'வணக்கம்', someone: 'உங்களுக்குத் தெரிந்தவர்', title: 'உங்களுக்காக ஒரு ஆர்டர் வருகிறது', ordered: '{sender} Eqosy-இல் உங்களுக்காக ஆர்டர் செய்துள்ளார்', track: 'நேரலையில் கண்காணிக்க', noLogin: 'ஆப் அல்லது லாகின் தேவையில்லை.' },
  te: { stop: '.', hello: 'నమస్తే', someone: 'మీకు తెలిసిన వారు', title: 'మీ కోసం ఆర్డర్ వస్తోంది', ordered: '{sender} Eqosy లో మీ కోసం ఆర్డర్ చేశారు', track: 'లైవ్‌లో ట్రాక్ చేయండి', noLogin: 'యాప్ లేదా లాగిన్ అవసరం లేదు.' },
  kn: { stop: '.', hello: 'ನಮಸ್ಕಾರ', someone: 'ನಿಮ್ಮ ಪರಿಚಿತರು', title: 'ನಿಮಗಾಗಿ ಆರ್ಡರ್ ಬರುತ್ತಿದೆ', ordered: '{sender} Eqosy ನಲ್ಲಿ ನಿಮಗಾಗಿ ಆರ್ಡರ್ ಮಾಡಿದ್ದಾರೆ', track: 'ಲೈವ್ ಟ್ರ್ಯಾಕ್ ಮಾಡಿ', noLogin: 'ಆ್ಯಪ್ ಅಥವಾ ಲಾಗಿನ್ ಬೇಕಿಲ್ಲ.' },
  ml: { stop: '.', hello: 'നമസ്കാരം', someone: 'നിങ്ങളുടെ പരിചയക്കാരൻ', title: 'നിങ്ങൾക്കായി ഒരു ഓർഡർ വരുന്നു', ordered: '{sender} Eqosy-യിൽ നിങ്ങൾക്കായി ഓർഡർ ചെയ്തിട്ടുണ്ട്', track: 'ലൈവായി ട്രാക്ക് ചെയ്യുക', noLogin: 'ആപ്പോ ലോഗിനോ ആവശ്യമില്ല.' },
  pa: { stop: '।', hello: 'ਸਤ ਸ੍ਰੀ ਅਕਾਲ', someone: 'ਤੁਹਾਡੇ ਕਿਸੇ ਜਾਣਕਾਰ', title: 'ਤੁਹਾਡੇ ਲਈ ਆਰਡਰ ਆ ਰਿਹਾ ਹੈ', ordered: '{sender} ਨੇ Eqosy ਤੋਂ ਤੁਹਾਡੇ ਲਈ ਆਰਡਰ ਕੀਤਾ ਹੈ', track: 'ਲਾਈਵ ਟਰੈਕ ਕਰੋ', noLogin: 'ਐਪ ਜਾਂ ਲੌਗਇਨ ਦੀ ਲੋੜ ਨਹੀਂ।' },
  or: { stop: '।', hello: 'ନମସ୍କାର', someone: 'ଆପଣଙ୍କ ଜଣେ ପରିଚିତ', title: 'ଆପଣଙ୍କ ପାଇଁ ଅର୍ଡର ଆସୁଛି', ordered: '{sender} Eqosy ରୁ ଆପଣଙ୍କ ପାଇଁ ଅର୍ଡର କରିଛନ୍ତି', track: 'ଲାଇଭ୍ ଟ୍ରାକ୍ କରନ୍ତୁ', noLogin: 'ଆପ୍ କିମ୍ବା ଲଗଇନ୍ ଦରକାର ନାହିଁ।' },
  ur: { stop: '۔', hello: 'السلام علیکم', someone: 'آپ کے کسی جاننے والے', title: 'آپ کے لیے آرڈر آ رہا ہے', ordered: '{sender} نے Eqosy سے آپ کے لیے آرڈر کیا ہے', track: 'لائیو ٹریک کریں', noLogin: 'ایپ یا لاگ اِن کی ضرورت نہیں۔' },
};

// The link domain is part of the DLT-approved text, so it is fixed here instead of following FRONTEND_URL.
const SMS_LINK = 'https://eqosy.com/t/##var##';
const DLT_VAR_MAX_LENGTH = 30;

export const RECIPIENT_LANGUAGES = Object.keys(TEXTS);

export const normalizeRecipientLanguage = (code) => {
  const value = String(code || '').trim().toLowerCase();
  return Object.hasOwn(TEXTS, value) ? value : 'en';
};

/** Names go into messages to strangers: keep letters only, so a name can never carry a link or formatting. */
const cleanName = (name) =>
  Array.from(String(name || '').normalize('NFC').replace(/[^\p{L}\p{M}\p{N}\s\u200c\u200d'-]/gu, ' ').replace(/\s+/g, ' ').trim())
    .slice(0, DLT_VAR_MAX_LENGTH)
    .join('')
    .trim();

const senderLabel = (language, senderName) => cleanName(senderName) || TEXTS[language].someone;
const orderedLine = (language, sender) => `${TEXTS[language].ordered.replace('{sender}', () => sender)}${TEXTS[language].stop}`;

/** Two variables, always in this order: sender name, link code. */
export const smsTemplate = (language) => `${orderedLine(language, '##var##')} ${TEXTS[language].track}: ${SMS_LINK} BGADEC`;

export function buildRecipientSms({ language, senderName, shareId, templateText = '' }) {
  const values = [senderLabel(language, senderName), String(shareId)];
  let index = 0;
  return (templateText || smsTemplate(language)).replace(/##var##/g, () => values[index++] ?? '');
}

export function buildRecipientPush({ language, senderName }) {
  return { title: TEXTS[language].title, body: orderedLine(language, senderLabel(language, senderName)) };
}

/** WhatsApp / share-sheet message; *text* is bold in WhatsApp. */
export function buildRecipientShareText({ language, senderName, recipientName, restaurantName, link }) {
  const t = TEXTS[language];
  const receiver = cleanName(recipientName);
  return [
    `${t.hello}${receiver ? ` *${receiver}*` : ''} 👋`,
    orderedLine(language, `*${senderLabel(language, senderName)}*`),
    '',
    ...(restaurantName ? [`🛍️ ${String(restaurantName).replace(/[*_~`\r\n]/g, ' ').trim()}`] : []),
    `📍 *${t.track}:*`,
    link,
    '',
    t.noLogin,
  ].join('\n');
}
