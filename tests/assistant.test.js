import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ChannelType as C, Events, MessageFlags, MessageType, PermissionFlagsBits as P } from 'discord.js';
import { createAdministration } from '../src/admin/index.js';
import { createBot, createInteractionHandler } from '../src/bot.js';
import { assistantClient } from '../src/community/assistant.js';
import { NO_MENTIONS } from '../src/community/ui.js';
import { roomMarker } from '../src/lib/catalog.js';
import { readConfig } from '../src/lib/env.js';
import { createRedactor, configuredSecrets } from '../src/lib/redact.js';
import { adminFixture, ANIME, DIM, REVIEWER, STRANGER, group, own } from './fixtures/admin.js';
import { BOT_ID, FAKE_BOT_TOKEN, FAKE_API_SECRET, FAKE_WEBHOOK_TOKEN, GUILD_ID, MEMBER_ID, MOD_ID, OTHER_GUILD_ID, OWNER_ID, fixtureEnv } from './fixtures/discord.js';

const KEY = 'sk-proj-mock-not-a-live-api-key';
const TEXT = 'ابدأ بـ **Demo Anime** لو بتحب الغموض اللي يخليك تشك في كل الشخصيات.';
const QUESTION = 'رشح لي أنمي غموض قصير';
const providerResponse = (text = TEXT) => Response.json({ status: 'completed', output: [
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
] });
const last = (i) => i.replies.at(-1)[1];

async function setup({ key = KEY, dailyLimit, model, output = providerResponse } = {}) {
  const calls = [];
  const aiFetch = async (url, init) => {
    calls.push({ url, ...init, body: JSON.parse(init.body) });
    return output();
  };
  const f = await adminFixture({ aiFetch, env: { BX_AI_API_KEY: key, BX_AI_DAILY_LIMIT: dailyLimit, BX_AI_MODEL: model } });
  const enable = (channel) => f.admin.config.ai(f.make(), { enabled: true, channel });
  const ask = ({ by = MEMBER_ID, channel = f.publicRoom, question = QUESTION, tone, spoilers, guildId } = {}) => (
    f.make({ command: 'ask', by, channel, guildId, fields: { question, tone, spoilers } }));
  const mention = (overrides = {}) => ({ guildId: GUILD_ID, channelId: f.publicRoom.id, id: f.api.nextId(), createdTimestamp: f.clock.at,
    author: { id: MEMBER_ID, bot: false }, type: MessageType.Default,
    content: `<@${BOT_ID}> ${QUESTION}`, mentions: { users: new Map([[BOT_ID, { id: BOT_ID }]]) }, ...overrides });
  return { ...f, aiFetch, calls, enableAI: enable, ask, mention };
}

function holdProvider(after = 1) {
  let release;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const hold = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  return { ready, release, async output() { if (++calls === after) started(); await hold; return providerResponse(); } };
}

test('assistant environment is optional, validated and included in the log redactor', () => {
  const env = fixtureEnv();
  assert.equal(readConfig(env).ai, undefined);
  const config = readConfig({ ...env, BX_AI_API_KEY: ` ${KEY} ` });
  assert.deepEqual(config.ai, { apiKey: KEY, model: 'gpt-4.1-mini', dailyLimit: 60 });
  assert.equal(Object.isFrozen(config.ai), true);
  assert.equal(createRedactor(configuredSecrets(config))(`auth ${KEY} ${FAKE_BOT_TOKEN}`), 'auth **** ****');
  for (const [changes, option] of [
    [{ BX_AI_API_KEY: FAKE_BOT_TOKEN }, 'BX_AI_API_KEY'],
    [{ BOT_API_SECRET: KEY }, 'BX_AI_API_KEY'],
    [{ BX_AI_API_KEY: 'sk-admin-intentionally-fake-test-key' }, 'BX_AI_API_KEY'],
    [{ BX_AI_MODEL: KEY }, 'BX_AI_MODEL'],
    [{ BX_AI_MODEL: 'https://example.test/model' }, 'BX_AI_MODEL'],
    [{ BX_AI_DAILY_LIMIT: '0' }, 'BX_AI_DAILY_LIMIT'],
    [{ BX_AI_DAILY_LIMIT: '301' }, 'BX_AI_DAILY_LIMIT'],
    [{ BX_AI_DAILY_LIMIT: '1e2' }, 'BX_AI_DAILY_LIMIT'],
  ]) {
    assert.throws(() => readConfig({ ...env, BX_AI_API_KEY: KEY, ...changes }), (error) => (
      error.code === 'INVALID_CONFIG' && error.message.includes(option) && !error.message.includes(KEY)));
  }
});

