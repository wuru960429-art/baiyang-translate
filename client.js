/**
 * 白阳翻译 client half (web UI only).
 *
 * Adds a translated block next to each assistant step as the text streams in.
 * It does NOT replace the official renderer: it registers a separate key on the
 * same slot, so the original node keeps rendering even if this fails.
 */

(function () {
  if (typeof window === 'undefined' || !window.__ModuleLoader__) return;

  var CACHE = new Map();
  var FAILED = new Map();
  var MAX_FAILS = 2;

  function stableSegments(text) {
    var source = String(text == null ? '' : text);
    var segments = [];
    var re = /[^。！？.!?;\r\n]*[。！？.!?;\r\n]+/g;
    var match;
    var last = 0;
    while ((match = re.exec(source)) !== null) {
      if (match[0]) segments.push(match[0]);
      last = re.lastIndex;
    }
    return { segments: segments, remainder: source.slice(last) };
  }

  function isChineseEnough(text) {
    var chinese = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    var letters = (text.match(/[A-Za-z\u00C0-\u024F\u0400-\u04FF\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
    return letters === 0 || chinese > letters;
  }

  var TEXT_KEYS = /(thinking|reasoning|cot|analysis|thought|content|answer|text|markdown)/i;

  function collect(node, out, depth) {
    if (depth > 4 || node == null) return;
    if (typeof node === 'string') {
      if (node.trim().length > 3 && !isChineseEnough(node)) out.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (var i = 0; i < node.length; i += 1) collect(node[i], out, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    var keys = Object.keys(node);
    for (var k = 0; k < keys.length; k += 1) {
      var key = keys[k];
      if (TEXT_KEYS.test(key)) collect(node[key], out, depth + 1);
    }
  }

  function sourceText(props) {
    var candidates = [];
    collect(props, candidates, 0);
    return candidates.join('\n');
  }

  function postTranslate(segments, target) {
    return fetch('/cot-zh/translate', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ segments: segments, target: target || 'zh-CN' })
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }

  function TranslationBlock(props) {
    var React = require('react');
    var target = 'zh-CN';
    var text = sourceText(props);
    var parsed = stableSegments(text);
    var state = React.useState({ version: 0, pending: '' });
    var setState = state[1];

    var missing = parsed.segments.filter(function (s) {
      return !CACHE.has(s) && (FAILED.get(s) || 0) < MAX_FAILS;
    });

    React.useEffect(function () {
      if (!missing.length) return;
      var cancelled = false;
      postTranslate(missing, target).then(function (body) {
        if (cancelled) return;
        (body.results || []).forEach(function (r) {
          if (r.ok && r.translated) CACHE.set(r.source, r.translated);
          else FAILED.set(r.source, (FAILED.get(r.source) || 0) + 1);
        });
        setState(function (prev) { return { version: prev.version + 1, pending: '' }; });
      }).catch(function (error) {
        if (cancelled) return;
        missing.forEach(function (s) { FAILED.set(s, (FAILED.get(s) || 0) + 1); });
        setState(function (prev) { return { version: prev.version + 1, pending: String(error && error.message ? error.message : error) }; });
      });
      return function () { cancelled = true; };
    }, [text, missing.length]);

    if (!parsed.segments.length) return null;

    var lines = parsed.segments.map(function (segment) {
      var done = CACHE.get(segment);
      return done || segment;
    });
    if (parsed.remainder) lines.push(parsed.remainder);

    return React.createElement('div', {
      className: 'cot-zh-block',
      style: { marginTop: '4px', fontSize: '0.85em', opacity: 0.85, whiteSpace: 'pre-wrap' }
    }, lines.join(''));
  }

  window.__ModuleLoader__.load({
    id: 'baiyang-translate',
    factory: function (require) {
      return {
        inject: ['slots'],
        apply: function (ctx) {
          ctx.slots.inject('conversation.chat.node', function () {
            return ctx.slots.register(
              { name: 'conversation.chat.node', key: 'baiyang-translation', locale: 'chat', priority: 0 },
              TranslationBlock
            );
          });
        }
      };
    }
  });
})();
