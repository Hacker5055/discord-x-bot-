import { ChannelType as C, ChannelSelectMenuBuilder, LabelBuilder, ModalBuilder, RoleSelectMenuBuilder, StringSelectMenuBuilder,
  TextInputBuilder, TextInputStyle } from 'discord.js';
import { requireOwner } from '../commands/access.js';
import { button, row, timestamp } from '../community/ui.js';
import { AppError } from '../lib/errors.js';
import { bridgeEnabled } from '../site/session.js';
import { adminOf, card, expectVersion, fixedChoice, idOf, ROOM_TYPES, roomRef, stale, TEXT_ROOMS } from './core.js';
import { memberPolicy } from './moderation.js';
import { supportSla } from './support-queue.js';

const TABS = { support: 'الدعم', moderation: 'الإشراف', members: 'الأعضاء' };
const TTL = 10 * 60_000;
const CONTROL = /^bx:x:prefs:(\d{17,20}):(tab|form):([a-z_]+)$/;
const SUBMIT = /^bx:x:prefs-save:(\d{17,20})$/;
export const settingsTab = (id) => CONTROL.exec(id)?.[2] === 'tab';
export const settingsForm = (id) => CONTROL.exec(id)?.[2] === 'form';
export const settingsSubmit = (id) => SUBMIT.test(id);

const toggle = (enabled) => enabled ? 'مفعّل' : 'متوقف';
const roleRef = (id) => id ? `<@&${id}>` : 'مش مربوط';
const room = (id) => id ? roomRef(id) : 'مش مربوط';
const scope = (team) => `رول الفريق: ${roleRef(team?.roleId)}\nرومات الأوامر: ${team?.rooms.map(roomRef).join('، ') || 'مش مربوطة'}.`;
const channelInput = (label, types, required = true, note) => {
  const control = new LabelBuilder().setLabel(label).setChannelSelectMenuComponent(new ChannelSelectMenuBuilder()
    .setCustomId('channel').setChannelTypes(...types).setMinValues(required ? 1 : 0).setMaxValues(1).setRequired(required));
  return note ? control.setDescription(note) : control;
};
const roleInput = () => new LabelBuilder().setLabel('رول الفريق').setRoleSelectMenuComponent(new RoleSelectMenuBuilder()
  .setCustomId('role').setMinValues(1).setMaxValues(1).setRequired(true));
const pick = (id, label, options, current) => new LabelBuilder().setLabel(label)
  .setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId(id).setMinValues(1).setMaxValues(1).setRequired(true)
    .addOptions(options.map(([value, label]) => ({ label, value, default: value === current }))));
const enabledInput = (enabled) => pick('enabled', 'حالة الميزة', [['on', 'تفعيل'], ['off', 'إيقاف']], enabled ? 'on' : 'off');
const enabledValue = (i) => fixedChoice(['on', 'off'], i.fields.getStringSelectValues('enabled')[0]) === 'on';
const selectedRoom = (i, required = true) => {
  const id = i.fields.getSelectedChannels('channel', required)?.first()?.id;
  return id ? { id } : undefined;
};

