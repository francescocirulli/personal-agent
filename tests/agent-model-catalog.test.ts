import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { get as httpGet } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentModelCatalog } from '../server/agent-model-catalog';
import { readConfig } from '../server/config';
import { createApp } from '../server/app';

const astra = {
  id: 'picker-entry-astra',
  model: 'gpt-6.3-astra',
  displayName: 'Astra',
  supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'unknown' }],
  defaultReasoningEffort: 'high',
  inputModalities: ['text', 'image'],
};
const sol = { ...astra, id: 'picker-entry-sol', model: 'gpt-6.2-sol', displayName: 'Sol' };
async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pa-model-catalog-'));
  const log = path.join(dir, 'calls.jsonl');
  const stateFile = path.join(dir, 'state.json');
  const bin = path.join(dir, 'cli.cjs');
  const update = (state: object) => writeFile(stateFile, JSON.stringify(state));
  await writeFile(log, '');
  await update({ pages: [{ data: [astra], nextCursor: null }] });
  await writeFile(
    bin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
const record = value => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + '\\n');
record({ args: process.argv.slice(2), cwd: process.cwd(), home: process.env.CODEX_HOME,
  leaked: ['APP_PASSWORD','OPENROUTER_API_KEY','OPENAI_API_KEY','ANTHROPIC_API_KEY'].some(key => !!process.env[key]) });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  record(message);
  if (message.type === 'control_request') {
    if (state.hang) return setInterval(() => {}, 1000);
    if (message.request.subtype !== 'initialize') process.exit(9);
    console.log(JSON.stringify({ type: 'system', private: 'private-cli-diagnostic' }));
    console.log(JSON.stringify({ type: 'control_response', response: {
      request_id: message.request_id, subtype: 'success', response: {
        account: { email: 'private-cli-diagnostic' }, models: state.claude
      }
    }}));
    return;
  }
  if (!message.id) return;
  if (state.hang) return;
  if (state.error) {
    console.error('private-cli-diagnostic');
    console.log(JSON.stringify({ id: message.id, error: { code: -32603, message: 'private-cli-diagnostic' } }));
    return;
  }
  let result = {};
  if (message.method === 'model/list') {
    result = state.malformed ? { data: 'private-cli-diagnostic' }
      : state.pages[Number(message.params.cursor || 0)];
  } else if (message.method !== 'initialize') process.exit(9);
  console.log(JSON.stringify({ id: message.id, result }));
});
`,
    { mode: 0o700 },
  );
  const original = process.env.AGENT_CODEX_HOME;
  process.env.AGENT_CODEX_HOME = dir;
  const config = {
    ...readConfig(),
    dataDir: dir,
    codexBin: bin,
    claudeBin: bin,
    demo: false,
    audioKey: '',
    password: 'model-test-password',
    vapidPublic: '',
    vapidPrivate: '',
  };
  const service = new AgentModelCatalog(config);
  t.after(async () => {
    await service.close();
    if (original === undefined) delete process.env.AGENT_CODEX_HOME;
    else process.env.AGENT_CODEX_HOME = original;
    await rm(dir, { recursive: true, force: true });
  });
  const calls = async () =>
    (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  return { dir, config, service, update, calls };
}

test('CLI catalog paginates, uses executable model IDs, filters metadata and shares/cache probes', async (t) => {
  const f = await fixture(t);
  const original = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-secret-not-for-cli';
  t.after(() => {
    if (original === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = original;
  });
  await writeFile(
    path.join(f.dir, 'models_cache.json'),
    JSON.stringify({
      models: [
        { slug: astra.model, display_name: 'Old name', context_window: 100000 },
        { slug: 'gpt-not-in-current-catalog', display_name: 'Old' },
      ],
    }),
  );
  await f.update({
    pages: [
      {
        data: [
          astra,
          { ...astra, model: '--invalid' },
          { ...astra, model: 'gpt-hidden', hidden: true },
        ],
        nextCursor: '1',
      },
      { data: [sol, astra], nextCursor: null },
    ],
  });
  const pending = f.service.read('codex');
  assert.equal(f.service.read('codex', true), pending);
  const result = await pending;
  assert.deepEqual(
    result.models.map((model) => model.id),
    [astra.model, sol.model],
  );
  assert.equal(result.models[0].name, 'Astra');
  assert.deepEqual(result.models[0].efforts, ['high']);
  assert.equal(result.models[0].defaultEffort, 'high');
  assert.equal(result.models[0].contextWindow, 100000);
  assert.deepEqual(result.models[0].modalities, ['text', 'image']);
  assert.equal(result.stale, false);
  assert.ok(Number.isFinite(Date.parse(result.fetchedAt!)));
  assert.equal(await f.service.read('codex'), result);
  const calls = await f.calls();
  assert.deepEqual(calls[0], {
    args: ['app-server', '--listen', 'stdio://'],
    cwd: f.dir,
    home: f.dir,
    leaked: false,
  });
  assert.deepEqual(
    calls.slice(1).map((call) => call.method),
    ['initialize', 'initialized', 'model/list', 'model/list'],
  );
  assert.deepEqual(calls.at(-1).params, { limit: 100, includeHidden: false, cursor: '1' });
  await f.update({ pages: [{ data: [sol], nextCursor: null }] });
  assert.deepEqual(
    (await f.service.read('codex', true)).models.map((model) => model.id),
    [sol.model],
  );
});

test('catalog expires after five minutes while an explicit refresh bypasses the cache', async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = await f.service.read('codex');
  await f.update({ pages: [{ data: [sol] }] });
  t.mock.timers.tick(299999);
  assert.equal(await f.service.read('codex'), first);
  t.mock.timers.tick(1);
  assert.equal((await f.service.read('codex')).models[0].id, sol.model);
});

test('failure uses marked local or last successful catalog, hides diagnostics and can recover', async (t) => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const fetchedAt = '2026-01-01T00:00:00.000Z';
  await writeFile(
    path.join(f.dir, 'models_cache.json'),
    JSON.stringify({
      fetched_at: fetchedAt,
      models: [{ slug: 'gpt-6-astra', display_name: 'Astra' }],
    }),
  );
  await f.update({ error: true });
  const fallback = await f.service.read('codex');
  assert.equal(fallback.stale, true);
  assert.equal(fallback.fetchedAt, fetchedAt);
  assert.equal(fallback.models[0].id, 'gpt-6-astra');
  assert.match(fallback.source, /catalogo salvato/);
  assert.ok(!JSON.stringify(fallback).includes('private-cli-diagnostic'));
  await f.update({ pages: [{ data: [astra] }] });
  t.mock.timers.tick(14999);
  assert.equal(await f.service.read('codex'), fallback);
  t.mock.timers.tick(1);
  const recovered = await f.service.read('codex');
  assert.equal(recovered.stale, false);
  assert.equal(recovered.models[0].id, astra.model);
  await f.update({ malformed: true });
  const last = await f.service.read('codex', true);
  assert.equal(last.stale, true);
  assert.deepEqual(last.models, recovered.models);
  assert.equal(last.fetchedAt, recovered.fetchedAt);
});

test('malformed or looping pagination never exposes a partial catalog', async (t) => {
  const f = await fixture(t);
  await f.update({
    pages: [
      { data: [astra], nextCursor: '1' },
      { data: [sol], nextCursor: '1' },
    ],
  });
  const result = await f.service.read('codex');
  assert.equal(result.stale, true);
  assert.deepEqual(result.models, []);
  assert.equal((await f.calls()).filter((call) => call.method === 'model/list').length, 2);
});

test('shutdown cancels discovery for both agents and demo catalogs never spawn a CLI', async (t) => {
  const f = await fixture(t);
  const demo = new AgentModelCatalog({ ...f.config, demo: true });
  assert.ok((await demo.read('codex')).models.length);
  assert.ok((await demo.read('claude')).models.some((model) => model.id === 'sonnet'));
  await demo.close();
  assert.deepEqual(await f.calls(), []);
  await f.update({ hang: true });
  const pending = f.service.read('codex');
  const claude = f.service.read('claude');
  for (let i = 0; i < 100 && (await f.calls()).length < 4; i++) await delay(10);
  assert.ok((await f.calls()).some((call) => call.method === 'initialize'));
  assert.ok((await f.calls()).some((call) => call.type === 'control_request'));
  await f.service.close();
  assert.equal((await pending).stale, true);
  assert.equal((await claude).stale, true);
  assert.throws(() => f.service.read('codex'));
});

test('catalog routes require authentication and support explicit refresh without changing chat selection', async (t) => {
  const f = await fixture(t);
  const runtime = createApp(f.config);
  const server = runtime.app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  f.config.port = (server.address() as any).port;
  f.config.origin = `http://127.0.0.1:${f.config.port}`;
  let cookie = '';
  const request = (url: string, body?: unknown, origin?: string) =>
    fetch(f.config.origin + '/api' + url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        ...(origin ? { Origin: origin } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  try {
    const chat = runtime.store.create('codex', null, 'Catalog');
    const route = `/conversations/${chat.id}/models`;
    assert.equal((await request('/agents/codex/models?refresh=1')).status, 401);
    assert.equal((await request(route)).status, 401);
    assert.deepEqual(await f.calls(), []);
    cookie = (await request('/login', { password: f.config.password })).headers
      .get('set-cookie')!
      .split(';')[0];
    const rejectedHost = await new Promise<number | undefined>((resolve, reject) => {
      httpGet(
        f.config.origin + '/api' + route,
        {
          headers: { Cookie: cookie, Host: 'untrusted.example' },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      ).on('error', reject);
    });
    assert.equal(rejectedHost, 403);
    assert.equal((await request('/agents/invalid/models')).status, 400);
    assert.equal((await request('/conversations/missing/models')).status, 404);
    assert.deepEqual(await f.calls(), []);
    const res = await request('/agents/codex/models');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(((await res.json()) as any).models[0].id, astra.model);
    await request(`/conversations/${chat.id}/model`, { model: astra.model });
    const before = runtime.store.conversation(chat.id);
    await f.update({ pages: [{ data: [sol] }] });
    assert.equal(((await (await request(route)).json()) as any).models[0].id, astra.model);
    assert.equal(
      ((await (await request(route + '?refresh=1')).json()) as any).models[0].id,
      sol.model,
    );
    assert.deepEqual(runtime.store.conversation(chat.id), before);
  } finally {
    await runtime.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Claude resolves aliases, preserves version IDs and keeps account data and Codex isolated', async (t) => {
  const f = await fixture(t);
  const opus = {
    value: 'opus',
    displayName: 'Opus',
    resolvedModel: 'claude-opus-5-6',
    supportedEffortLevels: ['high', 'unsupported'],
    description: 'private-cli-diagnostic',
  };
  await f.update({
    pages: [{ data: [astra] }],
    claude: [
      { ...opus, value: 'default' },
      opus,
      opus,
      { value: 'haiku', displayName: 'Haiku', resolvedModel: 'claude-haiku-4-5-20251001' },
      { value: 'sonnet[1m]', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5[1m]' },
      { value: 'claude-fable-5-2', displayName: 'Fable' },
      { value: 'other', displayName: 'Other' },
      { ...opus, value: '--bad' },
      { ...opus, value: 'bad[flag]' },
      { ...opus, resolvedModel: 'bad value' },
    ],
  });
  const pending = f.service.read('claude');
  assert.equal(pending, f.service.read('claude', true));
  const [catalog, codex] = await Promise.all([pending, f.service.read('codex')]);
  assert.equal(codex.models[0].id, astra.model);
  assert.equal(catalog.defaultModel, 'claude-opus-5-6');
  assert.equal(catalog.stale, false);
  assert.deepEqual(
    catalog.models.map((m) => [m.id, m.name, m.pinned]),
    [
      ['opus', 'Opus 5.6', false],
      ['claude-opus-5-6', 'Opus 5.6', true],
      ['haiku', 'Haiku 4.5', false],
      ['claude-haiku-4-5-20251001', 'Haiku 4.5', true],
      ['sonnet[1m]', 'Sonnet 5 · 1M', false],
      ['claude-sonnet-5[1m]', 'Sonnet 5 · 1M', true],
      ['claude-fable-5-2', 'Fable 5.2', true],
      ['other', 'Other', false],
    ],
  );
  assert.deepEqual(catalog.models[0].efforts, ['high']);
  assert.ok(!JSON.stringify(catalog).includes('private-cli-diagnostic'));
  const calls = await f.calls();
  const cli = calls.find((call) => call.args?.includes('-p'));
  assert.equal(cli.leaked, false);
  for (const flag of [
    '--no-session-persistence',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '{"disableAllHooks":true}',
  ])
    assert.ok(cli.args.includes(flag));
  assert.deepEqual(
    calls.filter((call) => call.type),
    [{ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }],
  );
  await f.update({ claude: [{ ...opus, resolvedModel: 'claude-opus-5-7' }] });
  assert.equal(await f.service.read('claude'), catalog);
  const next = await f.service.read('claude', true);
  assert.equal(next.models[0].name, 'Opus 5.7');
  assert.equal(await f.service.read('codex'), codex);
  await f.update({ claude: 'private-cli-diagnostic' });
  const stale = await f.service.read('claude', true);
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.models, next.models);
  assert.equal(stale.fetchedAt, next.fetchedAt);
  assert.doesNotMatch(JSON.stringify(stale), /private-cli-diagnostic|Codex/);
});

test('Claude discovery failure without cache falls back to unversioned aliases', async (t) => {
  const f = await fixture(t);
  await f.update({ claude: [{ value: '--bad', displayName: 'Invalid' }] });
  const result = await f.service.read('claude');
  assert.equal(result.stale, true);
  assert.equal(result.fetchedAt, null);
  assert.ok(result.models.some((m) => m.id === 'sonnet' && m.name === 'sonnet'));
  assert.match(result.source, /alias senza versione/);
});
