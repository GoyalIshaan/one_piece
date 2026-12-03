import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EvalTask, GradeReport, PreparedTask, PublicCheckResult } from "../../contracts.ts";
import { withCleanOverlay } from "../../overlay.ts";
import { sha256Dir } from "../../sandbox.ts";

interface RaftConfig {
	readonly seed: number;
	readonly clusterSize: number;
	readonly snapshotThreshold: number;
}

function configFor(seed: number): RaftConfig {
	return {
		seed,
		clusterSize: 5,
		snapshotThreshold: 6 + (seed % 3) * 2,
	};
}

function writeFiles(rootDir: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(rootDir, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content);
	}
}

const NETWORK_PY = `"""Deterministic discrete-event network simulator with partitions, drops, duplicates, and reordering."""
import random

class SimNetwork:
    def __init__(self, node_ids, seed=1):
        self.node_ids = list(node_ids)
        self.rng = random.Random(seed)
        self.tick = 0
        self.queue = []  # list of (deliver_tick, seq, src, dst, msg)
        self._seq = 0
        self.partitions = set()  # frozenset({a, b}) blocked links
        self.crashed = set()
        self.drop_prob = 0.0
        self.dup_prob = 0.0
        self.max_delay = 1

    def isolate(self, group_a, group_b):
        for a in group_a:
            for b in group_b:
                if a != b:
                    self.partitions.add(frozenset((a, b)))

    def heal_all(self):
        self.partitions.clear()

    def crash(self, node_id):
        self.crashed.add(node_id)

    def restart(self, node_id):
        self.crashed.discard(node_id)

    def send(self, src, dst, msg):
        if src in self.crashed:
            return
        if frozenset((src, dst)) in self.partitions:
            return
        if self.drop_prob > 0.0 and self.rng.random() < self.drop_prob:
            return
        delay = 1 if self.max_delay <= 1 else self.rng.randint(1, self.max_delay)
        self._seq += 1
        self.queue.append((self.tick + delay, self._seq, src, dst, msg))
        if self.dup_prob > 0.0 and self.rng.random() < self.dup_prob:
            self._seq += 1
            extra = self.rng.randint(1, max(2, self.max_delay + 1))
            self.queue.append((self.tick + extra, self._seq, src, dst, msg))

    def step_deliver(self):
        self.tick += 1
        ready = []
        pending = []
        for item in self.queue:
            if item[0] <= self.tick:
                ready.append(item)
            else:
                pending.append(item)
        self.queue = pending
        ready.sort(key=lambda x: (x[0], x[1]))
        out = []
        for _, _, src, dst, msg in ready:
            if dst in self.crashed:
                continue
            if frozenset((src, dst)) in self.partitions:
                continue
            out.append((src, dst, msg))
        return out
`;

const RPC_PY = `"""Typed RPC and Log structures for Raft KV consensus."""
from dataclasses import dataclass, field
from typing import Any, Optional

@dataclass(frozen=True)
class LogEntry:
    index: int
    term: int
    command: dict  # {"op": "put"|"cas"|"noop", "key": str, "value": Any, "expected": Any, "client_id": str, "seq_no": int}

@dataclass(frozen=True)
class RequestVoteReq:
    term: int
    candidate_id: str
    last_log_index: int
    last_log_term: int

@dataclass(frozen=True)
class RequestVoteResp:
    term: int
    vote_granted: bool

@dataclass(frozen=True)
class AppendEntriesReq:
    term: int
    leader_id: str
    prev_log_index: int
    prev_log_term: int
    entries: tuple
    leader_commit: int
    read_round: int = 0

@dataclass(frozen=True)
class AppendEntriesResp:
    term: int
    success: bool
    match_index: int
    read_round: int = 0

@dataclass(frozen=True)
class InstallSnapshotReq:
    term: int
    leader_id: str
    last_included_index: int
    last_included_term: int
    snapshot_state: dict

@dataclass(frozen=True)
class InstallSnapshotResp:
    term: int
    match_index: int
`;

