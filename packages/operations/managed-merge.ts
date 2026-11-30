import { join } from 'node:path';
import type { OperationalInstallationV1 } from '../../contracts/generated/operational-installation.ts';
import { digest } from '../configuration/json.ts';
import { safeError } from '../core/diagnostics.ts';
import type { ManagedPullRequest, WorkflowStore } from '../storage-sqlite/workflows.ts';
import type { BridgePort } from './bridge.ts';
import { GitHubRest } from './github.ts';

type Profile = Pick<OperationalInstallationV1, 'sourceRoot' | 'baseBranch'>;
const isSha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

async function observeMerge(store: WorkflowStore, pull: ManagedPullRequest, profile: Profile, rest: GitHubRest, bridge: BridgePort) {
  const run = store.get('run', pull.runId), epoch = store.recoveryEpoch();
  const snapshot = store.runConfiguration(run.id);
  if (!snapshot) throw Error('identity_conflict');
  const session = store.managedSession(run.id), report = store.managedReport(run.id);
  if (!session || report?.status !== 'ready' || report.sessionId !== session.sessionId) throw Error('report_conflict');
  const operation = store.get('operation', session.operationId);
  if (operation.runId !== run.id || operation.request.actionId !== 'labstride.self-build' ||
      store.hasUnconfirmedManagedEffects(operation.id)) throw Error('outcome_unknown');
  const workspace = store.workspace(run.id), receipt = store.workspaceReceipt(run.id);
  const created = store.readManagedEffect(operation.id, 'pull-request-create') as { number: number; node_id: string } | null;
  const pushed = store.readManagedEffect(operation.id, 'push-' + pull.sha.slice(0, 20)) as { sha: string; branch: string } | null;
  if (created?.number !== pull.number || !created.node_id || pushed?.sha !== pull.sha || pushed.branch !== workspace.branch)
    throw Error('pull_request_conflict');

  const { repository, repositoryId } = operation.request.source;
  const github = new GitHubRest(rest.credential, snapshot.configuration.github.credentialRef, rest.transport);
  const repoPath = `/repos/${repository}`;
  const pr = await github.request('GET', `${repoPath}/pulls/${pull.number}`);
  if (pr?.merged !== true) return;
  if (pr.state !== 'closed' || pr.number !== pull.number || pr.node_id !== created.node_id ||
      typeof pr.body !== 'string' || !pr.body.includes(`<!-- labstride:${run.id} -->`) ||
      pr.head?.repo?.node_id !== repositoryId || pr.base?.repo?.node_id !== repositoryId ||
      pr.head?.ref !== workspace.branch || pr.base?.ref !== profile.baseBranch ||
      !isSha(pr.head?.sha) || !isSha(pr.merge_commit_sha) ||
      typeof pr.merged_at !== 'string' || !Number.isFinite(Date.parse(pr.merged_at))) throw Error('pull_request_conflict');

  async function contains(ancestor: string, tip: string): Promise<boolean> {
    if (ancestor === tip) return true;
    const compared = await github.compareCommits(repository, ancestor, tip);
    return compared?.status === 'ahead' && compared.behind_by === 0 && compared.ahead_by > 0 &&
      compared.base_commit?.sha === ancestor && compared.merge_base_commit?.sha === ancestor;
  }
  const headSha = pr.head.sha, mergeSha = pr.merge_commit_sha;
  for (const sha of new Set([pull.sha, report.commitSha])) {
    if (!await contains(sha, headSha)) throw Error('pull_request_changed');
  }
  const base = await github.request('GET', `${repoPath}/git/ref/heads/${encodeURIComponent(profile.baseBranch)}`);
  const baseSha = base?.object?.sha;
  if (base?.ref !== `refs/heads/${profile.baseBranch}` || base.object?.type !== 'commit' || !isSha(baseSha))
    throw Error('invalid_provider_data');
  if (!await contains(mergeSha, baseSha)) throw Error('merge_not_observed_on_base');

  const path = join(profile.sourceRoot, receipt.locator, 'source');
  const observed = await bridge.call({ schemaVersion: '1.0', method: 'cleanup-observe', sessionId: session.sessionId,
    binding: { runId: run.id, workspaceId: workspace.id, path, receiptDigest: digest(receipt),
      ...(session.path === path ? {} : { workingPath: session.path }) } });
  if (observed.state !== 'idle' || observed.sessionId !== session.sessionId || observed.runId !== run.id ||
      observed.workspaceId !== workspace.id || observed.path !== session.path) throw Error('stale_revision');
  const evidenceRefs = [`github:pull:${repository}:${pull.number}:${headSha}`, `github:merge:${repository}:${mergeSha}`,
    `github:ref:${repository}:${baseSha}`, `codex:idle:${session.sessionId}`];
  store.completeManagedPullRequest(pull, run.revision, operation.revision, digest(report), epoch, {
    schemaVersion: '1.0', kind: 'result', operationId: operation.id, requestDigest: operation.request.requestDigest,
    result: { status: 'succeeded', handle: store.operationHandle(operation.id) ?? operation.id, resources: [],
      outputs: { merged: true, merge: { number: pull.number, nodeId: created.node_id, reportedHead: pull.sha, headSha,
        mergeSha, mergedAt: pr.merged_at } }, evidenceRefs, error: null },
  });
}

export async function reconcileManagedPullRequests(store: WorkflowStore, profile: Profile, rest: GitHubRest, bridge: BridgePort,
  projectMerged: (runId: string) => Promise<void>): Promise<void> {
  for (const pull of store.pullRequests()) {
    store.deferPullRequest(pull.runId);
    if (store.managedMergeAllowed(pull.runId)) {
      try { await observeMerge(store, pull, profile, rest, bridge); }
      catch (error) {
        const code = safeError(error);
        store.workflowError(pull.runId, code === 'operation_failed' ? 'pull_request_observation_failed' : code);
      }
    }
    if (store.get('run', pull.runId).state === 'completed') {
      try { await projectMerged(pull.runId); }
      catch { /* The completion receipt is durable. The progress projection can retry on the next poll. */ }
    }
  }
}
