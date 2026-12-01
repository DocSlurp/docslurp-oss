import type { LogLevel, LogMetadata } from "@temporalio/common";
import { DefaultLogger, Worker } from "@temporalio/worker";
import { withoutTemporalClaimWrites } from "@docslurp/shared/temporal-payload";

/**
 * In SDK 1.25, codecs run when replay regenerates commands. Use the activation
 * boundary so neither a live cache miss nor a standalone replay uploads those
 * commands' payloads again. Decoding recorded claims still uses the object store.
 */
export class TemporalPayloadWorker extends Worker {
  protected override handleActivation(...args: Parameters<Worker["handleActivation"]>): ReturnType<Worker["handleActivation"]> {
    if (this.isReplayWorker || args[1].activation.isReplaying) {
      return withoutTemporalClaimWrites(() => super.handleActivation(...args));
    }
    return super.handleActivation(...args);
  }
}


/** The SDK normally includes the raw task and error in activity decode logs. */
export class TemporalPayloadLogger extends DefaultLogger {
  override log(level: LogLevel, message: string, meta?: LogMetadata): void {
    if (message.startsWith("Error while processing ActivityTask.start:")) {
      const { task: _task, taskEncoded: _taskEncoded, error: _error, ...safe } = meta ?? {};
      super.log(level, "Error while processing ActivityTask.start. Task payload withheld", safe);
    } else {
      super.log(level, message, meta);
    }
  }
}
