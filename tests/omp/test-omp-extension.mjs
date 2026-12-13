import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');
const packageJsonPath = resolve(repoRoot, 'package.json');
const extensionPath = resolve(repoRoot, '.omp/extensions/superpowers.ts');
const bootstrapSkillPath = resolve(repoRoot, 'skills/using-superpowers/SKILL.md');
const bootstrapMarker = 'superpowers:using-superpowers bootstrap for omp';

async function readPackageJson() {
  return JSON.parse(await readFile(packageJsonPath, 'utf8'));
}

function makeFakeOmp() {
  const handlers = new Map();
  const warnings = [];
  const invocations = [];
  const omp = {
    logger: {
      warn(...args) {
        warnings.push(args);
      },
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
  };

  return {
    omp,
    handlers,
    warnings,
    invocations,
    async invoke(event, ...args) {
      const eventHandlers = handlers.get(event) ?? [];
      invocations.push(event);
      assert.equal(eventHandlers.length, 1, `expected one ${event} handler`);
      return eventHandlers[0](...args);
    },
  };
}

async function loadExtension(extension = extensionPath) {
  const host = makeFakeOmp();
  const mod = await import(pathToFileURL(extension).href + `?cachebust=${Date.now()}-${Math.random()}`);
  mod.default(host.omp);
  return host;
}

function firstHandler(handlers, event) {
  const eventHandlers = handlers.get(event) ?? [];
  assert.equal(eventHandlers.length, 1, `expected one ${event} handler`);
  return eventHandlers[0];
}

function textOf(message) {
  if (typeof message.content === 'string') return message.content;
  return message.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
}

test('package.json declares exact Pi and native OMP extension manifests', async () => {
  const pkg = await readPackageJson();

  assert.deepEqual(pkg.omp, {
    extensions: ['./.omp/extensions/superpowers.ts'],
  });
  assert.deepEqual(pkg.pi, {
    extensions: ['./.pi/extensions/superpowers.ts'],
    skills: ['./skills'],
  });
});

test('OMP factory registers exactly the live lifecycle hooks and runs none during loading', async () => {
  const host = await loadExtension();

  assert.deepEqual([...host.handlers.keys()], [
    'session_start',
    'session_compact',
    'context',
  ]);
  for (const event of ['session_start', 'session_compact', 'context']) {
    assert.equal(host.handlers.get(event).length, 1, `expected one ${event} handler`);
  }
  assert.equal(host.handlers.has('resources_discover'), false);
  assert.equal(host.handlers.has('session_before_compact'), false);
  assert.deepEqual(host.invocations, []);
});

test('OMP relies on the package-root skills convention rather than resource discovery', async () => {
  const host = await loadExtension();
  const skill = await readFile(bootstrapSkillPath, 'utf8');
  const frontmatter = skill.match(/^---\n([\s\S]*?)\n---\n/);

  assert.equal(host.handlers.has('resources_discover'), false);
  assert.equal(existsSync(resolve(repoRoot, 'skills')), true);
  assert.ok(frontmatter, 'using-superpowers skill should have frontmatter');
  assert.match(frontmatter[1], /^name:\s*using-superpowers\s*$/m);
  assert.match(frontmatter[1], /^description:\s*\S.+$/m);
});

test('session_start injects the OMP bootstrap with native mapping', async () => {
  const host = await loadExtension();
  const context = firstHandler(host.handlers, 'context');

  const messages = [{ role: 'user', content: [{ type: 'text', text: 'Let us make a react todo list' }], timestamp: 1 }];
  const hotLoaded = await context({ type: 'context', messages }, {});
  assert.ok(hotLoaded, 'a hot-loaded extension injects before session_start');
  assert.match(textOf(hotLoaded.messages[0]), new RegExp(bootstrapMarker));

  await host.invoke('session_start', { type: 'session_start', reason: 'startup' }, {});
  const result = await host.invoke('context', { type: 'context', messages }, {});

  assert.ok(result);
  assert.equal(result.messages.length, 2);
  assert.equal(result.messages[1], messages[0]);
  const bootstrapText = textOf(result.messages[0]);
  assert.match(bootstrapText, /superpowers:using-superpowers bootstrap for omp/);
  assert.match(bootstrapText, /skill:\/\/\<name\>\/SKILL\.md/);
  for (const tool of ['read', 'write', 'edit', 'bash', 'grep', 'glob']) {
    assert.match(bootstrapText, new RegExp('`' + tool + '`'));
  }
  assert.match(bootstrapText, /lowercase `task`/);
  assert.match(bootstrapText, /lowercase `todo`/);
  assert.match(bootstrapText, /never invent capitalized `Skill`, `Task`, or `TodoWrite` calls/i);
  assert.doesNotMatch(bootstrapText, /Pi tool mapping/);
  assert.doesNotMatch(bootstrapText, /pi-subagents/);
});

test('OMP bootstrap deduplicates markers', async () => {
  const host = await loadExtension();
  const context = firstHandler(host.handlers, 'context');
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'Continue' }], timestamp: 1 }];

  await host.invoke('session_start', { type: 'session_start', reason: 'startup' }, {});
  const result = await host.invoke('context', { type: 'context', messages }, {});
  assert.ok(result);

  const duplicate = await host.invoke('context', { type: 'context', messages: result.messages }, {});
  assert.equal(duplicate, undefined);

  const stringMarker = await host.invoke('context', {
    type: 'context',
    messages: [{ role: 'user', content: `Already loaded: ${bootstrapMarker}` }],
  }, {});
  assert.equal(stringMarker, undefined);

  const multipartMarker = await host.invoke('context', {
    type: 'context',
    messages: [{ role: 'assistant', content: [{ type: 'text', text: `Already loaded: ${bootstrapMarker}` }] }],
  }, {});
  assert.equal(multipartMarker, undefined);
});

