// Vercel serverless function: /api/chat  (place this file at api/chat.js)
// Keeps the OpenRouter API key on the server and STREAMS the reply back to the
// browser as plain text, so Tessa can start speaking before the full answer is ready.
//
// Optional env var: OPENROUTER_MODEL  (e.g. a specific fast model). Defaults to the free auto-router.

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

  try {
    const orRes = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'HTTP-Referer': 'https://tessa-pa.vercel.app',
        'X-Title': 'Tessa PA'
      },
      body: JSON.stringify({
        model: process.env.OPENROUTER_MODEL || 'openrouter/free',
        max_tokens: 150,      // replies are 1-3 spoken sentences; a low cap ends generation sooner
        temperature: 0.7,
        stream: true,
        messages: chatMessages
      })
    });

    if (!orRes.ok) {
      let data = null;
      try { data = await orRes.json(); } catch (e) { /* ignore */ }
      res.status(orRes.status).json({ error: (data && data.error && data.error.message) || 'OpenRouter API error' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no'
    });

    const reader = orRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep any incomplete line for the next chunk

      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith('data:')) continue; // skips ": OPENROUTER PROCESSING" keep-alives
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const json = JSON.parse(payload);
          const delta = json.choices && json.choices[0] && json.choices[0].delta && json.choices[0].delta.content;
          if (delta) res.write(delta);
        } catch (e) { /* ignore partial/invalid JSON line */ }
      }
    }

    res.end();
  } catch (err) {
    console.error('Chat proxy error:', err);
    if (res.headersSent) {
      res.end();
    } else {
      res.status(500).json({ error: 'Failed to reach OpenRouter API.' });
    }
  }
};
