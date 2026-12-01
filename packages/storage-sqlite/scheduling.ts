import { canonicalPath } from './paths.ts';
import { SqliteStore } from './store.ts';
import { validated } from './validation.ts';
import { LifecycleError, managedWait, managedWaitReason } from '../core/lifecycle.ts';
import type { AuditContext, RecordOf } from '../core/lifecycle.ts';
import type { SchedulingPolicy } from '../../contracts/generated/scheduling-policy.ts';

const waitingForManagedInput = `r.state='waiting_human' AND COALESCE(json_extract(r.payload,'$.checkpoint'),'')
  IN ('${managedWait.report}','${managedWait.initialTurn}')`;

export function controlContext(context: AuditContext): AuditContext {
  if (!context || typeof context !== 'object' || Object.keys(context).some(k => !['actorId','reason','evidenceRefs'].includes(k)) ||
    typeof context.actorId !== 'string' || !context.actorId || context.actorId.length > 1024 ||
    typeof context.reason !== 'string' || !context.reason || context.reason.length > 1024 ||
    !Array.isArray(context.evidenceRefs) || !context.evidenceRefs.length || context.evidenceRefs.length > 128 ||
    context.evidenceRefs.some(ref => typeof ref !== 'string' || !ref || ref.length > 4096)) throw new LifecycleError('recovery_required');
  return structuredClone(context);
}
export class SchedulingStore extends SqliteStore {
  schedulingPolicy(): SchedulingPolicy {
    return validated('scheduling-policy', JSON.parse(String(this.db.prepare('SELECT payload FROM scheduling_policy WHERE id=1').get()!.payload)));
  }
  configureScheduling(input: Omit<SchedulingPolicy, 'development' | 'ciReview'> & Partial<Pick<SchedulingPolicy, 'development' | 'ciReview'>>, context: AuditContext): void {
    if (!input || typeof input !== 'object') throw new LifecycleError('invalid_payload');
    const policy = validated<SchedulingPolicy>('scheduling-policy', { ...input, development: input.development === undefined ? input.activeRuns : input.development, ciReview: input.ciReview === undefined ? input.activeRuns : input.ciReview });
    this.transaction(() => {
      const safe = controlContext(context);
      this.db.prepare('INSERT INTO execution_log(operation_id,at,kind,payload) VALUES (NULL,?,?,?)')
        .run(this.clock.now(), 'scheduling_policy', JSON.stringify({ policy, context: safe }));
      this.db.prepare('UPDATE scheduling_policy SET payload=? WHERE id=1').run(JSON.stringify(policy));
    });
  }
  protected unresolved(runId: string, requireFulfillment = true): boolean {
    return this.db.prepare("SELECT id,state FROM operations WHERE run_id=? AND state NOT IN ('succeeded','failed','cancelled')").all(runId)
      .some(op => op.state !== 'superseded' || requireFulfillment && !this.successorSatisfied(String(op.id))) ||
      !!this.db.prepare("SELECT 1 FROM deliveries d JOIN operations o ON o.id=d.operation_id WHERE o.run_id=? AND d.state='conflict'").get(runId);
  }
  protected liveRun(run: RecordOf<'run'>): boolean {
    return !['completed','failed','cancelled'].includes(run.state) || this.unresolved(run.id, run.state === 'completed');
  }
  private occupiedAdmissions(): number {
    return this.db.prepare(`SELECT a.run_id FROM run_admissions a JOIN runs r ON r.id=a.run_id
      WHERE a.admitted_at IS NOT NULL AND NOT (${waitingForManagedInput})`).all()
      .filter(row => this.liveRun(this.get('run', String(row.run_id)))).length;
  }
  private occupiedClass(capacityClass: 'development' | 'ciReview'): number {
    // The conflicting delivery and resource claim remain durable during a
    // managed wait. Only the scheduler's class slot can be parked.
    return Number(this.db.prepare(`SELECT count(*) AS n FROM operation_scheduling s
      JOIN operations o ON o.id=s.operation_id JOIN runs r ON r.id=o.run_id
      WHERE s.capacity_class=? AND (EXISTS
        (SELECT 1 FROM deliveries d WHERE d.operation_id=s.operation_id AND d.state='conflict') OR
        (NOT (${waitingForManagedInput}) AND EXISTS (SELECT 1 FROM claims c WHERE c.operation_id=s.operation_id AND c.active=1)))`)
      .get(capacityClass)!.n);
  }
  protected hasManagedResumeCapacity(runId: string): boolean {
    const policy = this.schedulingPolicy();
    const entry = this.db.prepare(`SELECT s.capacity_class FROM operation_scheduling s JOIN operations o ON o.id=s.operation_id
      JOIN claims c ON c.operation_id=o.id AND c.active=1 WHERE o.run_id=?`).all(runId);
    if (entry.length !== 1 || this.issuePeers(this.get('run', runId)).length) return false;
    const capacityClass = entry[0].capacity_class as 'development' | 'ciReview';
    return this.occupiedAdmissions() < policy.activeRuns && this.occupiedClass(capacityClass) < policy[capacityClass];
  }
  protected issuePeers(run: RecordOf<'run'>, request = this.get('request', run.requestId)): RecordOf<'run'>[] {
    return this.db.prepare(`SELECT r.id FROM runs r JOIN requests q ON q.id=r.request_id
      WHERE q.provider_id=? AND q.issue_id=? AND json_extract(r.payload,'$.repositoryId')=? AND r.id!=?`)
      .all(request.providerId, request.issueId, run.repositoryId, run.id)
      .map(row => this.get('run', String(row.id))).filter(other => this.liveRun(other));
  }
  protected assertWorkspaceExclusive(workspaceId: string): void {
    const workspace = this.get('workspace', workspaceId), run = this.get('run', workspace.runId);
    for (const row of this.db.prepare("SELECT id FROM workspaces WHERE id!=? AND state!='deleted'").all(workspace.id)) {
      const other = this.get('workspace', String(row.id));
      if ((other.targetId === workspace.targetId && other.locator === workspace.locator) ||
        (other.localPath !== null && workspace.localPath !== null && canonicalPath(other.localPath) === canonicalPath(workspace.localPath)) ||
        (other.branch === workspace.branch && this.get('run', other.runId).repositoryId === run.repositoryId))
        throw new LifecycleError('identity_conflict');
    }
  }
  protected reserve(operationId: string): void {
    const op = this.get('operation', operationId), run = this.get('run', op.runId);
    this.assertWorkspaceExclusive(op.workspaceId);
    if (['cleanup_pending','deleting','deleted'].includes(this.get('workspace',op.workspaceId).state)) throw new LifecycleError('effect_blocked');
    if (this.issuePeers(run).length) throw new LifecycleError('issue_busy');
    const policy = this.schedulingPolicy();
    const admission = this.db.prepare('SELECT admitted_at FROM run_admissions WHERE run_id=?').get(run.id);
    if (!admission) throw new LifecycleError('effect_blocked'); // legacy unbound records acquire no execution permission
    let occupied = this.occupiedAdmissions();
    for (const queued of this.db.prepare(`SELECT a.run_id FROM run_admissions a JOIN runs r ON r.id=a.run_id
      WHERE a.admitted_at IS NULL ORDER BY r.rowid`).all()) {
      if (occupied >= policy.activeRuns) break;
      const candidate = this.get('run', String(queued.run_id));
      if (!this.liveRun(candidate) || this.issuePeers(candidate).length) continue;
      this.db.prepare('UPDATE run_admissions SET admitted_at=? WHERE run_id=?').run(this.clock.now(), candidate.id);
      occupied++;
    }
    if (this.db.prepare('SELECT admitted_at FROM run_admissions WHERE run_id=?').get(run.id)!.admitted_at === null)
      throw new LifecycleError('capacity_wait');
    const own = this.db.prepare('SELECT 1 FROM claims WHERE operation_id=? AND active=1').get(op.id);
    if (own) return;
    if (this.db.prepare('SELECT 1 FROM claims c JOIN operations o ON o.id=c.operation_id WHERE o.run_id=? AND c.active=1').get(run.id))
      throw new LifecycleError('resource_busy');
    const entry = this.db.prepare('SELECT capacity_class FROM operation_scheduling WHERE operation_id=?').get(op.id);
    if (!entry) throw new LifecycleError('effect_blocked');
    const capacityClass = entry.capacity_class as 'development' | 'ciReview';
    if (this.occupiedClass(capacityClass) >= policy[capacityClass]) throw new LifecycleError('capacity_wait');
  }
  schedulingStatus(runId: string) {
    const run = this.get('run', runId);
    const admission = this.db.prepare('SELECT admitted_at FROM run_admissions WHERE run_id=?').get(runId);
    const parked = managedWaitReason(run) !== null;
    return { schemaVersion: '1.0' as const, runId, admittedAt: admission?.admitted_at as string | null ?? null,
      reserved: !!admission?.admitted_at && this.liveRun(run) && !parked, issueConflict: this.issuePeers(run).length > 0,
      policy: this.schedulingPolicy(), usage: {
        activeRuns: this.occupiedAdmissions(), development: this.occupiedClass('development'), ciReview: this.occupiedClass('ciReview'),
      }, activeOperations: this.db.prepare('SELECT c.operation_id FROM claims c JOIN operations o ON o.id=c.operation_id WHERE o.run_id=? AND c.active=1').all(runId).map(row => String(row.operation_id)) };
  }
}
