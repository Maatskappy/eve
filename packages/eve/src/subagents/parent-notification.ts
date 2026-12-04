import { ChannelKey } from "#runtime/sessions/runtime-context-keys.js";
import { parseSessionCallback } from "#channel/session-callback.js";
import type { TurnCaller } from "#channel/types.js";
import type { RuntimeSubagentChildResult } from "#shared/action-types.js";
import {
  ActiveCallbackCallKey,
  SessionCallbackDataKey,
  SessionCallbackKey,
} from "#context/keys.js";
import {
  isSubagentAdapterState,
  SUBAGENT_ADAPTER_KIND,
  type SubagentAdapterState,
} from "#subagents/adapter-state.js";
import { resolveLocalInitialTurnCaller } from "#subagents/initial-caller.js";
import { isHookNotFound } from "#shared/run-errors.js";
import { createLogger } from "#internal/logging.js";
import type { AgentTurnOutcome } from "#shared/agent-turn-outcome.js";
import { toErrorMessage } from "#shared/errors.js";
import { parseJsonValue, type JsonValue } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import { postSessionCallbackRequest } from "#execution/session-callback-request.js";
import {
  REMOTE_CALLBACK_NOT_PENDING,
  REMOTE_CALLBACK_NOT_PENDING_MESSAGE,
} from "#protocol/remote-agent-protocol.js";

const log = createLogger("execution.delegated-parent-notification");

type CallbackDeliveryOutcome = "acknowledged" | "not-pending";
type TurnCallerNotificationOutcome = CallbackDeliveryOutcome | "not-callback";

/** Error code for a delegated agent whose execution threw. */
const SUBAGENT_EXECUTION_FAILED = "SUBAGENT_EXECUTION_FAILED";

export interface SettledTurnNotification {
  readonly output: unknown;
  readonly isError?: boolean;
  readonly usage?: TokenUsage;
}

const ZERO_TOKEN_USAGE: TokenUsage = {
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
};

export async function notifyTurnCallerStep(input: {
  readonly caller: TurnCaller | undefined;
  readonly lifecycle: AgentTurnOutcome["kind"];
  readonly sessionId: string;
  readonly settled: SettledTurnNotification;
  /** Authored data the turn committed for this call; see `setCallbackData`. */
  readonly applicationData?: JsonValue;
}): Promise<TurnCallerNotificationOutcome> {
  "use step";

  if (input.caller === undefined) {
    return "not-callback";
  }

  const result = createSettledTurnResult({
    caller: input.caller,
    lifecycle: input.lifecycle,
    sessionId: input.sessionId,
    settled: input.settled,
  });

  if (input.caller.replyTo.kind === "callback") {
    return await postSettledTurnCallback({
      applicationData: input.applicationData,
      result,
      sessionId: input.sessionId,
      url: input.caller.replyTo.url,
    });
  }

  await resumeSettledTurnHook(input.caller.replyTo.token, result);
  return "not-callback";
}

export async function notifyCancelledTaskCallerStep(input: {
  readonly caller: TurnCaller;
  readonly lifecycle?: AgentTurnOutcome["kind"];
  readonly sessionId: string;
  readonly usage?: TokenUsage;
  readonly applicationData?: JsonValue;
}): Promise<TurnCallerNotificationOutcome> {
  "use step";

  const usageDelta = input.usage ?? ZERO_TOKEN_USAGE;
  const error = {
    code: SUBAGENT_EXECUTION_FAILED,
    message: "The agent invocation was cancelled.",
  };
  const base: RuntimeSubagentChildResult = {
    callId: input.caller.callId,
    isError: true,
    kind: "subagent-result",
    origin: "child",
    outcome: {
      kind: input.lifecycle ?? "parked",
      result: { kind: "cancelled" },
      usageDelta,
    },
    output: error,
    ...(input.caller.replyId !== undefined && { replyId: input.caller.replyId }),
    subagentName: input.caller.subagentName,
  };
  const result = input.usage === undefined ? base : { ...base, usage: input.usage };
  if (input.caller.replyTo.kind === "callback") {
    return await postSettledTurnCallback({
      applicationData: input.applicationData,
      result,
      sessionId: input.sessionId,
      url: input.caller.replyTo.url,
    });
  }
  await resumeSettledTurnHook(input.caller.replyTo.token, result);
  return "not-callback";
}

function createSettledTurnResult(input: {
  readonly caller: TurnCaller;
  readonly lifecycle: AgentTurnOutcome["kind"];
  readonly sessionId: string;
  readonly settled: SettledTurnNotification;
}): RuntimeSubagentChildResult {
  const usageDelta = input.settled.usage ?? ZERO_TOKEN_USAGE;

  if (input.settled.isError === true) {
    const error = {
      code: SUBAGENT_EXECUTION_FAILED,
      message: toErrorMessage(input.settled.output),
    };
    return {
      callId: input.caller.callId,
      isError: true,
      kind: "subagent-result",
      origin: "child",
      outcome: {
        kind: input.lifecycle,
        result: { error, kind: "failed" },
        usageDelta,
      },
      output: error,
      ...(input.caller.replyId !== undefined && { replyId: input.caller.replyId }),
      subagentName: input.caller.subagentName,
    };
  }

  const output = parseJsonValue(input.settled.output);
  const result: RuntimeSubagentChildResult = {
    callId: input.caller.callId,
    kind: "subagent-result",
    origin: "child",
    outcome: {
      kind: input.lifecycle,
      result: { kind: "succeeded", output },
      usageDelta,
    },
    output,
    ...(input.caller.replyId !== undefined && { replyId: input.caller.replyId }),
    subagentName: input.caller.subagentName,
  };
  return input.settled.usage === undefined ? result : { ...result, usage: input.settled.usage };
}