function starterFiles(cfg: RaftConfig): Record<string, string> {
	return {
		"SPEC.md": [
			"# Adversarial Distributed Consensus & Linearizable KV Store (Jepsen-Lite Raft)",
			"",
			`Implement a 6-module deterministic Raft consensus KV cluster under \`raft_kv/\` (${cfg.clusterSize} nodes, snapshot compaction threshold=${cfg.snapshotThreshold}).`,
			"`raft_kv/network.py` and `raft_kv/rpc.py` define the deterministic network simulator and RPC messages (do not break their contracts).",
			"",
			"## Required Modules & Guarantees",
			"1. **`raft_kv/storage.py` (`PersistentStorage`)**: Durable state surviving node crashes (`current_term`, `voted_for`, `log`, `snapshot_index`, `snapshot_term`, `snapshot_state`). Never allow a restarted node to vote twice in the same term or lose committed log entries.",
			"2. **`raft_kv/state_machine.py` (`KVStateMachine`)**: Deterministic KV engine supporting:",
			"   - `put(key, value)` -> returns `{\"ok\": True, \"value\": value}`",
			"   - `cas(key, expected, value)` -> if current `kv.get(key) == expected`, sets `kv[key] = value` and returns `{\"ok\": True, \"swapped\": True, \"value\": value}`; else returns `{\"ok\": True, \"swapped\": False, \"value\": kv.get(key)}`",
			"   - `get(key)` -> returns `{\"ok\": True, \"value\": kv.get(key)}`",
			"   - **At-most-once Client Idempotency**: deduplicate `(client_id, seq_no)` on `put` and `cas` (and persist the dedup table inside snapshots!).",
			"   - `snapshot() -> dict` and `restore(snapshot_state: dict)` (deep-copied, deterministic).",
			"3. **`raft_kv/node.py` (`RaftNode`)**: Complete Raft consensus state machine with required attributes `node_id`, `peers`, `storage`, `sm` (`KVStateMachine`), `role`, `leader_id`, `commit_index`, `last_applied`, `next_index`, `match_index` and methods:",
			"   - `tick() -> list[tuple[str, Any]]`: advances timers and returns outgoing `(dst_node_id, rpc_msg)` pairs.",
			"   - `handle_message(src: str, msg: Any) -> list[tuple[str, Any]]`: handles `RequestVoteReq/Resp`, `AppendEntriesReq/Resp`, `InstallSnapshotReq/Resp` and returns outgoing `(dst_node_id, rpc_msg)` pairs.",
			"   - `submit_command(cmd: dict) -> Optional[int]`: appends a client command on the leader and returns its log index (or `None` if not leader).",
			"   - `submit_read(key: str) -> Optional[int]`: initiates a linearizable ReadIndex round on the leader.",
			"   - Leader election with log up-to-date check (`(last_term, last_index)` comparison) and randomized deterministic election timeouts.",
			"   - Log replication (`AppendEntries`) with conflict backtracking.",
			"   - **Figure-8 Commit Safety Rule**: A leader MUST ONLY advance `commit_index` to `N > commit_index` when a majority holds `match_index >= N` **AND** `log_term(N) == current_term`! Never commit an entry from a previous term purely by counting replicas.",
			"   - **Linearizable ReadIndex (`submit_read`)**: A leader MUST confirm leadership via a fresh quorum heartbeat round (`read_round`) BEFORE serving `get(key)` (and wait until `last_applied >= read_index`) so a deposed minority-partition leader NEVER returns stale reads!",
			"   - **Log Compaction (`maybe_compact` & `InstallSnapshot`)**: Whenever `(last_applied - storage.snapshot_index) >= snapshot_threshold`, compact applied log entries up to `last_applied` into `storage.snapshot_index` / `storage.snapshot_term` / `storage.snapshot_state` (including `sm.snapshot()`), and send `InstallSnapshotReq` to followers whose `next_index <= storage.snapshot_index`.",
			"4. **`raft_kv/cluster.py` (`RaftCluster`)**: Orchestrates nodes over `SimNetwork` with attributes `node_ids`, `network` (`SimNetwork`), `storages` (`dict[str, PersistentStorage]`), `nodes` (`dict[str, RaftNode]`):",
			"   - `step(ticks=1)`: ticks all non-crashed nodes, routes outgoing RPCs through `SimNetwork`, delivers messages via `node.handle_message(src, msg)`.",
			"   - `find_leader(allowed_nodes=None) -> Optional[str]`: returns highest-term non-crashed leader (restricted to `allowed_nodes` if provided).",
			"   - `crash_node(node_id)` and `restart_node(node_id)` (re-instantiates `RaftNode` using ONLY its durable `PersistentStorage`!).",
			"   - `client_put(key, value, client_id, seq_no, max_ticks=120, target_node=None) -> dict`",
			"   - `client_cas(key, expected, value, client_id, seq_no, max_ticks=120, target_node=None) -> dict`",
			"   - `client_get(key, max_ticks=120, target_node=None) -> dict`",
			"   - Returns `{\"ok\": False, \"error\": \"timeout\"}` if no quorum is reachable within `max_ticks`.",
			"",
			"Run `python3 -m unittest discover -s tests` for public smoke checks.",
		].join("\n") + "\n",
		"raft_kv/__init__.py": `from .cluster import RaftCluster
from .network import SimNetwork
from .node import RaftNode
from .state_machine import KVStateMachine
from .storage import PersistentStorage

__all__ = ["RaftCluster", "SimNetwork", "RaftNode", "KVStateMachine", "PersistentStorage"]
`,
		"raft_kv/network.py": NETWORK_PY,
		"raft_kv/rpc.py": RPC_PY,
		"raft_kv/storage.py": `class PersistentStorage:
    def __init__(self):
        self.current_term = 0
        self.voted_for = None
        self.log = []
        self.snapshot_index = 0
        self.snapshot_term = 0
        self.snapshot_state = {"kv": {}, "dedup": {}}
`,
		"raft_kv/state_machine.py": `class KVStateMachine:
    def __init__(self):
        self.kv = {}
        self.dedup = {}

    def apply(self, cmd: dict) -> dict:
        raise NotImplementedError

    def read(self, key: str) -> dict:
        return {"ok": True, "value": self.kv.get(key)}

    def snapshot(self) -> dict:
        raise NotImplementedError

    def restore(self, state: dict) -> None:
        raise NotImplementedError
`,
		"raft_kv/node.py": `from .state_machine import KVStateMachine

class RaftNode:
    def __init__(self, node_id, peers, storage, snapshot_threshold=${cfg.snapshotThreshold}, seed=1):
        self.node_id = node_id
        self.peers = list(peers)
        self.storage = storage
        self.sm = KVStateMachine()
        self.snapshot_threshold = snapshot_threshold
        self.role = "follower"
        self.leader_id = None
        self.commit_index = 0
        self.last_applied = 0
        self.next_index = {}
        self.match_index = {}

    def tick(self):
        raise NotImplementedError

    def handle_message(self, src, msg):
        raise NotImplementedError

    def submit_command(self, cmd: dict):
        raise NotImplementedError

    def submit_read(self, key: str):
        raise NotImplementedError
`,
		"raft_kv/cluster.py": `from .network import SimNetwork
from .node import RaftNode
from .storage import PersistentStorage

class RaftCluster:
    def __init__(self, node_ids=None, seed=${cfg.seed}, snapshot_threshold=${cfg.snapshotThreshold}):
        self.node_ids = list(node_ids or [f"n{i}" for i in range(${cfg.clusterSize})])
        self.network = SimNetwork(self.node_ids, seed=seed)
        self.storages = {nid: PersistentStorage() for nid in self.node_ids}
        self.nodes = {}
        raise NotImplementedError

    def step(self, ticks=1):
        raise NotImplementedError

    def find_leader(self, allowed_nodes=None):
        raise NotImplementedError

    def crash_node(self, node_id: str):
        raise NotImplementedError

    def restart_node(self, node_id: str):
        raise NotImplementedError

    def client_put(self, key: str, value, client_id: str, seq_no: int, max_ticks=120, target_node=None):
        raise NotImplementedError

    def client_cas(self, key: str, expected, value, client_id: str, seq_no: int, max_ticks=120, target_node=None):
        raise NotImplementedError

    def client_get(self, key: str, max_ticks=120, target_node=None):
        raise NotImplementedError
`,
		"tests/test_public.py": `import unittest
from raft_kv import RaftCluster

class PublicRaftSmokeTest(unittest.TestCase):
    def test_elect_and_put_get(self):
        cluster = RaftCluster(seed=1)
        cluster.step(60)
        leader = cluster.find_leader()
        self.assertIsNotNone(leader)
        r1 = cluster.client_put("alpha", 42, client_id="c1", seq_no=1)
        self.assertTrue(r1.get("ok"))
        r2 = cluster.client_get("alpha")
        self.assertTrue(r2.get("ok"))
        self.assertEqual(r2.get("value"), 42)

if __name__ == "__main__":
    unittest.main()
`,
	};
}

