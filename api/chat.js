// Vercel serverless function: /api/chat  (place this file at api/chat.js)
// Keeps the OpenRouter API key on the server and STREAMS the reply back to the
// browser as plain text, so Tessa can start speaking before the full answer is ready.
//
// Optional env var: OPENROUTER_MODEL  (e.g. a specific fast model). Defaults to the free auto-router.

const OR_URL = 'https://openrouter.ai/api/v1/chat/completions';

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    res.status(500).json({ error: 'Server is missing OPENROUTER_API_KEY. Set it in Vercel project settings.' });
    return;
  }

  const { system, messages } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: 'Missing "messages" array in request body.' });
    return;
  }

  // Only send the last few turns: less input = faster first token.
  const recent = messages
    .slice(-8)
    .filter(m => m && (m.role === 'user' || m.role === 'assistant'))
    .map(m => ({ role: m.role, content: String(m.content || '') }));

  const chatMessages = system ? [{ role: 'system', content: system }, ...recent] : recent;
  const model = process.env.OPENROUTER_MODEL || 'openrouter/free';

  const callOpenRouter = (stream, maxTokens) => fetch(OR_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
      'HTTP-Referer': 'https://tessa-pa.vercel.app',
      'X-Title': 'Tessa PA'
    },
    body: JSON.stringify({
      model,
      // Free auto-router can pick "thinking" models that spend tokens on hidden reasoning.
      // A tiny max_tokens can leave NO visible answer, so keep it roomy; the prompt keeps replies short.
      max_tokens: maxTokens,
      temperature: 0.7,
      reasoning: { effort: 'low' },
      stream,
      messages: chatMessages
    })
  });

  let started = false;
  const startOutput = () => {
    if (started) return;
    started = true;
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no'
    });
  };

  try {
    const orRes = await callOpenRouter(true, 800);

    if (!orRes.ok) {
      let data = null;
      try { data = await orRes.json(); } catch (e) { /* ignore */ }
      res.status(orRes.status).json({ error: (data && data.error && data.error.message) || 'OpenRouter API error' });
      return;
    }

    const reader = orRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let gotContent = false;
    let streamError = '';

    const handleLine = (raw) => {
      const line = raw.trim();
      if (!line.startsWith('data:')) return; // skips ": OPENROUTER PROCESSING" keep-alives
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let json;
      try { json = JSON.parse(payload); } catch (e) { return; }
      if (json.error) { streamError = json.error.message || 'Model error'; return; }
      const delta = json.choices && json.choices[0] && json.choices[0].delta && json.choices[0].delta.content;
      if (delta) {
        gotContent = true;
        startOutput();
        res.write(delta);
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep any incomplete line for the next chunk
      lines.forEach(handleLine);
    }
    if (buffer) handleLine(buffer);

    if (gotContent) {
      res.end();
      return;
    }

    // Stream finished with no visible text (reasoning-only reply, mid-stream error, etc.).
    // Fall back to one normal request so the user still gets an answer.
    console.warn('Empty stream from OpenRouter', streamError || '(no error message)');
    const fbRes = await callOpenRouter(false, 1200);
    const fbData = await fbRes.json().catch(() => null);
    const text = fbData && fbData.choices && fbData.choices[0] && fbData.choices[0].message &&
      fbData.choices[0].message.content;

    if (fbRes.ok && text && text.trim()) {
      startOutput();
      res.end(text.trim());
    } else {
      const msg = (fbData && fbData.error && fbData.error.message) || streamError || 'The model returned an empty reply.';
      res.status(502).json({ error: msg });
    }
  } catch (err) {
    console.error('Chat proxy error:', err);
    if (started) {
      res.end();
    } else {
      res.status(500).json({ error: 'Failed to reach OpenRouter API.' });
    }
  }
};
