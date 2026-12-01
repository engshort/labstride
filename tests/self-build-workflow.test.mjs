import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { workspaceFixture } from './helpers/workspace-fixture.mjs';
import { githubFixture, localAuthority, context } from './helpers/github-fixture.mjs';
import { WorkspaceRegistry } from '../packages/target-helper/workspaces.ts';
import { workspaceStart } from '../packages/storage-sqlite/workflows.ts';
import { createSelfBuildAction } from '../packages/operations/self-build.ts';
import { createControlWorker } from '../packages/core/control-worker.ts';
import { createWorker, actionKey } from '../packages/core/worker.ts';
import { createObservationWorker } from '../packages/core/observation-worker.ts';
import { createGitHubProjection } from '../packages/provider-github/projection.ts';
import { createGitHubWorker } from '../packages/core/github-worker.ts';
import { loadExtension, freezeProfile } from '../packages/extensions/loader.ts';
import { runGit } from '../packages/target-helper/workspace-git.ts';
import { createCodexBridge } from '../packages/operations/bridge.ts';
import { backupDatabase } from '../packages/operations/runtime.ts';
import { cli } from '../apps/cli/main.ts';
import { startCoordinator } from '../apps/coordinator/main.ts';
import { directoryIdentity } from '../packages/target-helper/filesystem.ts';