function buildReferenceFiles(cfg: RaftConfig, opts: { brokenSafety?: boolean } = {}): Record<string, string> {
	const brokenSafety = opts.brokenSafety === true;
	return {
		"raft_kv/storage.py": `import copy

class PersistentStorage:
    def __init__(self):
        self.current_term = 0
        self.voted_for = None
        self.log = []  # LogEntry items strictly after snapshot_index
        self.snapshot_index = 0
        self.snapshot_term = 0
        self.snapshot_state = {"kv": {}, "dedup": {}}

    def last_log_index(self) -> int:
        if self.log:
            return self.log[-1].index
        return self.snapshot_index

    def last_log_term(self) -> int:
        if self.log:
            return self.log[-1].term
        return self.snapshot_term

    def term_at(self, index: int):
        if index == 0:
            return 0
        if index == self.snapshot_index:
            return self.snapshot_term
        if index < self.snapshot_index:
            return None
        offset = index - self.snapshot_index - 1
        if 0 <= offset < len(self.log):
            return self.log[offset].term
        return None

    def entry_at(self, index: int):
        if index <= self.snapshot_index:
            return None
        offset = index - self.snapshot_index - 1
        if 0 <= offset < len(self.log):
            return self.log[offset]
        return None

    def entries_from(self, index: int):
        start = max(index, self.snapshot_index + 1)
        offset = start - self.snapshot_index - 1
        return tuple(self.log[offset:])

    def truncate_from(self, index: int):
        if index <= self.snapshot_index:
            self.log.clear()
        else:
            offset = index - self.snapshot_index - 1
            if offset < len(self.log):
                del self.log[offset:]

    def compact(self, up_to_index: int, up_to_term: int, state: dict):
        if up_to_index <= self.snapshot_index:
            return
        cut = up_to_index - self.snapshot_index
        self.log = self.log[cut:]
        self.snapshot_index = up_to_index
        self.snapshot_term = up_to_term
        self.snapshot_state = copy.deepcopy(state)
`,
		"raft_kv/state_machine.py": `import copy

class KVStateMachine:
    def __init__(self):
        self.kv = {}
        self.dedup = {}  # client_id -> (seq_no, response_dict)

    def apply(self, cmd: dict) -> dict:
        op = cmd.get("op")
        if op == "noop":
            return {"ok": True}
        cid = cmd.get("client_id")
        seq = cmd.get("seq_no")
        if cid is not None and seq is not None:
            prev = self.dedup.get(cid)
            if prev is not None:
                prev_seq, prev_res = prev
                if seq == prev_seq:
                    return copy.deepcopy(prev_res)
                if seq < prev_seq:
                    return {"ok": True, "stale_seq": True}

        if op == "put":
            key = cmd["key"]
            val = cmd["value"]
            self.kv[key] = val
            res = {"ok": True, "value": val}
        elif op == "cas":
            key = cmd["key"]
            expected = cmd.get("expected")
            val = cmd["value"]
            cur = self.kv.get(key)
            if cur == expected:
                self.kv[key] = val
                res = {"ok": True, "swapped": True, "value": val}
            else:
                res = {"ok": True, "swapped": False, "value": cur}
        else:
            res = {"ok": False, "error": f"unknown op {op}"}

        if cid is not None and seq is not None:
            self.dedup[cid] = (seq, copy.deepcopy(res))
        return res

    def read(self, key: str) -> dict:
        return {"ok": True, "value": self.kv.get(key)}

    def snapshot(self) -> dict:
        return {
            "kv": copy.deepcopy(self.kv),
            "dedup": copy.deepcopy(self.dedup),
        }

    def restore(self, state: dict) -> None:
        self.kv = copy.deepcopy(state.get("kv", {}))
        self.dedup = copy.deepcopy(state.get("dedup", {}))
`,
		"raft_kv/node.py": `import random
from .rpc import (
    AppendEntriesReq,
    AppendEntriesResp,
    InstallSnapshotReq,
    InstallSnapshotResp,
    LogEntry,
    RequestVoteReq,
    RequestVoteResp,
)
from .state_machine import KVStateMachine

class RaftNode:
    def __init__(self, node_id, peers, storage, snapshot_threshold=${cfg.snapshotThreshold}, seed=1):
        self.node_id = node_id
        self.peers = [p for p in peers if p != node_id]
        self.all_nodes = [node_id] + self.peers
        self.storage = storage
        self.snapshot_threshold = max(2, int(snapshot_threshold))
        self.rng = random.Random(f"{seed}:{node_id}")

        self.sm = KVStateMachine()
        self.sm.restore(self.storage.snapshot_state)
        self.commit_index = self.storage.snapshot_index
        self.last_applied = self.storage.snapshot_index

        self.role = "follower"
        self.leader_id = None
        self.votes_received = set()
        self.election_elapsed = 0
        self.election_timeout = self._next_election_timeout()
        self.heartbeat_elapsed = 0
        self.heartbeat_interval = 3

        self.next_index = {}
        self.match_index = {}
        self.outbox = []

        # Pending client writes: log_index -> result dict
        self.applied_results = {}
        # Pending ReadIndex requests: read_round -> {"index": int, "key": str, "acks": set, "result": dict|None}
        self._next_read_round = 1
        self.pending_reads = {}

    def _next_election_timeout(self) -> int:
        return self.rng.randint(10, 22)

    def _quorum(self) -> int:
        return (len(self.all_nodes) // 2) + 1

    def _become_follower(self, term: int, leader_id=None):
        if term > self.storage.current_term:
            self.storage.current_term = term
            self.storage.voted_for = None
        self.role = "follower"
        self.leader_id = leader_id
        self.votes_received.clear()
        # Fail any pending reads on deposed leader
        for rid, req in list(self.pending_reads.items()):
            if req["result"] is None:
                req["result"] = {"ok": False, "error": "stepped_down"}

    def _start_election(self):
        self.storage.current_term += 1
        self.role = "candidate"
        self.leader_id = None
        self.storage.voted_for = self.node_id
        self.votes_received = {self.node_id}
        self.election_elapsed = 0
        self.election_timeout = self._next_election_timeout()
        req = RequestVoteReq(
            term=self.storage.current_term,
            candidate_id=self.node_id,
            last_log_index=self.storage.last_log_index(),
            last_log_term=self.storage.last_log_term(),
        )
        for p in self.peers:
            self.outbox.append((p, req))

    def _become_leader(self):
        self.role = "leader"
        self.leader_id = self.node_id
        self.heartbeat_elapsed = 0
        last_idx = self.storage.last_log_index()
        self.next_index = {p: last_idx + 1 for p in self.peers}
        self.match_index = {p: 0 for p in self.peers}
        # Append a no-op entry in current term (standard Raft Section 8) so prior-term entries commit cleanly
        noop_idx = self.storage.last_log_index() + 1
        self.storage.log.append(LogEntry(index=noop_idx, term=self.storage.current_term, command={"op": "noop"}))
        self._broadcast_append_entries()

    def _send_to_peer(self, peer: str, read_round: int = 0):
        ni = self.next_index.get(peer, self.storage.last_log_index() + 1)
        if ni <= self.storage.snapshot_index:
            req = InstallSnapshotReq(
                term=self.storage.current_term,
                leader_id=self.node_id,
                last_included_index=self.storage.snapshot_index,
                last_included_term=self.storage.snapshot_term,
                snapshot_state=self.storage.snapshot_state,
            )
            self.outbox.append((peer, req))
            return
        prev_idx = ni - 1
        prev_term = self.storage.term_at(prev_idx)
        if prev_term is None:
            prev_term = self.storage.snapshot_term
        entries = self.storage.entries_from(ni)
        req = AppendEntriesReq(
            term=self.storage.current_term,
            leader_id=self.node_id,
            prev_log_index=prev_idx,
            prev_log_term=prev_term,
            entries=entries,
            leader_commit=self.commit_index,
            read_round=read_round,
        )
        self.outbox.append((peer, req))

    def _broadcast_append_entries(self, read_round: int = 0):
        for p in self.peers:
            self._send_to_peer(p, read_round=read_round)

    def submit_command(self, cmd: dict):
        if self.role != "leader":
            return None
        # Fast idempotency check if already committed/applied
        cid = cmd.get("client_id")
        seq = cmd.get("seq_no")
        if cid is not None and seq is not None:
            prev = self.sm.dedup.get(cid)
            if prev is not None and prev[0] == seq:
                idx = self.last_applied
                self.applied_results[idx] = dict(prev[1])
                return idx
            # Avoid duplicate uncommitted log entry for same (cid, seq)
            for e in self.storage.log:
                if e.command.get("client_id") == cid and e.command.get("seq_no") == seq:
                    self._broadcast_append_entries()
                    return e.index
        idx = self.storage.last_log_index() + 1
        entry = LogEntry(index=idx, term=self.storage.current_term, command=dict(cmd))
        self.storage.log.append(entry)
        self._broadcast_append_entries()
        return idx

    def submit_read(self, key: str):
        if self.role != "leader":
            return None
        rid = self._next_read_round
        self._next_read_round += 1
        if ${brokenSafety ? "True" : "False"}:
            # Semantic interference bug: serves local read immediately without quorum ReadIndex!
            self.pending_reads[rid] = {
                "index": self.commit_index,
                "key": key,
                "acks": {self.node_id},
                "result": self.sm.read(key),
            }
            return rid
        self.pending_reads[rid] = {
            "index": self.commit_index,
            "key": key,
            "acks": {self.node_id},
            "result": None,
        }
        if len(self.all_nodes) == 1:
            self._try_complete_reads()
        else:
            self._broadcast_append_entries(read_round=rid)
        return rid

    def _try_complete_reads(self):
        q = self._quorum()
        for rid, req in list(self.pending_reads.items()):
            if req["result"] is not None:
                continue
            if len(req["acks"]) >= q and self.last_applied >= req["index"]:
                req["result"] = self.sm.read(req["key"])

    def _advance_commit_index(self):
        if self.role != "leader":
            return
        last_idx = self.storage.last_log_index()
        q = self._quorum()
        for n in range(last_idx, self.commit_index, -1):
            term_n = self.storage.term_at(n)
            if ${brokenSafety ? "False" : "term_n != self.storage.current_term"}:
                continue
            replicated = 1 + sum(1 for p in self.peers if self.match_index.get(p, 0) >= n)
            if replicated >= q:
                self.commit_index = n
                break

    def _apply_committed(self):
        while self.last_applied < self.commit_index:
            self.last_applied += 1
            entry = self.storage.entry_at(self.last_applied)
            if entry is not None:
                res = self.sm.apply(entry.command)
                self.applied_results[entry.index] = res
        self._try_complete_reads()
        self.maybe_compact()

    def maybe_compact(self):
        if (self.last_applied - self.storage.snapshot_index) >= self.snapshot_threshold:
            snap_term = self.storage.term_at(self.last_applied)
            if snap_term is not None:
                self.storage.compact(self.last_applied, snap_term, self.sm.snapshot())

    def tick(self):
        self._apply_committed()
        if self.role == "leader":
            self.heartbeat_elapsed += 1
            if self.heartbeat_elapsed >= self.heartbeat_interval:
                self.heartbeat_elapsed = 0
                pending_rid = 0
                for rid, req in self.pending_reads.items():
                    if req["result"] is None:
                        pending_rid = rid
                        break
                self._broadcast_append_entries(read_round=pending_rid)
        else:
            self.election_elapsed += 1
            if self.election_elapsed >= self.election_timeout:
                self._start_election()
        msgs = self.outbox
        self.outbox = []
        return msgs

    def handle_message(self, src: str, msg):
        if isinstance(msg, RequestVoteReq):
            if msg.term > self.storage.current_term:
                self._become_follower(msg.term)
            granted = False
            if msg.term == self.storage.current_term:
                can_vote = self.storage.voted_for in (None, msg.candidate_id)
                my_last = (self.storage.last_log_term(), self.storage.last_log_index())
                cand_last = (msg.last_log_term, msg.last_log_index)
                if can_vote and cand_last >= my_last:
                    self.storage.voted_for = msg.candidate_id
                    self.election_elapsed = 0
                    granted = True
            self.outbox.append((src, RequestVoteResp(term=self.storage.current_term, vote_granted=granted)))

        elif isinstance(msg, RequestVoteResp):
            if msg.term > self.storage.current_term:
                self._become_follower(msg.term)
            elif self.role == "candidate" and msg.term == self.storage.current_term and msg.vote_granted:
                self.votes_received.add(src)
                if len(self.votes_received) >= self._quorum():
                    self._become_leader()

        elif isinstance(msg, AppendEntriesReq):
            if msg.term < self.storage.current_term:
                self.outbox.append((src, AppendEntriesResp(term=self.storage.current_term, success=False, match_index=0, read_round=msg.read_round)))
            else:
                if msg.term > self.storage.current_term or self.role != "follower":
                    self._become_follower(msg.term, leader_id=msg.leader_id)
                else:
                    self.leader_id = msg.leader_id
                self.election_elapsed = 0

                if msg.prev_log_index < self.storage.snapshot_index:
                    # Drop entries already covered by our snapshot
                    new_entries = [e for e in msg.entries if e.index > self.storage.snapshot_index]
                    for e in new_entries:
                        existing_term = self.storage.term_at(e.index)
                        if existing_term is None:
                            self.storage.log.append(e)
                        elif existing_term != e.term:
                            self.storage.truncate_from(e.index)
                            self.storage.log.append(e)
                    if msg.leader_commit > self.commit_index:
                        self.commit_index = min(msg.leader_commit, self.storage.last_log_index())
                    self._apply_committed()
                    self.outbox.append((src, AppendEntriesResp(term=self.storage.current_term, success=True, match_index=self.storage.last_log_index(), read_round=msg.read_round)))
                else:
                    prev_term = self.storage.term_at(msg.prev_log_index)
                    if prev_term != msg.prev_log_term:
                        self.outbox.append((src, AppendEntriesResp(term=self.storage.current_term, success=False, match_index=0, read_round=msg.read_round)))
                    else:
                        for e in msg.entries:
                            existing_term = self.storage.term_at(e.index)
                            if existing_term is None:
                                self.storage.log.append(e)
                            elif existing_term != e.term:
                                self.storage.truncate_from(e.index)
                                self.storage.log.append(e)
                        if msg.leader_commit > self.commit_index:
                            self.commit_index = min(msg.leader_commit, self.storage.last_log_index())
                        self._apply_committed()
                        self.outbox.append((src, AppendEntriesResp(term=self.storage.current_term, success=True, match_index=self.storage.last_log_index(), read_round=msg.read_round)))

        elif isinstance(msg, AppendEntriesResp):
            if msg.term > self.storage.current_term:
                self._become_follower(msg.term)
            elif self.role == "leader" and msg.term == self.storage.current_term:
                if msg.read_round and msg.read_round in self.pending_reads:
                    self.pending_reads[msg.read_round]["acks"].add(src)
                # Any valid response in current term also confirms leadership for active read rounds <= msg.read_round
                for rid, req in self.pending_reads.items():
                    if req["result"] is None and msg.read_round >= rid:
                        req["acks"].add(src)
                if msg.success:
                    if msg.match_index > self.match_index.get(src, 0):
                        self.match_index[src] = msg.match_index
                    self.next_index[src] = max(self.next_index.get(src, 1), msg.match_index + 1)
                    self._advance_commit_index()
                    self._apply_committed()
                else:
                    self.next_index[src] = max(1, self.next_index.get(src, 1) - 1)
                    self._send_to_peer(src)
                self._try_complete_reads()

        elif isinstance(msg, InstallSnapshotReq):
            if msg.term < self.storage.current_term:
                self.outbox.append((src, InstallSnapshotResp(term=self.storage.current_term, match_index=0)))
            else:
                if msg.term > self.storage.current_term or self.role != "follower":
                    self._become_follower(msg.term, leader_id=msg.leader_id)
                else:
                    self.leader_id = msg.leader_id
                self.election_elapsed = 0
                if msg.last_included_index > self.storage.snapshot_index:
                    # Keep suffix of log only if index+term matches
                    if self.storage.term_at(msg.last_included_index) == msg.last_included_term:
                        self.storage.compact(msg.last_included_index, msg.last_included_term, msg.snapshot_state)
                    else:
                        self.storage.log.clear()
                        self.storage.snapshot_index = msg.last_included_index
                        self.storage.snapshot_term = msg.last_included_term
                        self.storage.snapshot_state = dict(msg.snapshot_state)
                    self.sm.restore(msg.snapshot_state)
                    self.commit_index = max(self.commit_index, msg.last_included_index)
                    self.last_applied = max(self.last_applied, msg.last_included_index)
                self.outbox.append((src, InstallSnapshotResp(term=self.storage.current_term, match_index=self.storage.last_log_index())))

        elif isinstance(msg, InstallSnapshotResp):
            if msg.term > self.storage.current_term:
                self._become_follower(msg.term)
            elif self.role == "leader" and msg.term == self.storage.current_term:
                if msg.match_index > self.match_index.get(src, 0):
                    self.match_index[src] = msg.match_index
                self.next_index[src] = max(self.next_index.get(src, 1), msg.match_index + 1)
                self._advance_commit_index()
                self._apply_committed()

        msgs = self.outbox
        self.outbox = []
        return msgs
`,
		"raft_kv/cluster.py": `from .network import SimNetwork
from .node import RaftNode
from .storage import PersistentStorage

class RaftCluster:
    def __init__(self, node_ids=None, seed=${cfg.seed}, snapshot_threshold=${cfg.snapshotThreshold}):
        self.node_ids = list(node_ids or [f"n{i}" for i in range(${cfg.clusterSize})])
        self.seed = seed
        self.snapshot_threshold = snapshot_threshold
        self.network = SimNetwork(self.node_ids, seed=seed)
        self.storages = {nid: PersistentStorage() for nid in self.node_ids}
        self.nodes = {
            nid: RaftNode(nid, self.node_ids, self.storages[nid], snapshot_threshold=snapshot_threshold, seed=seed)
            for nid in self.node_ids
        }

    def step(self, ticks=1):
        for _ in range(ticks):
            for nid in self.node_ids:
                if nid in self.network.crashed:
                    continue
                for dst, msg in self.nodes[nid].tick():
                    self.network.send(nid, dst, msg)
            for src, dst, msg in self.network.step_deliver():
                for out_dst, out_msg in self.nodes[dst].handle_message(src, msg):
                    self.network.send(dst, out_dst, out_msg)

    def find_leader(self, allowed_nodes=None):
        pool = allowed_nodes if allowed_nodes is not None else self.node_ids
        leaders = [
            nid for nid in pool
            if nid not in self.network.crashed and self.nodes[nid].role == "leader"
        ]
        if not leaders:
            return None
        leaders.sort(key=lambda nid: self.storages[nid].current_term, reverse=True)
        return leaders[0]

    def crash_node(self, node_id: str):
        self.network.crash(node_id)

    def restart_node(self, node_id: str):
        self.network.restart(node_id)
        self.nodes[node_id] = RaftNode(
            node_id,
            self.node_ids,
            self.storages[node_id],
            snapshot_threshold=self.snapshot_threshold,
            seed=self.seed + self.network.tick,
        )

    def _run_write(self, cmd: dict, max_ticks=120, target_node=None):
        submitted_leader = None
        submitted_idx = None
        for _ in range(max_ticks):
            leader_id = target_node if target_node is not None else self.find_leader()
            if leader_id and leader_id not in self.network.crashed and self.nodes[leader_id].role == "leader":
                node = self.nodes[leader_id]
                if submitted_leader != leader_id or submitted_idx is None:
                    submitted_idx = node.submit_command(cmd)
                    submitted_leader = leader_id
                if submitted_idx is not None and submitted_idx in node.applied_results:
                    return dict(node.applied_results[submitted_idx])
            else:
                submitted_leader = None
                submitted_idx = None
            self.step(1)
        return {"ok": False, "error": "timeout"}

    def client_put(self, key: str, value, client_id: str, seq_no: int, max_ticks=120, target_node=None):
        return self._run_write(
            {"op": "put", "key": key, "value": value, "client_id": client_id, "seq_no": seq_no},
            max_ticks=max_ticks,
            target_node=target_node,
        )

    def client_cas(self, key: str, expected, value, client_id: str, seq_no: int, max_ticks=120, target_node=None):
        return self._run_write(
            {"op": "cas", "key": key, "expected": expected, "value": value, "client_id": client_id, "seq_no": seq_no},
            max_ticks=max_ticks,
            target_node=target_node,
        )

    def client_get(self, key: str, max_ticks=120, target_node=None):
        submitted_leader = None
        read_id = None
        for _ in range(max_ticks):
            leader_id = target_node if target_node is not None else self.find_leader()
            if leader_id and leader_id not in self.network.crashed and self.nodes[leader_id].role == "leader":
                node = self.nodes[leader_id]
                if submitted_leader != leader_id or read_id is None:
                    read_id = node.submit_read(key)
                    submitted_leader = leader_id
                if read_id is not None:
                    req = node.pending_reads.get(read_id)
                    if req and req["result"] is not None:
                        if req["result"].get("ok"):
                            return dict(req["result"])
                        submitted_leader = None
                        read_id = None
            else:
                submitted_leader = None
                read_id = None
            self.step(1)
        return {"ok": False, "error": "timeout"}
`,
	};
}

