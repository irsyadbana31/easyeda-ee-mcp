import {
  parseBlueprint,
  type LayoutResult,
  type PinContract,
  type SchematicBlueprint,
  type VerificationDiagnostic,
  type VerificationReport,
} from '@easyeda-ee-mcp/shared';
import { layoutSchematic } from '@easyeda-ee-mcp/ee-layout';
import { runErcRules } from './ercRules.js';
import { runEeAssertions } from './eeAssertions.js';
import { runLayoutLint } from './layoutLint.js';
import { runPinContractChecks } from './pinContract.js';

export interface VerifyOptions {
  layout?: LayoutResult;
  includeLayoutLint?: boolean;
  pinContracts?: PinContract[];
}

export function verifySchematic(
  input: SchematicBlueprint,
  options: VerifyOptions = {},
): VerificationReport {
  const bp = parseBlueprint(input);
  const diagnostics: VerificationDiagnostic[] = [];
  const checksRun: string[] = ['erc_rules', 'ee_assertions'];

  diagnostics.push(...runErcRules(bp));
  diagnostics.push(...runEeAssertions(bp));

  if (options.pinContracts && options.pinContracts.length > 0) {
    checksRun.push('pin_contract');
    diagnostics.push(...runPinContractChecks(bp, options.pinContracts));
  }

  if (options.includeLayoutLint !== false) {
    checksRun.push('layout_lint');
    const layout = options.layout ?? layoutSchematic(bp);
    diagnostics.push(...runLayoutLint(layout));
  }

  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;
  const infoCount = diagnostics.filter((d) => d.severity === 'info').length;

  return {
    summary: {
      passed: errorCount === 0,
      errorCount,
      warningCount,
      infoCount,
      checksRun,
    },
    diagnostics,
  };
}

export function formatVerificationReport(report: VerificationReport): string {
  const { summary, diagnostics } = report;
  const status = summary.passed ? 'PASS' : 'FAIL';
  const lines = [
    `[${status}] Errors: ${summary.errorCount}, Warnings: ${summary.warningCount}, Info: ${summary.infoCount}`,
    `Checks: ${summary.checksRun.join(', ')}`,
  ];

  for (const d of diagnostics) {
    lines.push(`- [${d.severity.toUpperCase()}] ${d.code}: ${d.message}`);
    if (d.suggestion) {
      lines.push(`  Suggestion: ${d.suggestion}`);
    }
  }

  return lines.join('\n');
}