export async function resolveInitialTurnCallerStep(input: {
  readonly serializedContext: Record<string, unknown>;
}): Promise<TurnCaller | undefined> {
  "use step";

  const callbackValue = input.serializedContext[SessionCallbackKey.name];
  if (callbackValue !== undefined) {
    const parsed = parseSessionCallback(callbackValue);
    if (!parsed.ok) {
      throw new Error("Serialized session callback is invalid.", {
        cause: parsed.cause,
      });
    }
    return {
      callId: parsed.callback.callId,
      replyTo: {
        kind: "callback",
        token: parsed.callback.token,
        url: parsed.callback.url,
      },
      subagentName: parsed.callback.subagentName,
    };
  }

  return resolveLocalInitialTurnCaller(input.serializedContext);
}

export function bindTurnCallerContext(
  caller: TurnCaller | undefined,
  serializedContext: Record<string, unknown>,
): Record<string, unknown> {
  if (caller === undefined) return serializedContext;
  if (caller.replyTo.kind === "callback") {
    const callback = {
      callId: caller.callId,
      subagentName: caller.subagentName,
      token: caller.replyTo.token,
      url: caller.replyTo.url,
    };
    return { ...serializedContext, [SessionCallbackKey.name]: callback };
  }

  const adapter = serializedContext[ChannelKey.name];
  if (
    adapter === null ||
    typeof adapter !== "object" ||
    Reflect.get(adapter, "kind") !== SUBAGENT_ADAPTER_KIND ||
    !isSubagentAdapterState(Reflect.get(adapter, "state"))
  ) {
    throw new Error("Delegated local turn is missing its subagent adapter binding.");
  }
  const { replyId: _previousReplyId, ...restState } = Reflect.get(
    adapter,
    "state",
  ) as SubagentAdapterState;
  const nextState: SubagentAdapterState = {
    ...restState,
    callId: caller.callId,
    ...(caller.replyId !== undefined && { replyId: caller.replyId }),
    parentContinuationToken: caller.replyTo.token,
    subagentName: caller.subagentName,
  };
  return {
    ...serializedContext,
    [ChannelKey.name]: {
      ...adapter,
      state: nextState,
    },
  };
}

/**
 * Binds the caller a run of a turn answers, as its first step. A report set for an earlier call
 * is dropped, and only a caller reached by callback can receive a new one.
 */
export function bindTurnRunCaller(
  caller: TurnCaller | undefined,
  serializedContext: Record<string, unknown>,
): Record<string, unknown> {
  const {
    [SessionCallbackDataKey.name]: _report,
    [ActiveCallbackCallKey.name]: _call,
    ...rest
  } = serializedContext;
  const bound = bindTurnCallerContext(caller, rest);
  return caller?.replyTo.kind === "callback"
    ? { ...bound, [ActiveCallbackCallKey.name]: caller.callId }
    : bound;
}

async function postSettledTurnCallback(input: {
  readonly result: RuntimeSubagentChildResult;
  readonly sessionId: string;
  readonly url: string;
  readonly applicationData?: JsonValue;
}): Promise<CallbackDeliveryOutcome> {
  const failed = input.result.isError === true;
  const payload: Record<string, unknown> = {
    callId: input.result.callId,
    kind: failed ? "turn.failed" : "turn.completed",
    outcome: input.result.outcome,
    sessionId: input.sessionId,
    subagentName: input.result.subagentName,
  };
  if (failed) payload.error = input.result.output;
  else payload.output = input.result.output;
  if (input.applicationData !== undefined) payload.applicationData = input.applicationData;
  return await postCallbackPayload({ payload, url: input.url });
}

export const NOT_PENDING_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 4000];

async function postCallbackPayload(input: {
  readonly payload: unknown;
  readonly url: string;
}): Promise<CallbackDeliveryOutcome> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await postSessionCallbackRequest({
      body: input.payload,
      url: input.url,
    });
    if (response.ok) return "acknowledged";
    if (!(await isCallbackNotPending(response))) {
      throw new Error(`Turn callback failed with HTTP ${response.status}.`);
    }
    const delay = NOT_PENDING_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) {
      log.warn("turn caller no longer waits for this result", {
        kind: Reflect.get(input.payload as object, "kind"),
      });
      return "not-pending";
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

async function isCallbackNotPending(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  const body: unknown = await response.json().catch(() => undefined);
  if (body === null || typeof body !== "object") return false;
  return (
    Reflect.get(body, "code") === REMOTE_CALLBACK_NOT_PENDING ||
    Reflect.get(body, "error") === REMOTE_CALLBACK_NOT_PENDING_MESSAGE
  );
}

async function resumeSettledTurnHook(
  token: string,
  result: RuntimeSubagentChildResult,
): Promise<void> {
  try {
    await resumeRoutedHook(token, {
      kind: "runtime-action-result",
      results: [result],
    });
  } catch (error) {
    if (!isHookNotFound(error)) {
      throw error;
    }

    log.warn("turn caller hook no longer exists", {
      callId: result.callId,
    });
  }
}
