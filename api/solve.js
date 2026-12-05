const limits = new Map();

module.exports = async (req, res) => {
  if (req.method !== 'POST')
    return res.status(405).json({ error: 'METHOD' });

  const {
    image, mime, grade, subject, mode,
    lang, note, question, previous
  } = req.body || {};

  if (!process.env.GEMINI_API_KEY)
    return res.status(503).json({ error: 'UNAVAILABLE' });

  if (
    typeof image !== 'string' ||
    image.length > 3500000 ||
    !['image/jpeg', 'image/png', 'image/webp'].includes(mime)
  )
    return res.status(400).json({ error: 'PHOTO' });

  const now = Date.now();
  const ip = String(
    req.headers['x-forwarded-for'] ||
    req.socket?.remoteAddress ||
    'unknown'
  ).split(',')[0];

  for (const [k, v] of limits)
    if (v.until <= now) limits.delete(k);

  const bucket = limits.get(ip) || {
    count: 0,
    until: now + 60000
  };

  if (bucket.count >= 5)
    return res.status(429).json({ error: 'RATE' });

  bucket.count++;
  limits.set(ip, bucket);

  try {
    const model =
      process.env.GEMINI_MODEL || 'gemini-2.5-flash';

    const prompt = `
You are a school tutor.
Answer in ${lang === 'kk' ? 'Kazakh' : 'Russian'}.
Grade: ${String(grade).slice(0, 3)}.
Subject: ${String(subject).slice(0, 80)}.
Mode: ${String(mode).slice(0, 80)}.
Note: ${String(note || '').slice(0, 500)}.
Explain the photographed task step by step,
final answer separately, plain text.
If a follow-up is supplied, answer it
using the photo and previous answer.
Previous answer: ${String(previous || '').slice(0, 12000)}.
Follow-up: ${String(question || '').slice(0, 1000)}
`;

    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': process.env.GEMINI_API_KEY
        },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: prompt },
              {
                inline_data: {
                  mime_type: mime,
                  data: image
                }
              }
            ]
          }]
        })
      }
    );

    const d = await r.json();

    if (!r.ok) {
      console.error('Gemini status', r.status);

      return res.status(
        r.status === 429 ? 429 : 502
      ).json({
        error:
          r.status === 429 ? 'QUOTA' :
          r.status === 503 ? 'BUSY' :
          'UNAVAILABLE'
      });
    }

    const answer = d.candidates?.[0]?.content?.parts
      ?.map(p => p.text || '')
      .join('\n');

    if (!answer)
      return res.status(502).json({ error: 'EMPTY' });

    return res.json({ answer });

  } catch (e) {
    console.error('Gemini connection', e.name);
    return res.status(502).json({
      error: 'UNAVAILABLE'
    });
  }
};