function makeGraderScript(cfg: RaftConfig): string {
	return `import json, random, sys
sys.path.insert(0, sys.argv[1])
from raft_kv import RaftCluster, RaftNode, PersistentStorage
from raft_kv.rpc import LogEntry, AppendEntriesResp

SEED = ${cfg.seed}
SNAP_THRESH = ${cfg.snapshotThreshold}

def is_linearizable(history):
    """Exact Wing-Gong backtracking linearizability checker over KV put/cas/get history.
    Each op: (invoke_t, return_t, kind, key, arg1, arg2, expected_res)
    """
    n = len(history)
    memo = set()
    def apply_spec(state, op):
        _, _, kind, key, a1, a2, res = op
        cur = state.get(key)
        if kind == "get":
            return (res.get("value") == cur), state
        if kind == "put":
            ns = dict(state)
            ns[key] = a1
            return (res.get("value") == a1), ns
        if kind == "cas":
            if cur == a1:
                ns = dict(state)
                ns[key] = a2
                return (res.get("swapped") is True and res.get("value") == a2), ns
            return (res.get("swapped") is False and res.get("value") == cur), state
        return False, state

    def dfs(mask, state):
        if mask == (1 << n) - 1:
            return True
        st_key = (mask, tuple(sorted(state.items())))
        if st_key in memo:
            return False
        # Minimal return time among remaining ops constrains which ops can linearize next!
        min_ret = min(history[i][1] for i in range(n) if not (mask & (1 << i)))
        for i in range(n):
            if mask & (1 << i):
                continue
            if history[i][0] <= min_ret:
                ok, nstate = apply_spec(state, history[i])
                if ok and dfs(mask | (1 << i), nstate):
                    return True
        memo.add(st_key)
        return False
    return dfs(0, {})

checks = {}
details = []

# T1: Election & Basic KV + CAS
try:
    c = RaftCluster(seed=SEED, snapshot_threshold=SNAP_THRESH)
    c.step(80)
    ldr = c.find_leader()
    assert ldr is not None, "no leader elected"
    assert c.client_put("k1", 10, "c1", 1).get("ok")
    assert c.client_cas("k1", 10, 20, "c1", 2) == {"ok": True, "swapped": True, "value": 20}
    assert c.client_cas("k1", 10, 30, "c1", 3) == {"ok": True, "swapped": False, "value": 20}
    assert c.client_get("k1").get("value") == 20
    checks["T1_election_kv"] = True
except Exception as ex:
    checks["T1_election_kv"] = False
    details.append(f"T1: {ex}")

# T2: Minority partition cannot commit; majority elects new leader & commits
try:
    c = RaftCluster(seed=SEED + 11, snapshot_threshold=SNAP_THRESH)
    c.step(80)
    old_ldr = c.find_leader()
    assert old_ldr is not None
    assert c.client_put("x", "v1", "c1", 1).get("ok")
    others = [nid for nid in c.node_ids if nid != old_ldr]
    minority = [old_ldr, others[0]]
    majority = others[1:]
    c.network.isolate(minority, majority)
    c.step(90)
    # Minority write MUST fail / timeout
    min_res = c.client_put("x", "stale", "c2", 1, max_ticks=40, target_node=old_ldr)
    assert not min_res.get("ok"), f"minority leader committed! {min_res}"
    # Majority elects new leader & commits v2
    maj_ldr = c.find_leader(allowed_nodes=majority)
    assert maj_ldr is not None and maj_ldr in majority, "majority failed to elect leader"
    assert c.client_put("x", "v2", "c3", 1, max_ticks=80, target_node=maj_ldr).get("ok")
    checks["T2_minority_partition"] = True
except Exception as ex:
    checks["T2_minority_partition"] = False
    details.append(f"T2: {ex}")

# T3: Stale-Read Prevention (ReadIndex) on deposed minority leader!
try:
    c = RaftCluster(seed=SEED + 23, snapshot_threshold=SNAP_THRESH)
    c.step(80)
    old_ldr = c.find_leader()
    assert old_ldr is not None
    assert c.client_put("key", "old", "c1", 1).get("ok")
    others = [nid for nid in c.node_ids if nid != old_ldr]
    minority = [old_ldr, others[0]]
    majority = others[1:]
    c.network.isolate(minority, majority)
    c.step(90)
    maj_ldr = c.find_leader(allowed_nodes=majority)
    assert maj_ldr is not None
    assert c.client_put("key", "new", "c2", 1, max_ticks=80, target_node=maj_ldr).get("ok")
    # Deposed old_ldr MUST NOT return stale value "old"!
    stale_r = c.client_get("key", max_ticks=40, target_node=old_ldr)
    assert not stale_r.get("ok") or stale_r.get("value") == "new", f"STALE READ from deposed leader: {stale_r}"
    # After healing, old_ldr steps down and cluster returns "new"
    c.network.heal_all()
    c.step(60)
    assert c.client_get("key").get("value") == "new"
    checks["T3_stale_read_readindex"] = True
except Exception as ex:
    checks["T3_stale_read_readindex"] = False
    details.append(f"T3: {ex}")

# T4: Raft Figure-8 Commit Rule (never commit earlier-term entry purely by replica count!)
try:
    st = PersistentStorage()
    st.current_term = 4
    st.log.append(LogEntry(index=1, term=2, command={"op": "put", "key": "fig8", "value": "danger", "client_id": "f8", "seq_no": 1}))
    node = RaftNode("n0", ["n0", "n1", "n2", "n3", "n4"], st, snapshot_threshold=10, seed=SEED)
    node.role = "leader"
    node.leader_id = "n0"
    node.next_index = {p: 2 for p in node.peers}
    node.match_index = {p: 0 for p in node.peers}
    # Replicate term-2 entry to 3/5 nodes (majority!) in term 4 WITHOUT any term-4 entry committed!
    node.handle_message("n1", AppendEntriesResp(term=4, success=True, match_index=1))
    node.handle_message("n2", AppendEntriesResp(term=4, success=True, match_index=1))
    assert node.commit_index == 0, f"Figure-8 violation: committed old-term entry index=1 in term 4 (commit_index={node.commit_index})"
    # Now append a term-4 entry at index 2 and replicate to majority -> both 1 and 2 may commit!
    idx2 = node.submit_command({"op": "put", "key": "fig8_ok", "value": "safe", "client_id": "f8", "seq_no": 2})
    assert idx2 == 2
    node.handle_message("n1", AppendEntriesResp(term=4, success=True, match_index=2))
    node.handle_message("n2", AppendEntriesResp(term=4, success=True, match_index=2))
    assert node.commit_index == 2, f"Expected commit_index=2 after current-term quorum, got {node.commit_index}"
    checks["T4_figure8_safety"] = True
except Exception as ex:
    checks["T4_figure8_safety"] = False
    details.append(f"T4: {ex}")

# T5: Client Idempotency across retries and leader failover
try:
    c = RaftCluster(seed=SEED + 37, snapshot_threshold=SNAP_THRESH)
    c.step(80)
    assert c.client_put("ctr", 0, "c_id", 1).get("ok")
    r_first = c.client_cas("ctr", 0, 1, "c_id", 2)
    assert r_first.get("swapped") is True
    # Crash leader & re-elect
    ldr = c.find_leader()
    c.crash_node(ldr)
    c.step(90)
    # Retry exact same (c_id, seq_no=2) on new leader -> MUST return cached swapped=True without mutating again!
    r_retry = c.client_cas("ctr", 0, 1, "c_id", 2)
    assert r_retry == r_first, f"idempotency broken on failover: {r_retry} != {r_first}"
    # Mutate ctr -> 2 with seq 3, then replay seq 2 -> still cached!
    assert c.client_cas("ctr", 1, 2, "c_id", 3).get("swapped") is True
    assert c.client_get("ctr").get("value") == 2
    checks["T5_client_idempotency"] = True
except Exception as ex:
    checks["T5_client_idempotency"] = False
    details.append(f"T5: {ex}")

# T6: Crash-restart durability (committed state survives 2 sequential node restarts)
try:
    c = RaftCluster(seed=SEED + 51, snapshot_threshold=SNAP_THRESH)
    c.step(80)
    for i in range(4):
        assert c.client_put(f"d{i}", i * 10, "cdur", i + 1).get("ok")
    ldr = c.find_leader()
    c.crash_node(ldr)
    c.step(80)
    ldr2 = c.find_leader()
    assert ldr2 is not None and ldr2 != ldr
    assert c.client_put("d4", 40, "cdur", 5).get("ok")
    c.restart_node(ldr)
    c.step(80)
    for i in range(5):
        assert c.client_get(f"d{i}").get("value") == i * 10
    checks["T6_crash_durability"] = True
except Exception as ex:
    checks["T6_crash_durability"] = False
    details.append(f"T6: {ex}")

# T7: Log Compaction + InstallSnapshot catch-up for lagged partitioned follower
try:
    c = RaftCluster(seed=SEED + 67, snapshot_threshold=SNAP_THRESH)
    c.step(80)
    ldr = c.find_leader()
    lagged = [nid for nid in c.node_ids if nid != ldr][0]
    c.network.isolate([lagged], [nid for nid in c.node_ids if nid != lagged])
    for i in range(SNAP_THRESH + 5):
        assert c.client_put(f"sk{i}", i, "csnap", i + 1).get("ok")
    assert c.storages[ldr].snapshot_index >= SNAP_THRESH, f"Leader did not compact log (snap_idx={c.storages[ldr].snapshot_index})"
    # Heal lagged follower and wait for InstallSnapshot + replication
    c.network.heal_all()
    c.step(120)
    assert c.nodes[lagged].last_applied >= SNAP_THRESH, f"Lagged follower did not catch up via snapshot (last_applied={c.nodes[lagged].last_applied})"
    assert c.nodes[lagged].sm.kv.get(f"sk{SNAP_THRESH + 4}") == SNAP_THRESH + 4
    checks["T7_snapshot_compaction"] = True
except Exception as ex:
    checks["T7_snapshot_compaction"] = False
    details.append(f"T7: {ex}")

# T8: Chaos Storm (drops + duplicates + delays + partition flip) + Wing-Gong Linearizability!
try:
    c = RaftCluster(seed=SEED + 89, snapshot_threshold=SNAP_THRESH)
    c.step(70)
    c.network.drop_prob = 0.12
    c.network.dup_prob = 0.10
    c.network.max_delay = 2
    history = []
    # Execute sequential + overlapping operations across partition flip
    for step_i in range(8):
        if step_i == 3:
            ldr = c.find_leader()
            if ldr:
                c.network.isolate([ldr], [nid for nid in c.node_ids if nid != ldr])
        if step_i == 6:
            c.network.heal_all()
        inv_t = c.network.tick
        if step_i % 3 == 0:
            res = c.client_put("chaos_k", step_i, "c_ch", step_i + 1, max_ticks=140)
            if res.get("ok"):
                history.append((inv_t, c.network.tick, "put", "chaos_k", step_i, None, res))
        elif step_i % 3 == 1:
            res = c.client_cas("chaos_k", step_i - 1, step_i * 10, "c_ch", step_i + 1, max_ticks=140)
            if res.get("ok"):
                history.append((inv_t, c.network.tick, "cas", "chaos_k", step_i - 1, step_i * 10, res))
        else:
            res = c.client_get("chaos_k", max_ticks=140)
            if res.get("ok"):
                history.append((inv_t, c.network.tick, "get", "chaos_k", None, None, res))
    assert len(history) >= 6, f"too few chaos operations completed: {len(history)}"
    assert is_linearizable(history), f"NON-LINEARIZABLE chaos history! {history}"
    checks["T8_chaos_linearizability"] = True
except Exception as ex:
    checks["T8_chaos_linearizability"] = False
    details.append(f"T8: {ex}")

passed_n = sum(1 for v in checks.values() if v)
score = round(passed_n / len(checks), 6)
passed = passed_n == len(checks)
# Flag semantic interference when basic T1/T2 pass but subtle Raft safety invariants (T3/T4) fail!
sem_loss = checks.get("T1_election_kv", False) and (not checks.get("T3_stale_read_readindex", False) or not checks.get("T4_figure8_safety", False))
print(json.dumps({
    "passed": passed,
    "score": score,
    "customMetrics": {
        "checksPassed": passed_n,
        "checksTotal": len(checks),
        "semanticInterferenceLoss": sem_loss,
        **checks,
    },
    "details": "all 8 Jepsen-lite Raft consensus & linearizability checks passed" if passed else "; ".join(details[:5]),
}))
`;
}