test('assistant is opt-in, with owner-only settings and no storage or provider calls on unrelated messages', async () => {
  const missing = await setup({ key: '' });
  const noKey = missing.make({ command: 'admin', action: 'ai', fields: { enabled: true } });
  await missing.invoke(noKey);
  assert.match(last(noKey).content, /BX_AI_API_KEY/);
  assert.equal(missing.admin.assistant.available, false);
  assert.equal(missing.calls.length, 0);

  const f = await setup();
  const writes = f.api.writes;
  await assert.rejects(f.admin.assistant.ask(f.ask(), { question: QUESTION }), { code: 'AI_DISABLED' });
  await assert.rejects(f.admin.config.ai(f.make({ by: MOD_ID }), { enabled: true }), { code: 'OWNER_REQUIRED' });
  f.api.ownerId = MOD_ID;
  await assert.rejects(f.admin.config.ai(f.make({ ownerId: OWNER_ID }), { enabled: true }), { code: 'OWNER_REQUIRED' });
  f.api.ownerId = OWNER_ID;
  assert.equal(f.calls.length, 0);
  const enable = f.make({ command: 'admin', action: 'ai', fields: { enabled: true } });
  await f.invoke(enable);
  assert.match(last(enable).content, /ردود المنشن في الرومات مقفولة/);
  assert.equal(enable.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.deepEqual((await f.store.read()).admin.assistant, { enabled: true, channelId: null, ownerId: OWNER_ID });
  assert.equal((await f.store.read()).admin.enabled, false);
  const status = f.make({ command: 'admin', action: 'ai' });
  await f.invoke(status);
  assert.match(last(status).content, /0\/60/);
  const history = await f.admin.config.settings_history(f.make(), { area: 'members' });
  assert.match(history.join('\n'), /تفعيل أو تعديل BLACK Z/);
  assert.ok(!JSON.stringify([status.replies, history, await f.store.read()]).includes(KEY));

  const unavailable = createAdministration({ ...f, store: undefined });
  assert.equal(unavailable.assistant.available, false);
  const disabledClient = createBot({ ...f, admin: unavailable });
  const client = createBot(f);
  try {
    assert.deepEqual(disabledClient.options.intents.toArray(), ['Guilds']);
    assert.deepEqual(client.options.intents.toArray(), ['Guilds', 'GuildMessages']);
    assert.equal(client.listenerCount(Events.MessageCreate), 1);
    const read = f.store.read;
    let reads = 0;
    f.store.read = () => { reads++; return read(); };
    for (const message of [
      f.mention({ content: QUESTION }),                      // Ordinary chat.
      f.mention({ content: `${QUESTION} <@${BOT_ID}>` }),    // Mention, but not an explicit invocation.
      f.mention({ content: `<@${BOT_ID}>` }),                // Empty question.
      f.mention({ author: { id: BOT_ID, bot: true } }),
      f.mention({ guildId: OTHER_GUILD_ID }),
      f.mention({ guildId: null }),
      f.mention({ webhookId: STRANGER }),
      f.mention({ createdTimestamp: f.clock.at - 121_000 }),
      f.mention({ system: true }),
      f.mention({ mentions: { users: new Map() } }),
    ]) client.emit(Events.MessageCreate, message);
    assert.equal(reads, 0);
    assert.equal(f.calls.length, 0);
    await f.admin.assistant.mention(f.mention()); // Even an explicit mention does nothing in slash-only mode.
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.api.writes, writes);
  } finally { await Promise.all([client.destroy(), disabledClient.destroy()]); }
});

