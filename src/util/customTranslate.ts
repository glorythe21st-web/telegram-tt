// During local development, proxy DeepL through Vite if browser CORS blocks direct requests.

type TranslationProvider = 'deepl' | 'gemini' | 'cache';
type TranslationResult = { text: string; provider: TranslationProvider };

const AUTO_TRANSLATE_CHATS_STORAGE_KEY = 'custom_auto_translate_chats';
const AUTO_TRANSLATE_LIMIT_STORAGE_KEY = 'custom_auto_translate_limit';
export const CUSTOM_AUTO_TRANSLATE_EVENT = 'custom-auto-translate-change';
export const CUSTOM_TRANSLATION_CACHE_EVENT = 'custom-translation-cache-change';
const AUTO_TRANSLATION_REQUEST_GAP = 400;
const DEFAULT_AUTO_TRANSLATE_RECENT_MESSAGE_LIMIT = 3;
const MIN_AUTO_TRANSLATE_RECENT_MESSAGE_LIMIT = 1;
const MAX_AUTO_TRANSLATE_RECENT_MESSAGE_LIMIT = 10;
const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const translationCache = new Map<string, string>();
const pendingTranslations = new Map<string, Promise<TranslationResult>>();
const queuedAutoTranslations = new Map<string, Promise<TranslationResult | undefined>>();
let autoTranslationQueue: Promise<void> = Promise.resolve();
let lastAutoTranslationRequestAt: number | undefined;

declare global {
  interface Window {
    customTranslateCache?: {
      count: () => number;
      clear: () => void;
    };
  }
}

export function hasCyrillic(text: string): boolean {
  return /[а-яё]/i.test(text);
}

export function getAutoTranslateRecentMessageLimit(): number {
  try {
    const storedLimit = localStorage.getItem(AUTO_TRANSLATE_LIMIT_STORAGE_KEY);
    if (!storedLimit) {
      return DEFAULT_AUTO_TRANSLATE_RECENT_MESSAGE_LIMIT;
    }

    const parsedLimit = Number(storedLimit);
    if (!Number.isInteger(parsedLimit)) {
      return DEFAULT_AUTO_TRANSLATE_RECENT_MESSAGE_LIMIT;
    }

    return Math.max(
      MIN_AUTO_TRANSLATE_RECENT_MESSAGE_LIMIT,
      Math.min(MAX_AUTO_TRANSLATE_RECENT_MESSAGE_LIMIT, parsedLimit),
    );
  } catch {
    return DEFAULT_AUTO_TRANSLATE_RECENT_MESSAGE_LIMIT;
  }
}

export function setAutoTranslateRecentMessageLimit(limit: number): void {
  if (!Number.isFinite(limit)) {
    throw new RangeError('Auto-translate limit must be a finite number.');
  }

  const normalizedLimit = Math.max(
    MIN_AUTO_TRANSLATE_RECENT_MESSAGE_LIMIT,
    Math.min(MAX_AUTO_TRANSLATE_RECENT_MESSAGE_LIMIT, Math.floor(limit)),
  );
  localStorage.setItem(AUTO_TRANSLATE_LIMIT_STORAGE_KEY, String(normalizedLimit));
}

export function isTranslationCached(text: string, targetLang = 'EN', sourceLang?: string): boolean {
  return getCachedTranslation(getTranslationCacheKey(text, targetLang, sourceLang)) !== undefined;
}

export function getTranslationCacheCount(): number {
  const cacheKeys = new Set(translationCache.keys());

  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const cacheKey = localStorage.key(index);
      if (cacheKey && isTranslationCacheKey(cacheKey)) {
        cacheKeys.add(cacheKey);
      }
    }
  } catch {
    return cacheKeys.size;
  }

  return cacheKeys.size;
}

export function clearTranslationCache(): void {
  try {
    const cacheKeys = new Set(translationCache.keys());
    for (let index = 0; index < localStorage.length; index += 1) {
      const cacheKey = localStorage.key(index);
      if (cacheKey && isTranslationCacheKey(cacheKey)) {
        cacheKeys.add(cacheKey);
      }
    }

    cacheKeys.forEach((cacheKey) => localStorage.removeItem(cacheKey));
  } finally {
    translationCache.clear();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event(CUSTOM_TRANSLATION_CACHE_EVENT));
    }
  }
}

export function isCustomAutoTranslateEnabled(chatId: string): boolean {
  return getCustomAutoTranslateChatIds().includes(chatId);
}

export function setCustomAutoTranslateEnabled(chatId: string, isEnabled: boolean) {
  const chatIds = new Set(getCustomAutoTranslateChatIds());
  if (isEnabled) {
    chatIds.add(chatId);
  } else {
    chatIds.delete(chatId);
  }

  localStorage.setItem(AUTO_TRANSLATE_CHATS_STORAGE_KEY, JSON.stringify(Array.from(chatIds)));
  window.dispatchEvent(new Event(CUSTOM_AUTO_TRANSLATE_EVENT));
}

