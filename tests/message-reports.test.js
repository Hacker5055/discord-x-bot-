import assert from 'node:assert/strict';
import test from 'node:test';
import { ChannelType as C, MessageFlags, PermissionFlagsBits as P } from 'discord.js';
import { DiscordApiError } from '../src/lib/errors.js';
import { adminFixture, asText, group, own, STRANGER } from './fixtures/admin.js';
import { BOT_ID, GUILD_ID, MEMBER_ID, MOD_ID, OTHER_GUILD_ID } from './fixtures/discord.js';

const command = 'بلّغ عن الرسالة';
const records = async (f) => (await f.store.read()).admin.requests;
const byStaff = (f, channel = f.staffRoom) => f.make({ by: MOD_ID, channel });
const payload = (f, source = f.publicRoom) => ({ id: f.api.nextId(), channelId: source.id, guildId: GUILD_ID,
  get content() { assert.fail('report must not access message text'); },
  get author() { assert.fail('report must not access the message author'); },
  get attachments() { assert.fail('report must not access attachments'); } });
const report = (f, targetMessage = payload(f), extra = {}) => f.make({ command, by: MEMBER_ID, targetMessage, ...extra });

async function setup() {
  const f = await adminFixture();
  const role = await f.team('support');
  const other = await f.chan(C.GuildText, 'other-support-room');
  await f.team('support', { channel: other, withRole: role });
  await f.enable();
  await f.room('site_staff', f.staffRoom);
  const staffRoom = f.api.channel(f.staffRoom.id);
  const secure = () => { staffRoom.permission_overwrites = [group(GUILD_ID, 0n, P.ViewChannel), group(role.id, P.ViewChannel), own(BOT_ID, P.ViewChannel)]; };
  return { ...f, role, other, staffRoomData: staffRoom, secure };
}

test('a context-menu report is opt-in, private, URL-only, deduplicated and visible solely in the support scope', async () => {
  const f = await setup();
  const i = report(f);
  await assert.rejects(f.admin.reports.submit(i), { code: 'MESSAGE_REPORTS_DISABLED' });
  await assert.rejects(f.admin.config.message_reports(f.make({ by: MOD_ID }), { enabled: true }), { code: 'OWNER_REQUIRED' });
  await assert.rejects(f.admin.config.message_reports(f.make(), { enabled: true }), { code: 'ADMIN_PRIVATE_DESTINATION' });
  f.secure();
  await f.admin.config.message_reports(f.make(), { enabled: true });
  const before = f.api.writes.length;
  await f.invoke(i);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.match(asText(i.replies), /اتسجّل بلاغك بشكل خاص/);
  const [posted] = f.api.messages;
  const url = `https://discord.com/channels/${GUILD_ID}/${f.publicRoom.id}/${i.targetId}`;
  assert.equal(posted.channelId, f.staffRoom.id);
  assert.equal(posted.data.components[0].components[0].url, url);
  assert.deepEqual(posted.data.allowed_mentions, { parse: [] });
  assert.equal(f.api.writes.length, before + 1);
  assert.equal(f.api.dms.size, 0);
  const entry = (await records(f))[i.id];
  assert.deepEqual(Object.keys(entry).sort(), ['at', 'by', 'delivery', 'id', 'kind', 'messageId', 'sourceId', 'status', 'supportRoleId']);
  assert.equal(entry.delivery, 'sent');
  await assert.rejects(f.admin.staff.detail(f.make({ by: STRANGER, channel: f.staffRoom }), { team: 'support', id: i.id }), { code: 'ADMIN_SCOPE' });
  await assert.rejects(f.admin.staff.detail(byStaff(f, f.other), { team: 'support', id: i.id }), { code: 'ADMIN_SCOPE' });
  assert.doesNotMatch(asText(await f.admin.staff.inbox(byStaff(f, f.other), { team: 'support' })), new RegExp(i.id));
  assert.match(asText(await f.admin.staff.inbox(byStaff(f), { team: 'support' })), new RegExp(i.id));
  assert.ok(asText(await f.admin.staff.detail(byStaff(f), { team: 'support', id: i.id })).includes(url));
  assert.match(asText(await f.admin.reports.submit(report(f, i.targetMessage))), /قبل كده/);
  await assert.rejects(f.admin.reports.submit(report(f)), { code: 'MESSAGE_REPORT_RATE' });
  assert.equal(f.api.writes.length, before + 1);
  const resolve = f.make({ by: MOD_ID, channel: f.staffRoom, command: 'staff', action: 'resolve_report', fields: { id: i.id, reason: 'قرار دعم خاص' } });
  await f.invoke(resolve);
  assert.equal((await records(f))[i.id].status, 'closed');
  const my = asText(await f.admin.my.view(f.make({ by: MEMBER_ID })));
  assert.match(my, new RegExp(i.id));
  assert.doesNotMatch(my, /قرار دعم خاص/);
  assert.equal(f.api.messages.length, 1);
});

test('untrusted source/interaction types and permission changes cannot disclose a message link to the wrong room', async () => {
  const f = await setup();
  f.secure();
  await f.admin.config.message_reports(f.make(), { enabled: true });
  const text = { id: f.api.nextId(), channelId: f.publicRoom.id, guildId: OTHER_GUILD_ID };
  await assert.rejects(f.admin.reports.submit(report(f, text)), { code: 'MESSAGE_REPORT_SOURCE' });
  const privateRoom = await f.chan(C.GuildText, 'private-team', { permission_overwrites: [group(GUILD_ID, 0n, P.ViewChannel), own(MEMBER_ID, P.ViewChannel)] });
  await assert.rejects(f.admin.reports.submit(report(f, payload(f, privateRoom), { channel: privateRoom })), { code: 'MESSAGE_REPORT_SOURCE' });
  await assert.rejects(f.admin.reports.submit(report(f, payload(f), { channel: f.other })), { code: 'MESSAGE_REPORT_SOURCE' });
  const wrongType = f.make({ by: MEMBER_ID, command });
  await f.invoke(wrongType);
  assert.match(asText(wrongType.replies), /غير معروف/);
  assert.deepEqual(await records(f), {});
  const get = f.api.getChannel.bind(f.api);
  f.api.getChannel = (id) => {
    if (id === f.staffRoom.id) f.staffRoomData.permission_overwrites.push(own(STRANGER, P.ViewChannel));
    return get(id);
  };
  const i = report(f);
  await f.invoke(i);
  assert.equal((await records(f))[i.id].delivery, 'skipped');
  assert.equal(f.api.messages.length, 0);
  f.api.getChannel = get;
  f.secure();
  f.api.channel(f.publicRoom.id).permission_overwrites = [group(GUILD_ID, 0n, P.ViewChannel)];
  assert.match(asText(await f.admin.staff.detail(byStaff(f), { team: 'support', id: i.id })), /الرابط مش متاح/);
});

test('a lost report acknowledgement stays unknown and is never retried or sent in DMs', async () => {
  const f = await setup();
  f.secure();
  await f.admin.config.message_reports(f.make(), { enabled: true });
  const post = f.api.createMessage.bind(f.api);
  f.api.createMessage = async (...args) => { await post(...args); throw new DiscordApiError(502); };
  const i = report(f);
  await f.admin.reports.submit(i);
  const restarted = f.restart();
  assert.equal((await records(f))[i.id].delivery, 'unknown');
  await restarted.tick();
  await restarted.reports.submit(report(f, i.targetMessage));
  assert.equal(f.api.messages.length, 1);
  assert.equal(f.api.dms.size, 0);
});