test('/ask defers privately, selects a persona and sends only the scrubbed question and relevant public catalog facts', async () => {
  const f = await setup({ model: 'gpt-4.1-mini-test', output: () => providerResponse(
    `${TEXT}\n@everyone <@${MEMBER_ID}> ${FAKE_BOT_TOKEN} ${KEY} https://unverified.example/path`) });
  await f.enableAI();
  await f.anime.updateCatalog({ items: [ANIME,
    { ...ANIME, id: 'very-long', title: 'Long Mystery', episodes: 30 },
    { ...ANIME, id: 'different-genre', title: 'Action Movie', genres: ['action'] },
  ] });
  await f.store.update((state) => {
    state.watchlists = { [MEMBER_ID]: { 'personal-title': { progress: 7 } } };
    state.follows = { [MEMBER_ID]: ['secret-follow'] };
    state.admin.requests.private = { kind: 'ticket', subject: 'PRIVATE STAFF TEXT' };
  });
  const question = `${QUESTION} <@${STRANGER}> name@example.test https://example.test/link`;
  const i = f.ask({ question, tone: 'funny' });
  await f.invoke(i);
  assert.deepEqual(i.replies.map(([kind]) => kind), ['defer', 'edit']);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  assert.deepEqual(last(i).allowedMentions, NO_MENTIONS);
  assert.equal(last(i).flags, MessageFlags.SuppressEmbeds);
  assert.match(last(i).content, /BLACK Z · رد ذكاء اصطناعي/);
  assert.ok(last(i).content.includes(TEXT));
  assert.ok(!/@everyone|https:\/\/|<@|sk-proj|mock-bot/.test(last(i).content));
  assert.equal(f.api.messages.length, 0);
  assert.ok(!f.api.operations.some(({ operation }) => operation === 'getMessage'));

  const [call] = f.calls;
  assert.equal(f.calls.length, 1);
  assert.equal(call.url, 'https://api.openai.com/v1/responses');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers.authorization, `Bearer ${KEY}`);
  assert.equal(call.redirect, 'error');
  assert.ok(call.signal instanceof AbortSignal);
  assert.equal(call.body.model, 'gpt-4.1-mini-test');
  assert.equal(call.body.store, false);
  assert.equal(call.body.max_output_tokens, 500);
  assert.deepEqual(call.body.tools, []);
  assert.match(call.body.instructions, /Egyptian Arabic/);
  assert.match(call.body.instructions, /one short joke/);
  assert.match(call.body.instructions, /No plot spoilers/);
  assert.deepEqual(JSON.parse(call.body.input), {
    question: `${QUESTION} [معرّف مخفي] [بريد مخفي] [رابط مخفي]`,
    catalog: [{ title: ANIME.title, genres: ['غموض'], episodes: 12 }],
  });
  const usage = (await f.store.read()).admin.assistantUsage;
  assert.match(usage.day, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(usage.requests.length, 1);
  assert.match(usage.requests[0], /^[a-f0-9]{24}$/);
  for (const hidden of [MEMBER_ID, GUILD_ID, BOT_ID, i.id, question, FAKE_BOT_TOKEN, KEY, ANIME.url, 'personal-title', 'PRIVATE STAFF TEXT']) {
    assert.ok(!JSON.stringify([call.body, usage, f.logs]).includes(hidden), `found unexpected prompt or metadata: ${hidden}`);
  }
});

