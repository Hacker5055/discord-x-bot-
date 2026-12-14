import assert from 'node:assert/strict';
import test from 'node:test';
import { ChannelType as C, MessageFlags, PermissionFlagsBits as P } from 'discord.js';
import { createInteractionHandler } from '../src/bot.js';
import { DiscordApiError } from '../src/lib/errors.js';
import { adminFixture, asText, group, own, REVIEWER, STRANGER, user } from './fixtures/admin.js';
import { BOT_ID, BOT_ROLE_ID, FAKE_API_SECRET, GUILD_ID, MEMBER_ID, MOD_ID, OTHER_GUILD_ID } from './fixtures/discord.js';

const NOTE = 'مراجعة داخلية: الرسالة لا تُنشر.';
const HOUR = 3_600_000;
const noMentions = { parse: [], repliedUser: false };
const format = (i) => i.replies.flatMap(([, data]) => data?.content ?? []).join('\n');
const state = async (f, id) => (await f.store.read()).admin.moderation.cases[id];
const open = (f, id) => f.make({ by: MOD_ID, channel: f.staffRoom, id });

async function fixture() {
  const f = await adminFixture();
  const bot = f.api.roles.find(({ id }) => id === BOT_ROLE_ID);
  bot.permissions = String(BigInt(bot.permissions) | P.ModerateMembers);
  const role = await f.team('moderation', { flags: P.ManageMessages | P.ModerateMembers, users: [MOD_ID, REVIEWER] });
  await f.team('support', { flags: P.ModerateMembers, users: [STRANGER] });
  await f.enable();
  await f.admin.config.moderation(f.make(), { enabled: true });
  return { ...f, moderatorRole: role, async caseFor(subject = MEMBER_ID) {
    const create = f.make();
    await f.admin.memberModeration.timeout(create, { user: user(subject), duration: '10m', reason: 'visible native reason' });
    return create.id;
  } };
}

