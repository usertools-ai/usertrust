// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

/**
 * Ports for tests that start `usertrust-server` as a process.
 *
 * Picking a port by binding port 0, reading the number and closing is a race: from the close until
 * the process binds, any other listener on the machine can take the number, and a parallel test run
 * opens listeners all the time. A test that then connects to "its" port reaches someone else's
 * listener, and a server told to bind it fails with EADDRINUSE. These three helpers leave no gap:
 *
 *  - `--port 0` on the process (the kernel gives it a port when it binds) and `listeningPort` to
 *    read the port it was given from its own "listening on" line;
 *  - `holdPort` for a test where the process must NOT listen: this process keeps its own listener on
 *    the port, so nobody else can take it, and a process that tried to bind it fails with EADDRINUSE;
 *  - `refusedPort` for an address that must answer "connection refused": a port below the range the
 *    kernel hands out for port 0, so no test's listener lands on it.
 */

import { connect, createServer, type Server, type Socket } from "node:net";

/** The port a `usertrust-server` process printed, or undefined before its "listening on" line. */
export function listeningPort(stderr: string): number | undefined {
	const match = /listening on \S+:(\d+)\n/.exec(stderr);
	return match === null ? undefined : Number(match[1]);
}

export interface HeldPort {
	port: number;
	/** Connections the held listener accepted: anything that reached this port. */
	connections: () => number;
	release: () => Promise<void>;
}

const held = new Set<HeldPort>();

/** Releases every port still held; call it from an `afterEach`. */
export async function releaseHeldPorts(): Promise<void> {
	await Promise.all([...held].map((entry) => entry.release()));
}

/** A loopback port this process keeps listening on until `release`, so no other process can take it. */
export async function holdPort(): Promise<HeldPort> {
	let accepted = 0;
	const server: Server = createServer((socket) => {
		accepted++;
		socket.destroy();
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("no port");
	const entry: HeldPort = {
		port: address.port,
		connections: () => accepted,
		release: () =>
			new Promise<void>((resolve) => {
				held.delete(entry);
				server.close(() => resolve());
			}),
	};
	held.add(entry);
	return entry;
}

/**
 * A loopback port that refuses connections, because it is below every range the kernel hands out
 * for port 0 and nothing in a test run listens there. A connect is tried once, and a port that
 * answers fails the test by name rather than being walked around.
 */
export async function refusedPort(
	dial: (port: number, host: string) => Pick<Socket, "once" | "destroy"> = connect,
): Promise<number> {
	const port = 1;
	const outcome = await new Promise<string>((resolve) => {
		const socket = dial(port, "127.0.0.1");
		socket.once("connect", () => {
			socket.destroy();
			resolve("answered");
		});
		socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
	});
	// Only a refusal is a refusal: a sandbox that forbids the socket (EPERM) or a route that is
	// gone says nothing about what the server under test will meet.
	if (outcome !== "ECONNREFUSED") {
		throw new Error(
			`a connect to 127.0.0.1:${port} ended ${outcome}, not ECONNREFUSED; this test needs a port that refuses`,
		);
	}
	return port;
}