test('serious and explicit spoilers choices are scoped to a private reply', async () => {
  const f = await setup();
  await f.enableAI(f.publicRoom);
  const i = f.ask({ by: STRANGER, tone: 'serious', spoilers: true });
  await f.invoke(i);
  assert.match(f.calls[0].body.instructions, /skip jokes/);
  assert.match(f.calls[0].body.instructions, /Spoilers are permitted/);
  assert.match(last(i).content, /⚠️ ممكن يكون فيه حرق/);
  assert.equal(i.replies[0][1].flags, MessageFlags.Ephemeral);
  const m = f.mention({ content: `<@!${BOT_ID}>: حرق النهاية لو سمحت` });
  const other = f.mention({ channelId: f.staffRoom.id });
  await f.admin.assistant.mention(other);
  assert.equal(f.calls.length, 1);
  let options;
  const createMessage = f.api.createMessage.bind(f.api);
  f.api.createMessage = (channel, data, opts) => { options = opts; return createMessage(channel, data); };
  await f.admin.assistant.mention(m);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].body.instructions, /Choose the right tone/);
  assert.match(f.calls[1].body.instructions, /No plot spoilers/);
  assert.equal(JSON.parse(f.calls[1].body.input).question, 'حرق النهاية لو سمحت');
  const [{ channelId, data }] = f.api.messages;
  assert.equal(channelId, f.publicRoom.id);
  assert.deepEqual(options, { guarded: true });
  assert.deepEqual(data.allowed_mentions, { parse: [], replied_user: false });
  assert.equal(data.flags, MessageFlags.SuppressEmbeds);
  assert.deepEqual(data.message_reference, { message_id: m.id, fail_if_not_exists: true });
  assert.equal(data.enforce_nonce, true);
  assert.match(data.content, /OpenAI/);
  assert.ok(!data.content.includes('ممكن يكون فيه حرق'));
  f.clock.at += 21_000;
  const restarted = f.restart();
  await restarted.assistant.mention(m);
  assert.equal(f.calls.length, 2);
  assert.equal(f.api.messages.length, 1);
  await f.enableAI();
  await f.admin.assistant.mention(f.mention());
  assert.equal(f.calls.length, 2);
});

test('neither invocation can use private, ticket, staff, age-restricted or non-text rooms', async () => {
  const f = await setup();
  const hidden = await f.chan(C.GuildText, 'hidden', { permission_overwrites: [group(GUILD_ID, 0n, P.ViewChannel), own(MEMBER_ID, P.ViewChannel)] });
  const ticket = await f.chan(C.GuildText, 'old-ticket', { topic: `bx-ticket:${f.api.nextId()}` });
  const staff = f.staffRoom;
  await f.team('support', { channel: staff }); // A staff binding is disallowed even if someone misconfigures its ACL as public.
  const adult = await f.chan(C.GuildText, 'adult', { nsfw: true });
  const adultCategory = await f.chan(C.GuildCategory, 'adult-category', { nsfw: true });
  const adultChild = await f.chan(C.GuildText, 'adult-child', { parent_id: adultCategory.id });
  const panel = await f.chan(C.GuildText, 'support-panel', { topic: roomMarker('support') });
  const announcement = await f.chan(C.GuildAnnouncement, 'news');
  const missing = { id: f.api.nextId(), type: C.PublicThread };
  await f.enableAI();
  for (const channel of [hidden, ticket, staff, adult, adultChild, panel, announcement, missing]) {
    const expected = [announcement, missing].includes(channel) ? 'ADMIN_ROOM' : 'AI_ROOM';
    await assert.rejects(f.enableAI(channel), { code: expected });
    await assert.rejects(f.admin.assistant.ask(f.ask({ channel }), { question: QUESTION }), { code: expected });
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await f.store.read()).admin.assistantUsage, undefined);
  const otherGuild = f.ask({ guildId: OTHER_GUILD_ID });
  await f.invoke(otherGuild);
  assert.match(last(otherGuild).content, /BLACK X الرسمي/);

  // Publicly visible doesn't mean @everyone must be granted SendMessages to use slash commands.
  const lounge = await f.chan(C.GuildText, 'lounge', { permission_overwrites: [group(GUILD_ID, 0n, P.SendMessages), own(BOT_ID, P.SendMessages)] });
  const i = f.ask({ channel: lounge });
  await f.invoke(i);
  assert.ok(last(i).content.includes(TEXT));
  assert.equal(f.calls.length, 1);
});

