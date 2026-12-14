import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ChannelType as C, MessageFlags, MessageFlagsBitField, PermissionFlagsBits as P } from 'discord.js';
import { createAdministration } from '../src/admin/index.js';
import { DiscordApiError } from '../src/lib/errors.js';
import { adminFixture, asText, group, own, REVIEWER, STRANGER, user } from './fixtures/admin.js';
import { BOT_ID, FAKE_BOT_TOKEN, GUILD_ID, MEMBER_ID, MOD_ID, OTHER_GUILD_ID, OWNER_ID } from './fixtures/discord.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const note = 'ملاحظة داخلية: تحقّق من ربط الحساب';
const state = async (f) => (await f.store.read()).admin;
const stored = async (f, id) => (await state(f)).requests[id];
const staff = (f, opts = {}) => f.make({ by: MOD_ID, channel: f.staffRoom, ...opts });
const last = (i) => i.replies.at(-1)[1];

async function support({ bridge = false } = {}) {
  const f = await adminFixture({ bridgeSecret: bridge ? 'mock_bridge_only_for_support_operations' : undefined });
  const category = await f.chan(C.GuildCategory, 'tickets', { permission_overwrites: [group(GUILD_ID, 0n, P.ViewChannel), own(BOT_ID, P.ViewChannel)] });
  const role = await f.team('support', { users: [MOD_ID, REVIEWER] });
  await f.room('ticket_panel', f.publicRoom);
  await f.room('ticket_category', category);
  await f.room('site_staff', f.staffRoom);
  await f.enable();
  if (bridge) await f.admin.config.bridge(f.make(), { enabled: true });
  const open = async (by = MEMBER_ID) => {
    const i = f.make({ by });
    await f.admin.ticket.open(i, { type: 'site' });
    return stored(f, i.id);
  };
  const close = (id) => f.admin.ticket.close(staff(f), { id, reason: 'تمت المراجعة' });
  const focus = (view, options) => f.admin.staff.focus(staff(f), { view, ...options }).then(asText);
  return { ...f, open, close, focus, supportRole: role, category };
}

test('owner first-reply targets are configurable, per priority and reflected in the private live queue and dashboard', async () => {
  const f = await support();
  const normal = await f.open();
  const urgent = await f.open(STRANGER);
  await f.admin.ticket.priority(staff(f), { id: urgent.id, level: 'urgent' });
  assert.match(asText(await f.admin.config.support_sla(f.make())), /24 ساعة · عاجل: 24/);
  await assert.rejects(f.admin.config.support_sla(staff(f), { normal_hours: 12 }), { code: 'OWNER_REQUIRED' });
  await assert.rejects(f.admin.config.support_sla(f.make(), { normal_hours: 1, urgent_hours: 2 }), { code: 'SUPPORT_SLA_RANGE' });
  await assert.rejects(f.admin.config.support_sla(f.make(), { urgent_hours: 0 }), { code: 'ADMIN_RANGE' });
  const writes = f.api.writes.length;
  const i = f.make({ command: 'admin', action: 'support_sla', fields: { normal_hours: 12, urgent_hours: 2 } });
  await f.invoke(i);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.deepEqual((await state(f)).supportSla, { normalHours: 12, urgentHours: 2 });
  const version = (await state(f)).version;
  await f.admin.config.support_sla(f.make(), { urgent_hours: 2 });
  assert.equal((await state(f)).version, version);
  assert.match(asText(await f.admin.config.settings_history(f.make(), { area: 'support' })), /تعديل هدف أول رد للدعم/);

  f.clock.at += 2 * HOUR - 1;
  assert.match(await f.focus('overdue'), /0 تذكرة/);
  f.clock.at++;
  const overdue = await f.focus('overdue');
  assert.ok(overdue.includes(urgent.id));
  assert.ok(!overdue.includes(normal.id));
  assert.match(overdue, /2 ساعة أو أكتر/);
  const panel = f.make({ command: 'admin', action: 'dashboard' });
  await f.invoke(panel);
  const customId = last(panel).components[0].components.find(({ custom_id }) => custom_id.endsWith(':support')).custom_id;
  const tab = f.make({ customId });
  tab.message = { id: f.api.nextId(), author: { id: BOT_ID }, flags: new MessageFlagsBitField(MessageFlags.Ephemeral),
    interactionMetadata: { id: panel.id } };
  await f.invoke(tab);
  assert.match(last(tab).embeds[0].description, /1 عدّت هدف أول رد/);
  assert.match(last(tab).embeds[0].description, /12 \/ 2 ساعة/);
  assert.equal(f.api.writes.length, writes);
});

