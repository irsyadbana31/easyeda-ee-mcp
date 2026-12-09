export type DiagnosticSeverity = 'error' | 'warning' | 'info';

export type DiagnosticCategory =
  | 'connectivity'
  | 'power'
  | 'erc'
  | 'assertion'
  | 'layout';

export interface VerificationDiagnostic {
  code: string;
  severity: DiagnosticSeverity;
  category: DiagnosticCategory;
  message: string;
  refs?: string[];
  nets?: string[];
  suggestion?: string;
}

export interface VerificationSummary {
  passed: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  checksRun: string[];
}

export interface VerificationReport {
  summary: VerificationSummary;
  diagnostics: VerificationDiagnostic[];
}
