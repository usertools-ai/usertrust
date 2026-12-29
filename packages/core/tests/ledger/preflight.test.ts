// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * `preflightLedger`: a plain TCP check, before any native client exists, that tells a ledger which
 * is not running from one that is. It passes when ANY configured address accepts a connection.
 */

import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
	describeMissingLedger,
	isLoopbackHost,
	parseLedgerAddress,
	preflightLedger,
} from "../../src/ledger/preflight.js";
import { LedgerUnavailableError } from "../../src/shared/errors.js";

const servers: Server[] = [];

/** A TCP listener on an ephemeral loopback port. */
async function listen(): Promise<number> {
	const server = createServer((socket) => socket.destroy());
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("no port");
	return address.port;
}

/** A loopback port nothing listens on: bound, read, and closed again. */
async function unusedPort(): Promise<number> {
	const port = await listen();
	const server = servers.pop() as Server;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

describe("parseLedgerAddress", () => {
	it("reads a bare port as loopback", () => {
		expect(parseLedgerAddress("3000")).toEqual({ host: "127.0.0.1", port: 3000 });
	});

	it("reads host:port", () => {
		expect(parseLedgerAddress("127.0.0.1:3001")).toEqual({ host: "127.0.0.1", port: 3001 });
		expect(parseLedgerAddress("ledger.internal:4000")).toEqual({
			host: "ledger.internal",
			port: 4000,
		});
	});

	it("reads [v6]:port", () => {
		expect(parseLedgerAddress("[::1]:3001")).toEqual({ host: "::1", port: 3001 });
	});

	it("does not read what it does not know", () => {
		for (const bad of ["", "host", "host:", ":3001", "0", "70000", "a:b:c", "[::1]", "[::1]:x"]) {
			expect(parseLedgerAddress(bad), bad).toBeUndefined();
		}
	});

	it("calls loopback hosts loopback", () => {
		for (const host of ["127.0.0.1", "127.1.2.3", "::1", "localhost"])
			expect(isLoopbackHost(host)).toBe(true);
		for (const host of ["10.0.0.5", "ledger.internal", "::2"])
			expect(isLoopbackHost(host)).toBe(false);
	});
});

describe("preflightLedger", () => {
	it("passes when the address accepts a connection", async () => {
		const port = await listen();
		await expect(preflightLedger([`127.0.0.1:${port}`])).resolves.toBeUndefined();
	});

	it("given one refused address and one listening address, passes", async () => {
		const down = await unusedPort();
		const up = await listen();
		await expect(
			preflightLedger([`127.0.0.1:${down}`, `127.0.0.1:${up}`]),
		).resolves.toBeUndefined();
	});

	it("fails in milliseconds when every address refuses, and names the fix", async () => {
		const down = await unusedPort();
		const started = Date.now();
		const err = await preflightLedger([`127.0.0.1:${down}`]).then(
			() => undefined,
			(e: unknown) => e,
		);
		// timing: 1 s bound; a refused loopback connection answers in about 1 ms (measured 2 ms on a 14-core host, 5 runs), so the headroom is over 100x.
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(err).toBeInstanceOf(LedgerUnavailableError);
		const message = (err as Error).message;
		expect(message).toContain(`No ledger is running at 127.0.0.1:${down}.`);
		// A refused port that is not the default is named as configured, never as the default shortcut.
		expect(message).toContain(`start the ledger at 127.0.0.1:${down}`);
		expect(message).not.toContain("npx usertrust tb start");
		expect((err as LedgerUnavailableError).hint).toContain(`127.0.0.1:${down}`);
	});

	describe("describeMissingLedger: the shortcut is for the default ledger only", () => {
		const at = (port: number, host = "127.0.0.1") => [{ host, port }];

		it("the default address and cluster 0 (or none) get `usertrust tb start`, as what prints the commands", () => {
			for (const cluster of [undefined, 0, 0n]) {
				const said = describeMissingLedger(at(3001), cluster);
				for (const text of [said.fix, said.hint]) {
					// `tb start` starts nothing: it is never the fix by itself.
					expect(text).toMatch(/start TigerBeetle 0\.17\.x at 127\.0\.0\.1:3001/i);
					expect(text).toMatch(/npx usertrust tb start`? prints the commands/);
					expect(text).toContain("{ dryRun: true }");
				}
			}
		});

		it("a custom port gets its own address", () => {
			const said = describeMissingLedger(at(3005), 0);
			expect(said.fix).toContain("127.0.0.1:3005");
			expect(said.fix).not.toContain("tb start");
			expect(said.hint).toContain("127.0.0.1:3005");
		});

		it("a custom cluster gets its own cluster, even on the default port", () => {
			const said = describeMissingLedger(at(3001), 7);
			expect(said.fix).toContain("127.0.0.1:3001 (cluster 7)");
			expect(said.fix).not.toContain("tb start");
			expect(said.hint).toContain("cluster 7");
		});

		it("two loopback replicas are not the default ledger", () => {
			const said = describeMissingLedger([...at(3001), ...at(3002)], 0);
			expect(said.fix).not.toContain("tb start");
			expect(said.fix).toContain("127.0.0.1:3001, 127.0.0.1:3002");
		});
	});

	it("for an explicit non-loopback address, the fix names the address and the configured cluster", async () => {
		// 192.0.2.0/24 is TEST-NET-1: never routed, so the attempt ends at attemptMs.
		const err = await preflightLedger(["192.0.2.1:3001"], { clusterId: 7, attemptMs: 50 }).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(LedgerUnavailableError);
		const message = (err as Error).message;
		expect(message).toContain("No ledger is running at 192.0.2.1:3001.");
		expect(message).toContain("cluster 7");
		expect(message).not.toContain("npx usertrust tb start");
	});

	it("does not judge an address it cannot read: the native client is the judge", async () => {
		await expect(preflightLedger(["not an address"])).resolves.toBeUndefined();
	});

	it("passes with no addresses at all", async () => {
		await expect(preflightLedger([])).resolves.toBeUndefined();
	});
});