test('ticket triage filters by category, first response and follow-up without notifying the requester', async () => {
  const f = await support();
  const a = await f.open();
  const b = await f.open(STRANGER);
  const triage = (r, data, by = MOD_ID) => f.admin.ticket.triage(staff(f, { by }), { id: r.id, ...data });
  await f.admin.ticket.claim(staff(f), { id: a.id });
  await assert.rejects(triage(a, { category: 'playback' }, REVIEWER), { code: 'ADMIN_SCOPE' });
  await assert.rejects(triage(a, { waiting: 'member' }), { code: 'TICKET_TRIAGE_NO_REPLY' });
  await assert.rejects(triage(a, { followup_hours: 169 }), { code: 'ADMIN_RANGE' });
  await f.admin.ticket.reply(staff(f), { id: a.id, body: 'جرّب تسجيل الدخول مرة تانية.' });
  const writes = f.api.writes.length;
  const edit = staff(f, { command: 'ticket', action: 'triage', fields: { id: a.id, waiting: 'member', category: 'account', followup_hours: 2 } });
  await f.invoke(edit);
  assert.equal(edit.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.deepEqual(last(edit).allowedMentions, { parse: [], repliedUser: false });
  await triage(b, { category: 'playback', followup_hours: 1 });
  const waiting = await f.focus('waiting_member');
  assert.ok(waiting.includes(a.id));
  assert.ok(!waiting.includes(b.id));
  const actionable = await f.focus('all', { category: 'playback' });
  assert.ok(actionable.includes(b.id));
  assert.ok(!actionable.includes(a.id));
  const follows = await f.focus('followup');
  assert.ok(follows.indexOf(b.id) < follows.indexOf(a.id));
  const replayBefore = (await stored(f, a.id)).triage.followupAt;
  f.clock.at += HOUR;
  await f.admin.ticket.triage(edit, { id: a.id, waiting: 'member', category: 'account', followup_hours: 2 });
  assert.equal((await stored(f, a.id)).triage.followupAt, replayBefore);
  const late = (await f.admin.staff.focus(staff(f), { view: 'followup' })).find((line) => line.includes(b.id));
  assert.match(late, /متأخرة من/);
  assert.match(asText(await f.admin.staff.detail(staff(f), { team: 'support', id: a.id })), /حساب وربط · مستنية العضو/);
  await triage(b, { followup_hours: 0, category: 'none' });
  assert.ok(!(await f.focus('followup')).includes(b.id));
  assert.equal(f.api.writes.length, writes);
});

test('only the assignee or owner can release a ticket; it stays open and keeps its triage and notes', async () => {
  const f = await support();
  const r = await f.open();
  const id = r.id;
  await f.admin.ticket.claim(staff(f), { id });
  await f.admin.ticket.triage(staff(f), { id, category: 'playback', followup_hours: 3 });
  await f.admin.ticket.note(staff(f), { id, note });
  const current = await stored(f, id);
  const originalAcl = await f.api.getChannel(r.channelId);
  const writes = f.api.writes.length;
  await assert.rejects(f.admin.ticket.release(staff(f, { by: REVIEWER }), { id }), { code: 'ADMIN_SCOPE' });
  const i = staff(f, { command: 'ticket', action: 'release', fields: { id } });
  await f.invoke(i);
  assert.match(last(i).content, /من غير مسؤول/);
  const released = await stored(f, id);
  assert.equal(released.status, 'open');
  assert.equal(released.assignee, undefined);
  assert.deepEqual(released.triage, current.triage);
  assert.deepEqual(released.internalNotes, current.internalNotes);
  assert.deepEqual(await f.api.getChannel(r.channelId), originalAcl);
  assert.equal(f.api.writes.length, writes + 1);
  assert.equal(f.api.writes.at(-1).operation, 'editMessage');
  const header = await f.api.getMessage(r.channelId, r.cardMessageId);
  assert.match(asText(header), /مفتوحة/);
  assert.doesNotMatch(asText(header), /تشغيل الحلقات|ملاحظة داخلية/);
  assert.ok((await f.focus('unassigned')).includes(id));
  await f.admin.ticket.claim(staff(f, { by: REVIEWER }), { id });
  await f.admin.ticket.release(f.make(), { id });
  assert.equal((await stored(f, id)).assignee, undefined);
});

test('ticket notes are bounded and private even across restart, close, site-bridge projections and role overlap', async () => {
  const f = await support({ bridge: true });
  const { id } = await f.open();
  const command = staff(f, { command: 'ticket', action: 'note', fields: { id, note } });
  const writes = f.api.writes.length;
  await f.invoke(command);
  assert.equal(command.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.doesNotMatch(asText(command.replies), /تحقّق من ربط الحساب/);
  await f.restart().ticket.note(command, { id, note });
  assert.equal((await stored(f, id)).internalNotes.length, 1);
  await assert.rejects(f.admin.ticket.note(staff(f), { id, note: FAKE_BOT_TOKEN }), { code: 'ADMIN_TEXT' });
  for (let n = 0; n < 7; n++) await f.admin.ticket.note(staff(f), { id, note: `ملاحظة ${n}` });
  await assert.rejects(f.admin.ticket.note(staff(f), { id, note }), { code: 'TICKET_NOTE_LIMIT' });
  await assert.rejects(f.admin.ticket.remove_note(staff(f, { by: REVIEWER }), { id, note_id: command.id }), { code: 'ADMIN_SCOPE' });
  assert.match(asText(await f.restart().ticket.notes(staff(f), { id, page: 2 })), /تحقّق من ربط الحساب/);
  assert.doesNotMatch(asText(await f.admin.staff.audit(staff(f), { team: 'support' })), /تحقّق من ربط الحساب/);
  assert.doesNotMatch(asText(await f.admin.ticket.site.detail({ discordId: MEMBER_ID, id }, false)), /ملاحظة|internalNotes|triage/);
  assert.doesNotMatch(asText(await f.admin.ticket.site.detail({ discordId: MOD_ID, id }, true)), /ملاحظة|internalNotes|triage/);
  f.api.members.get(MEMBER_ID).roles.push(f.supportRole.id); // Receiving the support role doesn't expose notes on your own ticket.
  await assert.rejects(f.admin.ticket.notes(staff(f, { by: MEMBER_ID }), { id }), { code: 'ADMIN_SCOPE' });
  assert.ok(!(await f.admin.staff.focus(staff(f, { by: MEMBER_ID }), {})).join('\n').includes(id));
  assert.doesNotMatch(asText(await f.admin.my.view(f.make({ by: MEMBER_ID }), {})), /ملاحظة|تحقّق/);
  assert.equal(f.api.writes.length, writes);
  await f.close(id);
  assert.match(asText(await f.admin.ticket.notes(staff(f), { id, page: 2 })), /تحقّق/);
  await assert.rejects(f.admin.ticket.note(staff(f), { id, note }), { code: 'ADMIN_STALE' });
  await f.admin.ticket.remove_note(f.make(), { id, note_id: command.id });
  assert.doesNotMatch(asText(await f.admin.ticket.notes(staff(f), { id, page: 2 })), /تحقّق/);
  assert.doesNotMatch(asText(await state(f)), /تحقّق من ربط الحساب/);
});

test('ticket desk checks the live room and delegated command rights before any mutation or note read', async () => {
  const f = await support();
  const { id, channelId } = await f.open();
  const writes = f.api.writes.length;
  const fetch = f.api.getChannel.bind(f.api);
  f.api.getChannel = async (id) => {
    if (id === channelId) f.api.channel(id).permission_overwrites.push(own(STRANGER, P.ViewChannel));
    return fetch(id);
  };
  await assert.rejects(f.admin.ticket.note(staff(f), { id, note }), { code: 'ADMIN_TICKET_PRIVACY' });
  await assert.rejects(f.admin.ticket.notes(staff(f), { id }), { code: 'ADMIN_TICKET_PRIVACY' });
  f.api.channel(channelId).permission_overwrites.pop();
  f.api.getChannel = fetch;
  const commandRoom = f.api.channel(f.staffRoom.id);
  commandRoom.permission_overwrites.push(own(MOD_ID, 0n, P.UseApplicationCommands));
  await assert.rejects(f.admin.ticket.triage(staff(f), { id, category: 'safety' }), { code: 'ADMIN_SCOPE' });
  commandRoom.permission_overwrites.pop();
  f.api.getChannel = async (target) => {
    if (target === channelId) await f.admin.config.support_sla(f.make(), { urgent_hours: 8 });
    return fetch(target);
  };
  await assert.rejects(f.admin.ticket.note(staff(f), { id, note }), { code: 'ADMIN_STALE' });
  assert.equal((await stored(f, id)).internalNotes, undefined);
  assert.equal(f.api.writes.length, writes);
});

test('a reopen restarts the internal response clock but keeps the lifetime site timestamp and classification', async () => {
  const f = await support({ bridge: true });
  const { id } = await f.open();
  await f.admin.config.support_sla(f.make(), { normal_hours: 1, urgent_hours: 1 });
  f.clock.at += MINUTE;
  await f.admin.ticket.reply(staff(f), { id, body: 'أول رد قبل الإغلاق' });
  const lifetime = (await stored(f, id)).firstReplyAt;
  await f.admin.ticket.triage(staff(f), { id, category: 'server', waiting: 'member', followup_hours: 2 });
  await f.admin.ticket.note(staff(f), { id, note });
  await f.close(id);
  f.clock.at += 2 * HOUR;
  await f.admin.ticket.reopen(staff(f), { id });
  const reopened = await stored(f, id);
  assert.equal(reopened.firstReplyAt, lifetime);
  assert.equal(reopened.cycleFirstReplyAt, null);
  assert.deepEqual(reopened.triage, { category: 'server', waiting: 'team', followupAt: null });
  assert.equal(reopened.internalNotes[0].text, note);
  await assert.rejects(f.admin.ticket.triage(staff(f), { id, waiting: 'member' }), { code: 'TICKET_TRIAGE_NO_REPLY' });
  f.clock.at += HOUR;
  assert.ok((await f.focus('overdue')).includes(id));
  const message = (discordId, body) => ({ discordId, id, requestId: randomUUID(), body });
  await f.admin.ticket.site.reply(message(MEMBER_ID, 'رسالة العضو على الموقع'), false);
  assert.ok((await f.focus('overdue')).includes(id));
  const staffReply = await f.admin.ticket.site.reply(message(MOD_ID, 'رد الدعم بعد إعادة الفتح'), true);
  assert.equal(staffReply.ticket.firstReplyAt, lifetime);
  assert.equal((await stored(f, id)).cycleFirstReplyAt, f.clock.at);
  assert.ok(!(await f.focus('overdue')).includes(id));
});

test('legacy reopened tickets with an unknown first response are not counted as overdue', async () => {
  const f = await support();
  const { id } = await f.open();
  await f.admin.core.edit((a) => {
    const r = a.requests[id];
    r.firstReplyAt = f.now();
    r.reopenedAt = f.now() + HOUR;
  });
  f.clock.at += 48 * HOUR;
  assert.match(await f.focus('all'), /أول رد بعد الفتح مش معروف في السجل القديم/);
  assert.ok(!(await f.focus('overdue')).includes(id));
  assert.ok(!(await f.focus('waiting')).includes(id));
  await f.admin.ticket.reply(staff(f), { id, body: 'رد جديد في الدورة الحالية' });
  assert.doesNotMatch(await f.focus('all'), /مش معروف/);
  assert.equal((await stored(f, id)).cycleFirstReplyAt, f.now());
});

test('staff shifts are time-limited, team-scoped, persistent, private and do not grant permissions', async () => {
  const f = await support();
  const modRoom = await f.chan(C.GuildText, 'mod-commands');
  await f.team('moderation', { channel: modRoom });
  const by = MOD_ID;
  const key = `support:${by}`;
  const writes = f.api.writes.length;
  const i = staff(f, { command: 'staff', action: 'clock_in', fields: { team: 'support', minutes: 30 } });
  await f.invoke(i);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.match(last(i).content, /اتسجّلت وردية الدعم/);
  const saved = (await state(f)).shifts[key];
  assert.equal(saved.until, f.now() + 30 * MINUTE);
  assert.match(asText(await f.restart().staff.roster(staff(f, { by: REVIEWER }), { team: 'support' })), new RegExp(by));
  assert.match(asText(await f.admin.staff.handoff(staff(f), { team: 'support' })), /ورديات مسجّلة لسه وقتها: 1/);
  await assert.rejects(f.admin.staff.clock_in(f.make({ by }), { team: 'support', minutes: 30 }), { code: 'ADMIN_SCOPE' });
  await assert.rejects(f.admin.staff.clock_in(staff(f, { by: MEMBER_ID }), { team: 'support' }), { code: 'ADMIN_SCOPE' });
  await assert.rejects(f.admin.staff.roster(staff(f, { by: REVIEWER, channel: modRoom }), { team: 'moderation' }), { code: 'ADMIN_SCOPE' });
  const otherTeam = await f.admin.staff.roster(staff(f, { channel: modRoom }), { team: 'moderation' });
  assert.doesNotMatch(asText(otherTeam), new RegExp(by));
  f.clock.at += MINUTE;
  assert.match(asText(await f.admin.staff.clock_in(staff(f), { team: 'support', minutes: 720 })), /بالفعل/);
  assert.equal((await state(f)).shifts[key].until, saved.until);
  f.clock.at = saved.until;
  assert.match(asText(await f.admin.staff.roster(staff(f), { team: 'support' })), /0 متاحة/);
  await f.admin.staff.clock_in(staff(f), { team: 'support', minutes: 15 });
  assert.equal((await state(f)).shifts[key].until, f.now() + 15 * MINUTE);
  await assert.rejects(f.admin.staff.clock_out(staff(f, { by: REVIEWER }), { team: 'support', user: user(by) }), { code: 'ADMIN_SCOPE' });
  await f.admin.staff.clock_out(f.make(), { team: 'support', user: user(by) });
  assert.equal((await state(f)).shifts[key], undefined);
  assert.equal(f.api.writes.length, writes);
});

test('staff roster excludes lost roles, missing members, revoked room access and shifts ended mid-read', async () => {
  const f = await support();
  const sourceRoom = await f.chan(C.GuildText, 'second-staff');
  await f.team('support', { channel: sourceRoom, withRole: f.supportRole });
  await f.admin.staff.clock_in(staff(f, { channel: sourceRoom }), { team: 'support' });
  const display = () => f.admin.staff.roster(staff(f, { by: REVIEWER }), { team: 'support' }).then(asText);
  assert.ok((await display()).includes(MOD_ID));
  assert.ok(!(await display()).includes(sourceRoom.id)); // Don't expose a different room through the roster.
  const m = f.api.members.get(MOD_ID);
  m.roles = [];
  assert.match(await display(), /0 متاحة/);
  m.roles = [f.supportRole.id];
  m.pending = true;
  assert.match(await display(), /0 متاحة/);
  m.pending = false;
  f.api.members.delete(MOD_ID);
  assert.match(await display(), /0 متاحة/);
  f.api.members.set(MOD_ID, m);
  f.api.channel(sourceRoom.id).permission_overwrites.push(own(MOD_ID, 0n, P.UseApplicationCommands));
  assert.match(await display(), /0 متاحة/);
  f.api.channel(sourceRoom.id).permission_overwrites.pop();
  const fetch = f.api.getMember.bind(f.api);
  f.api.getMember = async (guild, id) => {
    if (id === MOD_ID) await f.admin.core.edit((a) => { delete a.shifts[`support:${id}`]; });
    return fetch(guild, id);
  };
  assert.match(await display(), /0 متاحة/);
});

test('the roster cap is enforced atomically and expired or unbound slots are cleaned on clock-in', async () => {
  const f = await support();
  await f.admin.staff.clock_in(staff(f), { team: 'support' });
  const until = f.now() + HOUR;
  await f.admin.core.edit((a) => {
    for (let n = 0; n < 10; n++) {
      const actor = f.api.nextId();
      a.shifts[`support:${actor}`] = { id: f.api.nextId(), team: 'support', by: actor, ownerId: OWNER_ID, roleId: f.supportRole.id,
        roomId: f.staffRoom.id, at: f.now(), until };
    }
  });
  const requests = await Promise.allSettled([
    f.admin.staff.clock_in(staff(f, { by: REVIEWER }), { team: 'support' }), f.admin.staff.clock_in(f.make(), { team: 'support' }),
  ]);
  assert.equal(requests.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(requests.find(({ status }) => status === 'rejected').reason.code, 'STAFF_SHIFT_LIMIT');
  assert.equal(Object.keys((await state(f)).shifts).length, 12);
  f.clock.at += 2 * HOUR;
  await f.admin.staff.clock_in(staff(f, { by: REVIEWER }), { team: 'support' });
  assert.deepEqual(Object.keys((await state(f)).shifts), [`support:${REVIEWER}`]);
});

test('owner exposure review flags sensitive roles, self-pick Onboarding and drift without reading messages or editing Discord', async () => {
  const f = await support();
  const valid = await f.open();
  const tampered = await f.open(STRANGER);
  f.api.channel(tampered.channelId).permission_overwrites.push(own(REVIEWER, P.ViewChannel));
  const everyone = f.api.roles.find(({ id }) => id === GUILD_ID);
  everyone.permissions = String(BigInt(everyone.permissions) | P.ManageWebhooks);
  const elevated = await f.role('should not display raw role name', P.Administrator);
  f.api.features = ['COMMUNITY'];
  f.api.onboarding = { guild_id: GUILD_ID, enabled: true, prompts: [{ options: [{ role_ids: [f.supportRole.id, elevated.id] }] }] };
  const before = await f.store.read();
  const writes = f.api.writes.length;
  const i = f.make({ command: 'admin', action: 'exposure' });
  await f.invoke(i);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  const text = last(i).content;
  assert.match(text, /@everyone` عنده `ManageWebhooks`/);
  assert.match(text, /اختيارات الدخول المفعّلة · تفويض `support`/);
  assert.match(text, /اختيارات الدخول المفعّلة · `Administrator`/);
  assert.match(text, new RegExp(`تذكرة .*${tampered.id}.*أذونات الرؤية`));
  assert.ok(!text.includes(valid.id));
  assert.doesNotMatch(text, /should not display raw role name/);
  assert.match(text, /صندوق الدعم الخاص .* ظاهر/);
  await assert.rejects(f.admin.config.exposure(staff(f)), { code: 'OWNER_REQUIRED' });
  await assert.rejects(f.admin.config.exposure(f.make({ guildId: OTHER_GUILD_ID })), { code: 'ADMIN_SCOPE' });
  f.api.ownerId = REVIEWER;
  await assert.rejects(f.admin.config.exposure(f.make({ ownerId: OWNER_ID })), { code: 'OWNER_REQUIRED' });
  assert.equal(f.api.writes.length, writes);
  assert.deepEqual(await f.store.read(), before);
  assert.ok(f.api.operations.every(({ operation }) => !['getMessage', 'listGuildMembers', 'getRoomAudits'].includes(operation)));
});

test('exposure report distinguishes unavailable data from a clean check and paginates role findings', async () => {
  const f = await support();
  f.api.features = ['COMMUNITY'];
  f.api.getOnboarding = async () => { throw new DiscordApiError(403, 50013); };
  const roles = [];
  for (let n = 0; n < 10; n++) roles.push(await f.role(`elevated-${n}`, P.ManageRoles));
  const output = await f.admin.config.exposure(f.make(), { area: 'roles', page: 2 });
  assert.match(asText(output), /2\/2/);
  assert.ok(asText(output).includes(roles.at(-1).id));
  assert.ok(!asText(output).includes(roles[0].id));
  assert.doesNotMatch(asText(output), /Onboarding/);
  assert.match(asText(await f.admin.config.exposure(f.make(), { area: 'onboarding' })), /ما اتفحصتش/);
  f.api.getOnboarding = async () => ({ guild_id: GUILD_ID, enabled: true, prompts: [{ options: [{ role_ids: 'invalid' }] }] });
  assert.match(asText(await f.admin.config.exposure(f.make(), { area: 'onboarding' })), /بيانات Onboarding ناقصة/);
  const withoutStore = createAdministration({ ...f, store: undefined });
  assert.match(asText(await withoutStore.config.exposure(f.make(), { area: 'roles' })), /التفويض والرومات المسجلة ما اتفحصوش/);
  assert.match(asText(await withoutStore.config.exposure(f.make(), { area: 'roles' })), /ManageRoles/);
});
