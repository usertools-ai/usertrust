// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/** `spend-ledger.json` with several clients of one process on one vault: the sum, not the highest. */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trust } from "../../src/govern.js";
import { createGovernor } from "../../src/headless.js";
import { inSpendFileTurn } from "../../src/shared/spend-file.js";

const disk = vi.hoisted(() => ({ failures: 0, held: undefined as Promise<void> | undefined }));
vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof import("node:fs/promises")>();
	return {
		...real,
		rename: async (from: string, to: string) => {
			if (to.endsWith("spend-ledger.json") && disk.failures > 0) {
				disk.failures--;
				throw new Error("disk full");
			}
			if (to.endsWith("spend-ledger.json")) await disk.held;
			return real.rename(from, to);
		},
	};
});

let root: string;
const open: { destroy(): Promise<void> }[] = [];
const file = () => join(root, ".usertrust", "spend-ledger.json");
const onDisk = () =>
	(JSON.parse(readFileSync(file(), "utf8")) as { budgetSpent: number }).budgetSpent;

async function spender(vaultBase = root) {
	const c = await trust(
		{ messages: { create: async () => ({}) } },
		{ budget: 1_000_000, dryRun: true, vaultBase },
	);
	open.push(c);
	return (cost: number) =>
		c.governAction({ kind: "tool_use", name: "x", cost }, async () => undefined);
}

async function controller() {
	const gov = await createGovernor({ budget: 1_000_000, dryRun: true, vaultBase: root });
	open.push(gov);
	return async (actualCost: number) => {
		const auth = await gov.authorize({
			model: "claude-sonnet-4-5",
			messages: [{ role: "user", content: "hi" }],
			maxOutputTokens: 10,
		});
		await gov.settle(auth, { inputTokens: 0, outputTokens: 0, actualCost } as never);
	};
}

beforeEach(() => {
	disk.failures = 0;
	disk.held = undefined;
	root = join(tmpdir(), `spend-file-${randomUUID()}`);
	mkdirSync(join(root, ".usertrust"), { recursive: true });
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(async () => {
	for (const c of open.splice(0)) await c.destroy();
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

describe("several clients on one vault", () => {
	it("the file holds the sum of what each spent, also when they write at once", async () => {
		const [a, b] = [await spender(), await spender()];
		await a(60);
		await b(50);
		expect(onDisk()).toBe(110);
		await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? a(1) : b(2))));
		expect(onDisk()).toBe(140);
	}, 30_000); // timing: 22 governed actions with their files; 0.7 s alone on a 14-core machine.

	it("a client that starts later counts what it read once", async () => {
		await (await spender())(60);
		await (await spender())(50);
		expect(onDisk()).toBe(110);
	});

	it("a vault reached by another spelling is the same file", async () => {
		const link = `${root}-link`;
		symlinkSync(root, link);
		// On a disk that ignores letter case, as a Mac's does, capitals name the same directory.
		const capitals = join(dirname(root), basename(root).toUpperCase());
		try {
			for (const other of existsSync(capitals) ? [capitals, link] : [link]) {
				rmSync(file(), { force: true });
				await addsUp(other);
			}
		} finally {
			rmSync(link);
		}
	}, 30_000);
	async function addsUp(other: string) {
		const [a, b] = [await spender(), await spender(other)];
		await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? a(1) : b(2))));
		expect(onDisk()).toBe(30);
	}

	it("a turn that throws reaches its own caller, and the next one still runs", async () => {
		const broken = inSpendFileTurn(root, async () => {
			throw new Error("broken");
		});
		const next = inSpendFileTurn(root, async () => "ran");
		await expect(broken).rejects.toThrow("broken");
		expect(await next).toBe("ran");
	});

	it("a third turn waits for the second, also when it comes after the first is over", async () => {
		let inside = 0;
		let most = 0;
		const turn = (ms: number) =>
			inSpendFileTurn(root, async () => {
				most = Math.max(most, ++inside);
				await new Promise((r) => setTimeout(r, ms));
				inside--;
			});
		const [first, second] = [turn(20), turn(300)];
		await first;
		await new Promise((r) => setTimeout(r, 20));
		await Promise.all([second, turn(20)]);
		expect(most).toBe(1);
	});

	it("a trust() client and a governor add up too", async () => {
		const [a, g] = [await spender(), await controller()];
		await a(60);
		const before = onDisk();
		await g(50);
		const added = onDisk() - before;
		expect(added).toBeGreaterThan(0);
		await a(10);
		expect(onDisk()).toBe(before + added + 10);
	});
});

describe("one client", () => {
	it.each([
		["trust()", spender],
		["createGovernor()", controller],
	])("%s: a write that failed is made up for by the next", async (_name, make) => {
		const [other, spend] = [await spender(), await make()];
		await spend(20);
		const one = onDisk();
		expect(one).toBeGreaterThan(0);
		disk.failures = 1;
		await spend(20);
		expect(onDisk()).toBe(one);
		await other(5);
		await spend(20);
		expect(onDisk()).toBe(3 * one + 5);
	});

	it.each([
		["trust()", spender],
		["createGovernor()", controller],
	])(
		"%s: a last write that failed is tried once more when the client is closed",
		async (_name, make) => {
			const spend = await make();
			await spend(20);
			const one = onDisk();
			expect(one).toBeGreaterThan(0);
			disk.failures = 1;
			await spend(20);
			expect(onDisk()).toBe(one);
			await open.at(-1)?.destroy();
			expect(onDisk()).toBe(2 * one);
		},
	);

	it.each([
		["trust()", spender],
		["createGovernor()", controller],
	])(
		"%s: closing it does not wait for good behind a write that hangs",
		async (_name, make) => {
			const spend = await make();
			const mine = open.at(-1);
			disk.failures = 1;
			await spend(20);
			const other = await spender();
			let release = () => {};
			disk.held = new Promise((r) => {
				release = r;
			});
			const hanging = other(5);
			await new Promise((r) => setTimeout(r, 200));
			const closed = Promise.resolve(mine?.destroy()).then(() => "closed");
			const late = new Promise((r) => setTimeout(r, 10_000, "still waiting"));
			const how = await Promise.race([closed, late]);
			release();
			await hanging;
			expect(how).toBe("closed");
		},
		30_000,
	);

	it.each([
		["trust()", spender],
		["createGovernor()", controller],
	])("%s: closing it writes nothing when it spent nothing", async (_name, make) => {
		await make();
		await open.at(-1)?.destroy();
		expect(existsSync(file())).toBe(false);
	});

	it.each([
		["trust()", spender],
		["createGovernor()", controller],
	])("%s: a file reset while it runs gets its whole count back", async (_name, make) => {
		const spend = await make();
		await spend(20);
		const one = onDisk();
		expect(one).toBeGreaterThan(0);
		writeFileSync(file(), JSON.stringify({ budgetSpent: 0, updatedAt: "" }));
		await spend(20);
		expect(onDisk()).toBe(2 * one);
	});

	it.each([
		["trust()", spender],
		["createGovernor()", controller],
	])("%s: a sum that is not a safe integer is not written", async (_name, make) => {
		const spend = await make();
		const budgetSpent = Number.MAX_SAFE_INTEGER;
		writeFileSync(file(), JSON.stringify({ budgetSpent, updatedAt: "" }));
		await spend(20);
		expect(onDisk()).toBe(budgetSpent);
	});
});
