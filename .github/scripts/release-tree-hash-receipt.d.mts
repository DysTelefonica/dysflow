export declare const RECEIPT_SCHEMA_VERSION: string;
export declare const TRUSTED_E2E_WORKFLOW_PATH: string;

export declare function computeExecutableTreeHash(repoRoot?: string): string;

export interface ReleaseE2eReceipt {
  schemaVersion: string;
  executableTreeHash: string;
  commitSha: string;
  repository: string;
  workflowPath: string;
  workflowRunId: number;
  workflowRunAttempt?: number;
  headBranch?: string;
  conclusion: string;
  createdAt?: string;
}

export interface WorkflowRunProvenance {
  id: number;
  path: string;
  headBranch: string;
  status: string;
  conclusion: string;
  event?: string;
}

export interface ReceiptVerificationResult {
  valid: boolean;
  reason?: string;
  executableTreeHash?: string;
  workflowRunId?: number;
  commitSha?: string;
}

export declare function verifyReleaseE2eReceipt(input: {
  receipt: Partial<ReleaseE2eReceipt> | null | undefined;
  expectedTreeHash: string;
  expectedRepository: string;
  trustedWorkflowPath?: string;
  runMetadata: Partial<WorkflowRunProvenance> | null | undefined;
}): ReceiptVerificationResult;
