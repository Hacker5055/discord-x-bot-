import { timestamp } from '../community/ui.js';
import { AppError } from '../lib/errors.js';
import { adminOf, audit, denied, expectVersion, fixedChoice, idOf, memberRef, notFound, paginate, safeTitle, stale, within } from './core.js';
import { firstReplyThisOpening, followupAt, HOUR, MAX_SUPPORT_HOURS, ticketCategory, ticketTriageLine, ticketWaiting,
  TICKET_CATEGORIES, TICKET_WAITING } from './support-queue.js';

export const MAX_TICKET_NOTE = 240;
const MAX_NOTES_PER_TICKET = 8;
const MAX_NOTES_TOTAL = 400;

export function ticketDesk(c, { observe, current, syncCard }) {
  // Share the ticket lock with claim, transfer, replies and the reopen/close workflow.
  const change = (i, id, open, run) => c.serial(`ticket:${idOf(id)}`, async () => {
    const { s, r } = await observe(i, id, open);
    const saved = await c.edit((a) => run(a, current(a, s, r), s), s);
    return saved;
  });
  async function latest(i, id) {
    const { s, r } = await observe(i, id, false);
    const a = adminOf(await c.read());
    expectVersion(a, s.a.version);
    if (!a.enabled) throw stale();
    return current(a, s, r);
  }
  const canManage = (s, r) => s.owner || !r.assignee || r.assignee === s.by;
  return {
    async triage(i, { id, category, waiting, followup_hours }) {
      if (category != null) fixedChoice(Object.keys(TICKET_CATEGORIES), category);
      if (waiting != null) fixedChoice(Object.keys(TICKET_WAITING), waiting);
      if (followup_hours != null) within(followup_hours, 0, MAX_SUPPORT_HOURS);
      if (category == null && waiting == null && followup_hours == null) {
        const r = await latest(i, id);
        return [`🏷️ فرز التذكرة \`${id}\` · داخلي`, ticketTriageLine(r)];
      }
      const receipt = idOf(i.id);
      const saved = await change(i, id, true, (a, r, s) => {
        if (!canManage(s, r)) throw denied();
        if (r.triage?.receipt === receipt) return r;
        const next = { category: category ?? ticketCategory(r), waiting: waiting ?? ticketWaiting(r),
          followupAt: followup_hours == null ? followupAt(r) : followup_hours === 0 ? null : c.now() + followup_hours * HOUR };
        if (next.waiting === 'member' && firstReplyThisOpening(r) == null) throw new AppError('TICKET_TRIAGE_NO_REPLY',
          'سجّل أول رد بعد آخر فتح قبل ما تختار إن الدور على صاحب التذكرة.', 409);
        if (next.category !== ticketCategory(r) || next.waiting !== ticketWaiting(r) || next.followupAt !== followupAt(r)) {
          r.triage = { ...next, receipt };
          audit(a, 'support', 'ticket_triaged', s.by, id, c.now());
        }
        return r;
      });
      return [`🏷️ فرز التذكرة \`${id}\` · داخلي`, ticketTriageLine(saved), 'مفيش رسالة اتبعتت لصاحب التذكرة.'];
    },
    async note(i, { id, note }) {
      const text = c.text(note, MAX_TICKET_NOTE);
      const receipt = idOf(i.id);
      await change(i, id, true, (a, r, { by }) => {
        const notes = r.internalNotes ??= [];
        if (notes.some((n) => n.id === receipt)) return;
        const total = Object.values(a.requests).reduce((sum, item) => sum + (item.internalNotes?.length ?? 0), 0);
        if (notes.length >= MAX_NOTES_PER_TICKET || total >= MAX_NOTES_TOTAL) throw new AppError('TICKET_NOTE_LIMIT',
          `حد الملاحظات ${MAX_NOTES_PER_TICKET} للتذكرة و${MAX_NOTES_TOTAL} إجماليًا. امسح ملاحظة قديمة بـ /ticket remove_note لو مناسب.`, 409);
        const at = c.now();
        notes.push({ id: receipt, by, at, text });
        audit(a, 'support', 'ticket_note_added', by, id, at);
      });
      return [`الملاحظة \`${receipt}\` اتحفظت لفريق الدعم بس. لعرضها: \`/ticket notes id:${id}\`.`];
    },
    async notes(i, { id, page }) {
      const r = await latest(i, id);
      const list = (r.internalNotes ?? []).slice().reverse();
      const { items, number, pages } = paginate(list, page, 4);
      return [`🗒️ ملاحظات دعم خاصة · \`${id}\` · ${list.length} ملاحظة · ${number}/${pages}`,
        ...items.map((n) => `• \`${n.id}\` · ${memberRef(n.by)} · ${timestamp(n.at)} — ${safeTitle(c.redact(n.text))}`),
        ...(!items.length ? ['مفيش ملاحظات محفوظة.'] : []),
        'الملاحظات مش جزء من روم التذكرة أو حساب العضو على الموقع.'];
    },
    async remove_note(i, { id, note_id }) {
      const key = idOf(note_id);
      await change(i, id, false, (a, r, { by, owner }) => {
        const n = r.internalNotes?.find((entry) => entry.id === key);
        if (!n) throw notFound();
        if (n.by !== by && !owner) throw denied();
        r.internalNotes = r.internalNotes.filter((entry) => entry.id !== key);
        audit(a, 'support', 'ticket_note_removed', by, id, c.now());
      });
      return ['الملاحظة اتشالت من سجل البوت. مفيش تعديل لروم التذكرة.'];
    },
    release(i, { id }) {
      // Keep header sync inside the same serialization as the status mutation.
      return c.serial(`ticket:${idOf(id)}`, async () => {
        const { s, r } = await observe(i, id, true);
        if (!canManage(s, r)) throw denied();
        const record = await c.edit((a) => {
          const fresh = current(a, s, r);
          if (fresh.assignee !== r.assignee || fresh.claimedAt !== r.claimedAt) throw stale();
          if (!fresh.assignee) return fresh;
          delete fresh.assignee;
          delete fresh.claimedAt;
          fresh.status = 'open';
          audit(a, 'support', 'ticket_released', s.by, id, c.now());
          return fresh;
        }, s);
        if (r.assignee) await syncCard(s, record);
        return [`التذكرة \`${id}\` دلوقتي من غير مسؤول. فضلت مفتوحة، والأولوية والموعد والملاحظات ما اتغيروش.`];
      });
    },
  };
}