export function settingsActions(c, config) {
  // One private panel and one outstanding modal per owner. Never carry an offer over a restart.
  let panel;
  let pending;
  const bindRoom = (purpose, label) => ({ label, fields: () => [channelInput(label, ROOM_TYPES[purpose])],
    save: (i, version) => config.room(i, { purpose, channel: selectedRoom(i), version }) });
  const bindTeam = (team) => ({ label: 'رول وروم الأوامر', fields: () => [roleInput(), channelInput('روم أوامر الفريق', TEXT_ROOMS)],
    save: (i, version) => config.team(i, { team, role: i.fields.getSelectedRoles('role', true)?.first(), channel: selectedRoom(i), version }) });
  const controls = {
    support: {
      panel: bindRoom('ticket_panel', 'روم لوحة التذاكر'),
      category: bindRoom('ticket_category', 'كاتيجوري التذاكر'),
      staff: bindRoom('site_staff', 'روم الدعم الخاص'),
      team: bindTeam('support'),
      reports: { label: 'بلاغات الرسائل', fields: (a) => [enabledInput(Boolean(a.messageReports))],
        save: (i, version) => config.message_reports(i, { enabled: enabledValue(i), version }) },
    },
    moderation: {
      team: bindTeam('moderation'),
      policy: { label: 'سياسة الطرد والكتم', fields: (a) => {
        const { kick, maxTimeout } = memberPolicy(a);
        return [pick('kick', 'مين يقدر يستخدم الطرد؟', [['owner', 'المالك بس'], ['team', 'المالك والمشرفون المخوّلون']], kick),
          new LabelBuilder().setLabel('أقصى مدة كتم بالدقايق').setDescription('من 1 إلى 40320 دقيقة (28 يوم).')
            .setTextInputComponent(new TextInputBuilder().setCustomId('max_timeout').setStyle(TextInputStyle.Short).setRequired(true)
              .setMinLength(1).setMaxLength(5).setValue(String(maxTimeout)))];
      }, save: (i, version) => {
        const cap = i.fields.getTextInputValue('max_timeout').trim();
        if (!/^\d{1,5}$/.test(cap)) throw new AppError('ADMIN_RANGE', 'اكتب حد الكتم كعدد صحيح بالدقايق، مثلاً 60.');
        return config.moderation_policy(i, { kick: i.fields.getStringSelectValues('kick')[0], max_timeout: Number(cap), version });
      } },
      log: { label: 'روم السجل الخاص', fields: () => [channelInput('روم سجل الإشراف', TEXT_ROOMS, false, 'اختار روم خاص برول الإشراف؛ سيبه فاضي لو عايز توقف النشر.')],
        save: (i, version) => config.moderation_log(i, { channel: selectedRoom(i, false), version }) },
      enable: { label: 'تفعيل الطرد والكتم', fields: (a) => [enabledInput(Boolean(a.moderation?.enabledBy))],
        save: (i, version) => config.moderation(i, { enabled: enabledValue(i), version }) },
    },
    members: {
      ideas: bindRoom('suggestions', 'روم الاقتراحات'),
      forum: bindRoom('forum', 'منتدى الأنمي'),
      reminders: { label: 'الركن الإسلامي', fields: (a) => [enabledInput(a.reminders?.enabled),
        channelInput('روم الركن الإسلامي', [C.GuildText], false, 'اختار روم نصّي. لو سبت الحقل فاضي يستخدم آخر روم اخترته.')],
        save: (i, version) => config.reminders(i, { enabled: enabledValue(i), channel: selectedRoom(i, false), version }) },
    },
  };

  function description(a, tab) {
    switch (tab) {
      case 'support': {
        const reports = a.messageReports?.enabledBy === c.config.ownerId && a.messageReports.channelId === a.rooms.site_staff &&
          a.messageReports.roleId === a.teams.support?.roleId;
        const sla = supportSla(a);
        return [`لوحة التذاكر: ${room(a.rooms.ticket_panel)} · ${a.rooms.ticket_panel && a.rooms.ticket_panel === a.panels.ticket?.channelId ? 'منشورة' : 'لسه ما اتنشرتش'}`,
          `كاتيجوري التذاكر: ${room(a.rooms.ticket_category)}\nصندوق الدعم الخاص: ${room(a.rooms.site_staff)}`, scope(a.teams.support),
          `ربط الموقع: ${toggle(bridgeEnabled(c, a))} · بلاغات الرسائل: ${toggle(reports)}`,
          `هدف أول رد: ${sla.normalHours} ساعة للعادي و${sla.urgentHours} للعاجل · /admin support_sla.`,
          'اربط روم الدعم الخاص كمان ضمن رومات أوامر فريق الدعم عشان البلاغات تشتغل. لتصفية التذاكر استخدم `/staff focus`.'];
      }
      case 'moderation': {
        const { kick, maxTimeout } = memberPolicy(a);
        return [scope(a.teams.moderation), `الطرد والكتم: ${toggle(a.enabled && a.moderation?.enabledBy === c.config.ownerId)}.`,
          `الطرد: ${kick === 'owner' ? 'المالك بس' : 'المالك والمشرفون المخوّلون'} · أقصى كتم: ${maxTimeout} دقيقة.`,
          `سجل الإجراءات: ${room(a.moderation?.log?.channelId)} · من غير الشات أو نص السبب.`,
          '`/mod desk` للقضايا والمتابعات، و`/admin staff_access` لفحص تفويض مشرف.'];
      }
      default:
        return [`روم الاقتراحات: ${room(a.rooms.suggestions)}\nمنتدى الأنمي: ${room(a.rooms.forum)}`,
          `الركن الإسلامي: ${toggle(a.reminders?.enabled)} · ${room(a.reminders?.channelId)}.`,
          ...(a.reminders?.enabled ? [`آية وحديث صحيح بالتبادل كل ١٠ دقايق؛ الموعد الجاي ${timestamp(a.reminders.nextAt)}.`] : []),
          `مساعد BLACK Z: ${toggle(c.config.ai && a.assistant?.enabled && a.assistant.ownerId === c.config.ownerId)} · الإعداد والحالة من /admin ai.`,
          '`/watchlist` قائمة مشاهدة للأعضاء في رد خاص. `/daily` له إعداد منفصل.'];
    }
  }

  function render(i, a, by, tab, info = []) {
    const id = idOf(i.id);
    panel = { id, by, channelId: i.channelId, a, tab, expires: c.now() + TTL };
    pending = undefined;
    const text = [...info, `أدوات الإدارة: ${toggle(a.enabled)} · لوحة خاصة بالمالك.`, '', ...description(a, tab), '',
      'الحفظ ما بيغيّرش صلاحيات الرومات. للملخّص `/admin dashboard`، وللفحص `/admin health`، وللتغييرات `/admin settings_history`.'].join('\n');
    return { ...card(`إعدادات BLACK X · ${TABS[tab]}`, text), content: '', components: [
      row(...Object.entries(TABS).map(([value, label]) => button(`bx:x:prefs:${id}:tab:${value}`, label, value === tab ? 1 : 2, value === tab))),
      row(...Object.entries(controls[tab]).map(([value, { label }]) => button(`bx:x:prefs:${id}:form:${value}`, label))),
    ] };
  }

  function bound(i, id) {
    const by = c.assertGuild(i);
    requireOwner(i, c.config);
    if (!panel || panel.id !== id || panel.by !== by || panel.channelId !== i.channelId || panel.expires <= c.now()) throw stale();
    return panel;
  }

  return {
    async panel(i) {
      const by = await c.owner(i);
      return render(i, adminOf(await c.read()), by, 'support');
    },
    async tab(i) {
      const [, id, , tab] = CONTROL.exec(i.customId) ?? [];
      fixedChoice(Object.keys(TABS), tab);
      const current = bound(i, id);
      const by = await c.owner(i);
      const a = adminOf(await c.read());
      if (panel !== current) throw stale();
      return render(i, a, by, tab);
    },
    form(i) {
      const [, id, , action] = CONTROL.exec(i.customId) ?? [];
      const current = bound(i, id);
      const control = Object.hasOwn(controls[current.tab], action) && controls[current.tab][action];
      if (!control) throw stale();
      const key = idOf(i.id);
      pending = { key, id, control };
      return new ModalBuilder().setCustomId(`bx:x:prefs-save:${key}`).setTitle(control.label).addLabelComponents(...control.fields(current.a));
    },
    async save(i) {
      const key = SUBMIT.exec(i.customId)?.[1];
      const form = pending;
      if (!form || form.key !== key) throw stale();
      const current = bound(i, form.id);
      pending = undefined;
      const by = await c.owner(i);
      expectVersion(adminOf(await c.read()), current.a.version);
      const result = await form.control.save(i, current.a.version);
      return render(i, adminOf(await c.read()), by, current.tab, result);
    },
  };
}