// Real checkout, bundle verification, local Git push and SQLite sequencing.
// GitHub and Codex wire responses are controlled peers, not live qualification.
async function setup(t, { losePrReply = false, loseStartReply = false, supported = true, nativeReports = false, losePushReply = false,
  prepareFailure = false, loseReadyReply = false, modelProfile, modelCatalog, useExistingCheckout = false, loseCheckoutReply = false,
  issue, originalName = null, loseNameReply = false, loseBranchReply = false, bridgeFactory = createCodexBridge,
  initialReply = 'normal' } = {}) {
  // The in-process helper and coordinator must share the fixture's clock;
  // otherwise its fixed one-day request expires with the real calendar.
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-23T12:00:00.000Z') });
  const source = workspaceFixture(t, undefined, { priorHistory: true }); source.policy.installationId = 'installation-a'; source.policy.targetId = 'target-a';
  const registry = new WorkspaceRegistry(source.policy, source.dependencies); t.after(() => registry.close());
  const options = { sourceRoot: source.policy.roots[0].path, rootId: 'source', baseBranch: 'main', requiredWorkflows: ['.github/workflows/labstride.yml'],
    agent: { bridgeSocket: '/unused', backendIdentity: 'test', backendVersion: '0.163.0', checkedDelivery: true,
      defaults: { aiMode: 'mode-plan', model: 'model-test', reasoning: 'reason-medium' },
      runtimeValues: { aiMode: { 'mode-plan': 'plan', 'mode-none': 'none' }, model: { 'model-test': 'test-model' }, reasoning: { 'reason-medium': 'medium' } } } };
  if (modelProfile) options.agent = { ...modelProfile.agent, bridgeSocket: '/unused' };
  if (useExistingCheckout) {
    const path = join(source.root, 'lab-checkout');
    runGit(source.root, ['-c', 'protocol.file.allow=always', 'clone', '--no-hardlinks', source.repository, path]);
    runGit(path, ['remote', 'set-url', 'origin', 'https://github.com/example/source.git']);
    runGit(path, ['switch', '-C', 'main', source.operation.source.sha]);
    options.agent.existingCheckout = path;
  }
  const models = Object.entries(modelCatalog ?? { 'test-model': supported ? ['medium'] : [] })
    .map(([model, reasoning]) => ({ model, reasoning }));
  const pins = [];
  const f = await githubFixture(t, { native: true, configure(f) {
    f.source = source.operation.source; f.config.github.repositories = [f.source.repository]; f.config.controls = {};
    f.dependencies.host.permissions.push('session.manage');
    for (const [name, value] of Object.entries(options.agent.defaults)) {
      const fieldOptions = modelProfile?.configuration.fields[name].options ?? { default: value };
      f.config.fields[name] = { source: 'organization_issue_field', scopeId: 'scope-a', fieldId: name, type: 'single-select', options: fieldOptions };
      f.descriptors[name] = { ...f.descriptors['status-a'], fieldId: name, source: 'organization_issue_field', credentialRef: 'secret:repository', optionIds: Object.values(fieldOptions) };
    }
    if (!modelProfile) {
      f.config.fields.aiMode.options.none = 'mode-none'; f.descriptors.aiMode.optionIds.push('mode-none');
    }
    f.config.fields.session = { source: 'organization_issue_field', scopeId: 'scope-a', fieldId: 'session', type: 'string' };
    f.descriptors.session = { ...f.descriptors['note-a'], fieldId: 'session', scopeId: 'scope-a', source: 'organization_issue_field' };
    Object.assign(f.config.fields.status.options, { testing: 'testing-a', review: 'review-a' });
    f.descriptors['status-a'].optionIds.push('testing-a', 'review-a');
    f.config.projections = [
      { fact: 'workspace.ready', field: 'status', value: 'busy' },
      { fact: 'workspace.ready', field: 'session', value: 'registered-checkout' },
      { fact: 'self-build.session-ready', field: 'session', valueFrom: { kind: 'session-id' } },
      ...['planning','waiting-accept','working'].map(name => ({ fact: `self-build.${name}`, field: 'status', value: 'busy' })),
      ...['testing','review'].map(name => ({ fact: `self-build.${name}`, field: 'status', value: name })),
      ...Object.keys(options.agent.defaults).map(name => ({ fact: `self-build.default-${name}`, field: name, value: 'default' })),
    ];
    if (options.agent.existingCheckout) {
      f.config.fields.path = { source: 'organization_issue_field', scopeId: 'scope-a', fieldId: 'path', type: 'string' };
      f.descriptors.path = { ...f.descriptors['note-a'], fieldId: 'path', scopeId: 'scope-a', source: 'organization_issue_field' };
      f.config.projections.push({ fact: 'self-build.checkout-ready', field: 'path', value: options.agent.existingCheckout });
    }
    for (const packageName of ['action-workspace-create', 'action-self-build']) {
      const artifactPath = join(f.root, packageName + '.json');
      execFileSync(process.execPath, ['scripts/package_extension.mjs', 'packages/' + packageName, artifactPath]);
      const metadata = JSON.parse(readFileSync(artifactPath)).manifest;
      pins.push({ id: metadata.id, version: metadata.version, kind: 'action', artifactPath,
        integrity: createHash('sha256').update(readFileSync(artifactPath)).digest('hex'), permissions: metadata.permissions, capabilities: metadata.capabilities,
        configuration: packageName === 'action-self-build' ? options : {} });
    }
    f.dependencies.lock.extensions = f.dependencies.lock.extensions.filter(pin => pin.kind !== 'action').concat(pins);
    f.config.workflows.prepare = [
      { id: 'checkout', action: 'labstride.workspace-create', inputs: { target: 'target-a', rootId: 'source', source: 'context.source' } },
      { id: 'coding', action: 'labstride.self-build', inputs: { schemaVersion: '1.0', target: 'target-a', workspaceId: 'context.workspaceId' } },
    ];
  }, buildPlan(_f, compiled) { return (steps, observed) => workspaceStart(compiled, steps, observed); } });
  if (issue) f.item.issue = issue;
  f.item.fields.session = { present: false };
  if (useExistingCheckout) f.item.fields.path = { present: false };
  for (const name of ['aiMode','model','reasoning']) f.item.fields[name] = { present: true, value: options.agent.defaults[name] };
  await f.worker.tick(); f.advance(); f.change(); await f.worker.tick();
  const run = f.store.runs()[0]; assert(run);
  const loaded = await loadExtension(freezeProfile(run.id, f.compiled.snapshot.digest, pins[0], f.dependencies.host), f.dependencies.host, {
    target: { async binding() { return { installationId: 'installation-a', revision: 1 }; }, async validate() {}, async invoke(request) { return registry.handle(request); } },
  });
  const checkoutWorker = createWorker(f.store, { executorId: 'checkout', nextAttempt: () => crypto.randomUUID(), adapters: new Map([[actionKey(pins[0].id, pins[0].version), loaded.instance]]) });
  await checkoutWorker.tick(); await checkoutWorker.drain();
  const workspace = f.store.workspace(run.id), cwd = options.agent.existingCheckout ?? join(options.sourceRoot, workspace.locator, 'source');
  f.store.advanceWorkflows(f.dependencies.host); assert.equal(f.store.operations(run.id).length, 2);
  const op = f.store.operations(run.id)[1].request, state = { starts: 0, turns: 0, latest: { id: 'initial', status: 'completed' }, report: null, creates: 0, pr: null, loss: losePrReply, startLoss: loseStartReply,
    pushes: 0, credentialReads: 0, pushLoss: losePushReply, prepareFailure, headConflict: false, readyLoss: loseReadyReply, readies: 0, changeTurnOnBundle: false,
    greenSha: null, checkoutPrepares: 0, checkoutInspections: 0, name: originalName, branchCreates: 0,
    historyMode: 'legacy', threadStatus: null, missingSession: false };
  const remote = join(source.root, 'published.git'); runGit(source.root, ['-c', 'protocol.file.allow=always', 'clone', '--bare', '--no-hardlinks', source.repository, remote]);
  runGit(remote, ['update-ref', 'refs/heads/main', source.operation.source.sha]);
  const branchSha = () => runGit(remote, ['rev-parse', `refs/heads/${workspace.branch}`]);
  const baseSha = () => runGit(remote, ['rev-parse', 'refs/heads/main']);
  const git = args => runGit(cwd, ['-c', `safe.directory=${cwd}`, ...args]);
  let bridge = { async call(request) {
    if (request.method === 'catalog') return { models };
    if (request.method === 'start') { state.starts++; if (state.startLoss) throw Error('transport_unknown'); return { thread: { id: 'original-session', cwd } }; }
    if (request.method === 'turn') { state.turns++; assert.equal(request.parameters.mode, 'plan'); return { turn: state.latest }; }
    if (request.method === 'observe') return { sessionId: 'original-session', path: cwd, state: 'idle', turn: state.latest, report: state.report };
    if (request.method === 'bundle') {
      const path = join(source.root, 'result.bundle'); git(['bundle','create',path,'HEAD']);
      if (state.changeTurnOnBundle) state.latest = { id: 'new-human-turn', status: 'inProgress' };
      return { sha: git(['rev-parse','HEAD']), branch: workspace.branch, baseSha: source.operation.source.sha, bundle: readFileSync(path).toString('base64') };
    }
    throw Error('unexpected_bridge_request');
  } };
  let nativeRpc, restartBridge;
  const acknowledgements = [];
  const nativeCalls = [];
  if (nativeReports) {
    state.latest = null;
    nativeRpc = { notify() {}, frame(_op, bytes) { acknowledgements.push(JSON.parse(bytes)); }, close() {}, async call(method, params) {
      nativeCalls.push({ method, params });
      if (method === 'initialize') return { userAgent: `codex/${options.agent.backendVersion} linux` };
      if (method === 'model/list') return { data: models.map(({ model, reasoning }) => ({
        model, supportedReasoningEfforts: reasoning.map(reasoningEffort => ({ reasoningEffort })),
      })), nextCursor: null };
      if (method === 'thread/start') { state.starts++; return { thread: { id: 'original-session', cwd, historyMode: 'legacy' } }; }
      if (state.missingSession && ['thread/read', 'thread/turns/list'].includes(method))
        throw Object.assign(Error('thread_unavailable'), { rpcError: { code: -32600, message: 'thread not loaded: original-session' } });
      if (method === 'thread/read' || method === 'thread/resume') return { thread: { id: 'original-session', cwd, source: 'cli',
        historyMode: state.historyMode, name: state.name, status: { type: state.threadStatus ?? (state.latest?.status === 'inProgress' ? 'active' : 'idle') } } };
      if (method === 'thread/name/set') {
        state.name = params.name;
        if (loseNameReply) throw Error('outcome_unknown');
        return {};
      }
      if (method === 'thread/turns/list') return { data: state.latest ? [{ ...state.latest, ...(params.itemsView === 'full' ? { itemsView: 'full', items: [] } : {}) }] : [] };
      if (method === 'turn/start') {
        state.turns++;
        if (initialReply === 'native-loss') { state.missingSession = true; throw Error('outcome_unknown'); }
        state.latest = { id: 'initial', status: 'completed' };
        return { turn: state.latest };
      }
      throw Error('unexpected_native_method');
    } };
    const makeBridge = () => bridgeFactory({ schemaVersion: '1.0', socket: join(f.root, 'native-bridge.sock'), backendSocket: '/unused', backendVersion: options.agent.backendVersion,
      sourceRoot: options.sourceRoot, helperUid: process.getuid(), stateDirectory: f.root, reportDirectory: f.root, installationId: 'installation-a',
      ...(useExistingCheckout ? { existingCheckout: { path: cwd, repository: source.operation.source.repository, baseBranch: 'main',
        checkout: directoryIdentity(cwd), gitDirectory: directoryIdentity(join(cwd, '.git')) } } : {}) }, nativeRpc);
    let nativeBridge = makeBridge();
    restartBridge = () => { nativeBridge.close(); nativeBridge = makeBridge(); };
    bridge = { async call(request) {
      const response = await nativeBridge.call(request);
      if (request.method === 'turn' && initialReply === 'bridge-loss') throw Error('outcome_unknown');
      if (request.method === 'checkout-prepare' && ++state.checkoutPrepares === 1 && loseCheckoutReply) throw Error('outcome_unknown');
      if (request.method === 'checkout-inspect') state.checkoutInspections++;
      return response;
    } };
    t.after(() => nativeBridge.close());
  }
  const rest = { reference: 'secret:repository', credential: async () => { state.credentialReads++; return 'synthetic'; }, async request(method, path, input) {
    if (method === 'POST' && path.endsWith('/git/refs')) {
      state.branchCreates++;
      assert.deepEqual(input, { ref: `refs/heads/${workspace.branch}`, sha: source.operation.source.sha });
      assert.equal(state.turns, 0);
      runGit(remote, ['update-ref', input.ref, input.sha, '0'.repeat(40)]);
      if (loseBranchReply) throw Error('transport_unknown');
      return { ref: input.ref, object: { sha: input.sha } };
    }
    if (path.endsWith('/git/ref/heads/main')) return { ref: 'refs/heads/main', object: { sha: baseSha(), type: 'commit' } };
    if (path.includes('/git/ref/')) {
      if (state.pushes && state.pushLoss) { state.pushLoss = false; throw Error('provider_unavailable'); }
      return { ref: `refs/heads/${workspace.branch}`, object: { sha: state.headConflict ? 'f'.repeat(40) : branchSha() } };
    }
    if (method === 'POST' && path.endsWith('/pulls')) {
      state.creates++; state.pr = { number: 42, node_id: 'pull-42', state: 'open', body: input.body, title: input.title, draft: true,
        head: { ref: workspace.branch, sha: branchSha(), repo: { node_id: source.operation.source.repositoryId } },
        base: { ref: 'main', sha: baseSha(), repo: { node_id: source.operation.source.repositoryId } }, html_url: 'https://github.com/example/source/pull/42' };
      if (state.loss) { state.loss = false; throw Error('transport_unknown'); } return state.pr;
    }
    if (path.includes('/pulls')) {
      if (state.pr) state.pr.head.sha = branchSha();
      return path.includes('?') ? state.pr ? [state.pr] : [] : state.pr;
    }
    if (path.includes('/actions/runs')) return { workflow_runs: [{ id: 1, check_suite_id: 7, path: options.requiredWorkflows[0], head_sha: state.greenSha ?? branchSha(), event: 'pull_request', status: 'completed', conclusion: 'success' }] };
    if (path.includes('/check-runs')) return { check_runs: [{ id: 1, head_sha: state.greenSha ?? branchSha(), check_suite: { id: 7 }, name: 'verify', app: { id: 1 }, status: 'completed', conclusion: 'success' }] };
    if (path.includes('/statuses')) return [];
    throw Error('unexpected_rest_request');
  } };
  const client = { async query(query) {
    if (query.includes('LabstrideCodingTask')) return { node: { title: 'Implement issue', body: 'Task data', url: 'https://github.com/example/source/issues/1', state: 'OPEN' } };
    if (query.includes('LabstrideIssueLink')) return { node: { url: 'https://github.com/example/source/issues/1' } };
    if (query.includes('LabstrideReady')) {
      state.readies++; state.pr.draft = false;
      if (state.readyLoss) { state.readyLoss = false; throw Error('transport_unknown'); }
      return {};
    }
    throw Error('unexpected_graphql_query');
  } };
  const provider = { ...f.adapter, withConfiguration() { return this; }, async describeField(field) { return f.descriptors[field.fieldId]; },
    async setField(_scope, _item, fieldId, _type, value) {
      const name = Object.keys(f.config.fields).find(name => f.config.fields[name].fieldId === fieldId);
      f.item.fields[name] = { present: true, value }; f.advance(1000); f.item.updatedAt = f.now();
    } };
  const publicationGit = (path, args, access) => {
    if (args[0] === 'bundle' && args[1] === 'verify' && state.prepareFailure) { state.prepareFailure = false; throw Error('bundle_invalid'); }
    if (args[0] === 'push') { state.pushes++; return runGit(path, ['-c','protocol.file.allow=always','push', '--porcelain', remote, args.at(-1)]); }
    return runGit(path, args, access);
  };
  const components = store => {
    const action = createSelfBuildAction(store, options, provider, client, rest, bridge, publicationGit);
    const worker = createWorker(store, { executorId: 'coding', nextAttempt: () => crypto.randomUUID(), adapters: new Map([[actionKey(op.actionId, op.actionVersion), action]]) });
    const observer = createObservationWorker(store, { sessions: new Map(), projections: new Map([['test.provider', createGitHubProjection(store, provider)]]) });
    return { action, worker, observer, github: createGitHubWorker(store, f.options) };
  };
  let active = components(f.store);
  const tick = async () => { f.advance(20000); await active.worker.tick(); await active.worker.drain(); await active.github.tick(); await active.observer.tick(); };
  const restart = () => {
    f.close();
    const { store } = startCoordinator(f.root, { policyAuthority: localAuthority, clock: { now: f.now } });
    t.after(() => store.close());
    active = components(store);
    return store;
  };
  function changeDefaultWorkflow() {
    const checkout = join(source.root, 'new-default');
    runGit(remote, ['worktree', 'add', '--detach', checkout, source.operation.source.sha]);
    mkdirSync(join(checkout, '.github/workflows'), { recursive: true });
    writeFileSync(join(checkout, options.requiredWorkflows[0]), 'name: Updated checks\n');
    runGit(checkout, ['add', options.requiredWorkflows[0]]);
    runGit(checkout, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'Update default workflows']);
    runGit(remote, ['update-ref', 'refs/heads/main', runGit(checkout, ['rev-parse', 'HEAD'])]);
  }
  function mergeDefaultWorkflow() {
    git(['-c', 'protocol.file.allow=always', 'fetch', remote, 'main']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'merge', '--no-ff', '--signoff', '--no-edit', 'FETCH_HEAD']);
  }
  function commit(file, message = 'Implement issue', status = 'ready') {
    writeFileSync(join(cwd, file), 'implemented\n'); git(['add', file]);
    git(['-c','user.name=Test','-c','user.email=test@example.test','commit','--signoff','-m',message]);
    state.latest = { id: 'human-' + file.replaceAll('.', '-'), status: 'completed' };
    state.report = { schemaVersion: '1.0', runId: run.id, sessionId: 'original-session', turnId: state.latest.id, commitSha: git(['rev-parse','HEAD']), status, summary: 'Actual commit', prTitle: message, prBody: 'Verified tests', issueComplete: status === 'ready' };
    if (nativeReports) {
      state.latest.status = 'inProgress';
      nativeRpc.onNotification({ id: 73, method: 'item/tool/call', params: { threadId: 'original-session', turnId: state.latest.id, callId: 'report-' + file, tool: 'labstride_report', arguments: state.report } });
      assert.equal(acknowledgements.at(-1).result.success, true);
      state.latest.status = 'completed';
    }
  }
  return { ...f, run, op, state, cwd, profile: options, bridge, tick, commit, action: active.action, provider, observer: active.observer, branchSha, nativeCalls, restart, restartBridge, changeDefaultWorkflow, mergeDefaultWorkflow };
}

