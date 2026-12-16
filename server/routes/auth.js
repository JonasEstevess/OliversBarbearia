import { Router } from 'express';
import { all, get, run, getSetting } from '../db.js';
import {
  ah, hashPassword, verifyPassword, createSession, destroySession, rateLimit, requireAuth,
  adminExists, safeEqual, consumeResetToken, findInvite, deleteInvite, createResetToken, promoteConfiguredOwner,
  burnPasswordCheck, loginLockedFor, registerLoginFailure, clearLoginFailures,
} from '../auth.js';
import { mailEnabled, sendPasswordResetEmail } from '../mail.js';
import { getBarber } from '../store.js';

export const authRouter = Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const clean = (s, max = 120) => String(s ?? '').trim().slice(0, max);
// Nome de pessoa: sem < > { } ` nem caracteres invisíveis, espaços normalizados.
const cleanName = (s, max = 80) => String(s ?? '').replace(/\s/g, ' ').replace(/[<>{}`\\\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
const digits = (s) => String(s ?? '').replace(/\D/g, '');
const publicUser = ({ password_hash, created_at, accepted_terms_at, staff_role, ...u }) => u;

// Acrescenta cargo na equipe (dono/barbeiro) e perfil de barbeiro ligado.
async function withStaff(u) {
  const b = await get('SELECT id FROM barbers WHERE user_id = ?', [u.id]);
  return { ...publicUser(u), staffRole: u.role === 'admin' ? u.staff_role || 'owner' : null, barberId: b?.id || null };
}

function validate({ name, email, phone, password }, { needPhone = true } = {}) {
  if (name.length < 2) return 'Informe seu nome.';
  if (!EMAIL_RE.test(email)) return 'E-mail inválido.';
  if (needPhone && phone.length < 10) return 'Informe um WhatsApp com DDD.';
  if (password.length < 8) return 'A senha precisa ter ao menos 8 caracteres.';
  return null;
}

authRouter.post('/register', rateLimit(10), ah(async (req, res) => {
  const data = {
    name: cleanName(req.body.name),
    email: clean(req.body.email).toLowerCase(),
    phone: digits(req.body.phone).slice(0, 13),
    password: String(req.body.password ?? ''),
  };
  const error = validate(data);
  if (error) return res.status(400).json({ error });
  if (req.body.acceptTerms !== true && req.body.acceptTerms !== 'on')
    return res.status(400).json({ error: 'Para criar a conta, aceite a Política de Privacidade.' });
  if (await get('SELECT 1 AS x FROM users WHERE email = ?', [data.email]))
    return res.status(409).json({ error: 'Este e-mail já tem cadastro. Faça login.' });

  const { lastInsertRowid: id } = await run(
    "INSERT INTO users (name, email, phone, password_hash, accepted_terms_at) VALUES (?, ?, ?, ?, datetime('now'))",
    [data.name, data.email, data.phone, hashPassword(data.password)]
  );
  await promoteConfiguredOwner(data.email);
  await createSession(res, id);
  res.status(201).json({ user: await withStaff(await get('SELECT * FROM users WHERE id = ?', [id])) });
}));

authRouter.post('/login', rateLimit(10), ah(async (req, res) => {
  const email = clean(req.body.email).toLowerCase();
  const password = String(req.body.password ?? '');
  const locked = await loginLockedFor(email);
  if (locked) return res.status(429).json({ error: `Muitas tentativas erradas. Tente de novo em ${locked} min ou use "Esqueci minha senha".` });
  const user = await get('SELECT * FROM users WHERE email = ?', [email]);
  const ok = user ? verifyPassword(password, user.password_hash) : burnPasswordCheck(password);
  if (!user || !ok) {
    await registerLoginFailure(email);
    return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
  }
  await clearLoginFailures(email);
  const promoted = await promoteConfiguredOwner(user.email);
  await createSession(res, user.id);
  res.json({ user: await withStaff(promoted ? await get('SELECT * FROM users WHERE id = ?', [user.id]) : user) });
}));

authRouter.post('/logout', ah(async (req, res) => {
  await destroySession(req, res);
  res.json({ ok: true });
}));

authRouter.get('/me', (req, res) => res.json({ user: req.user || null }));

// ---------- configuração inicial do administrador ----------
authRouter.get('/setup', ah(async (_req, res) => res.json({ needsSetup: !(await adminExists()) })));

authRouter.post('/setup', rateLimit(5), ah(async (req, res) => {
  if (await adminExists()) return res.status(409).json({ error: 'A barbearia já tem um administrador. Faça login.' });
  const expected = await getSetting('setup_code');
  const code = clean(req.body.code, 40).toUpperCase();
  if (!expected || !safeEqual(code, expected)) return res.status(403).json({ error: 'Código de configuração inválido.' });

  const data = {
    name: cleanName(req.body.name),
    email: clean(req.body.email).toLowerCase(),
    phone: digits(req.body.phone).slice(0, 13),
    password: String(req.body.password ?? ''),
  };
  const error = validate(data, { needPhone: false });
  if (error) return res.status(400).json({ error });

  const existing = await get('SELECT id FROM users WHERE email = ?', [data.email]);
  let id = existing?.id;
  if (existing) {
    await run("UPDATE users SET role = 'admin', staff_role = 'owner', name = ?, password_hash = ? WHERE id = ?", [data.name, hashPassword(data.password), id]);
  } else {
    ({ lastInsertRowid: id } = await run(
      "INSERT INTO users (name, email, phone, password_hash, role, staff_role, accepted_terms_at) VALUES (?, ?, ?, ?, 'admin', 'owner', datetime('now'))",
      [data.name, data.email, data.phone, hashPassword(data.password)]
    ));
  }
  await run("DELETE FROM settings WHERE key = 'setup_code'");
  await createSession(res, id);
  res.status(201).json({ user: { id, name: data.name, email: data.email, phone: data.phone, role: 'admin', staffRole: 'owner', barberId: null } });
}));

// ---------- esqueci minha senha: link por e-mail ----------
const EMAIL_RESET_MINUTES = 60;
authRouter.get('/forgot', (_req, res) => res.json({ emailEnabled: mailEnabled() }));

authRouter.post('/forgot', rateLimit(5), ah(async (req, res) => {
  if (!mailEnabled()) return res.status(503).json({ error: 'Recuperação por e-mail indisponível no momento. Fale com a barbearia.' });
  const email = clean(req.body.email).toLowerCase();
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Digite o e-mail da sua conta.' });
  const user = await get('SELECT id, name, email FROM users WHERE email = ?', [email]);
  if (user) {
    // Evita enviar vários e-mails seguidos para a mesma conta (1 por minuto).
    const recent = await get('SELECT 1 AS x FROM reset_tokens WHERE user_id = ? AND expires_at > ?', [
      user.id, Date.now() + (EMAIL_RESET_MINUTES - 1) * 60e3,
    ]);
    if (!recent) {
      const { token } = await createResetToken(user.id, EMAIL_RESET_MINUTES / 60);
      const url = `${req.protocol}://${req.get('host')}/redefinir-senha?token=${token}`;
      try {
        await sendPasswordResetEmail({ to: user.email, name: user.name, url, minutes: EMAIL_RESET_MINUTES });
      } catch (err) {
        console.error('falha ao enviar e-mail de senha', err.message);
        return res.status(502).json({ error: 'Não conseguimos enviar o e-mail agora. Tente de novo em alguns minutos.' });
      }
    }
  }
  // Mesma resposta exista ou não a conta (não revela quais e-mails estão cadastrados).
  res.json({ ok: true });
}));

