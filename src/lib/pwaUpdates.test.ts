import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { PwaUpdateController, prepareForAppUpdate, registerUpdatePreparation } from './pwaUpdates';

function fixture(controlled = true) {
  const container = Object.assign(new EventTarget(), { controller: controlled ? {} : null });
  const messages: unknown[] = [];
  const worker = Object.assign(new EventTarget(), { state: 'installing', postMessage: (message: unknown) => messages.push(message) });
  let checks = 0;
  const registration = Object.assign(new EventTarget(), {
    active: controlled ? {} : null,
    waiting: null as typeof worker | null,
    installing: null as typeof worker | null,
    update: async () => { checks++; },
  });
  let reloads = 0;
  let saved = false;
  const controller = new PwaUpdateController({ prepare: async () => { saved = true; }, reload: () => { reloads++; } });
  const connect = () => controller.connect(registration as unknown as ServiceWorkerRegistration, container as unknown as ServiceWorkerContainer);
  const install = () => {
    registration.installing = worker;
    registration.dispatchEvent(new Event('updatefound'));
    registration.waiting = worker;
    registration.installing = null;
    worker.state = 'installed';
    worker.dispatchEvent(new Event('statechange'));
  };
  return { container, registration, worker, messages, controller, connect, install, reloads: () => reloads, saved: () => saved, checks: () => checks };
}

test('new worker waits for a click, local persistence, and activation; reloads only once', async () => {
  const f = fixture(); f.connect(); f.install();
  assert.equal(f.controller.getSnapshot().available, true);
  assert.equal(f.messages.length, 0); assert.equal(f.reloads(), 0);
  await f.controller.apply();
  assert.equal(f.saved(), true); assert.deepEqual(f.messages, [{ type: 'SKIP_WAITING' }]);
  assert.equal(f.reloads(), 0);
  f.container.dispatchEvent(new Event('controllerchange'));
  f.container.dispatchEvent(new Event('controllerchange'));
  assert.equal(f.reloads(), 1);
});

test('waiting worker is recognized on startup; initial installation is not an update', () => {
  const f = fixture(); f.registration.waiting = f.worker; f.connect();
  assert.equal(f.controller.getSnapshot().available, true);
  const first = fixture(false); first.connect(); first.install();
  first.container.dispatchEvent(new Event('controllerchange'));
  assert.equal(first.controller.getSnapshot().available, false); assert.equal(first.reloads(), 0);
});

test('another tab activation preserves this editor until its update button is clicked', async () => {
  const f = fixture(); f.connect();
  f.container.dispatchEvent(new Event('controllerchange'));
  assert.equal(f.reloads(), 0); assert.equal(f.controller.getSnapshot().available, true);
  await f.controller.apply();
  assert.equal(f.saved(), true); assert.equal(f.reloads(), 1); assert.equal(f.messages.length, 0);
});

test('save failure prevents activation; successful retry and repeated clicks are safe', async () => {
  const f = fixture(); let fail = true; let writes = 0;
  const controller = new PwaUpdateController({ prepare: async () => { writes++; if (fail) throw new Error('本地保存失败'); }, reload: () => {} });
  f.registration.waiting = f.worker;
  controller.connect(f.registration as unknown as ServiceWorkerRegistration, f.container as unknown as ServiceWorkerContainer);
  await controller.apply(); assert.equal(controller.getSnapshot().error, '本地保存失败'); assert.equal(f.messages.length, 0);
  fail = false;
  await Promise.all([controller.apply(), controller.apply()]);
  assert.equal(writes, 2); assert.equal(f.messages.length, 1);
  f.container.dispatchEvent(new Event('controllerchange'));
});

test('update checks coalesce and failed/offline checks can retry', async () => {
  const f = fixture(); f.connect();
  await Promise.all([f.controller.check(), f.controller.check()]); assert.equal(f.checks(), 1);
  f.registration.update = async () => { throw new Error('offline'); };
  await f.controller.check();
  f.registration.update = async () => {};
  await assert.doesNotReject(f.controller.check());
});

test('all mounted drafts are awaited and unmounted preparations do not run', async () => {
  let saved = false;
  const remove = registerUpdatePreparation(async () => { await Promise.resolve(); saved = true; });
  const unmounted = registerUpdatePreparation(() => { throw new Error('unmounted'); }); unmounted();
  try { await prepareForAppUpdate(); assert.equal(saved, true); } finally { remove(); }
});

test('migration activates only legacy installs without the prompt capability marker', async () => {
  const policy = await readFile(new URL('../../public/pwa-update-policy.js', import.meta.url), 'utf8');
  for (const [active, marker, expected] of [[true, false, 1], [true, true, 0], [false, false, 0]] as const) {
    let install: (event: { waitUntil(promise: Promise<void>): void }) => void = () => {};
    let work: Promise<void> | undefined; let activations = 0;
    runInNewContext(policy, {
      URL,
      self: { registration: { active, scope: 'https://example.test/' }, addEventListener: (_type: string, listener: typeof install) => { install = listener; }, skipWaiting: async () => { activations++; } },
      caches: { open: async () => ({ match: async () => marker }) },
    });
    install({ waitUntil: (promise) => { work = promise; } }); await work;
    assert.equal(activations, expected);
  }
});

test('P31 arbitrary update-click bursts wait for local persistence and reload at most once', async () => {
  const { fc, options } = await import('../../tests/property');
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 1, max: 20 }), async (clicks, activations) => {
    const f = fixture(); f.connect(); f.install();
    await Promise.all(Array.from({ length: clicks }, () => f.controller.apply()));
    assert.equal(f.saved(), true); assert.equal(f.messages.length, 1); assert.equal(f.reloads(), 0);
    for (let i = 0; i < activations; i++) f.container.dispatchEvent(new Event('controllerchange'));
    assert.equal(f.reloads(), 1);
  }), options);
});

test('F10 the button never dead-ends: a worker that activated unseen is applied by one reload', async () => {
  const f = fixture(); f.registration.waiting = f.worker; f.connect();
  assert.equal(f.controller.getSnapshot().available, true);
  // The waiting worker activated while the PWA was suspended; this page never got `controllerchange`.
  f.registration.active = f.worker; f.registration.waiting = null; f.worker.state = 'activated';
  await f.controller.apply();
  assert.equal(f.controller.getSnapshot().error, '');
  assert.equal(f.reloads(), 1);
  await f.controller.apply();
  assert.equal(f.reloads(), 1, 'a second tap cannot reload twice');
});

test('F10 a worker that is still installing reports a retryable error, then the retry succeeds', async () => {
  const f = fixture(); f.registration.waiting = f.worker; f.connect();
  f.registration.waiting = null; f.registration.installing = f.worker;
  await f.controller.apply();
  assert.equal(f.controller.getSnapshot().busy, false);
  assert.match(f.controller.getSnapshot().error, /稍后重试/);
  assert.equal(f.reloads(), 0);
  f.registration.installing = null; f.registration.waiting = f.worker;
  await f.controller.apply();
  assert.deepEqual(f.messages, [{ type: 'SKIP_WAITING' }]);
  assert.equal(f.controller.getSnapshot().error, '');
});