function loadCoordinatorFile(path) {
  const release = process.env.LABSTRIDE_TEST_RELEASE;
  return import(release ? pathToFileURL(resolve(release, path)).href : new URL('../' + path, import.meta.url).href);
}

async function setupManagedRecovery(t, initialReply) {
  const { reconcileManagedSessions } = await loadCoordinatorFile('packages/operations/runtime.ts');
  const { CleanupStore } = await loadCoordinatorFile('packages/storage-sqlite/cleanup.ts');
  const { createCodexBridge: bridgeFactory } = await loadCoordinatorFile('packages/operations/bridge.ts');
  const f = await setup(t, { nativeReports: true, bridgeFactory, initialReply });
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  assert.equal(f.state.turns, 1);
  const operationId = f.op.operationId, delivery = `operation:${operationId}`;
  return { ...f, operationId, delivery, recovery() {
    f.close();
    f.restartBridge();
    const store = new CleanupStore(f.root, { clock: { now: f.now }, localWorkspaceRoots: [f.profile.sourceRoot] });
    t.after(() => store.close());
    const calls = f.nativeCalls.length;
    return { store, async observe() {
      f.advance();
      await reconcileManagedSessions(store, f.profile.sourceRoot, f.bridge);
      assert(f.nativeCalls.slice(calls).every(x => ['thread/read', 'thread/turns/list', 'initialize'].includes(x.method)));
    } };
  } };
}