// OMP's context replacements are not written to session history and agent_end
// fires after every run, so every provider request of every prompt in the
// session must carry the bootstrap (upstream #2083 for Pi).
test('every provider request of every prompt in an OMP session carries the bootstrap', async () => {
  const host = await loadExtension();
  const context = firstHandler(host.handlers, 'context');
  const emit = async (event, payload) => {
    for (const handler of host.handlers.get(event) ?? []) await handler({ type: event, ...payload }, {});
  };

  await emit('session_start', { reason: 'startup' });

  const history = [];
  for (const [promptIndex, providerRequests] of [1, 2, 1].entries()) {
    history.push({ role: 'user', content: [{ type: 'text', text: `prompt ${promptIndex + 1}` }], timestamp: promptIndex });
    await emit('agent_start', {});
    for (let request = 1; request <= providerRequests; request += 1) {
      await emit('turn_start', {});
      const result = await context({ type: 'context', messages: structuredClone(history) }, {});
      const label = `prompt ${promptIndex + 1}, provider request ${request}`;
      assert.ok(result, `${label}: bootstrap missing`);
      assert.equal(result.messages.length, history.length + 1, `${label}: expected exactly one bootstrap message`);
      assert.match(textOf(result.messages[0]), new RegExp(bootstrapMarker), `${label}: bootstrap not first`);
      history.push({ role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: promptIndex });
      await emit('turn_end', {});
    }
    await emit('agent_end', { messages: [], isTerminal: true, yielded: true });
  }
});

// A fresh timestamp per provider request makes the bootstrap look new and
// breaks prompt caching (upstream #2714 for Pi).
test('OMP bootstrap timestamp is stable per session segment and refreshes on start and compaction', async () => {
  const host = await loadExtension();
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'Continue' }], timestamp: 1 }];
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const stamp = async () => (await host.invoke('context', { type: 'context', messages }, {})).messages[0].timestamp;

  await host.invoke('session_start', { type: 'session_start', reason: 'startup' }, {});
  const started = await stamp();
  await tick();
  assert.equal(await stamp(), started, 'stable across requests');

  await host.invoke('session_compact', { type: 'session_compact', compactionEntry: {}, fromExtension: false }, {});
  const compacted = await stamp();
  assert.ok(compacted > started, 'refreshed by session_compact');
  await tick();
  assert.equal(await stamp(), compacted, 'stable after compaction');

  await host.invoke('session_start', { type: 'session_start', reason: 'new' }, {});
  assert.ok((await stamp()) > compacted, 'refreshed by session_start');
});

test('session_compact injection follows all leading compaction summaries', async () => {
  const host = await loadExtension();
  const firstSummary = { role: 'compactionSummary', summary: 'Prior work summary', timestamp: 1 };
  const secondSummary = { role: 'compactionSummary', summary: 'Latest work summary', timestamp: 2 };
  const user = { role: 'user', content: [{ type: 'text', text: 'Continue' }], timestamp: 3 };

  await host.invoke('session_compact', { type: 'session_compact', compactionEntry: {}, fromExtension: false }, {});
  const result = await host.invoke('context', {
    type: 'context',
    messages: [firstSummary, secondSummary, user],
  }, {});

  assert.ok(result);
  assert.equal(result.messages.length, 4);
  assert.equal(result.messages[0], firstSummary);
  assert.equal(result.messages[1], secondSummary);
  assert.equal(result.messages[2].role, 'user');
  assert.match(textOf(result.messages[2]), /You have superpowers/);
  assert.equal(result.messages[3], user);
});

test('OMP logger reports one cached bootstrap-read warning when package skills are missing', async () => {
  const tempRoot = await mkdtemp(resolve(tmpdir(), 'superpowers-omp-'));
  const tempExtensionDir = resolve(tempRoot, '.omp/extensions');
  const tempSharedDir = resolve(tempRoot, 'integrations/shared');
  const tempExtensionPath = resolve(tempExtensionDir, 'superpowers.ts');
  try {
    await mkdir(tempExtensionDir, { recursive: true });
    await mkdir(tempSharedDir, { recursive: true });
    await copyFile(extensionPath, tempExtensionPath);
    await copyFile(resolve(repoRoot, 'integrations/shared/bootstrap.ts'), resolve(tempSharedDir, 'bootstrap.ts'));

    const host = await loadExtension(tempExtensionPath);
    await host.invoke('session_start', { type: 'session_start', reason: 'startup' }, {});
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'Continue' }], timestamp: 1 }];
    assert.equal(await host.invoke('context', { type: 'context', messages }, {}), undefined);
    assert.equal(await host.invoke('context', { type: 'context', messages }, {}), undefined);

    assert.equal(host.warnings.length, 1);
    assert.equal(host.warnings[0].length, 2);
    assert.equal(host.warnings[0][0], 'Superpowers bootstrap unavailable');
    assert.equal(host.warnings[0][1].code, 'bootstrap-read-failed');
    assert.equal(host.warnings[0][1].harness, 'omp');
    assert.equal(host.warnings[0][1].path, resolve(tempRoot, 'skills/using-superpowers/SKILL.md'));
    assert.match(host.warnings[0][1].error, /ENOENT/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
