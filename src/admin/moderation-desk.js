import { LabelBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import { button, row, timestamp } from '../community/ui.js';
import { card, expectVersion, idOf, memberRef, paginate, stale } from './core.js';
import { activeCaseFollowup, caseDetailLines, currentModerationCases, moderationCaseTitle, moderationSession, needsCaseReview } from './moderation.js';
import { canManageFollowup, caseQueueOrder, completeFollowup, inMyQueue, MAX_CASE_NOTE, needsFollowup, privateCase, saveCaseNote } from './moderation-workflow.js';
import { deskNoteSubmit, panelControl, privatePanels } from './private-panels.js';

const TABS = { mine: 'متابعاتي', team: 'الفريق', overdue: 'متأخرة', review: 'مراجعة المالك', recent: 'أحدث القضايا' };
const SIZE = 5;
const OPEN = /^open_([1-5])$/;

export function moderationDesk(c) {
  const panels = privatePanels(c, 'desk');
  function list(i, s, cases, { tab, page, subject }, previous) {
    const now = c.now();
    const late = (r) => activeCaseFollowup(r) && r.followup.dueAt <= now;
    const accept = { mine: (r) => inMyQueue(r, s.by), team: needsFollowup, overdue: late, review: needsCaseReview, recent: () => true };
    const rows = Object.values(cases).filter((r) => r.subject !== s.by && (!subject || r.subject === subject) && accept[tab](r))
      .sort(tab === 'recent' ? (l, r) => r.at - l.at || r.id.localeCompare(l.id) : caseQueueOrder);
    const current = Math.max(1, Math.min(page, Math.ceil(rows.length / SIZE)));
    const { items, number, pages } = paginate(rows, current, SIZE);
    const id = panels.put(i, s.by, { tab, page: number, subject, items: items.map((r) => r.id) }, previous);
    const text = [`${TABS[tab]} · ${rows.length} قضية · صفحة ${number}/${pages}${subject ? ` · فلتر ${memberRef(subject)}` : ''}`,
      ...items.map((r, n) => `**${n + 1}.** ${moderationCaseTitle(r)} · ${memberRef(r.subject)}${activeCaseFollowup(r) ?
        ` · ${late(r) ? 'متأخرة' : 'موعد المتابعة'} ${timestamp(r.followup.dueAt, 'R')}` : ` · ${timestamp(r.at, 'R')}`}`),
      ...(items.length ? ['اختار رقم السطر عشان تفتح تفاصيل القضية.'] : ['مفيش قضايا مطابقة للفلتر ده.'])];
    return { ...card('🛡️ مكتب الإشراف · خاص', text.join('\n')), components: [
      row(...Object.entries(TABS).map(([key, label]) => button(id(key), label, tab === key ? 1 : 2, tab === key))),
      row(button(id('prev'), 'السابق', 2, number === 1), button(id('refresh'), 'تحديث'), button(id('next'), 'التالي', 2, number === pages)),
      ...(items.length ? [row(...items.map((_, n) => button(id(`open_${n + 1}`), String(n + 1), 1)))] : []),
    ] };
  }

  function detail(i, s, r, previous, notice) {
    // An authorized write may finish just after the panel expires; still acknowledge it.
    if (notice && previous.expires <= c.now()) return { content: `${notice} افتح /mod desk من جديد.`, embeds: [], components: [] };
    const canNote = s.a.enabled;
    const followupId = s.a.enabled && activeCaseFollowup(r) && canManageFollowup(s, r) ? r.followup.id : undefined;
    const id = panels.put(i, s.by, { tab: previous.tab, page: previous.page, subject: previous.subject, caseId: r.id,
      version: s.a.version, canNote, followupId }, previous);
    const lines = [...(notice ? [notice, ''] : []), ...caseDetailLines(r, c.now(), { noteLimit: 4 }),
      ...(needsCaseReview(r) ? ['⚠ نتيجة الإجراء لسه محتاجة مراجعة المالك.'] : []),
      'لتعيين متابعة أو تغيير موعدها استخدم `/mod followup`.'];
    return { ...card('🔎 تفاصيل القضية · خاصة', lines.join('\n')), components: [row(
      button(id('back'), 'رجوع للقائمة'), button(id('refresh'), 'تحديث'), button(id('note'), 'ضيف ملاحظة', 1, !canNote),
      button(id('done'), 'خلّص المتابعة', 3, !followupId),
    )] };
  }

  return {
    desk: (i, { user } = {}) => panels.run(i, async () => {
      const subject = user ? idOf(user.id) : undefined;
      const s = await moderationSession(c, i);
      const cases = await currentModerationCases(c, s);
      return list(i, s, cases, { subject, tab: subject ? 'recent' : 'mine', page: 1 });
    }),
    button: (i) => panels.run(i, async () => {
      const [, , id, action] = panelControl(i.customId) ?? [];
      const panel = panels.get(i, id);
      if (action === 'done') {
        if (!panel.caseId || !panel.followupId) throw stale();
        const s = await moderationSession(c, i, { write: true });
        panels.get(i, id);
        expectVersion(s.a, panel.version);
        const r = await completeFollowup(c, s, panel.caseId, panel.followupId);
        return detail(i, s, r, panel, '✅ اتقفلت المتابعة الداخلية من غير تعديل على Discord.');
      }
      const s = await moderationSession(c, i);
      const cases = await currentModerationCases(c, s);
      panels.get(i, id);
      const selected = OPEN.exec(action)?.[1];
      if (selected || (action === 'refresh' && panel.caseId)) {
        const caseId = selected ? panel.items?.[Number(selected) - 1] : panel.caseId;
        if (!caseId || !cases[caseId]) throw stale();
        return detail(i, s, privateCase(cases, caseId, s.by), panel);
      }
      if (Object.hasOwn(TABS, action) && !panel.caseId) return list(i, s, cases, { ...panel, tab: action, page: 1 }, panel);
      const change = action === 'prev' ? -1 : action === 'next' ? 1 : 0;
      if (panel.caseId ? action !== 'back' : !change && action !== 'refresh') throw stale();
      return list(i, s, cases, { ...panel, page: panel.page + change }, panel);
    }),
    form(i) {
      const [, , id] = panelControl(i.customId) ?? [];
      const panel = panels.get(i, id);
      if (!panel.caseId || !panel.canNote) throw stale();
      const key = idOf(i.id);
      panel.form = key;
      return new ModalBuilder().setTitle('ملاحظة داخلية للقضية').setCustomId(`bx:x:desk-note:${id}:${key}`)
        .addLabelComponents(new LabelBuilder().setLabel('الملاحظة').setDescription('لفريق الإشراف فقط؛ من غير أسرار أو بيانات حساسة.')
          .setTextInputComponent(new TextInputBuilder().setCustomId('note').setStyle(TextInputStyle.Short).setMaxLength(MAX_CASE_NOTE).setRequired(true)));
    },
    save: (i) => panels.run(i, async () => {
      const [, id, key] = deskNoteSubmit(i.customId) ?? [];
      const panel = panels.get(i, id);
      if (!panel.caseId || panel.form !== key) throw stale();
      delete panel.form;
      const s = await moderationSession(c, i, { write: true });
      panels.get(i, id);
      expectVersion(s.a, panel.version);
      const r = await saveCaseNote(c, s, panel.caseId, i.id, i.fields.getTextInputValue('note'));
      return detail(i, s, r, panel, '✅ الملاحظة الداخلية اتحفظت.');
    }),
  };
}
