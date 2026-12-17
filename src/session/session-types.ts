import type { NestedToolCallRecord } from '@earendil-works/pi-ai';
import type { ThinkingLevel } from '../types';

export interface SessionMetadata {
	id: string;
	title: string;
	providerId: string;
	modelId: string;
	thinkingLevel?: ThinkingLevel;
	createdAt: string;
	updatedAt: string;
	/**
	 * A sub-agent's session: the conversation that started it, the spawn_agent call, the agent
	 * definition it runs as and the title the main agent gave the run.
	 */
	parentId?: string;
	parentCallId?: string;
	agentType?: string;
	agentTitle?: string;
}

export interface SessionSummary extends SessionMetadata {
	messageCount: number;
	path: string;
}

export interface StoredToolCall {
	id: string;
	name: string;
	args: Record<string, unknown>;
	/** Gemini's thought signature, which the next request must send back with the call (LIB-FEAT-250). */
	thoughtSignature?: string;
}

/**
 * A Responses API reply as the server gave it (LIB-FEAT-247): its reasoning items and where its
 * text and calls stood among them, so the model that wrote it can be handed its reasoning back.
 * The server keeps nothing between requests, and GPT-5.6 models go on from earlier reasoning.
 */
export interface ResponsesReplay {
	/** `<provider id>/<model id>`; another model gets the reply without the reasoning. */
	model: string;
	items: ResponsesItem[];
}

/**
 * One item of such a reply: a reasoning item as JSON, its encrypted content included; a text part
 * by its length within `content`, with its message id and phase; or a tool call by its id.
 */
export type ResponsesItem =
	| { reasoning: string }
	| { text: number; signature?: string }
	| { call: string };

export interface StoredUsage {
	input: number;
	output: number;
	cacheRead: number;
	/** Absent in sessions written before 2.3.0. */
	cacheWrite?: number;
	totalTokens: number;
}

/** How a sub-agent ended, kept with the message that told the main agent of it (LIB-FEAT-311). */
export interface AgentOutcome {
	/** The spawn_agent call that started it. */
	callId: string;
	sessionId: string | null;
	status: 'done' | 'stopped' | 'failed';
}

export type SessionEvent =
	| { t: string; type: 'meta'; session: SessionMetadata }
	| {
			t: string;
			type: 'user';
			content: string;
			images?: string[];
			/**
			 * Not the user's words: the message Librarian sent the main agent when a sub-agent
			 * finished. The chat shows it on the agent's row, not as a message.
			 */
			agent?: AgentOutcome;
	  }
	| {
			t: string;
			type: 'assistant';
			content: string;
			thinking?: string;
			/**
			 * How a Chat Completions server sent that thinking: the field's name (`reasoning`), or
			 * OpenRouter's reasoning_details as JSON. The model that wrote it gets it back the same
			 * way from a context rebuilt out of the log (LIB-FEAT-298). Absent before 2.21.0.
			 */
			thinkingReplay?: { model: string; signature: string };
			toolCalls: StoredToolCall[];
			usage?: StoredUsage;
			/**
			 * How long the request took, in milliseconds from when it went out: to the first piece
			 * of the stream (absent when the response did not stream) and to its end (LIB-FEAT-306).
			 */
			timing?: { ttft?: number; total: number };
			stopReason?: string;
			responses?: ResponsesReplay;
	  }
	| {
			t: string;
			type: 'tool_call';
			toolCallId: string;
			name: string;
			args: Record<string, unknown>;
	  }
	| {
			t: string;
			type: 'approval';
			toolCallId: string;
			name: string;
			decision: 'approved' | 'rejected' | 'expired';
	  }
	| {
			t: string;
			type: 'tool_result';
			toolCallId: string;
			name: string;
			ok: boolean;
			content: string;
			truncated: boolean;
			/** spawn_agent: the session of the sub-agent that gave this answer (LIB-FEAT-139). */
			agentSession?: string;
			/** read: the pictures the result showed the model, by path (LIB-FEAT-303). */
			images?: string[];
			/**
			 * codemode: the calls its script made, without their results (LIB-FEAT-333). Their
			 * approvals and snapshots are events of their own, under each call's `id`.
			 */
			nestedCalls?: NestedToolCallRecord[];
			/**
			 * codemode: the keys a successful script changed with `store()`; `load()` reads them from
			 * the results on the conversation's path.
			 */
			store?: { set: Record<string, unknown>; delete: string[] };
	  }
	| {
			t: string;
			type: 'compaction';
			summary: string;
			coveredUntil: number;
			/**
			 * The user's own messages from the covered part, the newest within a budget, sent before
			 * the summary (LIB-FEAT-256). Absent on compactions written before 2.13.0.
			 */
			retained?: string[];
			tokensBefore: number;
			tokensAfter: number;
			method: 'summary' | 'truncate';
	  }
	| {
			t: string;
			type: 'model_change';
			providerId: string;
			modelId: string;
			thinkingLevel?: ThinkingLevel;
	  }
	| { t: string; type: 'rename'; title: string }
	| {
			t: string;
			type: 'snapshot';
			toolCallId: string;
			path: string;
			ref: string | null;
			afterHash: string;
	  }
	| { t: string; type: 'rewind'; toEventIndex: number }
	| { t: string; type: 'error'; stage: 'provider' | 'tool' | 'context'; message: string };

export type SessionEventInput = SessionEvent extends infer E
	? E extends { t: string }
		? Omit<E, 't'>
		: never
	: never;

/** An event with its 0-based position in the file. Positions stay stable across rewinds. */
export interface IndexedEvent {
	index: number;
	event: SessionEvent;
}