export function queueAutoTranslation(
  chatId: string,
  text: string,
  targetLang = 'EN',
  shouldContinue: () => boolean = () => true,
): Promise<TranslationResult | undefined> {
  const cacheKey = getTranslationCacheKey(text, targetLang);
  const queueKey = `${chatId}:${cacheKey}`;
  const cachedText = getCachedTranslation(cacheKey);
  if (cachedText !== undefined) {
    return Promise.resolve({ text: cachedText, provider: 'cache' });
  }

  const pendingTranslation = pendingTranslations.get(cacheKey);
  if (pendingTranslation) {
    return pendingTranslation;
  }

  const queuedTranslation = queuedAutoTranslations.get(queueKey);
  if (queuedTranslation) {
    return queuedTranslation;
  }

  const translation = autoTranslationQueue.then(async () => {
    if (!isCustomAutoTranslateEnabled(chatId) || !shouldContinue()) {
      return undefined;
    }

    const cachedTextAfterQueue = getCachedTranslation(cacheKey);
    if (cachedTextAfterQueue !== undefined) {
      return { text: cachedTextAfterQueue, provider: 'cache' as const };
    }

    const elapsedSinceLastRequest = lastAutoTranslationRequestAt === undefined
      ? AUTO_TRANSLATION_REQUEST_GAP
      : Date.now() - lastAutoTranslationRequestAt;
    if (elapsedSinceLastRequest < AUTO_TRANSLATION_REQUEST_GAP) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, AUTO_TRANSLATION_REQUEST_GAP - elapsedSinceLastRequest);
      });
    }

    if (!isCustomAutoTranslateEnabled(chatId) || !shouldContinue()) {
      return undefined;
    }

    lastAutoTranslationRequestAt = Date.now();
    return translateWithFallback(text, targetLang);
  });

  queuedAutoTranslations.set(queueKey, translation);
  autoTranslationQueue = translation.then(() => undefined, () => undefined);
  translation.then(
    () => queuedAutoTranslations.delete(queueKey),
    () => queuedAutoTranslations.delete(queueKey),
  );

  return translation;
}

function getTranslationCacheKey(text: string, targetLang: string, sourceLang?: string) {
  return `${targetLang}:${sourceLang || 'auto'}:${text}`;
}

function isTranslationCacheKey(key: string): boolean {
  const [targetLang, sourceLang] = key.split(':', 3);
  const isLanguageCode = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;

  return isLanguageCode.test(targetLang) && (sourceLang === 'auto' || isLanguageCode.test(sourceLang));
}

function getCustomAutoTranslateChatIds(): string[] {
  try {
    const storedChatIds = localStorage.getItem(AUTO_TRANSLATE_CHATS_STORAGE_KEY);
    const parsedChatIds: unknown = storedChatIds ? JSON.parse(storedChatIds) : [];
    return Array.isArray(parsedChatIds)
      ? parsedChatIds.filter((chatId): chatId is string => typeof chatId === 'string')
      : [];
  } catch {
    return [];
  }
}

export async function translateWithFallback(
  text: string,
  targetLang = 'EN',
  sourceLang?: string,
): Promise<{ text: string; provider: 'deepl' | 'gemini' | 'cache' }> {
  const cacheKey = getTranslationCacheKey(text, targetLang, sourceLang);
  const cachedText = getCachedTranslation(cacheKey);

  if (cachedText !== undefined) {
    return { text: cachedText, provider: 'cache' };
  }

  const pendingTranslation = pendingTranslations.get(cacheKey);
  if (pendingTranslation) {
    return pendingTranslation;
  }

  let translation: Promise<TranslationResult>;
  if (import.meta.env.DEV) {
    const deepLKey = getApiKey('VITE_DEEPL_API_KEY', 'custom_deepl_api_key');
    const geminiKey = getApiKey('VITE_GEMINI_API_KEY', 'custom_gemini_api_key');

    if (!deepLKey && !geminiKey) {
      throw new Error('Translation is not configured. Set a DeepL or Gemini API key.');
    }

    translation = translateAndCache({
      cacheKey,
      deepLKey,
      geminiKey,
      sourceLang,
      targetLang,
      text,
    });
  } else {
    translation = translateViaServer(text, targetLang).then((result) => {
      cacheTranslation(cacheKey, result.text);
      return result;
    });
  }

  pendingTranslations.set(cacheKey, translation);

  try {
    return await translation;
  } finally {
    pendingTranslations.delete(cacheKey);
  }
}