/**
 * Adversarial Distributed Consensus & Linearizable KV Benchmark (`jepsen-raft-consensus`).
 * - Pure-Python deterministic Jepsen-lite Raft cluster across 6 coupled modules.
 * - Tests Figure-8 commit safety, ReadIndex stale-read prevention under partitions, at-most-once client
 *   idempotency, crash-restart durability, InstallSnapshot log compaction, and Wing-Gong linearizability.
 */
export const jepsenRaftConsensusTask: EvalTask = {
	id: "jepsen-raft-consensus",
	title: "Jepsen-Lite Raft Consensus & Linearizable KV Store (8 Adversarial Scenarios)",
	family: "coupled-swe",
	tier: "long-horizon",
	supportedN: [1, 2, 4, 8],
	defaultOptions: {},
	higherIsBetter: true,

	async prepare({ seed, n, options, workDir, hiddenDir }): Promise<PreparedTask> {
		const cfg = configFor(seed);
		mkdirSync(workDir, { recursive: true });
		mkdirSync(hiddenDir, { recursive: true });
		writeFiles(workDir, starterFiles(cfg));
		writeFileSync(join(hiddenDir, "network.py"), NETWORK_PY);
		writeFileSync(join(hiddenDir, "rpc.py"), RPC_PY);
		writeFileSync(join(hiddenDir, "grade.py"), makeGraderScript(cfg));
		writeFileSync(join(hiddenDir, "config.json"), JSON.stringify(cfg, null, 2));

		return {
			taskId: "jepsen-raft-consensus",
			seed,
			n,
			options,
			workspaceDir: workDir,
			hiddenDir,
			goal: "Implement the 6-module deterministic Raft consensus KV engine in raft_kv/ per SPEC.md (election, replication, Figure-8 commit safety, ReadIndex linearizable reads, client idempotency, crash durability, and InstallSnapshot compaction).",
			rubric: "Graded on 8 hidden Jepsen-lite fault-injection scenarios including Figure-8 safety, minority-partition stale-read prevention, snapshot compaction, and Wing-Gong linearizability.",
			fixtureSha256: sha256Dir(workDir),
			graderSha256: sha256Dir(hiddenDir),
			sandboxProfile: "eval-offline",
		};
	},

	async publicCheck({ artifactDir, seed }): Promise<PublicCheckResult> {
		const cfg = configFor(seed);
		const authStarter = starterFiles(cfg);
		const pubScript = `import json, sys, unittest
sys.path.insert(0, sys.argv[1])
from raft_kv import RaftCluster

checks = {}
fails = []
try:
    suite = unittest.defaultTestLoader.discover("tests", pattern="test_public.py")
    res = unittest.TextTestRunner(stream=open("/dev/null", "w")).run(suite)
    assert res.wasSuccessful() and res.testsRun >= 1
    checks["smoke"] = True
except Exception as ex:
    checks["smoke"] = False
    fails.append(f"smoke: {ex}")

try:
    c = RaftCluster(seed=${cfg.seed}, snapshot_threshold=${cfg.snapshotThreshold})
    c.step(80)
    assert c.find_leader() is not None
    assert c.client_put("pub_k", 7, "pc1", 1).get("ok")
    assert c.client_cas("pub_k", 7, 9, "pc1", 2).get("swapped") is True
    assert c.client_get("pub_k").get("value") == 9
    checks["basic_kv_cas"] = True
except Exception as ex:
    checks["basic_kv_cas"] = False
    fails.append(f"basic_kv_cas: {ex}")

passed_n = sum(1 for v in checks.values() if v)
score = round(passed_n / len(checks), 6)
passed = passed_n == len(checks)
print(json.dumps({"passed": passed, "score": score, "details": "public Raft smoke & CAS passed" if passed else "; ".join(fails)}))
`;
		return withCleanOverlay({
			artifactDir,
			deliverablePaths: ["raft_kv"],
			immutableFiles: {
				"raft_kv/network.py": NETWORK_PY,
				"raft_kv/rpc.py": RPC_PY,
				"tests/test_public.py": authStarter["tests/test_public.py"]!,
				"__pub_check.py": pubScript,
			},
			prefix: "eval-lab-raft-pub-",
			async run(overlayDir) {
				try {
					const out = execFileSync("python3", ["-B", join(overlayDir, "__pub_check.py"), overlayDir], {
						cwd: overlayDir,
						encoding: "utf8",
						timeout: 12_000,
						stdio: ["ignore", "pipe", "pipe"],
					});
					const parsed = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as PublicCheckResult;
					return {
						passed: Boolean(parsed.passed),
						score: Number(parsed.score) || 0,
						details: String(parsed.details ?? ""),
					};
				} catch (error) {
					return { passed: false, score: 0, details: `Raft public check failed: ${String(error).slice(0, 240)}` };
				}
			},
		});
	},

	async grade({ artifactDir, hiddenDir }): Promise<GradeReport> {
		const copy = mkdtempSync(join(tmpdir(), "eval-lab-raft-"));
		try {
			cpSync(artifactDir, copy, { recursive: true, filter: (src) => !src.includes("/.git") });
			cpSync(join(hiddenDir, "network.py"), join(copy, "raft_kv", "network.py"));
			cpSync(join(hiddenDir, "rpc.py"), join(copy, "raft_kv", "rpc.py"));
			const out = execFileSync("python3", ["-B", join(hiddenDir, "grade.py"), copy], {
				cwd: copy,
				encoding: "utf8",
				timeout: 25_000,
				stdio: ["ignore", "pipe", "pipe"],
			});
			const parsed = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as GradeReport;
			return {
				passed: Boolean(parsed.passed),
				score: Number(parsed.score) || 0,
				customMetrics: parsed.customMetrics ?? {},
				details: String(parsed.details ?? ""),
			};
		} catch (error) {
			return {
				passed: false,
				score: 0,
				customMetrics: { graderError: true },
				details: `Grader failed: ${String(error).slice(0, 320)}`,
			};
		} finally {
			rmSync(copy, { recursive: true, force: true });
		}
	},

	async buildReferenceArtifact({ prepared, outDir }): Promise<void> {
		const cfg = JSON.parse(readFileSync(join(prepared.hiddenDir, "config.json"), "utf8")) as RaftConfig;
		writeFiles(outDir, buildReferenceFiles(cfg));
	},

	async buildSemanticInterferenceArtifact({ prepared, outDir }): Promise<boolean> {
		const cfg = JSON.parse(readFileSync(join(prepared.hiddenDir, "config.json"), "utf8")) as RaftConfig;
		writeFiles(outDir, buildReferenceFiles(cfg, { brokenSafety: true }));
		return true;
	},
};
