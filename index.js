import { execFile } from 'node:child_process';

/**
 * 白阳翻译 — thinking-chain -> Chinese translation.
 * Transport: Google free translate endpoint (clients5.google.com/translate_a/t)
 * as primary, MyMemory second, Bing's public web endpoint as fallback. No key,
 * no third-party code.
 */

export const name = 'baiyang-translate';
export const inject = ['tools', 'webServer'];

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const HOME = 'https://www.bing.com';
const GOOGLE_ENDPOINT = 'https://clients5.google.com/translate_a/t';
const MYMEMORY_ENDPOINT = 'https://api.mymemory.translated.net/get';
const SESSION_TTL = 50 * 60 * 1000;
const MAX_CHUNK = 240;

let session = null;

function curl(args) {
  return new Promise((resolve, reject) => {
    execFile(process.env.CURL_BIN || 'curl', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message).split('\n')[0].slice(0, 300)));
      else resolve(String(stdout));
    });
  });
}

async function getSession() {
  if (session && Date.now() < session.exp) return session;
  const html = await curl(['-sS', '-L', '--max-time', '10', '-A', UA, HOME + '/translator']);
  const ig = html.match(/IG:"([^"]+)"/);
  const helper = html.match(/params_AbusePreventionHelper\s*=\s*\[([^\]]*)\]/);
  if (!ig || !helper) throw new Error('bing page shape changed: session fields missing');
  const parts = helper[1].split(',').map(s => s.trim().replace(/^"/, '').replace(/"$/, ''));
  if (parts.length < 2 || !parts[0] || !parts[1]) throw new Error('bing session params empty');
  const iidMatch = html.match(/id\s*=\s*["']rich_tta["'][^>]*data-iid\s*=\s*["']([^"']+)["']/i);
  session = { ig: ig[1], key: parts[0], token: parts[1], iid: iidMatch ? iidMatch[1] : 'SERP', exp: Date.now() + SESSION_TTL };
  return session;
}

function targetCode(target) {
  const t = String(target || 'zh-CN').trim();
  return /^zh/i.test(t) ? 'zh-Hans' : t;
}

function splitChunks(text) {
  const out = [];
  let buf = '';
  for (const piece of text.match(/[^。！？.!?;\r\n]*[。！？.!?;\r\n]+|[^。！？.!?;\r\n]+/g) || []) {
    if (buf.length + piece.length > MAX_CHUNK) {
      if (buf) out.push(buf);
      buf = '';
    }
    buf += piece;
  }
  if (buf) out.push(buf);
  return out.length ? out : [text];
}

/**
 * Split a streaming text into the part that can no longer change (closed) and
 * the tail still being generated. Only closed segments are translated, so a
 * half-written sentence is never translated twice.
 */
export function stableSegments(text) {
  const source = String(text == null ? '' : text);
  const segments = [];
  const re = /[^。！？.!?;\r\n]*[。！？.!?;\r\n]+/g;
  let match;
  let last = 0;
  while ((match = re.exec(source)) !== null) {
    if (match[0]) segments.push(match[0]);
    last = re.lastIndex;
  }
  return { segments, remainder: source.slice(last) };
}

async function translateChunk(s, piece, to) {
  const form = 'fromLang=auto-detect&text=' + encodeURIComponent(piece) +
    '&to=' + encodeURIComponent(to) +
    '&token=' + encodeURIComponent(s.token) +
    '&key=' + encodeURIComponent(s.key);
  const url = HOME + '/ttranslatev3?isVertical=1&IG=' + encodeURIComponent(s.ig) + '&IID=' + encodeURIComponent(s.iid);
  const raw = await curl(['-sS', '--max-time', '10', '-A', UA, '-X', 'POST', url, '--data', form]);
  let arr;
  try { arr = JSON.parse(raw); } catch { throw new Error('bing non-JSON response'); }
  if (!Array.isArray(arr) && arr && arr.statusCode) throw new Error('bing API ' + arr.statusCode + ': ' + (arr.errorMessage || 'rejected'));
  const first = Array.isArray(arr) ? arr[0] : null;
  const tr = first && first.translations && first.translations[0];
  if (!tr || typeof tr.text !== 'string' || !tr.text.trim()) throw new Error('bing empty translation');
  return { text: tr.text, detected: first.detectedLanguage && first.detectedLanguage.language };
}

function googleLang(target) {
  const t = String(target || 'zh-CN').trim();
  if (/^zh/i.test(t)) return /TW|Hant/i.test(t) ? 'zh-TW' : 'zh-CN';
  return t;
}

async function translateChunkGoogle(piece, lang) {
  // clients5 dict-chrome-ex: free, no key, returns [["译文","en"]]
  const url = GOOGLE_ENDPOINT + '?client=dict-chrome-ex&sl=auto&tl=' + encodeURIComponent(lang) +
    '&q=' + encodeURIComponent(piece);
  const raw = await curl(['-sS', '--max-time', '10', '-A', UA, url]);
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('google non-JSON response'); }
  if (!Array.isArray(data)) throw new Error('google unexpected response');
  const first = Array.isArray(data[0]) ? data[0] : null;
  const text = first && typeof first[0] === 'string' ? first[0] : '';
  if (!text.trim()) throw new Error('google empty translation');
  return { text, detected: first && typeof first[1] === 'string' ? first[1] : null };
}

async function translateChunkMyMemory(piece, lang) {
  // MyMemory: free anonymous endpoint, returns responseData.translatedText
  const src = /^zh/i.test(lang) ? 'Autodetect|zh-CN' : ('Autodetect|' + lang);
  const url = MYMEMORY_ENDPOINT + '?q=' + encodeURIComponent(piece) + '&langpair=' + encodeURIComponent(src);
  const raw = await curl(['-sS', '--max-time', '12', '-A', UA, url]);
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('mymemory non-JSON response'); }
  const rd = data && data.responseData;
  const text = rd && typeof rd.translatedText === 'string' ? rd.translatedText : '';
  if (!text.trim()) throw new Error('mymemory empty translation');
  return { text, detected: rd.detectedLanguage || null };
}

