// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Fakes for the web search fee tests, shaped like `@anthropic-ai/sdk` 0.116.0 and `openai` 7.79.0: a Message with
 * `usage.server_tool_use`, a raw message stream, a MessageStream emitter, and a Response with `tool_usage` and
 * `web_search_call` output items. No test here reaches a provider.
 */

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { vi } from "vitest";
import type { AppendEventInput, AuditWriter } from "../../src/audit/chain.js";
import type { TrustEngine } from "../../src/govern.js";
import type { AuditEvent, TrustReceipt } from "../../src/shared/types.js";

export const SONNET = "claude-sonnet-4-6";

export interface CappingEngine {
	spendPending: ReturnType<typeof vi.fn>;
	postPendingSpend: ReturnType<typeof vi.fn>;
	voidPendingSpend: ReturnType<typeof vi.fn>;
	destroy: ReturnType<typeof vi.fn>;
}

/** Caps a post at the reserved hold, as the ledger does, and reports the shortfall. */
export function makeCappingEngine(): CappingEngine {
	const reserved = new Map<string, number>();
	return {
		spendPending: vi.fn(async (p: { transferId: string; amount: number }) => {
			reserved.set(p.transferId, p.amount);
			return { transferId: p.transferId };
		}),
		postPendingSpend: vi.fn(async (transferId: string, actual?: number) => {
			const cap = reserved.get(transferId) ?? 0;
			const posted = Math.min(actual ?? cap, cap);
			return { posted, shortfall: (actual ?? cap) - posted };
		}),
		voidPendingSpend: vi.fn(async () => {}),
		destroy: vi.fn(),
	};
}

export const asEngine = (e: CappingEngine): TrustEngine => e as unknown as TrustEngine;

/** The amount of the one hold the engine was asked to reserve. */
export function heldAmount(e: CappingEngine): number {
	const call = e.spendPending.mock.calls[0]?.[0] as { amount: number } | undefined;
	if (call === undefined) throw new Error("no hold was reserved");
	return call.amount;
}

export interface RecordingAudit extends AuditWriter {
	/** Every event appended, in order. */
	readonly events: AppendEventInput[];
}

export function makeRecordingAudit(): RecordingAudit {
	const events: AppendEventInput[] = [];
	return {
		events,
		appendEvent: vi.fn(async (input: AppendEventInput): Promise<AuditEvent> => {
			events.push(input);
			return {
				id: randomUUID(),
				timestamp: new Date().toISOString(),
				previousHash: "0".repeat(64),
				hash: "a".repeat(64),
				kind: input.kind,
				actor: input.actor,
				data: input.data,
			};
		}),
		getWriteFailures: vi.fn(() => 0),
		isDegraded: vi.fn(() => false),
		flush: vi.fn(async () => {}),
		release: vi.fn(),
	};
}

/** The `data` of the events of one kind, in order. */
export const dataOf = (audit: RecordingAudit, kind: string): Record<string, unknown>[] =>
	audit.events.filter((e) => e.kind === kind).map((e) => e.data);

async function* iterate(events: readonly unknown[]): AsyncGenerator<unknown> {
	for (const event of events) yield event;
}

export interface AnthropicFake {
	/** `usage` of the non-stream Message. */
	usage?: unknown;
	/** Raw stream events for `create({ stream: true })`. */
	streamEvents?: readonly unknown[];
	/** What `messages.stream()` returns. */
	messageStream?: () => unknown;
	baseURL?: string;
}

/** An Anthropic-shaped client: `messages` and `beta.messages`, each with `create`, `stream` and `parse`. */
export function anthropicClient(fake: AnthropicFake = {}) {
	const create = vi.fn(async (params: Record<string, unknown>) => {
		if (params.stream === true) return iterate(fake.streamEvents ?? []);
		return {
			id: "msg_1",
			type: "message",
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			model: SONNET,
			stop_reason: "end_turn",
			usage: fake.usage,
		};
	});
	const stream = vi.fn(() => fake.messageStream?.());
	// The SDK's own `parse()` is `create(params).then(parseMessage)`, on whatever `create` the resource has.
	function parse(this: { create: (p: unknown) => Promise<unknown> }, params: unknown) {
		return this.create(params).then((message) => message);
	}
	const client: Record<string, unknown> = {
		messages: { create, stream, parse },
		beta: { messages: { create, stream, parse } },
	};
	if (fake.baseURL !== undefined) client.baseURL = fake.baseURL;
	return { client, create };
}