function assertManagedWait(f, store, reason) {
  assert.equal(store.get('run', f.run.id).state, 'waiting_human');
  assert.equal(store.controlStatus(f.run.id).queueReason, reason);
  const scheduling = store.schedulingStatus(f.run.id);
  assert.equal(scheduling.reserved, false);
  assert.equal(scheduling.usage.activeRuns, 0);
  assert.equal(scheduling.usage.development, 0);
  assert.deepEqual(scheduling.activeOperations, [f.operationId]);
  assert.equal(store.managedSession(f.run.id).sessionId, 'original-session');
  assert.equal(store.delivery(f.delivery).state, 'blocked');
  assert.equal(f.state.turns, 1);
}

test('coordinator release parks an idle paginated session with a blocked report and resumes after a ready report', async t => {
  const f = await setupManagedRecovery(t);
  f.commit('blocked.txt', 'Await input', 'blocked');
  await f.tick();
  assert.equal(f.store.managedReport(f.run.id)?.status, 'blocked');
  assert.equal(f.store.schedulingStatus(f.run.id).reserved, true);
  f.store.markUnknown(f.operationId);
  f.store.retryRead(f.delivery, { maxAttempts: 1, baseMs: 1000, capMs: 30000 }, 0);
  assert.equal(f.store.delivery(f.delivery).state, 'blocked');
  f.state.threadStatus = 'notLoaded';
  f.state.historyMode = 'paginated';
  const { store, observe } = f.recovery();
  await observe();
  assertManagedWait(f, store, 'agent_report_blocked');
  assert.equal(store.managedReport(f.run.id).turnId, 'human-blocked-txt');
  await observe();
  assertManagedWait(f, store, 'agent_report_blocked');

  f.commit('ready.txt', 'Resolved blocker');
  await observe();
  assert.equal(store.get('run', f.run.id).state, 'active');
  assert.equal(store.schedulingStatus(f.run.id).reserved, true);
  assert.equal(store.schedulingStatus(f.run.id).usage.development, 1);
  assert.equal(store.managedReport(f.run.id).turnId, 'human-ready-txt');
  assert.equal(store.delivery(f.delivery).state, 'reconcile');
  assert.equal(f.state.turns, 1);
  assert.equal(f.state.creates, 0);

  f.restart();
  await f.tick();
  assert.equal(f.state.pr?.number, 42);
  assert.equal(f.state.turns, 1);
});

test('coordinator release parks an unavailable initial turn without replaying its durable intent', async t => {
  const f = await setupManagedRecovery(t, 'native-loss');
  assert.equal(f.store.readManagedEffect(f.operationId, 'initial-turn'), null);
  assert.equal(f.store.hasManagedEffect(f.operationId, 'initial-turn'), true);
  const { store, observe } = f.recovery();
  await observe();
  assertManagedWait(f, store, 'initial_turn_unavailable');
  assert.equal(store.readManagedEffect(f.operationId, 'initial-turn'), null);
  assert.equal(store.get('operation', f.operationId).effectBoundary, 'crossed');
  await observe();
  assertManagedWait(f, store, 'initial_turn_unavailable');
  assert.equal(f.nativeCalls.filter(x => x.method === 'turn/start').length, 1);
});

