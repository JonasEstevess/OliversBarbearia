import express from 'express';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { initDb } from './db.js';
import { loadUser, seedAdmin, ensureSetupCode, purgeExpired } from './auth.js';
import { authRouter } from './routes/auth.js';
import { bookingRouter } from './routes/booking.js';
import { adminRouter, mediaRouter } from './routes/admin.js';
import { pushRouter } from './routes/push.js';

// Garante tabelas e conta admin uma vez por instância (cold start na Vercel).
let boot;
const ensureReady = () =>
  (boot ||= initDb()
    .then(seedAdmin)
    .then(ensureSetupCode)
    .then(() => purgeExpired().catch((e) => console.error('limpeza', e.message)))
    .catch((e) => { boot = null; throw e; }));

export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
// Upload de foto aceita até ~1 MB (a imagem já chega comprimida); o resto, 20 KB.
const jsonSmall = express.json({ limit: '20kb' });
const jsonPhoto = express.json({ limit: '1mb' });
app.use((req, res, next) => (/\/photo$/.test(req.path) ? jsonPhoto : jsonSmall)(req, res, next));
app.use((_req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'SAMEORIGIN',
  });
  next();
});

app.use('/api', (req, _res, next) => ensureReady().then(() => next(), next));

// Bloqueia requisições de escrita vindas de outras origens (CSRF).
app.use('/api', (req, res, next) => {
  if (req.method === 'GET') return next();
  const origin = req.get('origin');
  if (origin && new URL(origin).host !== req.get('host')) return res.status(403).json({ error: 'Origem não permitida.' });
  next();
});

app.use('/api', loadUser);
app.use('/api/auth', authRouter);
app.use('/api', bookingRouter);
app.use('/api/admin', adminRouter);
app.use('/api', pushRouter);
app.use('/api', mediaRouter);
app.use('/api', (_req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));

// Em desenvolvimento o Express serve o front; na Vercel, a pasta public/ é servida pela CDN.
if (existsSync(resolve('public'))) app.use(express.static(resolve('public'), { extensions: ['html'], dotfiles: 'allow' }));

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  // Erros do próprio pedido (JSON quebrado, texto grande demais) não são falha do servidor.
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Dados inválidos.' });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Texto grande demais. Encurte e tente de novo.' });
  console.error(err);
  res.status(500).json({ error: 'Erro interno. Tente novamente.' });
});
