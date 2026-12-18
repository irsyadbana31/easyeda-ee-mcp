import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import type { CompiledOaslanankaCall } from './patchSimulator.js';

export type JournalEntryStatus = 'started' | 'committed' | 'failed';

export interface JournalEntry {
  timestamp: string;
  boardUuid: string;
  stepKey: string;
  opHash: string;
  status: JournalEntryStatus;
  detail?: string;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function computeStepHash(
  boardUuid: string,
  stepKey: string,
  payload: unknown,
): string {
  return createHash('sha256')
    .update(`${boardUuid}::${stepKey}::${canonicalJson(payload)}`)
    .digest('hex');
}

export function computeCompiledCallHash(
  boardUuid: string,
  stepKey: string,
  toolName: string,
  args: Record<string, unknown>,
): string {
  return computeStepHash(boardUuid, stepKey, { toolName, args });
}

const IDEMPOTENT_REPLAY_TOOLS = new Set([
  'easyeda_pcb_place_batch',
  'easyeda_pcb_modify_component',
  'easyeda_schematic_modify_primitive',
  'easyeda_pcb_import_from_schematic',
]);

export class IdempotencyJournal {
  private readonly committedHashes = new Set<string>();
  private readonly inDoubtHashes = new Set<string>();
  private readonly entries: JournalEntry[] = [];

  constructor(private readonly filePath: string) {
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    const raw = readFileSync(this.filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed) as JournalEntry;
        this.entries.push(entry);
        if (entry.status === 'started') {
          this.inDoubtHashes.add(entry.opHash);
        } else if (entry.status === 'committed') {
          this.committedHashes.add(entry.opHash);
          this.inDoubtHashes.delete(entry.opHash);
        } else if (entry.status === 'failed') {
          this.inDoubtHashes.delete(entry.opHash);
        }
      } catch {
        // Ignore corrupted trailing line
      }
    }
  }

  isCommitted(opHash: string): boolean {
    return this.committedHashes.has(opHash);
  }

  isInDoubt(opHash: string): boolean {
    return this.inDoubtHashes.has(opHash);
  }

  record(
    boardUuid: string,
    stepKey: string,
    opHash: string,
    status: JournalEntryStatus,
    detail?: string,
  ): JournalEntry {
    const entry: JournalEntry = {
      timestamp: new Date().toISOString(),
      boardUuid,
      stepKey,
      opHash,
      status,
      ...(detail ? { detail } : {}),
    };
    mkdirSync(dirname(this.filePath), { recursive: true });
    const fd = openSync(this.filePath, 'a');
    try {
      writeSync(fd, `${JSON.stringify(entry)}\n`, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.entries.push(entry);
    if (status === 'started') {
      this.inDoubtHashes.add(opHash);
    } else if (status === 'committed') {
      this.committedHashes.add(opHash);
      this.inDoubtHashes.delete(opHash);
    } else if (status === 'failed') {
      this.inDoubtHashes.delete(opHash);
    }
    return entry;
  }

  getSummary(boardUuid?: string): {
    totalEntries: number;
    committedCount: number;
    failedCount: number;
    inDoubtCount: number;
    committedHashes: string[];
    inDoubtHashes: string[];
  } {
    const filtered = boardUuid
      ? this.entries.filter((e) => e.boardUuid === boardUuid)
      : this.entries;
    const committed = filtered.filter((e) => e.status === 'committed');
    const failed = filtered.filter((e) => e.status === 'failed');
    const inDoubtForBoard = [...this.inDoubtHashes].filter((h) =>
      filtered.some((e) => e.opHash === h),
    );
    return {
      totalEntries: filtered.length,
      committedCount: committed.length,
      failedCount: failed.length,
      inDoubtCount: inDoubtForBoard.length,
      committedHashes: [...new Set(committed.map((e) => e.opHash))],
      inDoubtHashes: inDoubtForBoard,
    };
  }
}

export interface BatchExecutionResult {
  completedCount: number;
  skippedCount: number;
  failedStep?: {
    stepIndex: number;
    stepKey: string;
    error: string;
  };
}

export async function executeBatchIdempotent(
  boardUuid: string,
  calls: CompiledOaslanankaCall[],
  journal: IdempotencyJournal,
  runner: (call: CompiledOaslanankaCall) => Promise<void>,
): Promise<BatchExecutionResult> {
  let completedCount = 0;
  let skippedCount = 0;

  for (const call of calls) {
    const opHash = computeCompiledCallHash(
      boardUuid,
      call.stepKey,
      call.toolName,
      call.args,
    );

    if (journal.isCommitted(opHash)) {
      skippedCount++;
      continue;
    }

    if (journal.isInDoubt(opHash) && !IDEMPOTENT_REPLAY_TOOLS.has(call.toolName)) {
      return {
        completedCount,
        skippedCount,
        failedStep: {
          stepIndex: call.stepIndex,
          stepKey: call.stepKey,
          error: `STEP_IN_DOUBT_NEEDS_INSPECTION: Previous non-idempotent call "${call.toolName}" started without commit/fail; inspect EasyEDA before replaying.`,
        },
      };
    }

    journal.record(boardUuid, call.stepKey, opHash, 'started');
    try {
      await runner(call);
      journal.record(boardUuid, call.stepKey, opHash, 'committed');
      completedCount++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      journal.record(boardUuid, call.stepKey, opHash, 'failed', msg);
      return {
        completedCount,
        skippedCount,
        failedStep: {
          stepIndex: call.stepIndex,
          stepKey: call.stepKey,
          error: msg,
        },
      };
    }
  }

  return { completedCount, skippedCount };
}