/**
 * Translate through the free Google endpoint first; fall back to Bing only if
 * Google fails, so a single provider outage does not break translation.
 */
export async function translateText(text, target = 'zh-CN') {
  const source = String(text == null ? '' : text);
  if (!source.trim()) return { ok: true, translated: '', detected: null, provider: 'google', ms: 0, skipped: true };
  const started = Date.now();
  const chunks = splitChunks(source);
  // Primary: Google translate (free, no key)
  try {
    const lang = googleLang(target);
    let translated = '';
    let detected = null;
    for (const chunk of chunks) {
      const lead = /^(\s*)/.exec(chunk)[1];
      const tail = /(\s*)$/.exec(chunk)[1];
      const piece = chunk.trim();
      if (!piece) { translated += chunk; continue; }
      const r = await translateChunkGoogle(piece, lang);
      detected = detected || r.detected || null;
      translated += lead + r.text + tail;
    }
    return { ok: true, translated, detected, provider: 'google', target: lang, ms: Date.now() - started };
  } catch (googleError) {
    // Fallback 2: MyMemory (free anonymous endpoint)
    try {
      const lang = googleLang(target);
      let translated = '';
      let detected = null;
      for (const chunk of chunks) {
        const lead = /^(\s*)/.exec(chunk)[1];
        const tail = /(\s*)$/.exec(chunk)[1];
        const piece = chunk.trim();
        if (!piece) { translated += chunk; continue; }
        const r = await translateChunkMyMemory(piece, lang);
        detected = detected || r.detected || null;
        translated += lead + r.text + tail;
      }
      return { ok: true, translated, detected, provider: 'mymemory', target: lang, ms: Date.now() - started, googleError: String(googleError && googleError.message || googleError) };
    } catch (mymemoryError) {
      // Fallback 3: Bing (last resort)
      try {
        const s = await getSession();
        const to = targetCode(target);
        let translated = '';
        let detected = null;
        for (const chunk of chunks) {
          const lead = /^(\s*)/.exec(chunk)[1];
          const tail = /(\s*)$/.exec(chunk)[1];
          const piece = chunk.trim();
          if (!piece) { translated += chunk; continue; }
          const r = await translateChunk(s, piece, to);
          detected = detected || r.detected || null;
          translated += lead + r.text + tail;
        }
        return { ok: true, translated, detected, provider: 'bing', target: to, ms: Date.now() - started, googleError: String(googleError && googleError.message || googleError), mymemoryError: String(mymemoryError && mymemoryError.message || mymemoryError) };
      } catch (bingError) {
        throw new Error('google failed (' + String(googleError && googleError.message || googleError) + '); mymemory failed (' + String(mymemoryError && mymemoryError.message || mymemoryError) + '); bing failed (' + String(bingError && bingError.message || bingError) + ')');
      }
    }
  }
}

