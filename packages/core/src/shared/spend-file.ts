// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Usertools, Inc.

import { statSync } from "node:fs";

const turns = new Map<string, Promise<unknown>>();

/**
 * Run `write` alone among all the clients of this process that write this vault's
 * `spend-ledger.json`: each adds its own spending to what the file holds, so a read and its write
 * must not be split by another's. Another process is not kept out.
 */
export async function inSpendFileTurn<T>(vaultDir: string, write: () => Promise<T>): Promise<T> {
	let key = vaultDir;
	try {
		// The directory itself, not its name: a link or other letter case reaches the same one.
		const { dev, ino } = statSync(vaultDir, { bigint: true });
		key = `${dev}:${ino}`;
	} catch {
		// No such directory yet: the path as given.
	}
	const turn = (turns.get(key) ?? Promise.resolve()).then(write);
	const done = turn.catch(() => {});
	turns.set(key, done);
	try {
		return await turn;
	} finally {
		if (turns.get(key) === done) turns.delete(key);
	}
}
