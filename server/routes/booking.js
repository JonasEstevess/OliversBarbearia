import { Router } from 'express';
import { all, get, run, tx } from '../db.js';
import { ah, requireAuth } from '../auth.js';
import { CANCEL_MIN_HOURS, MAX_UPCOMING_PER_CLIENT } from '../catalog.js';
import { slotsFor, freeSlotsByBarber, isBookableDate, activeBarberIds } from '../availability.js';
import { publicCatalog, getBarber, nameMaps, quote } from '../store.js';
import { isDate, nowLocal, toHHMM } from '../time.js';
import { notifyStaff } from '../push.js';

// Id numérico da URL; texto ou número inválido vira -1 (não encontra nada → 404).
const idParam = (req) => { const n = Number(req.params.id); return Number.isSafeInteger(n) && n > 0 ? n : -1; };

export const dayLabel = (date) => {
  const [, m, d] = date.split('-');
  return date === nowLocal().date ? 'hoje' : `${d}/${m}`;
};

export const bookingRouter = Router();

// Converte uma linha do banco para o formato da API. `maps` vem de nameMaps().
export function serialize(a, maps) {
  const s = maps.services.get(a.service_id);
  const b = maps.barbers.get(a.barber_id);
  const items = a.items ? JSON.parse(a.items) : null;
  const service = items?.length
    ? { id: items[0].id, name: items.map((i) => i.name).join(' + '), duration: a.end_min - a.start_min }
    : s ? { id: s.id, name: s.name, duration: s.duration } : { id: a.service_id, name: a.service_id };
  return {
    id: a.id,
    date: a.date,
    start: toHHMM(a.start_min),
    end: toHHMM(a.end_min),
    status: a.status,
    price: a.price,
    notes: a.notes || null,
    service,
    items: items || (s ? [{ id: s.id, name: s.name, price: a.price, duration: s.duration }] : []),
    barber: b ? { id: b.id, name: b.name } : { id: a.barber_id, name: a.barber_id },
    client: a.client_name ? { name: a.client_name, phone: a.client_phone, email: a.client_email } : undefined,
  };
}

export async function serializeAll(rows) {
  const maps = await nameMaps();
  return rows.map((r) => serialize(r, maps));
}
export const serializeOne = async (row) => (await serializeAll([row]))[0];

bookingRouter.get('/catalog', ah(async (_req, res) => {
  res.set('Cache-Control', 'no-store').json(await publicCatalog());
}));

bookingRouter.get('/availability', ah(async (req, res) => {
  const { date, barber = 'any' } = req.query;
  const s = await quote(req.query.services || req.query.service);
  if (!s) return res.status(400).json({ error: 'Serviço inválido.' });
  if (!isDate(date)) return res.status(400).json({ error: 'Data inválida.' });
  if (barber !== 'any' && !(await getBarber(barber))?.active) return res.status(400).json({ error: 'Barbeiro inválido.' });
  const slots = (await slotsFor(barber, date, s.duration)).map((x) => ({ time: toHHMM(x.start), barber: x.barber }));
  res.set('Cache-Control', 'no-store').json({ date, slots });
}));

bookingRouter.get('/appointments', requireAuth, ah(async (req, res) => {
  const rows = await all('SELECT * FROM appointments WHERE user_id = ? ORDER BY date DESC, start_min DESC', [req.user.id]);
  res.json({ appointments: await serializeAll(rows) });
}));

