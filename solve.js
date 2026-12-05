module.exports = async (req,res) => {
 if(req.method!=='POST') return res.status(405).end();
 const {image,mime,grade,subject,mode,lang,note}=req.body||{};
 if(!process.env.GEMINI_API_KEY) return res.status(503).json({error:'GEMINI_API_KEY is missing'});
 if(typeof image!=='string'||image.length>3500000||!['image/jpeg','image/png','image/webp'].includes(mime)) return res.status(400).json({error:'Invalid image'});
 try {
 const model=process.env.GEMINI_MODEL||'gemini-2.5-flash';
 const r=await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,{method:'POST',headers:{'Content-Type':'application/json','x-goog-api-key':process.env.GEMINI_API_KEY},body:JSON.stringify({contents:[{parts:[{text:`You are a school tutor. Read the image and explain the school task step by step. Language: ${lang==='kk'?'Kazakh':'Russian'}. Grade: ${String(grade).slice(0,3)}. Subject: ${String(subject).slice(0,80)}. Mode: ${String(mode).slice(0,80)}. Student note: ${String(note||'').slice(0,500)}. If unreadable ask for a clearer photo. Use plain text, show final answer separately.`},{inline_data:{mime_type:mime,data:image}}]}]})});
 const d=await r.json(); if(!r.ok)return res.status(r.status===429?429:502).json({error:r.status===429?'Gemini quota exceeded':'Gemini request failed: '+r.status});
 const answer=d.candidates?.[0]?.content?.parts?.map(p=>p.text||'').join('\n'); if(!answer)return res.status(502).json({error:'Empty AI response'});res.json({answer});
 }catch(e){res.status(502).json({error:'Server connection failed'});}
};
