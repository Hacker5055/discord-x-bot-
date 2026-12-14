import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ChannelType as C, MessageFlags, PermissionFlagsBits as P } from 'discord.js';
import { TICKET_ACCESS } from '../src/admin/channel-plan.js';
import { DiscordApiError } from '../src/lib/errors.js';
import { adminFixture, asText, own, REVIEWER, STRANGER, user } from './fixtures/admin.js';
import { MEMBER_ID, MOD_ID } from './fixtures/discord.js';

const staff = (f, options = {}) => f.make({ by: MOD_ID, channel: f.staffRoom, ...options });
const stored = async (f, id) => (await f.store.read()).admin.requests[id];
const ops = (f, operation) => f.api.writes.filter((w) => w.operation === operation);
const applicant = (f, r) => f.api.channel(r.channelId).permission_overwrites.find(({ id }) => id === r.by);
const originalReason = 'أُغلقت بعد المراجعة الأولى';

async function setup() {
  const f = await adminFixture({ bridgeSecret: 'mock_site_only_secret_not_for_production' });
  const category = await f.chan(C.GuildCategory, 'tickets');
  const role = await f.team('support', { users: [MOD_ID, REVIEWER] });
  await f.room('ticket_panel', f.publicRoom);
  await f.room('ticket_category', category);
  await f.room('site_staff', f.staffRoom);
  await f.enable();
  await f.admin.config.bridge(f.make(), { enabled: true });
  const open = async (by = MEMBER_ID) => {
    const i = f.make({ by });
    await f.admin.ticket.open(i, { type: 'site' });
    return stored(f, i.id);
  };
  const close = (id) => f.admin.ticket.close(staff(f), { id, reason: originalReason });
  return { ...f, category, role, open, close };
}

test('support assignment stays within the live team and priority sorts the Discord queue without changing ACLs', async () => {
  const f = await setup();
  const first = await f.open();
  f.clock.at += 1234;
  const second = await f.open(STRANGER);
  const oldAcl = await f.api.getChannel(first.channelId);
  const count = ops(f, 'putOverwrite').length;
  await f.admin.ticket.claim(staff(f), { id: first.id });
  await assert.rejects(f.admin.ticket.transfer(staff(f), { id: first.id, user: user(STRANGER) }), { code: 'ADMIN_SCOPE' });
  await assert.rejects(f.admin.ticket.transfer(staff(f, { by: REVIEWER }), { id: first.id, user: user(REVIEWER) }), { code: 'ADMIN_SCOPE' });
  const i = staff(f, { command: 'ticket', action: 'transfer', fields: { id: first.id, user: user(REVIEWER) } });
  await f.invoke(i);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.equal((await stored(f, first.id)).assignee, REVIEWER);
  assert.deepEqual(await f.api.getChannel(first.channelId), oldAcl);
  await assert.rejects(f.admin.ticket.priority(f.make({ by: MEMBER_ID }), { id: first.id, level: 'urgent' }), { code: 'ADMIN_SCOPE' });
  await f.admin.ticket.priority(staff(f), { id: second.id, level: 'urgent' });
  const lines = await f.admin.staff.inbox(staff(f), { team: 'support' });
  assert.ok(lines[1].includes(second.id) && lines[1].includes('عاجلة'));
  assert.ok(lines[2].includes(first.id) && lines[2].includes('عادية'));
  assert.equal(ops(f, 'putOverwrite').length, count);
});