test('private notes through the dispatcher persist, dedupe, and never become sanctions, audit text, or member data', async () => {
  const f = await fixture();
  const log = await f.chan(C.GuildText, 'private-moderation-log', { permission_overwrites: [group(GUILD_ID, 0n, P.ViewChannel),
    group(f.moderatorRole.id, P.ViewChannel), own(BOT_ID, P.ViewChannel)] });
  await f.admin.config.moderation_log(f.make(), { channel: log });
  const id = await f.caseFor();
  const writes = f.api.writes.length;
  const i = f.make({ command: 'mod', action: 'note', by: MOD_ID, channel: f.staffRoom, fields: { id, note: NOTE } });
  await f.invoke(i);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.match(format(i), /الملاحظة الداخلية محفوظة/);
  await f.admin.mod.note(i, { id, note: NOTE });
  const current = await state(f, id);
  assert.equal(current.notes.length, 1);
  assert.equal(current.notes[0].text, NOTE);
  assert.equal(current.notes[0].by, MOD_ID);
  assert.equal(current.status, 'applied');
  const restarted = f.restart();
  const detail = f.make({ command: 'mod', action: 'case', by: REVIEWER, channel: f.staffRoom, fields: { id } });
  await createInteractionHandler({ ...f, admin: restarted })(detail);
  assert.equal(detail.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.deepEqual(detail.replies.find(([kind]) => kind === 'edit')[1].allowedMentions, noMentions);
  assert.ok(format(detail).includes(NOTE));
  assert.ok(!asText(await restarted.my.view(f.make({ by: MEMBER_ID }))).includes(NOTE));
  assert.ok(!asText(await restarted.mod.cases(open(f), {})).includes(NOTE));
  assert.ok(!JSON.stringify((await f.store.read()).admin.audit).includes(NOTE));
  assert.equal(f.api.writes.length, writes);
  await assert.rejects(restarted.mod.note(f.make({ by: STRANGER, channel: f.staffRoom }), { id, note: NOTE }), { code: 'ADMIN_SCOPE' });
  await assert.rejects(restarted.mod.note(f.make({ by: MOD_ID }), { id, note: NOTE }), { code: 'ADMIN_SCOPE' });
  await restarted.mod.followup(open(f), { id, user: user(REVIEWER) });
  assert.equal(f.api.writes.length, writes);
  await restarted.tick();
  assert.equal(f.api.messages.length, 1);
  assert.ok(!asText(f.api.messages).includes(NOTE));
  assert.ok(!asText(f.api.messages).includes(REVIEWER));
  assert.equal(f.api.dms.size, 0);
  f.clock.at += HOUR;
  f.api.members.get(MEMBER_ID).roles.push(f.moderatorRole.id);
  const subject = f.make({ by: MEMBER_ID, channel: f.staffRoom });
  const ownCase = asText(await restarted.mod.case(subject, { id }));
  assert.ok(!ownCase.includes(NOTE) && !ownCase.includes(REVIEWER));
  assert.ok(!asText(await restarted.mod.queue(subject)).includes(id));
  await assert.rejects(restarted.mod.note(subject, { id, note: NOTE }), { code: 'ADMIN_SCOPE' });
  await assert.rejects(restarted.mod.followup(f.make(), { id, user: user(MEMBER_ID) }), { code: 'MOD_FOLLOWUP_ASSIGNEE' });
  f.api.members.get(MOD_ID).roles = [];
  await assert.rejects(restarted.mod.case(open(f), { id }), { code: 'ADMIN_SCOPE' });
  await assert.rejects(restarted.mod.queue(open(f)), { code: 'ADMIN_SCOPE' });
});

test('notes are bounded and never written while administration is disabled; records remain readable to the owner', async () => {
  const f = await fixture();
  const id = await f.caseFor();
  for (const note of ['', 'x'.repeat(201), FAKE_API_SECRET]) {
    await assert.rejects(f.admin.mod.note(open(f), { id, note }), { code: 'ADMIN_TEXT' });
  }
  for (let n = 0; n < 8; n += 1) await f.admin.mod.note(open(f), { id, note: `note ${n}` });
  await assert.rejects(f.admin.mod.note(open(f), { id, note: NOTE }), { code: 'MOD_NOTE_LIMIT' });
  await f.admin.config.enable(f.make(), { enabled: false });
  assert.match(asText(await f.admin.mod.case(f.make(), { id })), /note 7/);
  await assert.rejects(f.admin.mod.case(open(f), { id }), { code: 'ADMIN_DISABLED' });
  await assert.rejects(f.admin.mod.note(open(f), { id, note: NOTE }), { code: 'ADMIN_DISABLED' });
  await assert.rejects(f.admin.mod.followup(open(f), { id }), { code: 'ADMIN_DISABLED' });
  assert.equal((await state(f, id)).notes.length, 8);
});

test('case follow-ups support handoff, due dates, private queues, and idempotent completion', async () => {
  const f = await fixture();
  const id = await f.caseFor();
  const args = { id, user: user(REVIEWER), hours: 2 };
  const i = f.make({ by: MOD_ID, channel: f.staffRoom, command: 'mod', action: 'followup', fields: args });
  const writes = f.api.writes.length;
  await f.invoke(i);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  await f.restart().mod.followup(i, args);
  assert.equal((await f.store.read()).admin.audit.filter((entry) => entry.action === 'case_followup_assigned').length, 1);
  let current = await state(f, id);
  assert.equal(current.followup.assignee, REVIEWER);
  assert.equal(current.followup.dueAt, f.now() + 2 * HOUR);
  assert.ok(!asText(await f.admin.mod.queue(open(f), { mine: true })).includes(id));
  const reviewer = () => f.make({ by: REVIEWER, channel: f.staffRoom });
  assert.ok(asText(await f.admin.mod.queue(reviewer(), { mine: true })).includes(id));
  await assert.rejects(f.admin.mod.done(open(f), { id }), { code: 'ADMIN_SCOPE' });
  await assert.rejects(f.admin.mod.followup(open(f), { id }), { code: 'ADMIN_SCOPE' });
  f.clock.at += 3 * HOUR;
  assert.match(asText(await f.admin.mod.queue(reviewer())), /متأخرة من/);
  const restart = f.restart();
  const finish = f.make({ by: REVIEWER, channel: f.staffRoom, command: 'mod', action: 'done', fields: { id } });
  await createInteractionHandler({ ...f, admin: restart })(finish);
  assert.equal(finish.replies[0][1].flags, MessageFlags.Ephemeral);
  await restart.mod.done(reviewer(), { id });
  current = await state(f, id);
  assert.equal(current.followup.doneBy, REVIEWER);
  assert.equal(current.followup.doneAt, f.now());
  assert.equal(current.status, 'applied');
  assert.ok(!asText(await restart.mod.queue(reviewer())).includes(id));
  assert.equal((await f.store.read()).admin.audit.filter((entry) => entry.action === 'case_followup_done').length, 1);
  assert.equal(f.api.writes.length, writes);
});

test('assignment needs current moderator membership, native permission, and command access in a scoped room', async () => {
  const f = await fixture();
  const id = await f.caseFor();
  const assign = (by) => f.admin.mod.followup(open(f), { id, user: user(by) });
  for (const by of [STRANGER, '111111111111222233']) await assert.rejects(assign(by), { code: 'MOD_FOLLOWUP_ASSIGNEE' });
  const reviewer = f.api.members.get(REVIEWER);
  reviewer.pending = true;
  await assert.rejects(assign(REVIEWER), { code: 'MOD_FOLLOWUP_ASSIGNEE' });
  reviewer.pending = false;
  f.api.channel(f.staffRoom.id).permission_overwrites.push(own(REVIEWER, 0n, P.UseApplicationCommands));
  await assert.rejects(assign(REVIEWER), { code: 'MOD_FOLLOWUP_ASSIGNEE' });
  f.api.channel(f.staffRoom.id).permission_overwrites.pop();
  assert.equal((await state(f, id)).followup, undefined);
  await assign(REVIEWER);
  reviewer.roles = [];
  await assert.rejects(f.admin.mod.done(f.make({ by: REVIEWER, channel: f.staffRoom }), { id }), { code: 'ADMIN_SCOPE' });
  await f.admin.mod.followup(f.make(), { id, user: user(MOD_ID), hours: 4 });
  assert.equal((await state(f, id)).followup.assignee, MOD_ID);
});

test('a stale config cannot be used to write an assignment, and completion never resolves an uncertain action', async () => {
  const f = await fixture();
  const id = await f.caseFor();
  const read = f.api.getMember.bind(f.api);
  let changed = false;
  f.api.getMember = async (guildId, by) => {
    if (by === REVIEWER && !changed) {
      changed = true;
      await f.admin.core.edit((a) => { a.version += 1; });
    }
    return read(guildId, by);
  };
  await assert.rejects(f.admin.mod.followup(open(f), { id, user: user(REVIEWER) }), { code: 'ADMIN_STALE' });
  assert.equal((await state(f, id)).followup, undefined);
  await f.admin.core.edit((a) => { a.moderation.cases[id].status = 'uncertain'; });
  await f.admin.mod.followup(open(f), { id });
  assert.match(asText(await f.admin.mod.done(open(f), { id })), /مراجعة المالك/);
  assert.equal((await state(f, id)).status, 'uncertain');
  assert.match(asText(await f.admin.mod.queue(open(f))), /مراجعة المالك/);
});

test('member lookup reads fresh Discord state separately from receipts and does not hide API errors', async () => {
  const f = await fixture();
  const id = await f.caseFor();
  const writes = f.api.writes.length;
  const i = f.make({ by: MOD_ID, channel: f.staffRoom, command: 'mod', action: 'member', fields: { user: user(MEMBER_ID) } });
  await f.invoke(i);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.match(format(i), /عليه كتم Discord لحد/);
  assert.ok(format(i).includes(id));
  assert.ok(!format(i).includes('visible native reason'));
  const lookup = () => f.admin.mod.member(open(f), { user: user(MEMBER_ID) });
  await assert.rejects(f.admin.mod.member(f.make({ guildId: OTHER_GUILD_ID }), { user: user(MEMBER_ID) }), { code: 'ADMIN_SCOPE' });
  f.api.members.get(STRANGER).communication_disabled_until = new Date(f.now() + HOUR).toISOString();
  const manual = asText(await f.admin.mod.member(open(f), { user: user(STRANGER) }));
  assert.match(manual, /عليه كتم Discord لحد/);
  assert.match(manual, /سجل البوت: 0 إجراء/);
  const target = f.api.members.get(MEMBER_ID);
  target.communication_disabled_until = new Date(f.now() - 1).toISOString();
  assert.match(asText(await lookup()), /مفيش كتم نشط/);
  target.communication_disabled_until = 'not a date';
  assert.match(asText(await lookup()), /حالة الكتم مش مؤكدة/);
  target.communication_disabled_until = null;
  assert.match(asText(await lookup()), /مفيش كتم نشط/);
  f.api.members.delete(MEMBER_ID);
  assert.match(asText(await lookup()), /مش موجود دلوقتي/);
  const read = f.api.getMember.bind(f.api);
  f.api.getMember = (guildId, by) => by === MEMBER_ID ? Promise.reject(new DiscordApiError(403, 50013)) : read(guildId, by);
  await assert.rejects(lookup(), { discordCode: 50013 });
  assert.equal(f.api.writes.length, writes);
});

test('case workflow is independent of optional sanctions and requires live Discord command and guild permissions', async () => {
  const f = await fixture();
  const id = await f.caseFor();
  await f.admin.config.moderation(f.make(), { enabled: false });
  await f.admin.mod.note(open(f), { id, note: NOTE });
  const followup = f.make({ by: MOD_ID, channel: f.staffRoom, command: 'mod', action: 'followup', fields: { id } });
  await f.invoke(followup);
  assert.equal((await state(f, id)).followup.assignee, MOD_ID);
  assert.equal((await state(f, id)).followup.dueAt, f.now() + 24 * HOUR);
  const i = f.make({ by: MOD_ID, channel: f.staffRoom, command: 'mod', action: 'queue', fields: { mine: true } });
  await f.invoke(i);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.ok(format(i).includes(id));
  assert.ok(!format(i).includes(NOTE));
  const room = f.api.channel(f.staffRoom.id);
  room.permission_overwrites.push(own(MOD_ID, 0n, P.UseApplicationCommands));
  await assert.rejects(f.admin.mod.queue(open(f)), { code: 'ADMIN_SCOPE' });
  room.permission_overwrites.pop();
  const role = f.api.roles.find((r) => r.id === f.moderatorRole.id);
  role.permissions = '0';
  room.permission_overwrites.push(own(MOD_ID, P.ManageMessages));
  await assert.rejects(f.admin.mod.case(open(f), { id }), { code: 'MOD_CASE_PERMISSION' });
  await assert.rejects(f.admin.mod.note(open(f), { id, note: 'not saved' }), { code: 'MOD_CASE_PERMISSION' });
  await assert.rejects(f.admin.mod.member(open(f), { user: user(MEMBER_ID) }), { code: 'MOD_CASE_PERMISSION' });
});

test('a concurrent owner handoff wins over an outdated assignment', async () => {
  const f = await fixture();
  const id = await f.caseFor();
  const read = f.api.getMember.bind(f.api);
  f.api.getMember = async (guildId, by) => {
    if (by === REVIEWER) {
      f.api.getMember = read;
      await f.admin.mod.followup(f.make(), { id, user: user(MOD_ID), hours: 6 });
    }
    return read(guildId, by);
  };
  await assert.rejects(f.admin.mod.followup(open(f), { id, user: user(REVIEWER), hours: 1 }), { code: 'ADMIN_STALE' });
  const after = (await state(f, id)).followup;
  assert.equal(after.assignee, MOD_ID);
  assert.equal(after.dueAt, f.now() + 6 * HOUR);
});

test('retention preserves unresolved actions and open follow-ups, but reclaims completed ones', async () => {
  const f = await fixture();
  const seeded = Array.from({ length: 250 }, () => f.api.nextId());
  const [uncertain, followed, reclaimable] = seeded;
  await f.admin.core.edit((a) => {
    for (const [n, id] of seeded.entries()) a.moderation.cases[id] = { id, at: f.now() - HOUR + n, by: MOD_ID,
      subject: STRANGER, action: 'kick', status: id === uncertain ? 'uncertain' : 'applied', reason: 'past action' };
  });
  await f.admin.mod.note(open(f), { id: followed, note: NOTE });
  await f.admin.mod.followup(open(f), { id: followed });
  const latest = await f.caseFor();
  assert.equal((await state(f, latest)).status, 'applied');
  assert.equal((await state(f, uncertain)).status, 'uncertain');
  assert.equal((await state(f, followed)).notes[0].text, NOTE);
  assert.equal(await state(f, reclaimable), undefined);
  await f.admin.mod.done(open(f), { id: followed });
  f.clock.at += HOUR;
  await f.caseFor();
  assert.equal(await state(f, followed), undefined);
  assert.equal((await state(f, uncertain)).status, 'uncertain');
  assert.equal(Object.keys((await f.store.read()).admin.moderation.cases).length, 250);
});

test('the capped follow-up queue paginates and frees a slot only when a follow-up is finished', async () => {
  const f = await fixture();
  const seeded = Array.from({ length: 61 }, () => f.api.nextId());
  await f.admin.core.edit((a) => {
    for (const [n, id] of seeded.entries()) a.moderation.cases[id] = { id, at: f.now(), by: MOD_ID, subject: STRANGER,
      action: 'kick', status: 'applied', reason: 'past action', ...(n < 60 ? { followup: { id: f.api.nextId(), assignee: MOD_ID,
        at: f.now(), dueAt: f.now() + (1 + n) * HOUR, by: MOD_ID } } : {}) };
  });
  const newest = seeded.at(-1);
  await assert.rejects(f.admin.mod.followup(open(f), { id: newest }), { code: 'MOD_FOLLOWUP_LIMIT' });
  const firstPage = asText(await f.admin.mod.queue(open(f), {}));
  const lastPage = asText(await f.admin.mod.queue(open(f), { page: 5 }));
  assert.match(firstPage, /60 قضية · 1\/5/);
  assert.ok(!firstPage.includes(seeded[59]));
  assert.ok(lastPage.includes(seeded[59]));
  await assert.rejects(f.admin.mod.queue(open(f), { page: 6 }), { code: 'ADMIN_RANGE' });
  await f.admin.mod.done(open(f), { id: seeded[0] });
  await f.admin.mod.followup(open(f), { id: newest });
  assert.equal((await state(f, newest)).followup.assignee, MOD_ID);
});
