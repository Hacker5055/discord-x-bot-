import assert from 'node:assert/strict';
import test from 'node:test';
import { MessageFlags, MessageFlagsBitField, PermissionFlagsBits as P } from 'discord.js';
import { adminFixture, asText, own, REVIEWER, STRANGER, user } from './fixtures/admin.js';
import { BOT_ID, MEMBER_ID, MOD_ID, OTHER_GUILD_ID, OWNER_ID } from './fixtures/discord.js';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const text = (i) => asText(i.replies);
const payload = (i) => i.replies.findLast(([kind]) => kind === 'edit')?.[1];
const control = (card, action) => {
  const button = card.components.flatMap(({ components }) => components).find(({ custom_id }) => custom_id.endsWith(`:${action}`));
  assert.ok(button, `control ${action} is present`);
  return button;
};
const noMentions = { parse: [], repliedUser: false };
const moderator = (f, options = {}) => f.make({ by: MOD_ID, channel: f.staffRoom, ...options });

async function open(f, options) {
  const i = f.make(options);
  await f.invoke(i);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  const message = { id: f.api.nextId(), author: { id: BOT_ID }, flags: new MessageFlagsBitField(MessageFlags.Ephemeral),
    interactionMetadata: { id: i.id } };
  return { message, card: payload(i), by: i.user.id, channel: { id: i.channelId } };
}

function action(f, panel, key, options = {}) {
  const { message = panel.message, ...fields } = options;
  const i = f.make({ customId: control(panel.card, key).custom_id, by: panel.by, channel: panel.channel, messageId: message.id, ...fields });
  i.message = message;
  return i;
}

async function click(f, panel, key) {
  const i = action(f, panel, key);
  await f.invoke(i);
  assert.equal(i.replies[0][0], 'update');
  assert.deepEqual(payload(i)?.allowedMentions, noMentions, text(i));
  return { ...panel, card: payload(i) };
}

function submission(f, panel, customId, note, options = {}) {
  const i = f.make({ by: panel.by, channel: panel.channel, customId, modal: true, messageId: panel.message.id, fields: { note }, ...options });
  i.message = panel.message;
  return i;
}

async function dialog(f, panel) {
  const i = action(f, panel, 'note');
  await f.invoke(i);
  assert.equal(i.replies[0][0], 'modal', text(i));
  const form = i.replies[0][1];
  assert.equal(form.components[0].component.max_length, 200);
  return form.custom_id;
}

async function caseFixture() {
  const f = await adminFixture();
  const role = await f.team('moderation', { flags: P.ManageMessages, users: [MOD_ID, REVIEWER] });
  await f.enable();
  async function create(overrides = {}) {
    const id = f.api.nextId();
    await f.admin.core.edit((a) => {
      (a.moderation ??= { cases: {} }).cases[id] = { id, at: f.now(), by: MOD_ID, action: 'timeout', status: 'applied',
        subject: MEMBER_ID, reason: 'Private case reason', ...overrides };
    });
    return id;
  }
  const desk = (fields) => open(f, { command: 'mod', action: 'desk', by: MOD_ID, channel: f.staffRoom, fields });
  const saved = async (id) => (await f.store.read()).admin.moderation.cases[id];
  return { ...f, role, create, desk, saved };
}

test('the owner dashboard reads fresh queue counts on every tab, without showing reasons or touching Discord', async () => {
  const f = await caseFixture();
  const id = await f.create({ status: 'uncertain', followup: { assignee: MOD_ID, dueAt: f.now() - MINUTE } });
  const [ticket, report, reopening] = [f.api.nextId(), f.api.nextId(), f.api.nextId()];
  await f.admin.core.edit((a) => {
    a.requests[ticket] = { id: ticket, kind: 'ticket', openedAt: f.now() - DAY, priority: 'urgent', note: 'private text' };
    a.requests[report] = { id: report, kind: 'message_report', sourceId: f.staffRoom.id };
    a.requests[reopening] = { id: reopening, kind: 'ticket', openedAt: f.now() - DAY, closedAt: f.now() - MINUTE, reopenPending: { at: f.now() } };
    a.leases.example = { kind: 'lock', dueAt: f.now() - MINUTE, failed: true };
    a.incidents.example = { status: 'monitoring', details: 'private details' };
  });
  const writes = f.api.writes.length;
  const before = await f.store.read();
  const start = await open(f, { command: 'admin', action: 'dashboard' });
  assert.match(asText(start.card), /1 مفتوحة · 1 عاجلة · 1 بلاغ مفتوح/);
  const support = await click(f, start, 'support');
  assert.match(asText(support.card), /قيد الفتح\/إعادة الفتح: 1/);
  assert.match(asText(support.card), /1 بقالها يوم أو أكتر/);
  assert.ok(asText(support.card).includes(ticket));
  const mod = await click(f, support, 'moderation');
  assert.match(asText(mod.card), /نتائج محتاجة مراجعة المالك:\*\* 1/);
  assert.match(asText(mod.card), /متأخرة: 1/);
  assert.ok(asText(mod.card).includes(id));
  assert.doesNotMatch(asText(mod.card), /Private case reason/);
  const ops = await click(f, mod, 'operations');
  assert.match(asText(ops.card), /تعذّر الاسترجاع: 1/);
  assert.doesNotMatch(asText(ops.card), /private details/);
  assert.deepEqual(await f.store.read(), before);
  await f.admin.core.edit((a) => { delete a.leases.example; });
  assert.match(asText((await click(f, ops, 'refresh')).card), /تعذّر الاسترجاع: 0/);
  assert.equal(f.api.writes.length, writes);
});

