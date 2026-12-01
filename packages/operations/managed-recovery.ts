import { join } from 'node:path';
import { digest } from '../configuration/json.ts';
import { safeError } from '../core/diagnostics.ts';
import type { WorkflowStore } from '../storage-sqlite/workflows.ts';
import type { BridgePort } from './bridge.ts';

export async function reconcileManagedSessions(store: WorkflowStore, sourceRoot: string, bridge: BridgePort): Promise<void> {
  await Promise.all(store.managedRecoveryDue().map(async runId => {
    try {
      const check = store.beginManagedRecovery(runId);
      if (!check) return;
      const receipt = store.workspaceReceipt(runId), path = join(sourceRoot, receipt.locator, 'source');
      const result = await bridge.call({ schemaVersion: '1.0', method: 'recover-observe', sessionId: check.sessionId,
        binding: { runId, workspaceId: check.workspaceId, path, receiptDigest: digest(receipt),
          ...(check.path === path ? {} : { workingPath: check.path }) },
        parameters: { requestDigest: check.requestDigest },
      });
      store.finishManagedRecovery(check, result);
    } catch (error) {
      const code = safeError(error);
      store.workflowError(runId, code === 'operation_failed' ? 'observation_unavailable' : code);
    }
  }));
}