test('member, bot and owner authorization is rechecked against Discord, not stale cached events', async () => {
  const f = await setup();
  await f.enableAI(f.publicRoom);
  const room = f.api.channel(f.publicRoom.id);
  room.permission_overwrites = [own(MEMBER_ID, 0n, P.UseApplicationCommands | P.SendMessages)];
  await assert.rejects(f.admin.assistant.ask(f.ask(), { question: QUESTION }), { code: 'ADMIN_SCOPE' });
  await f.admin.assistant.mention(f.mention());
  f.api.members.get(MEMBER_ID).pending = true;
  room.permission_overwrites = [];
  await assert.rejects(f.admin.assistant.ask(f.ask(), { question: QUESTION }), { code: 'AI_MEMBER' });
  f.api.members.get(MEMBER_ID).pending = false;
  room.permission_overwrites = [own(BOT_ID, 0n, P.SendMessages)];
  await assert.rejects(f.enableAI(f.publicRoom), { code: 'ADMIN_BOT_PERMISSION' });
  await f.admin.assistant.mention(f.mention());
  room.permission_overwrites = [];
  f.api.ownerId = MOD_ID;
  await assert.rejects(f.admin.assistant.ask(f.ask(), { question: QUESTION }), { code: 'AI_DISABLED' });
  await f.admin.assistant.mention(f.mention());
  assert.equal(f.calls.length, 0);
  assert.equal(f.api.messages.length, 0);
});

test('a public response is dropped if disabled or the room becomes private while the provider is answering', async () => {
  for (const disable of [false, true]) {
    const provider = holdProvider();
    const f = await setup({ output: provider.output });
    await f.enableAI(f.publicRoom);
    const pending = f.admin.assistant.mention(f.mention());
    await Promise.race([provider.ready, pending.then(() => assert.fail('provider did not start'))]);
    try {
      if (disable) await f.admin.config.ai(f.make(), { enabled: false });
      else f.api.channel(f.publicRoom.id).permission_overwrites = [group(GUILD_ID, 0n, P.ViewChannel)];
    } finally { provider.release(); }
    await pending;
    assert.equal(f.api.messages.length, 0);
    assert.equal(f.calls.length, 1);
  }
});

test('cooldown, duplicate suppression and daily budget share one accounting path for mentions and /ask', async () => {
  const f = await setup({ dailyLimit: '2' });
  await f.enableAI(f.publicRoom);
  const m = f.mention();
  await f.admin.assistant.mention(m);
  await assert.rejects(f.admin.assistant.ask(f.ask(), { question: QUESTION }), { code: 'AI_COOLDOWN' });
  f.clock.at += 21_000;
  await f.restart().assistant.mention(m);
  assert.equal(f.calls.length, 1);

  const restarted = f.restart();
  const req = f.ask();
  await createInteractionHandler({ ...f, admin: restarted })(req);
  assert.ok(last(req).content.includes(TEXT));
  assert.equal(f.calls.length, 2);
  const full = f.ask({ by: STRANGER });
  await f.invoke(full);
  assert.match(last(full).content, /حد أسئلة السيرفر/);
  assert.equal(f.calls.length, 2);
  assert.equal(f.api.messages.length, 1);
  f.clock.at += 24 * 60 * 60 * 1000;
  await f.admin.assistant.mention(m); // Old Gateway event cannot cross the daily dedupe boundary.
  assert.equal(f.calls.length, 2);
  const nextDay = f.ask({ by: STRANGER });
  await f.invoke(nextDay);
  assert.ok(last(nextDay).content.includes(TEXT));
  assert.equal(f.calls.length, 3);
  assert.equal((await f.store.read()).admin.assistantUsage.requests.length, 1);
});

test('at most three requests can run in parallel; the last quota slot is atomic', async () => {
  const provider = holdProvider(3);
  const f = await setup({ output: provider.output });
  await f.enableAI();
  const pending = [MEMBER_ID, STRANGER, DIM].map((by) => f.admin.assistant.ask(f.ask({ by }), { question: QUESTION }));
  await Promise.race([provider.ready, Promise.all(pending).then(() => assert.fail('provider did not start'))]);
  try {
    await assert.rejects(f.admin.assistant.ask(f.ask({ by: REVIEWER }), { question: QUESTION }), { code: 'AI_BUSY' });
    await assert.rejects(f.admin.assistant.ask(f.ask(), { question: QUESTION }), { code: 'AI_COOLDOWN' });
    assert.equal(f.calls.length, 3);
  } finally { provider.release(); }
  await Promise.all(pending);

  const limited = await setup({ dailyLimit: '1' });
  await limited.enableAI();
  const results = await Promise.allSettled([MEMBER_ID, STRANGER].map((by) => limited.admin.assistant.ask(limited.ask({ by }), { question: QUESTION })));
  assert.equal(limited.calls.length, 1);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(results.find(({ status }) => status === 'rejected').reason.code, 'AI_DAILY_LIMIT');
});