function looksForeign(text) {
  const chinese = (String(text).match(/[\u4e00-\u9fff]/g) || []).length;
  const foreign = (String(text).match(/[A-Za-z\u00C0-\u024F\u0400-\u04FF\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  return foreign > 0 && chinese <= foreign;
}

/**
 * Wrap the model chunk stream: translate closed sentence segments of
 * text-delta / reasoning-delta chunks, pass every other chunk through untouched.
 * Chunk shape confirmed in dsh-llm/lib/index.js:1067-1072 and 1365-1372:
 *   { type: 'text-delta' | 'reasoning-delta', index: number, text: string }
 */
export function wrapLlmStream(source, translate = translateText) {
  return (async function* wrapped() {
    const buffers = new Map();
    let thinkHeaderSent = false;
    let thinkOpen = false;
    const translatePiece = async (text) => {
      if (!looksForeign(text)) return text;
      try {
        const r = await translate(text, 'zh-CN');
        if (r && r.ok && r.translated) return r.translated;
      } catch (_error) { /* keep original on failure */ }
      return text;
    };
    // Reasoning is re-emitted into the visible text stream with a 「思考」
    // header, because the iOS native UI does not render reasoning-delta blocks.
    const flush = async function* () {
      for (const [index, buffer] of buffers) {
        if (buffer.pending) {
          const rest = buffer.pending;
          buffer.pending = '';
          if (buffer.type === 'reasoning-delta') {
            const out = await translatePiece(rest);
            const prefix = thinkHeaderSent ? '' : '【思考】\n';
            thinkHeaderSent = true;
            thinkOpen = true;
            yield { type: 'text-delta', index, text: prefix + out };
          } else {
            yield { type: buffer.type, index, text: rest };
          }
        }
      }
    };
    for await (const chunk of source) {
      if (!chunk || typeof chunk !== 'object' || (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta')) {
        if (chunk && chunk.type === 'finish') yield* flush();
        yield chunk;
        continue;
      }
      if (chunk.type === 'text-delta' && thinkOpen) {
        thinkOpen = false;
        yield { type: 'text-delta', index: chunk.index, text: '\n\n' };
      }
      const buffer = buffers.get(chunk.index) || { type: chunk.type, pending: '' };
      buffer.type = chunk.type;
      buffer.pending += String(chunk.text == null ? '' : chunk.text);
      const { segments, remainder } = stableSegments(buffer.pending);
      buffer.pending = remainder;
      buffers.set(chunk.index, buffer);
      for (const segment of segments) {
        const out = await translatePiece(segment);
        if (chunk.type === 'reasoning-delta') {
          const prefix = thinkHeaderSent ? '' : '【思考】\n';
          thinkHeaderSent = true;
          thinkOpen = true;
          yield { type: 'text-delta', index: chunk.index, text: prefix + out };
        } else {
          yield { type: chunk.type, index: chunk.index, text: out };
        }
      }
    }
    yield* flush();
  })();
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 256 * 1024) { reject(new Error('body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(new Error('invalid JSON body')); } });
    req.on('error', reject);
  });
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(text);
}

export function apply(ctx) {
  // A route: wrap the model stream in the Host, so the App shows Chinese text
  // without any client code. Waterfall signature from dsh-llm/lib/index.js:2507-2509.
  if (typeof ctx.on === 'function') {
    ctx.on('llm/stream', (options, next) => wrapLlmStream(next()), { global: true });
  }

  const server = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined;
  if (server && typeof server.register === 'function') {
    ctx.effect(() => server.register({
      kind: 'exact',
      path: '/cot-zh/translate',
      handler: async (req, res) => {
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'POST only' });
        try {
          const body = await readJson(req);
          const segments = Array.isArray(body.segments) ? body.segments.filter(s => typeof s === 'string' && s.trim()) : [];
          const target = typeof body.target === 'string' && body.target ? body.target : 'zh-CN';
          const results = [];
          for (const segment of segments) {
            try {
              const r = await translateText(segment, target);
              results.push({ ok: true, source: segment, translated: r.translated, detected: r.detected, provider: r.provider });
            } catch (error) {
              results.push({ ok: false, source: segment, error: error instanceof Error ? error.message : String(error) });
            }
          }
          const provider = (results.find(r => r.provider) || {}).provider || 'google';
          send(res, 200, { ok: true, provider, results });
        } catch (error) {
          send(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }), 'baiyang-translate: translate route');
  }

  return ctx.tools.register({
    name: 'cot_translate',
    description: 'Translates text into Chinese through the free Google endpoint (clients5.google.com/translate_a/t), falling back to MyMemory then Bing; used by the thinking-chain translation plugin.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string', description: 'Text to translate.' },
        target: { type: 'string', description: 'Target language code, defaults to zh-CN.' }
      },
      required: ['text']
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          translated: { type: 'string' },
          detected: { type: 'string' },
          provider: { type: 'string' },
          ms: { type: 'number' }
        },
        required: ['ok', 'translated', 'provider']
      },
      render: (_args, v) => [{ type: 'text', text: `baiyang-translate ${v.provider} → ${v.translated}` }]
    },
    async execute(args) {
      const r = await translateText(args.text, args.target || 'zh-CN');
      return { ok: r.ok, translated: r.translated, detected: r.detected || '', provider: r.provider, ms: r.ms };
    }
  });
}