async function translateViaServer(text: string, targetLang: string): Promise<TranslationResult> {
  const response = await fetch('/api/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, targetLang }),
  });
  const data = await response.json() as {
    translation?: unknown;
    provider?: unknown;
    error?: unknown;
  };

  if (
    !response.ok
    || typeof data.translation !== 'string'
    || (data.provider !== 'deepl' && data.provider !== 'gemini')
  ) {
    throw new Error(typeof data.error === 'string' ? data.error : 'Translation request failed.');
  }

  return { text: data.translation, provider: data.provider };
}

async function translateAndCache({
  cacheKey,
  deepLKey,
  geminiKey,
  sourceLang,
  targetLang,
  text,
}: {
  cacheKey: string;
  deepLKey?: string;
  geminiKey?: string;
  sourceLang?: string;
  targetLang: string;
  text: string;
}): Promise<TranslationResult> {
  if (deepLKey) {
    const translatedText = await translateWithDeepL(text, targetLang, sourceLang, deepLKey);
    if (translatedText !== undefined) {
      cacheTranslation(cacheKey, translatedText);
      return { text: translatedText, provider: 'deepl' };
    }
  }

  if (geminiKey) {
    const translatedText = await translateWithGemini(text, targetLang, sourceLang, geminiKey);
    if (translatedText !== undefined) {
      cacheTranslation(cacheKey, translatedText);
      return { text: translatedText, provider: 'gemini' };
    }
  }

  throw new Error('Translation failed: no configured provider could complete the request.');
}

async function translateWithDeepL(
  text: string,
  targetLang: string,
  sourceLang: string | undefined,
  key: string,
): Promise<string | undefined> {
  const isFreeKey = key.endsWith(':fx');
  const endpoint = import.meta.env.DEV
    ? `${isFreeKey ? '/deepl-free' : '/deepl-pro'}/v2/translate`
    : `${isFreeKey ? 'https://api-free.deepl.com' : 'https://api.deepl.com'}/v2/translate`;

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `DeepL-Auth-Key ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: [text],
        target_lang: targetLang.toUpperCase(),
        source_lang: sourceLang ? sourceLang.toUpperCase() : undefined,
      }),
    });

    if (!response.ok) {
      return undefined;
    }

    const data = await response.json() as { translations?: Array<{ text?: string }> };
    const translatedText = data.translations?.[0]?.text;
    return typeof translatedText === 'string' ? translatedText : undefined;
  } catch {
    return undefined;
  }
}

async function translateWithGemini(
  text: string,
  targetLang: string,
  sourceLang: string | undefined,
  key: string,
): Promise<string | undefined> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${key}`;
  const sourceInstruction = sourceLang ? ` The source language is ${sourceLang}.` : '';
  const prompt = [
    `Translate the following text into ${targetLang}.${sourceInstruction}`,
    'Return only the translated text, with no commentary, quotes, or explanations.',
    'Preserve formatting and line breaks, and keep Russian slang natural and technical terms accurate.',
    '',
    text,
  ].join('\n');

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
      }),
    });

    if (!response.ok) {
      return undefined;
    }

    const data = await response.json() as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const parts = data.candidates?.[0]?.content?.parts;
    if (!parts) {
      return undefined;
    }

    if (!parts.every((part) => typeof part.text === 'string')) {
      return undefined;
    }

    const translatedText = parts.map((part) => part.text).join('');
    return translatedText || !text ? translatedText : undefined;
  } catch {
    return undefined;
  }
}

function getApiKey(environmentKey: string, storageKey: string): string | undefined {
  const environmentValue = import.meta.env[environmentKey];
  if (typeof environmentValue === 'string' && environmentValue) {
    return environmentValue;
  }

  try {
    return localStorage.getItem(storageKey) || undefined;
  } catch {
    return undefined;
  }
}

function getCachedTranslation(cacheKey: string): string | undefined {
  if (translationCache.has(cacheKey)) {
    return translationCache.get(cacheKey);
  }

  try {
    const cachedText = localStorage.getItem(cacheKey);
    if (typeof cachedText === 'string') {
      translationCache.set(cacheKey, cachedText);
      return cachedText;
    }
  } catch {
    return undefined;
  }

  return undefined;
}

function cacheTranslation(cacheKey: string, translatedText: string) {
  translationCache.set(cacheKey, translatedText);

  try {
    localStorage.setItem(cacheKey, translatedText);
  } catch {
    // The in-memory cache remains available when persistent browser storage is disabled.
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CUSTOM_TRANSLATION_CACHE_EVENT));
  }
}

if (import.meta.env.DEV && typeof window !== 'undefined') {
  window.customTranslateCache = {
    count: getTranslationCacheCount,
    clear: clearTranslationCache,
  };
}
