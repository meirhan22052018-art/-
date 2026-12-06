const crypto = require('crypto');
const LIMIT = 20;

const reserve = `
local u=tonumber(redis.call('GET',KEYS[1]) or '0')
if u>=20 then return {1,u} end
if tonumber(redis.call('GET',KEYS[2]) or '0')>=5 then return {2,u} end
if tonumber(redis.call('GET',KEYS[3]) or '0')>=tonumber(ARGV[2]) then return {3,u} end

for i=1,3 do
  local n=redis.call('INCR',KEYS[i])
  if n==1 then
    redis.call('EXPIRE',KEYS[i],i==2 and 60 or tonumber(ARGV[1]))
  end
end

return {0,u+1}
`;

async function redis(cmd) {
  const r = await fetch(
    process.env.UPSTASH_REDIS_REST_URL,
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' +
          process.env.UPSTASH_REDIS_REST_TOKEN,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(5000)
    }
  );

  const d = await r.json();

  if (!r.ok || d.error) throw Error('REDIS');

  return d.result;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  if (!['GET', 'POST'].includes(req.method))
    return res.status(405).json({error:'METHOD'});

  const global = Number(process.env.GEMINI_DAILY_LIMIT);

  if (
    !process.env.GEMINI_API_KEY ||
    !process.env.UPSTASH_REDIS_REST_URL ||
    !process.env.UPSTASH_REDIS_REST_TOKEN ||
    !Number.isSafeInteger(global) ||
    global < 1
  ) {
    return res.status(503).json({
      error: 'UNAVAILABLE'
    });
  }

  const ip = String(
    req.headers['x-vercel-forwarded-for'] ||
    req.socket?.remoteAddress ||
    'unknown'
  ).split(',')[0].trim();

  const guest = String(
    req.headers['x-guest-id'] || ''
  );

  const hash = s => crypto
    .createHmac(
      'sha256',
      process.env.UPSTASH_REDIS_REST_TOKEN
    )
    .update(s)
    .digest('hex');

  const now = Date.now();

  const day = Math.floor(
    (now + 18000000) / 86400000
  );

  const ttl = Math.max(
    1,
    Math.ceil(
      ((day + 1) * 86400000 - 18000000 - now) / 1000
    )
  );

  const keys = [
    'reshalka:v2:day:' + day + ':' +
      hash(/^[a-f0-9-]{36}$/i.test(guest) ? guest : ip),
    'reshalka:v2:minute:' + hash(ip),
    'reshalka:v2:global:' + day
  ];

  let remaining;

  try {
    if (req.method === 'GET') {
      const used = Number(
        await redis(['GET', keys[0]]) || 0
      );

      return res.json({
        remaining: Math.max(0, LIMIT - used),
        limit: LIMIT
      });
    }

    const {
      image, mime, grade, subject,
      mode, lang, note, question, previous,
      schoolLanguage, images, targetLanguage
    } = req.body || {};

    const photos = Array.isArray(images)
      ? images
      : image
        ? [{data:image,mime}]
        : [];

    const valid =
      photos.length <= 5 &&
      photos.every(p =>
        p &&
        typeof p.data === 'string' &&
        p.data.length &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(p.data) &&
        ['image/jpeg','image/png','image/webp'].includes(p.mime)
      ) &&
      photos.reduce((n,p)=>n+p.data.length,0)<=3500000;

    if (
      !valid ||
      (mode === 'teacher'
        ? !String(question || '').trim()
        : !photos.length)
    ) {
      return res.status(400).json({
        error:'PHOTO'
      });
    }

    const [status, used] = await redis([
      'EVAL', reserve, 3, ...keys, ttl, global
    ]);

    remaining = Math.max(0, LIMIT - used);

    if (status) {
      return res.status(429).json({
        error: [
          '',
          'DAILY_LIMIT',
          'RATE',
          'QUOTA'
        ][status],
        remaining
      });
    }

    try {
      const model =
        process.env.GEMINI_MODEL || 'gemini-2.5-flash';

      const prompt = mode === "schedule"
        ? `Extract the weekly school timetable from the image.
Return only JSON array of objects with day
(Monday=1 to Sunday=7), period (integer 0 to 15; preserve printed numbers, omit blank cells, never shift lesson numbers),
subject (string as printed), room (string or empty
if unknown). Never invent missing entries.
Return [] if unreadable.`
        : mode === 'translate-photo'
        ? `Translate all readable text in the images into ${{
            kk:'Kazakh',
            ru:'Russian',
            en:'English'
          }[targetLanguage] || 'Kazakh'}.
Preserve order. Mark unreadable text; do not invent.`
        : `
School tutor. Read all attached images in order.
If mode is teacher, answer the text question without requiring a photo.
Auto subject means detect automatically.
Answer in ${lang === 'kk' ? 'Kazakh' : 'Russian'}.
Grade ${String(grade).slice(0,3)}.
Adapt vocabulary and methods to this grade.
For grades 1–4 use simple examples and avoid advanced notation unless requested.
School instruction language: ${schoolLanguage === 'ru' ? 'Russian' : 'Kazakh'}.
Keep the answer in the requested interface language.
Subject ${String(subject).slice(0,80)}.
Mode ${String(mode).slice(0,80)}.
Note ${String(note || '').slice(0,500)}.
Explain clearly, final answer separately.
If follow-up, use photo and previous answer.
Previous: ${String(previous || '').slice(-12000)}
Question: ${String(question || '').slice(0,1000)}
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
            ...(mode === "schedule"
              ? {
                  generationConfig: {
                    responseMimeType:"application/json"
                  }
                }
              : {}),
            contents: [{
              parts: [
                {text: prompt},
                ...photos.map(p=>({
                  inline_data: {
                    mime_type:p.mime,
                    data:p.data
                  }
                }))
              ]
            }]
          }),
          signal: AbortSignal.timeout(25000)
        }
      );

      const d = await r.json();

      if (!r.ok) {
        throw Error(
          r.status === 429 ? 'QUOTA' :
          r.status === 503 ? 'BUSY' :
          'UNAVAILABLE'
        );
      }

      const answer = d.candidates?.[0]?.content?.parts
        ?.filter(p => !p.thought)
        .map(p => p.text || '')
        .join('\n');

      if (!answer) throw Error('EMPTY');

      if (mode === 'schedule') {
        let rows;

        try {
          rows = JSON.parse(
            answer.replace(
              /^\s*```(?:json)?\s*|\s*```\s*$/g,
              ''
            )
          );
        } catch {
          throw Error('EMPTY');
        }

        if (
          !Array.isArray(rows) ||
          !rows.length ||
          rows.length > 100 ||
          rows.some(x =>
            !x ||
            !Number.isInteger(x.day) ||
            x.day < 1 ||
            x.day > 7 ||
            !Number.isInteger(x.period) ||
            x.period < 0 ||
            x.period > 15 ||
            typeof x.subject !== 'string' ||
            !x.subject.trim() ||
            (
              x.room != null &&
              !['string','number'].includes(typeof x.room)
            )
          )
        ) {
          throw Error('EMPTY');
        }

        return res.json({
          answer,
          schedule: rows.map(x => ({
            day: x.day,
            period: x.period,
            subject: x.subject.slice(0,100),
            room: String(x.room ?? "").slice(0,40)
          })),
          remaining,
          limit: LIMIT
        });
      }

      return res.json({
        answer,
        remaining,
        limit: LIMIT
      });

    } catch (e) {
      try {
        const used = await redis([
          'EVAL',
          "local n=tonumber(redis.call('GET',KEYS[1]) or '0'); if n>0 then return redis.call('DECR',KEYS[1]) end; return 0",
          1,
          keys[0]
        ]);

        remaining = Math.max(0, LIMIT - used);

      } catch {
        remaining = undefined;
      }

      const error = [
        'QUOTA', 'BUSY', 'EMPTY'
      ].includes(e.message)
        ? e.message
        : 'UNAVAILABLE';

      return res.status(
        error === 'QUOTA' ? 429 : 502
      ).json({
        error,
        remaining
      });
    }

  } catch {
    return res.status(503).json({
      error: 'UNAVAILABLE'
    });
  }
};