bookingRouter.post('/appointments', requireAuth, ah(async (req, res) => {
  const { serviceId, serviceIds, barberId = 'any', date, time, notes } = req.body || {};
  // Aceita um serviço (site) ou vários (app). Combos são aplicados automaticamente.
  const s = await quote(Array.isArray(serviceIds) && serviceIds.length ? serviceIds : [serviceId]);
  if (!s) return res.status(400).json({ error: 'Escolha pelo menos um serviço.' });
  if (!isDate(date) || !isBookableDate(date)) return res.status(400).json({ error: 'Data indisponível.' });
  if (!/^\d{2}:\d{2}$/.test(time || '')) return res.status(400).json({ error: 'Horário inválido.' });
  if (barberId !== 'any' && !(await getBarber(barberId))?.active) return res.status(400).json({ error: 'Barbeiro inválido.' });

  const [h, m] = time.split(':').map(Number);
  const start = h * 60 + m;

  // Evita que uma conta ocupe a agenda inteira (abuso ou engano).
  const upcoming = await get("SELECT COUNT(*) AS n FROM appointments WHERE user_id = ? AND status = 'booked' AND date >= ?", [
    req.user.id, nowLocal().date,
  ]);
  if (upcoming.n >= MAX_UPCOMING_PER_CLIENT)
    return res.status(429).json({ error: `Você já tem ${upcoming.n} horários marcados. Para marcar outro, cancele um ou fale com a barbearia.` });

  try {
    // Verificação e inserção na mesma transação de escrita: evita reserva dupla.
    const created = await tx(async (t) => {
      const candidates = barberId === 'any' ? await activeBarberIds(t) : [barberId];
      const free = await freeSlotsByBarber(candidates, date, s.duration, t);
      const chosen = candidates.find((id) => free[id].includes(start));
      if (!chosen) throw Object.assign(new Error('Esse horário não está mais disponível. Escolha outro.'), { status: 409 });
      const { lastInsertRowid } = await run(
        'INSERT INTO appointments (user_id, barber_id, service_id, date, start_min, end_min, price, notes, items) VALUES (?,?,?,?,?,?,?,?,?)',
        [req.user.id, chosen, s.items[0].id, date, start, start + s.duration, s.price, notes ? String(notes).slice(0, 300) : null, JSON.stringify(s.items)],
        t
      );
      return get('SELECT * FROM appointments WHERE id = ?', [lastInsertRowid], t);
    });
    const appt = await serializeOne(created);
    // Avisa o dono e o barbeiro do horário (aguarda para garantir o envio antes da função encerrar).
    await notifyStaff(appt.barber.id, {
      title: `Novo agendamento · ${dayLabel(appt.date)} ${appt.start}`,
      body: `${req.user.name} — ${appt.service.name} com ${appt.barber.name}`,
      url: `/painel?date=${appt.date}`,
      tag: `appt-${appt.id}`,
    });
    res.status(201).json({ appointment: appt });
  } catch (err) {
    if (!err.status) console.error(err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Não foi possível agendar.' });
  }
}));

bookingRouter.post('/appointments/:id/cancel', requireAuth, ah(async (req, res) => {
  const a = await get('SELECT * FROM appointments WHERE id = ? AND user_id = ?', [idParam(req), req.user.id]);
  if (!a) return res.status(404).json({ error: 'Agendamento não encontrado.' });
  if (a.status !== 'booked') return res.status(400).json({ error: 'Este agendamento não pode mais ser cancelado.' });
  const now = nowLocal();
  const minutesUntil = (Date.parse(a.date) - Date.parse(now.date)) / 60000 + a.start_min - now.minute;
  if (minutesUntil < CANCEL_MIN_HOURS * 60)
    return res.status(400).json({ error: `Cancelamentos só com ${CANCEL_MIN_HOURS}h de antecedência. Fale com a gente no WhatsApp.` });
  await run("UPDATE appointments SET status = 'cancelled' WHERE id = ?", [a.id]);
  const appt = await serializeOne({ ...a, status: 'cancelled' });
  await notifyStaff(appt.barber.id, {
    title: `Cancelado · ${dayLabel(appt.date)} ${appt.start}`,
    body: `${req.user.name} cancelou ${appt.service.name} com ${appt.barber.name}. O horário foi liberado.`,
    url: `/painel?date=${appt.date}`,
    tag: `appt-${appt.id}`,
  });
  res.json({ appointment: appt });
}));
