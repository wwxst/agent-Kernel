/**
 * 已准入工具批次的执行协调。Agent 保留预算、消息写入、统计与停止原因的决定权；
 * Registry 保留单次调用的校验、Hook 和执行。第一步保持串行语义（ADR-0003），
 * 后续在该边界内增加有界并发，而不是在 Agent 中再造一套循环。
 */
import { ProcessCleanupError } from "../protocol/errors.ts";
import type { ToolCall, ToolExecutionResult } from "../protocol/types.ts";
import type { ToolRegistry } from "./tool-registry.ts";

interface BatchCallbacks {
  beforeCall(call: ToolCall, index: number): void;
  onResult(call: ToolCall, outcome: ToolExecutionResult, cleanupUnverified: boolean): void;
}

interface BatchOutcome {
  results: ToolExecutionResult[];
  cleanupUnverifiedAt?: number;
}

export class ToolExecutor {
  private readonly registry: ToolRegistry;

  constructor(registry: ToolRegistry) {
    this.registry = registry;
  }

  async executeBatch(
    calls: readonly ToolCall[],
    callbacks: BatchCallbacks,
    signal?: AbortSignal,
  ): Promise<BatchOutcome> {
    const results: ToolExecutionResult[] = [];
    for (let index = 0; index < calls.length; index++) {
      const call = calls[index];
      callbacks.beforeCall(call, index);
      let outcome: ToolExecutionResult;
      let cleanupUnverified = false;
      try {
        outcome = await this.registry.executeWithStatus(call, signal);
      } catch (error) {
        if (!(error instanceof ProcessCleanupError)) throw error;
        cleanupUnverified = true;
        outcome = { content: `ERROR: ${error.message}`, isError: true };
      }
      callbacks.onResult(call, outcome, cleanupUnverified);
      results.push(outcome);
      if (cleanupUnverified) return { results, cleanupUnverifiedAt: index };
    }
    return { results };
  }
}
