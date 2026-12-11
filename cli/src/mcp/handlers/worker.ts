// Native MCP `worker` tool handler sharing the same `herdr-core` session and worker service
// as Knowns Desktop App and `knowns worker` CLI.
import {
  computeWorkerCounts,
  detectWorkerAgents,
  filterAndSortWorkers,
  getWorkerDetail,
  HerdrCoreRunner,
  loadWorkerPreferences,
  removeProjectWorker,
  startProjectWorker,
  type WorkerRunner,
} from "../../workers/index.ts";
import { boolArg, errMsg, intArg, noProjectError, stringArg, stringSliceArg } from "../args.ts";
import { marshalIndent } from "../gojson.ts";
import type { McpState } from "../state.ts";
import {
  argsOf,
  type CallToolRequest,
  type CallToolResult,
  errorResult,
  requireString,
  textResult,
} from "../tool.ts";

async function withRunner(
  state: McpState,
  fn: (runner: WorkerRunner) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  const owned = !state.workerRunner;
  const runner = state.workerRunner ?? new HerdrCoreRunner();
  try {
    return await fn(runner);
  } catch (e) {
    return errorResult(errMsg(e));
  } finally {
    if (owned) runner.close();
  }
}

export async function handle(
  state: McpState,
  _ctx: { signal?: AbortSignal },
  req: CallToolRequest,
): Promise<CallToolResult> {
  const a = requireString(req, "action");
  if (!a.ok) return errorResult("action is required");
  switch (a.value) {
    case "status":
      return workerStatus(state);
    case "agents":
      return workerAgents();
    case "list":
      return workerList(state, req);
    case "get":
      return workerGet(state, req);
    case "read":
      return workerRead(state, req);
    case "start":
      return workerStart(state, req);
    case "send":
      return workerSend(state, req);
    case "keys":
      return workerKeys(state, req);
    case "interrupt":
      return workerInterrupt(state, req);
    case "stop":
      return workerStop(state, req);
    case "remove":
      return workerRemove(state, req);
    default:
      return errorResult(`unknown worker action: ${a.value}`);
  }
}

async function workerStatus(state: McpState): Promise<CallToolResult> {
  return withRunner(state, async (runner) => {
    const status = await runner.status();
    const preferences = loadWorkerPreferences();
    return textResult(marshalIndent({ ...status, preferences }));
  });
}

function workerAgents(): CallToolResult {
  const agents = detectWorkerAgents();
  return textResult(marshalIndent({ agents }));
}

async function workerList(state: McpState, req: CallToolRequest): Promise<CallToolResult> {
  const args = argsOf(req);
  const includeFinished = args.includeFinished !== false;
  const [taskId] = stringArg(args, "taskId");

  return withRunner(state, async (runner) => {
    const all = await runner.list({ includeFinished });
    const workers = filterAndSortWorkers(all, {
      includeFinished,
      taskId: taskId.trim() || undefined,
    });
    return textResult(
      marshalIndent({
        workers,
        counts: computeWorkerCounts(workers),
      }),
    );
  });
}

async function workerGet(state: McpState, req: CallToolRequest): Promise<CallToolResult> {
  const id = requireString(req, "workerId");
  if (!id.ok) return errorResult("workerId is required");
  const args = argsOf(req);
  const [linesVal, hasLines] = intArg(args, "lines");
  const lines = hasLines && linesVal >= 0 ? linesVal : 200;

  return withRunner(state, async (runner) => {
    const detail = await getWorkerDetail(runner, id.value.trim(), lines);
    return textResult(marshalIndent(detail));
  });
}

async function workerRead(state: McpState, req: CallToolRequest): Promise<CallToolResult> {
  const id = requireString(req, "workerId");
  if (!id.ok) return errorResult("workerId is required");
  const args = argsOf(req);
  const [linesVal, hasLines] = intArg(args, "lines");
  const lines = hasLines && linesVal >= 0 ? linesVal : 200;

  return withRunner(state, async (runner) => {
    const result = await runner.read(id.value.trim(), lines);
    return textResult(marshalIndent(result));
  });
}

