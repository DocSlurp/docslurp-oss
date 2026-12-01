import { ApplicationFailure, condition, defineQuery, defineSignal, defineUpdate, executeChild, proxyActivities, setHandler, workflowInfo } from "@temporalio/workflow";

const activity = proxyActivities<{ roundTrip(value: string): Promise<string> }>({
  startToCloseTimeout: "10 seconds", heartbeatTimeout: "2 seconds", retry: { maximumAttempts: 2, initialInterval: "50 milliseconds" },
});

export async function mixedPayloads(input: string): Promise<string[]> {
  const signals: string[] = [];
  setHandler(defineSignal<[string]>("add"), (value) => { signals.push(value); });
  setHandler(defineQuery<string, [string]>("echo"), (value) => value);
  setHandler(defineUpdate<string, [string]>("echo"), (value) => value);
  await condition(() => signals.length === 2);
  return [input, ...(await Promise.all(signals.map(value => activity.roundTrip(value))))];
}

export async function taskLatency(value: string): Promise<string> {
  return activity.roundTrip(value);
}

export async function failWithDetails(): Promise<void> {
  throw ApplicationFailure.create({ message: "synthetic workflow failure", details: ["synthetic failure detail"] });
}


export async function childRoundTrip(value: string): Promise<string> {
  return executeChild(taskLatency, { workflowId: `${workflowInfo().workflowId}-child`, args: [value] });
}

export async function childFailure(): Promise<void> {
  await executeChild(failWithDetails, { workflowId: `${workflowInfo().workflowId}-child` });
}