export interface ResponsesFake {
	/** The non-stream Response (`id` is added). */
	response?: Record<string, unknown>;
	/** Stream events for `create({ stream: true })`. */
	streamEvents?: readonly unknown[];
	baseURL?: string;
}

/** An OpenAI-shaped client: `responses.create` and `chat.completions.create`. */
export function openaiClient(fake: ResponsesFake = {}) {
	const create = vi.fn(async (params: Record<string, unknown>) => {
		if (params.stream === true) return iterate(fake.streamEvents ?? []);
		return { id: "resp_1", ...fake.response };
	});
	const chat = vi.fn(async () => ({
		id: "chat_1",
		usage: { prompt_tokens: 100, completion_tokens: 50 },
	}));
	const client: Record<string, unknown> = {
		chat: { completions: { create: chat } },
		responses: { create },
	};
	if (fake.baseURL !== undefined) client.baseURL = fake.baseURL;
	return { client, create };
}

/** One `web_search_call` output item (`ResponseFunctionWebSearch`). */
export const searchCall = (status: string, action: string): Record<string, unknown> => ({
	id: `ws_${randomUUID()}`,
	type: "web_search_call",
	status,
	action: { type: action },
});

/**
 * A MessageStream-shaped emitter that drives itself on a macrotask, after the listeners are attached: each event as
 * `streamEvent`, then `finalMessage` and `end`. `stopAfter` aborts after that many events, as a caller's `abort()`
 * does; `failAfter` emits `error` there.
 */
export class FakeMessageStream extends EventEmitter {
	constructor(
		private readonly opts: {
			events: readonly unknown[];
			final?: unknown;
			stopAfter?: number;
			failAfter?: number;
		},
	) {
		super();
		setTimeout(() => this.drive(), 0);
	}

	private drive(): void {
		let emitted = 0;
		for (const event of this.opts.events) {
			if (emitted === this.opts.stopAfter) {
				this.emit("abort", new Error("aborted"));
				this.emit("end");
				return;
			}
			if (emitted === this.opts.failAfter) {
				this.emit("error", new Error("stream interrupted"));
				this.emit("end");
				return;
			}
			this.emit("streamEvent", event, {});
			emitted++;
		}
		if (this.opts.final !== undefined) this.emit("finalMessage", this.opts.final);
		this.emit("end");
	}

	abort(): void {}

	async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
		for (const event of this.opts.events) yield event;
	}
}

type Governed = Record<string, unknown> & { destroy(): Promise<void> };
interface Result {
	response: unknown;
	receipt: TrustReceipt;
}

const resource = (governed: unknown, path: readonly string[]): Record<string, unknown> => {
	let at = governed as Record<string, unknown>;
	for (const key of path) at = at[key] as Record<string, unknown>;
	return at;
};

/** Call `create` on a governed client at `path` (`["messages"]`, `["beta", "messages"]`, `["responses"]`). */
export async function create(
	governed: unknown,
	path: readonly string[],
	params: Record<string, unknown>,
): Promise<Result> {
	const fn = resource(governed, path).create as (p: Record<string, unknown>) => Promise<Result>;
	return fn(params);
}

/** Call `parse` on a governed client at `path`: the parsed Message carries its receipt. */
export async function parse(
	governed: unknown,
	path: readonly string[],
	params: Record<string, unknown>,
): Promise<TrustReceipt> {
	const fn = resource(governed, path).parse as (
		p: Record<string, unknown>,
	) => Promise<{ receipt: TrustReceipt }>;
	return (await fn(params)).receipt;
}

/** Read a governed raw stream, to its end or until `stopAfter` chunks, and return the settled receipt. */
export async function drain(result: Result, stopAfter?: number): Promise<TrustReceipt> {
	let seen = 0;
	for await (const _ of result.response as AsyncIterable<unknown>) {
		seen++;
		if (seen === stopAfter) break;
	}
	return (result.response as { receipt: Promise<TrustReceipt> }).receipt;
}

/** Call `messages.stream()` at `path` and wait for the receipt its terminal event settles. */
export async function helperStream(
	governed: unknown,
	path: readonly string[],
	params: Record<string, unknown>,
): Promise<TrustReceipt> {
	const fn = resource(governed, path).stream as (p: Record<string, unknown>) => Promise<unknown>;
	const stream = (await fn(params)) as { receipt: Promise<TrustReceipt> };
	return stream.receipt;
}

export const destroy = (governed: unknown): Promise<void> => (governed as Governed).destroy();
