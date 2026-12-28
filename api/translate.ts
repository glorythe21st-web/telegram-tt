type DeepLResponse = {
  translations?: Array<{ text?: unknown }>;
};

type GeminiResponse = {
  candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>;
};

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON body.' }, 400);
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse({ error: 'Invalid request body.' }, 400);
    }

    const { text, targetLang } = body as Record<string, unknown>;
    if (typeof text !== 'string' || !text.trim()) {
      return jsonResponse({ error: 'Text is required.' }, 400);
    }

    if (targetLang !== undefined && (typeof targetLang !== 'string' || !targetLang.trim())) {
      return jsonResponse({ error: 'Target language is invalid.' }, 400);
    }

    const language = typeof targetLang === 'string' ? targetLang : 'EN';
    const deepLKey = process.env.DEEPL_API_KEY;
    const geminiKey = process.env.GEMINI_API_KEY;

    if (deepLKey) {
      const translation = await translateWithDeepL(text, language, deepLKey);
      if (translation) {
        return jsonResponse({ translation, provider: 'deepl' });
      }
    }

    if (geminiKey) {
      const translation = await translateWithGemini(text, language, geminiKey);
      if (translation) {
        return jsonResponse({ translation, provider: 'gemini' });
      }
    }

    return jsonResponse({
      error: deepLKey || geminiKey ? 'Translation failed.' : 'Translation is not configured.',
    }, 502);
  },
};

async function translateWithDeepL(text: string, targetLang: string, key: string): Promise<string | undefined> {
  const endpoint = key.endsWith(':fx')
    ? 'https://api-free.deepl.com/v2/translate'
    : 'https://api.deepl.com/v2/translate';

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
      }),
    });

    if (!response.ok) {
      return undefined;
    }

    const data = await response.json() as DeepLResponse;
    const translation = data.translations?.[0]?.text;
    return typeof translation === 'string' && translation ? translation : undefined;
  } catch {
    return undefined;
  }
}

async function translateWithGemini(text: string, targetLang: string, key: string): Promise<string | undefined> {
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
    + `?key=${encodeURIComponent(key)}`;

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [{
            text: `Translate the following text into ${targetLang}. Return only the translated text, with no commentary.\n\n${text}`,
          }],
        }],
      }),
    });

    if (!response.ok) {
      return undefined;
    }

    const data = await response.json() as GeminiResponse;
    const parts = data.candidates?.[0]?.content?.parts;
    if (!parts?.length || !parts.every((part) => typeof part.text === 'string')) {
      return undefined;
    }

    const translation = parts.map((part) => part.text).join('');
    return translation || undefined;
  } catch {
    return undefined;
  }
}

function jsonResponse(body: Record<string, string>, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...headers,
    },
  });
}
