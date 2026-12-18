import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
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

export class IdempotencyJournal {
  private readonly committedHashes = new Set<string>();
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
        if (entry.status === 'committed') {
          this.committedHashes.add(entry.opHash);
        }
      } catch {
        // Ignore corrupted trailing line
      }
    }
  }

  isCommitted(opHash: string): boolean {
    return this.committedHashes.has(opHash);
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
    appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
    this.entries.push(entry);
    if (status === 'committed') {
      this.committedHashes.add(opHash);
    }
    return entry;
  }

  getSummary(boardUuid?: string): {
    totalEntries: number;
    committedCount: number;
    failedCount: number;
    committedHashes: string[];
  } {
    const filtered = boardUuid
      ? this.entries.filter((e) => e.boardUuid === boardUuid)
      : this.entries;
    const committed = filtered.filter((e) => e.status === 'committed');
    const failed = filtered.filter((e) => e.status === 'failed');
    return {
      totalEntries: filtered.length,
      committedCount: committed.length,
      failedCount: failed.length,
      committedHashes: [...new Set(committed.map((e) => e.opHash))],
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
    const opHash = computeStepHash(boardUuid, call.stepKey, {
      toolName: call.toolName,
      args: call.args,
    });

    if (journal.isCommitted(opHash)) {
      skippedCount++;
      continue;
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