test('private panels are bound to the actual owner and source message, and expire or disappear after restart', async () => {
  const f = await adminFixture();
  const start = await open(f, { command: 'admin', action: 'dashboard' });
  await assert.rejects(f.admin.config.dashboard(f.make({ by: MOD_ID })), { code: 'OWNER_REQUIRED' });
  await assert.rejects(f.admin.button(action(f, start, 'support', { by: MOD_ID })), { code: 'ADMIN_STALE' });
  await assert.rejects(f.admin.button(action(f, start, 'support', { channel: f.staffRoom })), { code: 'ADMIN_STALE' });
  await assert.rejects(f.admin.button(action(f, start, 'support', { guildId: OTHER_GUILD_ID })), { code: 'ADMIN_SCOPE' });
  await assert.rejects(f.admin.button(action(f, start, 'support', {
    message: { ...start.message, interactionMetadata: { id: f.api.nextId() } },
  })), { code: 'ADMIN_STALE' });
  const publicClick = action(f, start, 'support', { message: { ...start.message, flags: new MessageFlagsBitField() } });
  await f.invoke(publicClick);
  assert.equal(publicClick.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.equal(payload(publicClick).embeds, undefined);
  assert.match(text(publicClick), /اتغيّروا/);
  let updated = await click(f, start, 'support');
  await assert.rejects(f.admin.button(action(f, start, 'operations')), { code: 'ADMIN_STALE' });
  await assert.rejects(f.admin.button(action(f, updated, 'operations', {
    message: { ...updated.message, id: f.api.nextId() },
  })), { code: 'ADMIN_STALE' });
  updated = await click(f, { ...updated, message: { ...updated.message, interactionMetadata: undefined } }, 'refresh');
  await assert.rejects(f.restart().button(action(f, updated, 'operations')), { code: 'ADMIN_STALE' });
  f.api.ownerId = REVIEWER;
  await assert.rejects(f.admin.button(action(f, updated, 'operations', { ownerId: OWNER_ID })), { code: 'OWNER_REQUIRED' });
  f.api.ownerId = OWNER_ID;
  f.clock.at += 10 * MINUTE;
  await assert.rejects(f.admin.button(action(f, updated, 'operations')), { code: 'ADMIN_STALE' });
});

test('the moderation desk filters, paginates and opens the exact rendered case, not a newly shifted row', async () => {
  const f = await caseFixture();
  const ownCase = await f.create({ subject: MOD_ID });
  const late = await f.create({ followup: { id: f.api.nextId(), assignee: MOD_ID, dueAt: f.now() - MINUTE } });
  const review = await f.create({ subject: STRANGER, status: 'uncertain' });
  const ids = [late];
  for (let n = 0; n < 5; n += 1) {
    f.clock.at += MINUTE;
    ids.push(await f.create());
  }
  const mine = await f.desk();
  assert.match(asText(mine.card), /متابعاتي · 2 قضية/);
  const overdue = await click(f, mine, 'overdue');
  assert.match(asText(overdue.card), /متأخرة · 1 قضية/);
  assert.ok(asText(overdue.card).includes(late));
  const unresolved = await click(f, overdue, 'review');
  assert.ok(asText(unresolved.card).includes(review));
  assert.ok(!asText(unresolved.card).includes(late));
  const recent = await click(f, unresolved, 'recent');
  assert.match(asText(recent.card), /7 قضية · صفحة 1\/2/);
  assert.ok(!asText(recent.card).includes(ownCase));
  const next = await click(f, recent, 'next');
  assert.match(asText(next.card), /صفحة 2\/2/);
  const back = await click(f, next, 'prev');
  assert.ok(asText(back.card).includes(ids.at(-1)));
  assert.doesNotMatch(asText(back.card), /Private case reason/);
  f.clock.at += MINUTE;
  const newest = await f.create();
  const selection = await click(f, back, 'open_1');
  assert.ok(asText(selection.card).includes(ids.at(-1)));
  assert.ok(!asText(selection.card).includes(newest));
  const filtered = await f.desk({ user: user(STRANGER) });
  assert.match(asText(filtered.card), /1 قضية/);
  assert.ok(asText(filtered.card).includes(review));
  assert.ok(!asText(filtered.card).includes(newest));
  await assert.rejects(f.admin.button(action(f, selection, 'back')), { code: 'ADMIN_STALE' });
});

test('a desk note uses a private one-use modal and saves only the selected case', async () => {
  const f = await caseFixture();
  const other = await f.create({ subject: STRANGER });
  const id = await f.create();
  const writes = f.api.writes.length;
  const detail = await click(f, await f.desk({ user: user(MEMBER_ID) }), 'open_1');
  const discarded = await dialog(f, detail);
  const customId = await dialog(f, detail);
  const note = 'تأكيد داخلي مش للنشر';
  await assert.rejects(f.admin.modal(submission(f, detail, discarded, note)), { code: 'ADMIN_STALE' });
  await assert.rejects(f.admin.modal(submission(f, detail, customId, note, { by: REVIEWER })), { code: 'ADMIN_STALE' });
  const submit = submission(f, detail, customId, note);
  await f.invoke(submit);
  assert.equal(submit.replies[0][0], 'update');
  assert.deepEqual(payload(submit).allowedMentions, noMentions);
  assert.match(text(submit), /الملاحظة الداخلية اتحفظت/);
  assert.ok(asText(payload(submit)).includes(note));
  await assert.rejects(f.admin.modal(submission(f, detail, customId, note)), { code: 'ADMIN_STALE' });
  assert.equal((await f.saved(id)).notes[0].text, note);
  assert.equal((await f.saved(id)).notes.length, 1);
  assert.equal((await f.saved(other)).notes, undefined);
  assert.ok(!asText((await f.store.read()).admin.audit).includes(note));
  assert.ok(!asText(await f.admin.my.view(f.make({ by: MEMBER_ID }))).includes(note));
  assert.equal(f.api.writes.length, writes);
});

test('a stale done button cannot finish a replaced follow-up and finishing never confirms the sanction', async () => {
  const f = await caseFixture();
  const id = await f.create({ status: 'uncertain' });
  await f.admin.mod.followup(moderator(f), { id, hours: 2 });
  const detail = await click(f, await f.desk(), 'open_1');
  await f.admin.mod.followup(moderator(f), { id, hours: 3 });
  const replacement = (await f.saved(id)).followup;
  await assert.rejects(f.admin.button(action(f, detail, 'done')), { code: 'ADMIN_STALE' });
  assert.deepEqual((await f.saved(id)).followup, replacement);
  const fresh = await click(f, detail, 'refresh');
  const done = await click(f, fresh, 'done');
  assert.match(asText(done.card), /لسه محتاجة مراجعة المالك/);
  assert.equal(control(done.card, 'done').disabled, true);
  assert.equal((await f.saved(id)).status, 'uncertain');
  assert.equal((await f.saved(id)).followup.doneBy, MOD_ID);
  const back = await click(f, done, 'back');
  assert.ok(asText(back.card).includes(id));
});

test('desk actions recheck live Discord access and fail closed after configuration changes', async () => {
  const f = await caseFixture();
  const id = await f.create();
  const detail = await click(f, await f.desk({ user: user(MEMBER_ID) }), 'open_1');
  const customId = await dialog(f, detail);
  const room = f.api.channel(f.staffRoom.id);
  room.permission_overwrites.push(own(MOD_ID, 0n, P.UseApplicationCommands));
  await assert.rejects(f.admin.button(action(f, detail, 'refresh')), { code: 'ADMIN_SCOPE' });
  await assert.rejects(f.admin.modal(submission(f, detail, customId, 'unauthorized')), { code: 'ADMIN_SCOPE' });
  room.permission_overwrites.pop();
  const second = await dialog(f, detail);
  await f.admin.config.moderation_policy(f.make(), { kick: 'owner', max_timeout: 60 });
  await assert.rejects(f.admin.modal(submission(f, detail, second, 'stale configuration')), { code: 'ADMIN_STALE' });
  assert.equal((await f.saved(id)).notes, undefined);
});