test('coordinator release recovers a journaled initial-turn acknowledgement across a restart', async t => {
  const f = await setupManagedRecovery(t, 'bridge-loss');
  const { store, observe } = f.recovery();
  assert.equal(store.readManagedEffect(f.operationId, 'initial-turn'), null);
  await observe();
  assert.deepEqual(store.readManagedEffect(f.operationId, 'initial-turn'), { turn: { id: 'initial', status: 'completed' } });
  assert.equal(store.get('run', f.run.id).state, 'active');
  assert.equal(store.schedulingStatus(f.run.id).reserved, true);
  assert.equal(f.nativeCalls.filter(x => x.method === 'turn/start').length, 1);
});

test('coordinator release closes a previously blocked PR observation and releases a slot', async t => {
  const load = loadCoordinatorFile;
  const { reconcileManagedPullRequests } = await load('packages/operations/runtime.ts');
  const { GitHubRest } = await load('packages/operations/github.ts');
  const { CleanupStore } = await load('packages/storage-sqlite/cleanup.ts');
  const { createCodexBridge: bridgeFactory } = await load('packages/operations/bridge.ts');
  const f = await setup(t, { nativeReports: true, bridgeFactory });
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  f.commit('merged.txt');
  await f.tick(); await f.tick();
  assert.equal(f.state.pr.draft, false, f.store.workflowDiagnostic(f.run.id));
  assert.equal(f.store.schedulingStatus(f.run.id).reserved, true);
  const operationId = f.op.operationId, delivery = `operation:${operationId}`;
  f.store.markUnknown(operationId);
  for (let attempt = 0; attempt < 5; attempt++) {
    f.store.retryRead(delivery, { maxAttempts: 5, baseMs: 1000, capMs: 30000 }, 0);
    f.advance(30000);
  }
  f.advance(86400001);
  f.store.refreshAutomation(f.run.id);
  assert.equal(f.store.controlStatus(f.run.id).budgetHold, 'unattended_timeout');
  f.close();

  const mergeSha = 'a'.repeat(40), baseSha = 'b'.repeat(40);
  const pr = { ...f.state.pr, state: 'closed', merged: true, merge_commit_sha: mergeSha, merged_at: f.now() };
  const calls = [];
  const firstObservationCall = f.nativeCalls.length;
  let contains = false, projectionAttempts = 0;
  const rest = new GitHubRest(async reference => { assert.equal(reference, 'secret:repository'); return 'fixture'; },
    'secret:repository', async (url, init) => {
      assert.equal(init.method, 'GET', 'merge observation cannot repeat GitHub writes');
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.endsWith('/pulls/42')) return Response.json(pr);
      if (path.endsWith('/git/ref/heads/main')) return Response.json({ ref: 'refs/heads/main', object: { sha: baseSha, type: 'commit' } });
      assert.equal(path, `/repos/example/source/compare/${mergeSha}...${baseSha}`);
      assert.equal(new URL(url).search, '?per_page=1&page=2');
      return Response.json({ status: contains ? 'ahead' : 'diverged', ahead_by: 2, behind_by: contains ? 0 : 1,
        base_commit: { sha: mergeSha }, merge_base_commit: { sha: contains ? mergeSha : baseSha } });
    });
  const store = new CleanupStore(f.root, { clock: { now: f.now }, localWorkspaceRoots: [f.profile.sourceRoot] });
  t.after(() => store.close());
  const reconcile = () => reconcileManagedPullRequests(store, f.profile, rest, { async call(request) {
    assert.equal(request.method, 'merge-observe');
    assert.equal(request.binding.path, f.cwd);
    assert.equal(request.sessionId, 'original-session');
    return f.bridge.call(request);
  } }, async runId => { assert.equal(runId, f.run.id); projectionAttempts++; throw Error('provider_unavailable'); });

  assert.equal(store.delivery(delivery).state, 'blocked');
  await reconcile();
  assert.equal(store.workflowDiagnostic(f.run.id), 'merge_not_observed_on_base');
  assert.equal(store.schedulingStatus(f.run.id).reserved, true);

  contains = true; f.state.threadStatus = 'active'; f.advance();
  await reconcile();
  assert.equal(store.workflowDiagnostic(f.run.id), 'stale_revision');
  assert.equal(store.get('operation', operationId).state, 'outcome_unknown');
  assert.equal(store.schedulingStatus(f.run.id).reserved, true);

  f.state.threadStatus = 'notLoaded'; f.state.historyMode = 'paginated'; f.state.latest.status = 'inProgress'; f.advance();
  await reconcile();
  assert.equal(store.workflowDiagnostic(f.run.id), 'stale_revision');
  assert.equal(store.schedulingStatus(f.run.id).reserved, true);

  f.state.latest.status = 'completed'; f.advance();
  await reconcile();
  assert.equal(store.get('operation', operationId).state, 'succeeded');
  assert.equal(store.delivery(delivery).state, 'done');
  const scheduling = store.schedulingStatus(f.run.id);
  assert.equal(store.get('run', f.run.id).state, 'completed');
  assert.equal(store.workflowDiagnostic(f.run.id), null);
  assert.equal(scheduling.reserved, false);
  assert.equal(scheduling.usage.activeRuns, 0);
  assert.equal(scheduling.usage.development, 0);
  assert.equal(projectionAttempts, 1);
  assert.equal(f.state.pushes, 1);
  assert.equal(f.state.creates, 1);

  const reads = calls.length;
  f.advance(); await reconcile();
  assert.equal(projectionAttempts, 2);
  assert.equal(calls.length, reads, 'a completed run needs only its progress projection retried');
  assert.equal(store.executionHistory(operationId).filter(x => x.kind === 'observation' && x.payload.result.status === 'succeeded').length, 1);
  assert(f.nativeCalls.slice(firstObservationCall).every(x => ['thread/read', 'thread/turns/list'].includes(x.method)));
  await assert.rejects(rest.request('GET', `/repos/example/source/compare/${mergeSha}...${baseSha}`), /invalid_configuration/);
  await assert.rejects(rest.compareCommits('example/..', mergeSha, baseSha), /invalid_configuration/);
  await assert.rejects(rest.compareCommits('example/source', 'main', baseSha), /invalid_configuration/);
  assert.equal(calls.length, reads);
});