// ---------- redefinir senha (link por e-mail ou gerado pela barbearia) ----------
authRouter.post('/reset', rateLimit(10), ah(async (req, res) => {
  const password = String(req.body.password ?? '');
  if (password.length < 8) return res.status(400).json({ error: 'A senha precisa ter ao menos 8 caracteres.' });
  const userId = await consumeResetToken(req.body.token);
  if (!userId) return res.status(400).json({ error: 'Este link expirou ou já foi usado. Peça um novo em "Esqueci minha senha".' });
  await run('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(password), userId]);
  await run('DELETE FROM sessions WHERE user_id = ?', [userId]); // desconecta aparelhos antigos
  await createSession(res, userId);
  const user = await get('SELECT * FROM users WHERE id = ?', [userId]);
  await clearLoginFailures(user.email); // senha nova destrava a conta
  res.json({ user: await withStaff(user) });
}));

// ---------- LGPD: baixar os próprios dados (direito de acesso e portabilidade) ----------
authRouter.get('/my-data', requireAuth, ah(async (req, res) => {
  const user = await get('SELECT id, name, email, phone, created_at, accepted_terms_at FROM users WHERE id = ?', [req.user.id]);
  const appointments = await all(
    'SELECT date, start_min, end_min, status, price, notes, items, barber_id, created_at FROM appointments WHERE user_id = ? ORDER BY date DESC, start_min DESC',
    [req.user.id]
  );
  const devices = (await get('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', [req.user.id])).n;
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const data = {
    exportedAt: new Date().toISOString(),
    account: user,
    notificationDevices: devices,
    appointments: appointments.map((a) => ({
      date: a.date, start: hhmm(a.start_min), end: hhmm(a.end_min), status: a.status, priceCents: a.price,
      services: a.items ? JSON.parse(a.items).map((i) => i.name) : [], barber: a.barber_id, notes: a.notes, createdAt: a.created_at,
    })),
  };
  res.set({ 'Content-Disposition': 'attachment; filename="meus-dados.json"', 'Cache-Control': 'no-store' }).json(data);
}));

// ---------- LGPD: excluir conta e todos os dados ----------
authRouter.post('/delete-account', requireAuth, rateLimit(5), ah(async (req, res) => {
  const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
  if (!verifyPassword(String(req.body.password ?? ''), user.password_hash))
    return res.status(401).json({ error: 'Senha incorreta.' });
  if (user.role === 'admin' && (user.staff_role || 'owner') === 'owner' &&
      (await get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND COALESCE(staff_role, 'owner') = 'owner'")).n <= 1)
    return res.status(400).json({ error: 'Esta é a única conta de dono e não pode ser excluída. Passe o cargo de dono para outra pessoa antes.' });
  await run('UPDATE barbers SET user_id = NULL WHERE user_id = ?', [user.id]);
  for (const sql of [
    'DELETE FROM push_subscriptions WHERE user_id = ?',
    'DELETE FROM reset_tokens WHERE user_id = ?',
    'DELETE FROM appointments WHERE user_id = ?',
    'DELETE FROM sessions WHERE user_id = ?',
    'DELETE FROM users WHERE id = ?',
  ]) await run(sql, [user.id]);
  res.clearCookie('ob_session', { path: '/' });
  res.json({ ok: true });
}));

// ---------- convite de barbeiro ----------
authRouter.get('/invite', ah(async (req, res) => {
  const inv = await findInvite(req.query.token);
  if (!inv) return res.status(404).json({ error: 'Convite inválido ou expirado. Peça um novo para o dono da barbearia.' });
  const barber = await getBarber(inv.barber_id);
  if (!barber) return res.status(404).json({ error: 'Este perfil de barbeiro não existe mais.' });
  res.json({ barber: { name: barber.name, photo: barber.photo }, linked: !!barber.userId });
}));

authRouter.post('/invite', rateLimit(10), ah(async (req, res) => {
  const inv = await findInvite(req.body.token);
  if (!inv) return res.status(400).json({ error: 'Convite inválido ou expirado. Peça um novo para o dono da barbearia.' });
  const barber = await getBarber(inv.barber_id);
  if (!barber) return res.status(400).json({ error: 'Este perfil de barbeiro não existe mais.' });
  if (!barber.active) return res.status(400).json({ error: 'Este perfil foi desligado da equipe. Fale com o dono da barbearia.' });

  const email = clean(req.body.email).toLowerCase();
  // Um convite antigo não pode tomar um perfil que já está ligado a outra conta.
  const holder = barber.userId ? await get('SELECT email FROM users WHERE id = ?', [barber.userId]) : null;
  if (holder && holder.email.toLowerCase() !== email)
    return res.status(409).json({ error: 'Este perfil já está ligado a outra conta. Peça um novo convite para o dono.' });
  const password = String(req.body.password ?? '');
  const existing = await get('SELECT * FROM users WHERE email = ?', [email]);
  let userId;

  if (existing) {
    // Já tem conta (ex.: era cliente): confirma a senha e transforma em barbeiro.
    if (!verifyPassword(password, existing.password_hash))
      return res.status(401).json({ error: 'Este e-mail já tem conta. Digite a senha dessa conta para aceitar o convite.' });
    userId = existing.id;
    const keepOwner = existing.role === 'admin' && (existing.staff_role || 'owner') === 'owner';
    await run("UPDATE users SET role = 'admin', staff_role = ? WHERE id = ?", [keepOwner ? 'owner' : 'barber', userId]);
  } else {
    const data = { name: cleanName(req.body.name) || barber.name, email, phone: digits(req.body.phone).slice(0, 13), password };
    const error = validate(data);
    if (error) return res.status(400).json({ error });
    if (req.body.acceptTerms !== true) return res.status(400).json({ error: 'Aceite a Política de Privacidade para continuar.' });
    ({ lastInsertRowid: userId } = await run(
      "INSERT INTO users (name, email, phone, password_hash, role, staff_role, accepted_terms_at) VALUES (?, ?, ?, ?, 'admin', 'barber', datetime('now'))",
      [data.name, data.email, data.phone, hashPassword(data.password)]
    ));
  }

  await run('UPDATE barbers SET user_id = NULL WHERE user_id = ?', [userId]); // uma conta = um perfil
  await run('UPDATE barbers SET user_id = ? WHERE id = ?', [userId, barber.id]);
  await deleteInvite(req.body.token);
  await createSession(res, userId);
  res.status(201).json({ user: await withStaff(await get('SELECT * FROM users WHERE id = ?', [userId])) });
}));