test('invalid inputs and pasted credentials never reach the AI API or the response/log', async () => {
  const f = await setup();
  await f.enableAI();
  for (const question of [
    'a', '  ', 'A'.repeat(801), '\u202Eask', FAKE_API_SECRET, FAKE_BOT_TOKEN, KEY,
    'sk-proj-different-mock-credential', `https://discord.com/api/webhooks/${GUILD_ID}/${FAKE_WEBHOOK_TOKEN}`,
  ]) {
    const i = f.ask({ question });
    await f.invoke(i);
    assert.match(last(i).content, /من حرفين/);
    if (question.length > 10) assert.ok(!JSON.stringify([i.replies, f.logs]).includes(question));
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await f.store.read()).admin.assistantUsage, undefined);
});

test('assistant API errors are not retried, and failed attempts count against the durable budget', async () => {
  const f = await setup({ dailyLimit: '1', output: () => Response.json({ error: { message: `${QUESTION} ${KEY}` } }, { status: 429 }) });
  await f.enableAI();
  const i = f.ask();
  await f.invoke(i);
  assert.match(last(i).content, /مزوّد BLACK Z/);
  assert.ok(!JSON.stringify([i.replies, f.logs]).includes(KEY));
  assert.ok(!JSON.stringify([i.replies, f.logs]).includes(QUESTION));
  assert.equal(f.calls.length, 1);
  await assert.rejects(f.restart().assistant.ask(f.ask({ by: STRANGER }), { question: QUESTION }), { code: 'AI_DAILY_LIMIT' });
  assert.equal(f.calls.length, 1);
});

test('Responses API timeout, bad status, malformed/oversized/incomplete content and refusal are safe', async () => {
  const request = { question: QUESTION, catalog: [], tone: 'auto', spoilers: false };
  const create = (fetchImpl, timeoutMs) => assistantClient({ apiKey: KEY, model: 'gpt-4.1-mini', redact: createRedactor([KEY]), fetchImpl, timeoutMs });
  for (const [mock, code] of [
    [() => Response.json({ message: KEY }, { status: 401 }), 'AI_PROVIDER_CONFIG'],
    [() => Response.json({ message: KEY }, { status: 503 }), 'AI_UNAVAILABLE'],
    [() => { throw new Error(`untrusted transport error: ${KEY}`); }, 'AI_UNAVAILABLE'],
    [() => new Response(`${KEY} is not JSON`), 'AI_UNAVAILABLE'],
    [() => new Response('X'.repeat(66_000)), 'AI_UNAVAILABLE'],
    [() => Response.json({ status: 'incomplete', output: [] }), 'AI_UNAVAILABLE'],
    [() => Response.json({ status: 'completed', output: [{ type: 'function_call', name: 'tool', arguments: KEY }] }), 'AI_UNAVAILABLE'],
    [(_, { signal }) => delay(200, null, { signal }), 'AI_UNAVAILABLE'],
  ]) {
    let calls = 0;
    await assert.rejects(create((...args) => { calls++; return mock(...args); }, 15)(request), (err) => err.code === code && !err.message.includes(KEY));
    assert.equal(calls, 1);
  }
  const refusal = await create(() => Response.json({ status: 'completed', output: [
    { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: KEY }] },
  ] }))(request);
  assert.match(refusal, /مش هقدر أجاوب/);
  assert.ok(!refusal.includes(KEY));
  const long = await create(() => providerResponse('A'.repeat(1498) + '😀'.repeat(50)))(request);
  assert.equal(long, `${'A'.repeat(1498)}…`);
});