const modelProfile = JSON.parse(readFileSync(new URL('../examples/operational-installation.json', import.meta.url)));
for (const { selection, model } of [
  { selection: 'default', model: 'gpt-6.2-sol' },
  { selection: 'astra', model: 'gpt-6.2-astra' },
]) {
  test(`native GPT-6.2 ${selection} selection reaches the session and the first Plan turn`, async t => {
    const f = await setup(t, { nativeReports: true, modelProfile, modelCatalog: {
      'gpt-6.2-sol': ['medium'], 'gpt-6.2-astra': ['medium', 'high'],
    } });
    const modelOption = modelProfile.configuration.fields.model.options[selection];
    f.item.fields.aiMode = { present: false };
    f.item.fields.reasoning = { present: false };
    f.item.fields.model = selection === 'default' ? { present: false } : { present: true, value: modelOption };
    for (let i = 0; i < 12 && !f.state.turns; i++) await f.tick();

    assert.equal(f.state.starts, 1, f.store.workflowDiagnostic(f.run.id));
    assert.equal(f.state.turns, 1, f.store.workflowDiagnostic(f.run.id));
    assert.deepEqual(f.item.fields.model, { present: true, value: modelOption });
    const selectionSaved = f.store.managedSessionStart(f.op.operationId);
    assert.equal(selectionSaved.model, model);
    assert.equal(selectionSaved.reasoning, 'medium');
    const start = f.nativeCalls.find(call => call.method === 'thread/start');
    assert.equal(start.params.model, model);
    assert.equal(start.params.allowProviderModelFallback, false);
    const turn = f.nativeCalls.find(call => call.method === 'turn/start');
    assert.deepEqual(turn.params.collaborationMode, {
      mode: 'plan', settings: { model, reasoning_effort: 'medium', developer_instructions: null },
    });
  });
}

for (const { unavailable, astra } of [
  { unavailable: 'model', astra: {} },
  { unavailable: 'reasoning effort', astra: { 'gpt-6.2-astra': ['high'] } },
]) {
  test(`a GPT-6.2 selection with an unavailable ${unavailable} records no native intent`, async t => {
    const f = await setup(t, { nativeReports: true, modelProfile, modelCatalog: { 'gpt-6.2-sol': ['medium'], ...astra } });
    f.item.fields.model = { present: true, value: modelProfile.configuration.fields.model.options.astra };
    for (let i = 0; i < 6 && !f.store.workflowDiagnostic(f.run.id); i++) await f.tick();

    assert(f.nativeCalls.some(call => call.method === 'model/list'));
    assert.equal(f.store.workflowDiagnostic(f.run.id), 'unsupported_agent_choice');
    assert.equal(f.store.managedSessionStart(f.op.operationId), null);
    assert.equal(f.store.hasManagedEffect(f.op.operationId, 'thread-start'), false);
    assert.equal(f.state.starts, 0);
    assert.equal(f.state.turns, 0);
  });
}

test('journaled native report advances through real bundle and local push to one review PR without a history tool item', async t => {
  const f = await setup(t, { nativeReports: true });
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  assert.equal(f.state.turns, 1);
  f.commit('native-report.txt');
  await f.tick(); await f.tick();
  assert.equal(f.state.creates, 1, f.store.workflowDiagnostic(f.run.id));
  assert.equal(f.state.pr.draft, false);
  assert.equal(f.branchSha(), f.state.report.commitSha);
  assert.equal(f.store.managedReport(f.run.id).turnId, f.state.latest.id);
  assert.equal(f.state.starts, 1); assert.equal(f.state.turns, 1);
});

test('checkout advances to the original Plan session and publishes follow-up commits to the same review PR', async t => {
  const f = await setup(t); for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  assert.equal(f.state.starts, 1); assert.equal(f.state.turns, 1);
  assert.equal(f.store.managedSession(f.run.id).sessionId, 'original-session');
  f.commit('first.txt'); await f.tick(); await f.tick();
  assert.equal(f.state.creates, 1, JSON.stringify({diagnostic:f.store.workflowDiagnostic(f.run.id),operations:f.store.controlStatus(f.run.id).operations})); assert.equal(f.state.pr.draft, false); assert.equal(f.state.pr.head.sha, f.state.report.commitSha);
  const firstSha = f.branchSha();
  f.changeDefaultWorkflow();
  f.mergeDefaultWorkflow();
  f.state.pr.title = 'Human review title'; f.commit('second.txt'); await f.tick(); await f.tick();
  assert.equal(f.state.creates, 1, JSON.stringify({diagnostic:f.store.workflowDiagnostic(f.run.id),operations:f.store.controlStatus(f.run.id).operations})); assert.equal(f.state.pr.title, 'Human review title'); assert.equal(f.branchSha(), f.state.report.commitSha);
  runGit(f.cwd, ['merge-base', '--is-ancestor', firstSha, f.branchSha()]);
  assert.equal(f.store.managedProjectionDiagnostics(f.run.id).length, 0);
  assert.equal(f.store.get('operation', f.op.operationId).state, 'running');
  assert.equal(f.store.workflowDiagnostic(f.run.id), null);
  assert.equal(f.state.starts, 1); assert.equal(f.state.turns, 1);
});

test('a prior green head cannot advance a new PR head after reopening the coordinator', async t => {
  const f = await setup(t, { nativeReports: true });
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  f.commit('first.txt');
  const firstSha = f.state.report.commitSha;
  for (let i = 0; i < 8 && f.item.fields.status.value !== 'review-a'; i++) await f.tick();
  assert.equal(f.item.fields.status.value, 'review-a');
  const session = f.store.managedSession(f.run.id);
  const workspace = f.store.workspace(f.run.id);
  const prNumber = f.state.pr.number;
  assert.equal(f.state.pr.draft, false);

  f.state.greenSha = firstSha;
  f.commit('second.txt');
  const secondSha = f.state.report.commitSha;
  for (let i = 0; i < 8 && f.item.fields.status.value !== 'testing-a'; i++) await f.tick();
  assert.equal(f.state.pr.head.sha, secondSha);
  assert.equal(f.item.fields.status.value, 'testing-a');

  const recovered = f.restart();
  await f.tick(); await f.tick();
  assert.equal(f.item.fields.status.value, 'testing-a');
  assert.equal(f.state.pr.draft, false);
  assert.equal(f.branchSha(), secondSha);
  assert.deepEqual(recovered.managedSession(f.run.id), session);
  assert.deepEqual(recovered.workspace(f.run.id), workspace);
  assert.deepEqual(recovered.registeredPullRequest(f.run.id), { number: prNumber, sha: secondSha });

  f.state.greenSha = secondSha;
  for (let i = 0; i < 8 && f.item.fields.status.value !== 'review-a'; i++) await f.tick();
  assert.equal(f.item.fields.status.value, 'review-a');
  assert.equal(recovered.runs().length, 1);
  assert.deepEqual([f.state.starts, f.state.turns, f.state.pushes, f.state.creates, f.state.readies], [1, 1, 2, 1, 1]);
});

