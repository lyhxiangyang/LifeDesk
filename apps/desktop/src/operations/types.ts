import type {
  BatchResult,
  ConfirmRequest,
  DesktopError,
  TextRange,
  VaultError,
  VaultInfo,
} from '../bridge';

export interface OperationError extends DesktopError {
  path?: string | null;
  partialDir?: string | null;
}

export type ImportPhase = 'scan' | 'analyze' | 'copy' | 'verify' | 'publish';
export interface ImportProgress {
  phase: ImportPhase;
  completed: number;
  total: number | null;
}
export interface ImportDiagnostic {
  path: string;
  reason: string;
  range: TextRange | null;
}
export interface ImportSummary {
  sourceFiles: number;
  copiedFiles: number;
  notes: number;
  skipped: number;
  convertedLinks: number;
  sourceBytes: number;
  requiredBytes: number;
  availableBytes: number;
}
export interface ImportReport {
  summary: ImportSummary;
  diagnostics: ImportDiagnostic[];
}
export interface ImportPreview {
  id: string;
  sourceName: string;
  folderName: string;
  destination: string;
  report: ImportReport;
}
export interface ImportResult {
  vault: VaultInfo | null;
  report: ImportReport;
  destination: string;
  warnings: string[];
}
export interface ImportOptions {
  onProgress?: (progress: ImportProgress) => void;
  signal?: AbortSignal;
}

export interface MaintenanceIssue {
  path: string;
  error: VaultError;
}
export interface RenamePreview {
  id: string;
  version: string;
  vaultId: string;
  noteId: string;
  oldPath: string;
  newPath: string;
  items: RenameImpact[];
  blockers: MaintenanceIssue[];
}
export interface RenameImpact {
  path: string;
  noteId: string;
  changes: number;
  draft: boolean;
  before: string;
  after: string;
}
export interface ImageRegistration {
  registered: string[];
  skipped: MaintenanceIssue[];
}
export interface CleanupPreview {
  id: string;
  version: string;
  vaultId: string;
  candidates: ManagedImage[];
  retained: MaintenanceIssue[];
  blockers: MaintenanceIssue[];
}
export interface ManagedImage {
  path: string;
  origin: 'import' | 'paste';
  bytes: number;
}
export interface CleanupResult {
  id: string;
  vaultId: string;
  operationId: string;
  items: CleanupItem[];
}
export interface CleanupItem {
  path: string;
  status: 'recycled' | 'retained' | 'review';
  error: VaultError | null;
  recycleName: string | null;
}

export interface OperationsApi {
  planImport(folderName: string, options?: ImportOptions): Promise<ImportPreview | null>;
  executeImport(planId: string, options?: ImportOptions): Promise<ImportResult>;
  discardImport(planId: string): Promise<void>;
  importReports(): Promise<ImportResult[]>;
  previewRename(vaultId: string, noteId: string, newName: string): Promise<RenamePreview>;
  previewRenameRecovery(batchId: string): Promise<RenamePreview>;
  confirmRename(previewId: string, version: string, operationId: string): Promise<BatchResult>;
  previewImageCleanup(vaultId: string): Promise<CleanupPreview>;
  confirmImageCleanup(request: ConfirmRequest): Promise<CleanupResult>;
  cleanupHistory(vaultId: string): Promise<CleanupResult[]>;
  restoreInterruptedImage(cleanupId: string, path: string): Promise<void>;
}