test('reopen keeps the same private room and history, and restores linked site writability without recreating anything', async () => {
  const f = await setup();
  const r = await f.open();
  await f.admin.ticket.priority(staff(f), { id: r.id, level: 'high' });
  const signedIn = { discordId: MEMBER_ID, id: r.id };
  const shared = await f.admin.ticket.site.reply({ ...signedIn, body: 'نص مشترك محفوظ', requestId: randomUUID() }, false);
  await f.admin.ticket.reply(staff(f), { id: r.id, body: 'رد خاص داخل ديسكورد' });
  await f.close(r.id);
  const closed = await f.admin.ticket.site.detail(signedIn, false);
  assert.equal(closed.ticket.writable, false);
  assert.equal(applicant(f, r).deny, String(P.SendMessages));
  const creations = ops(f, 'createChannel').length;
  const overwrites = ops(f, 'putOverwrite').length;
  const messages = f.api.messages.length;
  f.clock.at += 60_000;
  const i = staff(f, { command: 'ticket', action: 'reopen', fields: { id: r.id } });
  await f.invoke(i);
  assert.match(asText(i.replies), /نفس التذكرة/);
  const record = await stored(f, r.id);
  assert.equal(record.channelId, r.channelId);
  assert.equal(record.priority, 'high');
  assert.equal(record.cardMessageId, r.cardMessageId);
  assert.equal(record.closures[0].reason, originalReason);
  assert.equal(applicant(f, r).allow, String(TICKET_ACCESS));
  const reopened = await f.restart().ticket.site.detail(signedIn, false);
  assert.equal(reopened.ticket.writable, true);
  assert.equal(reopened.ticket.discordUrl, closed.ticket.discordUrl);
  assert.equal(reopened.ticket.closedAt, null);
  assert.equal(reopened.ticket.status, 'open');
  assert.equal(reopened.ticket.firstReplyAt, closed.ticket.firstReplyAt);
  assert.match(asText(await f.admin.staff.stats(staff(f))), /اتقفلت: 1/);
  assert.deepEqual(reopened.messages, [shared.message]);
  assert.equal(ops(f, 'createChannel').length, creations);
  assert.equal(ops(f, 'putOverwrite').length, overwrites + 1);
  assert.equal(ops(f, 'putOverwrite').at(-1).userId, MEMBER_ID);
  assert.equal(f.api.messages.length, messages);
  assert.equal(ops(f, 'deleteChannel').length, 0);
});

test('reopen refuses another active ticket, manual ACL changes, changed category, or a missing room', async () => {
  const f = await setup();
  const r = await f.open();
  await f.close(r.id);
  const another = await f.open();
  const reopen = () => f.admin.ticket.reopen(staff(f), { id: r.id });
  let count = ops(f, 'putOverwrite').length;
  await assert.rejects(reopen(), { code: 'ADMIN_DUPLICATE_REQUEST' });
  assert.equal(ops(f, 'putOverwrite').length, count);
  await f.close(another.id);
  count = ops(f, 'putOverwrite').length;
  const room = f.api.channel(r.channelId);
  room.permission_overwrites.push(own(STRANGER, P.ViewChannel));
  await assert.rejects(reopen(), { code: 'ADMIN_TICKET_PRIVACY' });
  room.permission_overwrites.pop();
  room.parent_id = f.publicRoom.id;
  await assert.rejects(reopen(), { code: 'ADMIN_STALE' });
  await f.api.deleteChannel(r.channelId);
  await assert.rejects(reopen(), { code: 'ADMIN_TICKET_LOST' });
  assert.equal(ops(f, 'putOverwrite').length, count);
  assert.equal((await stored(f, r.id)).status, 'closed');
});

test('opening and reopening concurrently never create two open tickets for the same requester', async () => {
  const f = await setup();
  const r = await f.open();
  await f.close(r.id);
  const count = ops(f, 'createChannel').length;
  const outcome = await Promise.allSettled([f.admin.ticket.reopen(staff(f), { id: r.id }), f.open()]);
  const a = (await f.store.read()).admin;
  const active = Object.values(a.requests).filter((r) => r.kind === 'ticket' && r.by === MEMBER_ID && !r.closedAt);
  assert.equal(active.length, 1);
  assert.equal(ops(f, 'createChannel').length - count, active[0].id !== r.id ? 1 : 0);
  assert.ok(outcome[0].status === 'fulfilled' || outcome[0].reason.code === 'ADMIN_DUPLICATE_REQUEST');
});