test('an existing checkout survives a lost preparation reply and publishes from the exact registered Codex path', async t => {
  const f = await setup(t, { nativeReports: true, useExistingCheckout: true, loseCheckoutReply: true,
    issue: { number: 123, title: 'Rita en blå hund' } });
  for (let i = 0; i < 8 && !f.state.checkoutPrepares; i++) await f.tick();
  assert.equal(f.state.checkoutPrepares, 1);
  assert.equal(f.state.starts, 0);
  assert.equal(f.item.fields.path.present, false);
  const store = f.restart();
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  assert.equal(f.state.checkoutPrepares, 1);
  assert.equal(f.state.checkoutInspections, 1);
  assert.equal(f.item.fields.path.value, f.cwd);
  assert.equal(store.managedSession(f.run.id).path, f.cwd);
  assert.equal(f.nativeCalls.find(entry => entry.method === 'thread/start').params.cwd, f.cwd);

  assert.match(runGit(f.cwd, ['symbolic-ref', '--short', 'HEAD']), /^labstride\/123-rita-en-bla-hund-[a-f0-9]{12}$/);
  assert.equal(f.state.name, '#123 • Rita en blå hund • source');
  assert.equal(f.nativeCalls.filter(call => call.method === 'thread/name/set').length, 1);
  assert(f.nativeCalls.findIndex(call => call.method === 'thread/name/set') >
    f.nativeCalls.findIndex(call => call.method === 'turn/start'));

  f.commit('work-visible-in-lab.txt');
  assert.equal(readFileSync(join(f.cwd, 'work-visible-in-lab.txt'), 'utf8'), 'implemented\n');
  for (let i = 0; i < 8 && f.item.fields.status.value !== 'review-a'; i++) await f.tick();
  assert.equal(f.item.fields.status.value, 'review-a');
  assert.equal(f.state.pr.head.sha, f.state.report.commitSha);
  assert.deepEqual([f.state.starts, f.state.turns, f.state.pushes, f.state.creates], [1, 1, 1, 1]);
});

test('a human-assigned native name survives automated issue naming', async t => {
  const f = await setup(t, { nativeReports: true, issue: { number: 42, title: 'An issue' }, originalName: 'An operator name' });
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  assert.equal(f.state.turns, 1);
  assert.equal(f.state.name, 'An operator name');
  assert.equal(f.nativeCalls.some(call => call.method === 'thread/name/set'), false);
  assert.deepEqual(f.store.readManagedEffect(f.op.operationId, 'thread-name'), { status: 'preserved' });
});

test('uncertain native naming is recorded and never replayed after recovery', async t => {
  const f = await setup(t, { nativeReports: true, issue: { number: 42, title: 'An issue' }, loseNameReply: true });
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  assert.equal(f.state.name, '#42 • An issue • source');
  assert.deepEqual(f.store.readManagedEffect(f.op.operationId, 'thread-name'), { status: 'unconfirmed' });
  const store = f.restart();
  for (let i = 0; i < 3; i++) await f.tick();
  assert.equal(f.nativeCalls.filter(call => call.method === 'thread/name/set').length, 1);
  assert.deepEqual(store.readManagedEffect(f.op.operationId, 'thread-name'), { status: 'unconfirmed' });
});

test('a lost PR creation response adopts exact independent PR evidence without creating a second PR', async t => {
  const f = await setup(t, { losePrReply: true }); for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick(); f.commit('lost.txt');
  await f.tick(); await f.tick(); await f.tick();
  assert.equal(f.state.creates, 1); assert.equal(f.state.pushes, 1);
  assert.equal(f.store.readManagedEffect(f.op.operationId, 'pull-request-create').number, f.state.pr.number);
  assert.equal(f.store.get('operation', f.op.operationId).state, 'running');
});

test('a lost branch creation reply is read back before the first turn and the exact report opens one PR', async t => {
  const f = await setup(t, { loseBranchReply: true, nativeReports: true });
  for (let i = 0; i < 8 && !f.state.branchCreates; i++) await f.tick();
  assert.equal(f.state.turns, 0);
  assert.equal(f.branchSha(), f.op.source.sha);
  assert.equal(f.store.readManagedEffect(f.op.operationId, 'publication-branch'), null);
  const store = f.restart();
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  assert.equal(f.state.turns, 1);
  assert.equal(store.readManagedEffect(f.op.operationId, 'publication-branch').sha, f.op.source.sha);
  f.changeDefaultWorkflow();
  assert.equal(f.branchSha(), f.op.source.sha);
  f.commit('branch-ready.txt');
  await f.tick(); await f.tick();
  assert.equal(f.state.branchCreates, 1);
  assert.equal(f.state.pushes, 1);
  assert.equal(f.state.creates, 1);
  assert.equal(f.state.pr.head.sha, f.state.report.commitSha);
});

test('an unconfirmed publication branch at a different revision prevents coding and another create', async t => {
  const f = await setup(t, { loseBranchReply: true });
  for (let i = 0; i < 8 && !f.state.branchCreates; i++) await f.tick();
  f.state.headConflict = true;
  for (let i = 0; i < 4; i++) await f.tick();
  assert.equal(f.state.branchCreates, 1);
  assert.equal(f.state.turns, 0);
  assert.equal(f.state.pushes, 0);
  assert.equal(f.store.readManagedEffect(f.op.operationId, 'publication-branch'), null);
});

test('failed local preparation records no push intent or credential read and can be retried safely', async t => {
  const f = await setup(t, { prepareFailure: true });
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  f.commit('preparation.txt'); await f.tick();
  const name = `push-${f.state.report.commitSha.slice(0, 20)}`;
  assert.equal(f.store.hasManagedEffect(f.op.operationId, name), false);
  assert.equal(f.state.pushes, 0); assert.equal(f.state.credentialReads, 0); assert.equal(f.state.creates, 0);
  await f.tick(); await f.tick();
  assert.equal(f.state.pushes, 1); assert.equal(f.state.creates, 1); assert.equal(f.state.pr.draft, false);
  assert.equal(f.store.delivery(`operation:${f.op.operationId}`).lastError, null);
});

