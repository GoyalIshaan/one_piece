#!/usr/bin/env node
/**
 * Isolated opt-in Claude Code PostToolUse hook for Arm B Push-Ledger delivery.
 * Invoked via a fast POSIX `sh` existence guard (`[ -f "$ONE_PIECE_LEDGER_HOOK_FILE" ] || exit 0`)
 * so empty tool calls never pay Node.js startup latency.
 */
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

const dropFile = process.env.ONE_PIECE_LEDGER_HOOK_FILE;
if (!dropFile) process.exit(0);

const claimed = `${dropFile}.claimed.${process.pid}.${Date.now()}`;
try {
	renameSync(dropFile, claimed);
} catch {
	// Drop-file absent or already claimed by a concurrent tool hook — silent no-op.
	process.exit(0);
}

try {
	const raw = readFileSync(claimed, "utf8");
	const payload = JSON.parse(raw);
	const text = typeof payload?.text === "string" ? payload.text : "";
	const deliveryId = typeof payload?.deliveryId === "string" ? payload.deliveryId : "";
	if (deliveryId) {
		try {
			const ackTmp = `${dropFile}.ack.tmp.${process.pid}`;
			writeFileSync(ackTmp, deliveryId, "utf8");
			renameSync(ackTmp, `${dropFile}.ack`);
		} catch {
			// Best-effort ack write; never fail Claude's tool loop.
		}
	}
	if (text) {
		process.stdout.write(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PostToolUse",
					additionalContext: text,
				},
			}),
		);
	}
} catch {
	// Malformed/partial drop-file — ignore cleanly without disrupting Claude.
} finally {
	try {
		unlinkSync(claimed);
	} catch {
		// Ignore cleanup errors.
	}
}
