require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const axios = require('axios');
const nodemailer = require('nodemailer');
const Database = require('better-sqlite3');
const path = require('path');

const app = express();
app.use(bodyParser.json());

// CONFIG (defina no .env)
const PAGE_ACCESS_TOKEN = process.env.PAGE_ACCESS_TOKEN || '';
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || 'verifytoken';
const OWNER_EMAIL = process.env.OWNER_EMAIL || '';
const OPENAI_KEY = process.env.OPENAI_KEY || '';
const PORT = process.env.PORT || 3000;

// Init DB
const dbPath = path.join(__dirname, 'conversations.db');
const db = new Database(dbPath);
db.exec(`CREATE TABLE IF NOT EXISTS conv (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  psid TEXT,
  sender_name TEXT,
  message TEXT,
  time_received TEXT,
  status TEXT,
  flagged INTEGER DEFAULT 0
)`);

// --- Helpers ---
async function sendFBMessage(psid, text) {
  if (!PAGE_ACCESS_TOKEN) {
    console.log('[SIMULADO] Enviar para', psid, text);
    return;
  }
  try {
    await axios.post(`https://graph.facebook.com/v16.0/me/messages?access_token=${PAGE_ACCESS_TOKEN}`, {
      recipient: { id: psid },
      message: { text }
    });
  } catch (e) {
    console.error('Erro enviando FB message', e?.response?.data || e.message);
  }
}

async function sendEmailNotification(subject, body) {
  if (!OWNER_EMAIL || !process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    console.log('[INFO] Email não configurado. Ignorando notificação:', subject);
    return;
  }
  try {
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS }
    });
    await transporter.sendMail({ from: process.env.EMAIL_USER, to: OWNER_EMAIL, subject, text: body });
  } catch (e) {
    console.error('Erro enviando email', e?.response?.data || e.message);
  }
}

// --- FAQ simples (grátis) ---
const FAQ = [
  { q: ['preço', 'quanto custa', 'valor'], a: 'O preço depende do modelo. Me diga marca e modelo que eu já te falo o valor aproximado.' },
  { q: ['prazo', 'tempo'], a: 'Geralmente leva entre 1 a 4 horas, dependendo do modelo. Quer agendar agora?' },
  { q: ['procedimento', 'como funciona'], a: 'Você precisa enviar foto da nota ou comprovante de propriedade e o IMEI. Ao confirmar, eu passo orçamento e agendamos.' },
  { q: ['atendimento', 'presencial', 'remoto'], a: 'Oferecemos remoto e presencial. Qual sua cidade?' }
];
function faqAnswer(text) {
  const t = (text||'').toLowerCase();
  for (const item of FAQ) {
    for (const k of item.q) {
      if (t.includes(k)) return { answer: item.a, confidence: 0.9 };
    }
  }
  return { answer: null, confidence: 0 };
}

// --- OpenAI opzional ---
async function openaiAnswer(prompt) {
  if (!OPENAI_KEY) return { answer: null, confidence: 0 };
  try {
    const resp = await axios.post('https://api.openai.com/v1/chat/completions', {
      model: 'gpt-3.5-turbo',
      messages: [
        { role: 'system', content: 'Você é um assistente que responde dúvidas comerciais sobre serviços de assistência técnica. Não forneça instruções ilegais nem orientações para burlar proteções.' },
        { role: 'user', content: prompt }
      ],
      max_tokens: 300,
      temperature: 0.2
    }, { headers: { Authorization: `Bearer ${OPENAI_KEY}` } });
    const text = resp.data.choices[0].message.content.trim();
    return { answer: text, confidence: 0.85 };
  } catch (e) {
    console.error('OpenAI erro', e?.response?.data || e.message);
    return { answer: null, confidence: 0 };
  }
}

function isAfter22h() {
  const d = new Date();
  const hour = d.getHours();
  return hour >= 22;
}

async function processIncoming(psid, senderName, text) {
  const time_received = new Date().toISOString();
  const insert = db.prepare('INSERT INTO conv (psid, sender_name, message, time_received, status, flagged) VALUES (?, ?, ?, ?, ?, ?)');
  insert.run(psid, senderName, text, time_received, 'new', 0);

  const faq = faqAnswer(text);
  if (faq.answer) {
    await sendFBMessage(psid, faq.answer);
    db.prepare('UPDATE conv SET status = ? WHERE psid=? AND time_received=?').run('answered_faq', psid, time_received);
    return;
  }

  const ai = await openaiAnswer(text);
  if (ai.answer && ai.confidence >= 0.7) {
    await sendFBMessage(psid, ai.answer);
    db.prepare('UPDATE conv SET status = ? WHERE psid=? AND time_received=?').run('answered_ai', psid, time_received);
    return;
  }

  if (isAfter22h()) {
    await sendFBMessage(psid, 'Obrigado pelo contato. No momento estamos fora do horário (após 22h). Registramos sua pergunta e responderemos pessoalmente amanhã cedo. Envie marca, modelo e prova de propriedade se possível.');
    db.prepare('UPDATE conv SET status = ?, flagged = ? WHERE psid=? AND time_received=?').run('waiting_owner', 0, psid, time_received);
    return;
  }

  db.prepare('UPDATE conv SET status = ?, flagged = ? WHERE psid=? AND time_received=?').run('needs_human', 1, psid, time_received);
  await sendFBMessage(psid, 'Vou encaminhar sua mensagem para atendimento humano. Em seguida alguém responderá com detalhes. Obrigado pela paciência.');
  await sendEmailNotification(`Novo atendimento: ${senderName}`, `Mensagem: ${text}\nPSID: ${psid}\nHora: ${time_received}\n\nAcesse o painel para responder: /admin`);
}

// --- Webhook verify ---
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode && token) {
    if (mode === 'subscribe' && token === VERIFY_TOKEN) {
      console.log('WEBHOOK VERIFIED');
      return res.status(200).send(challenge);
    } else {
      return res.sendStatus(403);
    }
  }
  res.sendStatus(404);
});

// --- Webhook receive ---
app.post('/webhook', async (req, res) => {
  const body = req.body;
  if (body.object === 'page') {
    for (const entry of body.entry) {
      for (const ev of entry.messaging) {
        if (ev.message && ev.sender) {
          const psid = ev.sender.id;
          const text = ev.message.text || '';
          const senderName = (ev.sender && ev.sender.name) ? ev.sender.name : 'Cliente';
          console.log('Mensagem recebida:', psid, text);
          await processIncoming(psid, senderName, text);
        }
      }
    }
    res.status(200).send('EVENT_RECEIVED');
  } else {
    res.sendStatus(404);
  }
});

// --- Admin APIs ---
app.get('/api/conversations', (req, res) => {
  const rows = db.prepare('SELECT * FROM conv ORDER BY id DESC LIMIT 200').all();
  res.json(rows);
});

app.post('/api/respond', async (req, res) => {
  const { id, reply } = req.body;
  const row = db.prepare('SELECT * FROM conv WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  await sendFBMessage(row.psid, reply);
  db.prepare('UPDATE conv SET status = ?, flagged = ? WHERE id = ?').run('answered_human', 0, id);
  res.json({ ok: true });
});

// Serve frontend static (if built)
app.use(express.static(path.join(__dirname, '..', 'frontend', 'dist')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'frontend', 'dist', 'index.html')));

app.listen(PORT, () => console.log(`Server listening on ${PORT}`));