test('lost push readback adopts the exact remote ref and never repeats the push', async t => {
  const f = await setup(t, { losePushReply: true });
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  f.commit('push-reply.txt'); await f.tick();
  const name = `push-${f.state.report.commitSha.slice(0, 20)}`;
  assert.equal(f.state.pushes, 1); assert.equal(f.store.readManagedEffect(f.op.operationId, name), null);
  await f.tick(); await f.tick();
  assert.equal(f.state.pushes, 1); assert.equal(f.state.creates, 1);
  assert.equal(f.store.readManagedEffect(f.op.operationId, name).sha, f.state.report.commitSha);
});

test('conflicting remote evidence retains the unknown intent and never repeats a push', async t => {
  const f = await setup(t, { losePushReply: true });
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  f.commit('conflict.txt'); await f.tick(); f.state.headConflict = true;
  await f.tick(); await f.tick();
  assert.equal(f.state.pushes, 1); assert.equal(f.state.creates, 0);
  assert.equal(f.store.readManagedEffect(f.op.operationId, `push-${f.state.report.commitSha.slice(0, 20)}`), null);
  assert.equal(f.store.get('operation', f.op.operationId).state, 'outcome_unknown');
});

test('manual PR marker changes cannot resolve an unknown PR creation', async t => {
  const f = await setup(t, { losePrReply: true });
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  f.commit('pr-conflict.txt'); await f.tick(); f.state.pr.body = 'Human description without a run marker';
  await f.tick(); await f.tick();
  assert.equal(f.state.creates, 1); assert.equal(f.state.pushes, 1);
  assert.equal(f.store.readManagedEffect(f.op.operationId, 'pull-request-create'), null);
});

test('lost review-readiness reply is adopted from the exact current PR without another mutation', async t => {
  const f = await setup(t, { loseReadyReply: true });
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  f.commit('ready-reply.txt'); await f.tick();
  assert.equal(f.state.readies, 1);
  await f.tick(); await f.tick();
  assert.equal(f.state.readies, 1); assert.equal(f.state.creates, 1); assert.equal(f.state.pushes, 1);
  assert.equal(f.store.readManagedEffect(f.op.operationId, `ready-${f.state.report.commitSha.slice(0, 20)}`).sha, f.state.report.commitSha);
});

test('a newer independently reported commit never rewrites or repeats an older uncertain push', async t => {
  const f = await setup(t);
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  f.commit('older.txt'); const older = f.state.report.commitSha;
  f.store.beginManagedEffect(f.op.operationId, `push-${older.slice(0, 20)}`, { requestDigest: 'preserved-unknown' });
  f.commit('newer.txt'); await f.tick(); await f.tick();
  assert.equal(f.state.pushes, 1); assert.equal(f.branchSha(), f.state.report.commitSha);
  assert.equal(f.store.readManagedEffect(f.op.operationId, `push-${older.slice(0, 20)}`), null);
  assert.equal(f.state.creates, 1);
});

test('a human turn during preparation records no remote push intent', async t => {
  const f = await setup(t);
  for (let i = 0; i < 8 && !f.state.turns; i++) await f.tick();
  f.commit('stale.txt'); f.state.changeTurnOnBundle = true; await f.tick();
  assert.equal(f.state.pushes, 0); assert.equal(f.state.creates, 0);
  assert.equal(f.store.hasManagedEffect(f.op.operationId, `push-${f.state.report.commitSha.slice(0, 20)}`), false);
});


test('a lost native start reply keeps its frozen Plan choice despite later No agent fields and never starts again', async t => {
  const f = await setup(t, { loseStartReply: true });
  for (let i = 0; i < 8 && !f.state.starts; i++) await f.tick();
  assert.equal(f.state.starts, 1); assert.equal(f.store.managedSessionStart(f.op.operationId).mode, 'plan');
  f.item.fields.aiMode = { present: true, value: 'mode-none' };
  await f.tick(); await f.tick();
  assert.equal(f.state.starts, 1); assert.equal(f.state.turns, 0); assert.equal(f.store.managedSession(f.run.id), null);
  assert.equal(f.store.get('operation', f.op.operationId).state, 'outcome_unknown');
  const selected = f.store.managedSessionStart(f.op.operationId);
  const stateDirectory = join(f.root, 'inspection'); mkdirSync(stateDirectory, { mode: 0o700 });
  await backupDatabase(f.root, join(stateDirectory, 'state.sqlite'));
  const spec = JSON.parse(readFileSync(new URL('../examples/operational-installation.json', import.meta.url)));
  Object.assign(spec, { stateDirectory, sourceRoot: join(f.cwd, '..', '..'), configuration: f.compiled.snapshot.configuration });
  const path = join(f.root, 'inspection.json'); writeFileSync(path, JSON.stringify(spec), { mode: 0o600 });
  const views = [];
  await cli(['runs','show',f.run.id,'--config',path], value => views.push(value));
  await cli(['runs','list','--config',path], value => views.push(value.runs[0]));
  for (const view of views) {
    assert.equal(view.session, null); assert.deepEqual(view.startup, [selected]);
    assert.equal(view.startup[0].mode, 'plan'); assert.equal(view.startup[0].model, 'test-model');
    assert.equal(view.startup[0].choices.aiMode, 'mode-plan');
    assert.equal(JSON.stringify(view).includes('Task data'), false);
  }
  assert.equal(f.state.starts, 1);
  assert.equal((await f.action.cancel(f.op, null, 'cancel-unknown')).result.status, 'accepted');
});

test('unsupported startup choices create no native intent and operator cancellation releases the retained workspace', async t => {
  const f = await setup(t, { supported: false });
  for (let i = 0; i < 6; i++) await f.tick();
  assert.equal(f.state.starts, 0); assert.equal(f.store.hasManagedEffect(f.op.operationId, 'thread-start'), false);
  assert.equal(f.store.workflowDiagnostic(f.run.id), 'unsupported_agent_choice');
  const run = f.store.get('run', f.run.id);
  f.store.cancelRun({ schemaVersion: '1.0', id: 'cancel-unsupported-start', runId: run.id, expectedRevision: run.revision, command: 'cancel' }, context, localAuthority);
  const controls = createControlWorker(f.store, { executorId: 'test-cancel', nextAttempt: () => crypto.randomUUID(), adapters: new Map([[actionKey(f.op.actionId, f.op.actionVersion), f.action]]) });
  await controls.tick(); await controls.drain();
  assert.equal(f.store.get('run', run.id).state, 'cancelled'); assert.equal(f.store.workspace(run.id).keep, true);
  assert.equal(f.state.starts, 0);
});
