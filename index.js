import { execFile } from 'node:child_process';

/**
 * 白阳翻译 — thinking-chain -> Chinese translation.
 * Transport: Bing's public web endpoint (free, no key). No third-party code.
 */

export const name = 'baiyang-translate';
export const inject = ['tools', 'webServer'];

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const HOME = 'https://www.bing.com';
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

export async function translateText(text, target = 'zh-CN') {
  const source = String(text == null ? '' : text);
  if (!source.trim()) return { ok: true, translated: '', detected: null, provider: 'bing', ms: 0, skipped: true };
  const started = Date.now();
  const s = await getSession();
  const to = targetCode(target);
  let translated = '';
  let detected = null;
  for (const chunk of splitChunks(source)) {
    const lead = /^(\s*)/.exec(chunk)[1];
    const tail = /(\s*)$/.exec(chunk)[1];
    const piece = chunk.trim();
    if (!piece) { translated += chunk; continue; }
    const r = await translateChunk(s, piece, to);
    detected = detected || r.detected || null;
    translated += lead + r.text + tail;
  }
  return { ok: true, translated, detected, provider: 'bing', target: to, ms: Date.now() - started };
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
    const flush = function* () {
      for (const [index, buffer] of buffers) {
        if (buffer.pending) {
          const rest = buffer.pending;
          buffer.pending = '';
          yield { type: buffer.type, index, text: rest };
        }
      }
    };
    for await (const chunk of source) {
      if (!chunk || typeof chunk !== 'object' || (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta')) {
        if (chunk && chunk.type === 'finish') yield* flush();
        yield chunk;
        continue;
      }
      const buffer = buffers.get(chunk.index) || { type: chunk.type, pending: '' };
      buffer.type = chunk.type;
      buffer.pending += String(chunk.text == null ? '' : chunk.text);
      const { segments, remainder } = stableSegments(buffer.pending);
      buffer.pending = remainder;
      buffers.set(chunk.index, buffer);
      for (const segment of segments) {
        let out = segment;
        if (looksForeign(segment)) {
          try {
            const r = await translate(segment, 'zh-CN');
            if (r && r.ok && r.translated) out = r.translated;
          } catch (_error) {
            out = segment;
          }
        }
        yield { type: chunk.type, index: chunk.index, text: out };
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
              results.push({ ok: true, source: segment, translated: r.translated, detected: r.detected });
            } catch (error) {
              results.push({ ok: false, source: segment, error: error instanceof Error ? error.message : String(error) });
            }
          }
          send(res, 200, { ok: true, provider: 'bing', results });
        } catch (error) {
          send(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }), 'baiyang-translate: translate route');
  }

  return ctx.tools.register({
    name: 'cot_translate',
    description: 'Translates text into Chinese through the free Bing endpoint, used by the thinking-chain translation plugin.',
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