test('an ambiguous reopen reserves the original slot; restart recovers from the real room instead of replaying overwrites', async () => {
  const f = await setup();
  const r = await f.open();
  await f.close(r.id);
  const put = f.api.putOverwrite.bind(f.api);
  f.api.putOverwrite = async (...args) => { await put(...args); throw new DiscordApiError(502); };
  await assert.rejects(f.admin.ticket.reopen(staff(f), { id: r.id }), { code: 'TICKET_REOPEN_UNCONFIRMED' });
  assert.ok((await stored(f, r.id)).reopenPending);
  const restarted = f.restart();
  assert.match(asText(await restarted.ticket.open(f.make({ by: MEMBER_ID }), { type: 'site' })), /لسه تحت مراجعة/);
  const before = f.api.writes.length;
  assert.match(asText(await restarted.ticket.reopen(staff(f), { id: r.id })), /نفس التذكرة/);
  assert.equal((await stored(f, r.id)).status, 'open');
  assert.ok(f.api.writes.slice(before).every(({ operation }) => operation === 'editMessage'));
});

test('a lost response with a still-archived room requires explicit retry after review', async () => {
  const f = await setup();
  const r = await f.open();
  await f.close(r.id);
  const put = f.api.putOverwrite.bind(f.api);
  f.api.putOverwrite = async () => { throw new DiscordApiError(502); };
  const reopen = (admin, retry_unconfirmed) => admin.ticket.reopen(staff(f), { id: r.id, retry_unconfirmed });
  await assert.rejects(reopen(f.admin), { code: 'TICKET_REOPEN_UNCONFIRMED' });
  f.api.putOverwrite = put;
  await assert.rejects(reopen(f.restart()), { code: 'TICKET_REOPEN_UNCONFIRMED' });
  await reopen(f.restart(), true);
  assert.equal((await stored(f, r.id)).status, 'open');
});

test('support focus filters current writable tickets by priority, assignment and recorded first response', async () => {
  const f = await setup();
  const unanswered = await f.open();
  f.clock.at += 86_400_000;
  const urgent = await f.open(STRANGER);
  await f.admin.ticket.claim(staff(f), { id: unanswered.id });
  await f.admin.ticket.priority(staff(f), { id: urgent.id, level: 'urgent' });
  await f.admin.ticket.reply(staff(f), { id: urgent.id, body: 'رد داخلي لا يظهر في الطابور' });
  const before = await f.store.read();
  const writes = f.api.writes.length;
  const focus = (view) => f.admin.staff.focus(staff(f), { view });
  const all = await focus('all');
  assert.match(all[1], new RegExp(urgent.id));
  assert.match(all[2], /يوم أو أكتر من غير رد مسجّل/);
  assert.ok(!(asText(all).includes('رد داخلي لا يظهر في الطابور')));
  assert.ok(!asText(all).includes(MEMBER_ID));
  const i = staff(f, { command: 'staff', action: 'focus', fields: { view: 'urgent' } });
  await f.invoke(i);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.ok(asText(i.replies).includes(urgent.id));
  assert.ok(!asText(i.replies).includes(unanswered.id));
  for (const view of ['mine', 'waiting']) {
    const list = asText(await focus(view));
    assert.ok(list.includes(unanswered.id));
    assert.ok(!list.includes(urgent.id));
  }
  assert.ok(asText(await focus('unassigned')).includes(urgent.id));
  await assert.rejects(f.admin.staff.focus(staff(f), { page: 2 }), { code: 'ADMIN_RANGE' });
  await assert.rejects(f.admin.staff.focus(f.make({ by: MEMBER_ID, channel: f.staffRoom }), { view: 'all' }), { code: 'ADMIN_SCOPE' });
  await assert.rejects(f.admin.staff.focus(f.make({ by: MOD_ID }), { view: 'all' }), { code: 'ADMIN_SCOPE' });
  // A room that no longer matches its private ACL isn't presented as actionable to staff.
  f.api.channel(urgent.channelId).permission_overwrites.push(own(STRANGER, 0n, P.ViewChannel));
  assert.ok(!asText(await focus('urgent')).includes(urgent.id));
  f.api.channel(f.staffRoom.id).permission_overwrites.push(own(MOD_ID, 0n, P.UseApplicationCommands));
  await assert.rejects(focus('all'), { code: 'ADMIN_SCOPE' });
  assert.deepEqual(await f.store.read(), before);
  assert.equal(f.api.writes.length, writes);
});
