export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "other";

/** What one completion yields, in order. tool_calls arrives once, fully assembled, before finish. */
export type CompletionEvent =
  | { type: "text"; delta: string }
  | { type: "tool_calls"; calls: ToolCall[] }
  | { type: "finish"; reason: FinishReason };

export interface CompletionRequest {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  signal: AbortSignal;
}

/** The part of the client a turn needs, so tests can stand in for it. */
export interface CompletionClient {
  readonly model: string;
  stream(request: CompletionRequest): AsyncGenerator<CompletionEvent, void>;
}

export type AdralErrorCode =
  | "auth" | "quota" | "not_found" | "bad_request" | "rate_limit"
  | "unavailable" | "network" | "timeout" | "protocol" | "cancelled";

const MESSAGES: Record<AdralErrorCode, string> = {
  auth: "Adral didn't accept the API key. Check ADRAL_API_KEY.",
  quota: "Your Adral account is out of tokens.",
  not_found: "Adral doesn't recognise the model or address. Check ADRAL_MODEL and ADRAL_API_BASE_URL.",
  bad_request: "Adral couldn't process this request.",
  rate_limit: "Adral is receiving too many requests. Wait a moment, then try again.",
  unavailable: "Adral is unavailable right now. Try again shortly.",
  network: "Couldn't reach Adral. Check your internet connection.",
  timeout: "Adral took too long to reply.",
  protocol: "Adral's reply was incomplete or could not be understood.",
  cancelled: "Stopped.",
};

/** Fixed wording only: upstream text could echo the request, including credentials. */
export class AdralError extends Error {
  readonly code: AdralErrorCode;
  readonly status: number | null;
  constructor(code: AdralErrorCode, status: number | null = null) {
    super(MESSAGES[code]);
    this.name = "AdralError";
    this.code = code;
    this.status = status;
  }
}