async function workerStart(state: McpState, req: CallToolRequest): Promise<CallToolResult> {
  const project = state.getProject();
  if (!project) return noProjectError();

  const args = argsOf(req);
  const [taskId] = stringArg(args, "taskId");
  const [specPath] = stringArg(args, "specPath");
  const [agent] = stringArg(args, "agent");
  const [model] = stringArg(args, "model");
  const [mode] = stringArg(args, "mode");
  const [prompt] = stringArg(args, "prompt");
  const [customCommand] = stringArg(args, "customCommand");
  const autoApprove = typeof args.autoApprove === "boolean" ? args.autoApprove : undefined;
  const assignTask = typeof args.assignTask === "boolean" ? args.assignTask : undefined;

  return withRunner(state, async (runner) => {
    const result = await startProjectWorker({
      runner,
      storage: project.storage,
      taskId: taskId.trim() || undefined,
      specPath: specPath.trim() || undefined,
      agent: agent.trim() || undefined,
      model: model.trim() || undefined,
      mode: mode.trim() || undefined,
      autoApprove,
      assignTask,
      prompt: prompt || undefined,
      customCommand: customCommand.trim() || undefined,
    });
    return textResult(marshalIndent(result));
  });
}

async function workerSend(state: McpState, req: CallToolRequest): Promise<CallToolResult> {
  const id = requireString(req, "workerId");
  if (!id.ok) return errorResult("workerId is required");
  const text = requireString(req, "text");
  if (!text.ok) return errorResult("text is required");

  return withRunner(state, async (runner) => {
    const result = await runner.send(id.value.trim(), text.value);
    return textResult(marshalIndent({ ok: true, workerId: id.value.trim(), ...result }));
  });
}

async function workerKeys(state: McpState, req: CallToolRequest): Promise<CallToolResult> {
  const id = requireString(req, "workerId");
  if (!id.ok) return errorResult("workerId is required");
  const [keys, ok] = stringSliceArg(argsOf(req), "keys");
  const cleanKeys = keys.map((k) => k.trim()).filter((k) => k !== "");
  if (!ok || cleanKeys.length === 0) {
    return errorResult("keys must be a non-empty array of strings");
  }

  return withRunner(state, async (runner) => {
    const result = await runner.keys(id.value.trim(), cleanKeys);
    return textResult(
      marshalIndent({ ok: true, workerId: id.value.trim(), keys: cleanKeys, ...result }),
    );
  });
}

async function workerInterrupt(state: McpState, req: CallToolRequest): Promise<CallToolResult> {
  const id = requireString(req, "workerId");
  if (!id.ok) return errorResult("workerId is required");

  return withRunner(state, async (runner) => {
    const result = await runner.interrupt(id.value.trim());
    return textResult(marshalIndent({ ok: true, workerId: id.value.trim(), ...result }));
  });
}

async function workerStop(state: McpState, req: CallToolRequest): Promise<CallToolResult> {
  const id = requireString(req, "workerId");
  if (!id.ok) return errorResult("workerId is required");

  return withRunner(state, async (runner) => {
    const worker = await runner.stop(id.value.trim());
    return textResult(marshalIndent({ worker }));
  });
}

async function workerRemove(state: McpState, req: CallToolRequest): Promise<CallToolResult> {
  const id = requireString(req, "workerId");
  if (!id.ok) return errorResult("workerId is required");
  const args = argsOf(req);
  const removeWorktree = boolArg(args, "removeWorktree");
  const force = boolArg(args, "force");
  const dryRun = boolArg(args, "dryRun");

  return withRunner(state, async (runner) => {
    if (dryRun) {
      const worker = await runner.get(id.value.trim());
      if (!worker) return errorResult("worker not found");
      return textResult(
        marshalIndent({
          dryRun: true,
          workerId: id.value.trim(),
          removeWorktree,
          force,
          worker,
        }),
      );
    }
    const result = await removeProjectWorker(runner, id.value.trim(), { removeWorktree, force });
    return textResult(marshalIndent(result));
  });
}
