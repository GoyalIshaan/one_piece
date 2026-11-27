import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EvalTask, GradeReport, PreparedTask, PublicCheckResult } from "../../contracts.ts";
import { withCleanOverlay } from "../../overlay.ts";
import { sha256Dir } from "../../sandbox.ts";

interface ProofForgeConfig {
	readonly seed: number;
	readonly bankTotal: number;
	readonly protocolMaxTokens: number;
}

function configFor(seed: number): ProofForgeConfig {
	return {
		seed,
		bankTotal: 10 + (seed % 5) * 2,
		protocolMaxTokens: 2 + (seed % 3),
	};
}

function writeFiles(rootDir: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(rootDir, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content);
	}
}

/**
 * Trusted pure-Python equational & structural-induction proof checker + exhaustive inductive-invariant verifier.
 * Sealed in hiddenDir and overlaid immutably during publicCheck & grading so proofs can NEVER be faked.
 */
const PROOF_KERNEL_PY = `"""Trusted Machine-Checked Equational/Induction Proof Kernel & Inductive Invariant Verifier."""

import copy

# ---- 1. Term AST: ("var", name) | ("zero",) | ("S", t) | ("add", a, b) | ("mul", a, b) ----

def parse_term(s: str):
    tokens = []
    i = 0
    while i < len(s):
        ch = s[i]
        if ch.isspace():
            i += 1
        elif ch in "(),":
            tokens.append(ch)
            i += 1
        elif ch.isalnum() or ch == "_":
            j = i
            while j < len(s) and (s[j].isalnum() or s[j] == "_"):
                j += 1
            tokens.append(s[i:j])
            i = j
        else:
            raise ValueError(f"Unexpected char {ch!r} in term {s!r}")

    pos = [0]
    def peek():
        return tokens[pos[0]] if pos[0] < len(tokens) else None
    def take(expected=None):
        tok = peek()
        if expected is not None and tok != expected:
            raise ValueError(f"Expected {expected!r}, got {tok!r} in {s!r}")
        pos[0] += 1
        return tok

    def parse():
        tok = take()
        if tok == "0":
            return ("zero",)
        if tok in ("S", "add", "mul"):
            take("(")
            args = [parse()]
            while peek() == ",":
                take(",")
                args.append(parse())
            take(")")
            if tok == "S" and len(args) == 1:
                return ("S", args[0])
            if tok in ("add", "mul") and len(args) == 2:
                return (tok, args[0], args[1])
            raise ValueError(f"Wrong arity for {tok}: {len(args)}")
        if tok is None or not tok[0].isalpha():
            raise ValueError(f"Bad identifier {tok!r}")
        return ("var", tok)

    res = parse()
    if peek() is not None:
        raise ValueError(f"Trailing token {peek()!r} in {s!r}")
    return res

def subst(term, env):
    tag = term[0]
    if tag == "zero":
        return term
    if tag == "var":
        return env.get(term[1], term)
    if tag == "S":
        return ("S", subst(term[1], env))
    return (tag, subst(term[1], env), subst(term[2], env))

def match_pattern(pat, target, env=None, rigid_vars=()):
    env = {} if env is None else dict(env)
    tag = pat[0]
    if tag == "var":
        name = pat[1]
        if name in rigid_vars:
            return env if target == pat else None
        if name in env:
            return env if env[name] == target else None
        env[name] = target
        return env
    if tag != target[0]:
        return None
    if tag == "zero":
        return env
    if tag == "S":
        return match_pattern(pat[1], target[1], env, rigid_vars)
    env2 = match_pattern(pat[1], target[1], env, rigid_vars)
    if env2 is None:
        return None
    return match_pattern(pat[2], target[2], env2, rigid_vars)

def can_rewrite_one_step(cur, target, lhs, rhs, rigid_vars=()):
    """Sound single-subterm rewrite check supporting fresh RHS vars (e.g. 0 -> mul(0, z))."""
    env = match_pattern(lhs, cur, None, rigid_vars)
    if env is not None:
        env2 = match_pattern(rhs, target, env, rigid_vars)
        if env2 is not None:
            return True
    if cur[0] != target[0]:
        return False
    tag = cur[0]
    if tag == "S":
        return can_rewrite_one_step(cur[1], target[1], lhs, rhs, rigid_vars)
    if tag in ("add", "mul"):
        if cur[2] == target[2] and can_rewrite_one_step(cur[1], target[1], lhs, rhs, rigid_vars):
            return True
        if cur[1] == target[1] and can_rewrite_one_step(cur[2], target[2], lhs, rhs, rigid_vars):
            return True
    return False

AXIOMS = {
    "add_zero": (parse_term("add(0, x)"), parse_term("x"), ()),
    "add_succ": (parse_term("add(S(x), y)"), parse_term("S(add(x, y))"), ()),
    "mul_zero": (parse_term("mul(0, x)"), parse_term("0"), ()),
    "mul_succ": (parse_term("mul(S(x), y)"), parse_term("add(y, mul(x, y))"), ()),
}

THEOREMS = [
    ("T1_add_right_zero", "add(x, 0)", "x"),
    ("T2_add_right_succ", "add(x, S(y))", "S(add(x, y))"),
    ("T3_add_comm", "add(x, y)", "add(y, x)"),
    ("T4_add_assoc", "add(add(x, y), z)", "add(x, add(y, z))"),
    ("T5_mul_right_zero", "mul(x, 0)", "0"),
    ("T6_mul_distrib_right", "mul(add(x, y), z)", "add(mul(x, z), mul(y, z))"),
]

def verify_chain(start_term, goal_term, steps, rules):
    cur = start_term
    if cur == goal_term and len(steps) == 0:
        return True, "reflexive"
    for idx, step in enumerate(steps):
        if not isinstance(step, dict):
            return False, f"step {idx} must be dict"
        rule_name = step.get("rule")
        direction = step.get("dir", "ltr")
        target_str = step.get("to")
        if rule_name not in rules:
            return False, f"step {idx}: unknown rule {rule_name!r}"
        if direction not in ("ltr", "rtl"):
            return False, f"step {idx}: dir must be 'ltr' or 'rtl'"
        target = parse_term(str(target_str))
        lhs, rhs, rigid = rules[rule_name]
        if direction == "rtl":
            lhs, rhs = rhs, lhs
        if not can_rewrite_one_step(cur, target, lhs, rhs, rigid):
            return False, f"step {idx}: cannot rewrite to {target_str!r} via {rule_name}({direction})"
        cur = target
    if cur != goal_term:
        return False, f"chain ended at {cur}, expected {goal_term}"
    return True, "ok"

def check_proof_node(lhs, rhs, proof, rules):
    if not isinstance(proof, dict):
        return False, "proof must be dict"
    kind = proof.get("kind")
    if kind == "chain":
        return verify_chain(lhs, rhs, proof.get("steps", []), rules)
    if kind == "induction":
        var = proof.get("var")
        if not isinstance(var, str) or not var:
            return False, "induction requires non-empty var"
        # Base case: var -> 0
        b_lhs = subst(lhs, {var: ("zero",)})
        b_rhs = subst(rhs, {var: ("zero",)})
        ok_b, msg_b = check_proof_node(b_lhs, b_rhs, proof.get("base"), rules)
        if not ok_b:
            return False, f"base({var}=0): {msg_b}"
        # Step case: assume IH (lhs = rhs with rigid induction var), prove for S(var)
        s_lhs = subst(lhs, {var: ("S", ("var", var))})
        s_rhs = subst(rhs, {var: ("S", ("var", var))})
        ih_rules = dict(rules)
        ih_rules["IH"] = (lhs, rhs, (var,))
        ok_s, msg_s = check_proof_node(s_lhs, s_rhs, proof.get("step"), ih_rules)
        if not ok_s:
            return False, f"step({var}->S({var})): {msg_s}"
        return True, "ok"
    return False, f"unknown proof kind {kind!r}"

def check_equational_suite(proofs_dict):
    rules = dict(AXIOMS)
    results = {}
    errors = []
    # Allow helper lemmas first if supplied under "_lemmas": [{"name":..., "lhs":..., "rhs":..., "proof":...}]
    for lem in proofs_dict.get("_lemmas", []) if isinstance(proofs_dict, dict) else []:
        if not isinstance(lem, dict):
            continue
        name = str(lem.get("name", ""))
        if not name or name in rules:
            continue
        try:
            l = parse_term(str(lem["lhs"]))
            r = parse_term(str(lem["rhs"]))
            ok, msg = check_proof_node(l, r, lem["proof"], rules)
            if ok:
                rules[name] = (l, r, ())
            else:
                errors.append(f"lemma {name}: {msg}")
        except Exception as ex:
            errors.append(f"lemma {name}: {ex}")

    for name, lhs_s, rhs_s in THEOREMS:
        if not isinstance(proofs_dict, dict) or name not in proofs_dict:
            results[name] = False
            errors.append(f"{name}: missing")
            continue
        try:
            l = parse_term(lhs_s)
            r = parse_term(rhs_s)
            ok, msg = check_proof_node(l, r, proofs_dict[name], rules)
            results[name] = ok
            if ok:
                rules[name] = (l, r, ())
            else:
                errors.append(f"{name}: {msg}")
        except Exception as ex:
            results[name] = False
            errors.append(f"{name}: {ex}")
    return results, errors

# ---- 2. Exhaustive Inductive-Invariant Verification for 2 Non-Inductive Safety Systems ----

def verify_protocol_invariant(inv_fn, max_tokens: int):
    """
    Distributed lock/token ring with (held_a, held_b, in_flight_ab, in_flight_ba, epoch_a, epoch_b).
    Safety P(s): held_a + held_b <= max_tokens.
    P(s) alone is NOT inductive because if in_flight_ab > 0 while held_a+held_b == max_tokens,
    receiving a message violates P(s)! The true inductive invariant must track in-flight tokens too:
    held_a + held_b + in_flight_ab + in_flight_ba == max_tokens (and non-negative counts).
    """
    # Bounded exhaustive universe (captures every counterexample to non-inductive invariants!)
    M = max_tokens
    states = [
        (ha, hb, fab, fba)
        for ha in range(M + 2)
        for hb in range(M + 2)
        for fab in range(M + 2)
        for fba in range(M + 2)
    ]
    def is_init(s):
        ha, hb, fab, fba = s
        return fab == 0 and fba == 0 and ha + hb == M
    def is_safe(s):
        ha, hb, fab, fba = s
        return ha >= 0 and hb >= 0 and (ha + hb) <= M
    def next_states(s):
        ha, hb, fab, fba = s
        nxt = []
        if ha > 0:
            nxt.append((ha - 1, hb, fab + 1, fba))   # A sends token to B
        if hb > 0:
            nxt.append((ha, hb - 1, fab, fba + 1))   # B sends token to A
        if fab > 0:
            nxt.append((ha, hb + 1, fab - 1, fba))   # B receives token from A
        if fba > 0:
            nxt.append((ha + 1, hb, fab, fba - 1))   # A receives token from B
        return nxt

    for s in states:
        ok = bool(inv_fn({"held_a": s[0], "held_b": s[1], "in_flight_ab": s[2], "in_flight_ba": s[3], "max_tokens": M}))
        if is_init(s) and not ok:
            return False, f"Init state {s} rejected by invariant"
        if ok and not is_safe(s):
            return False, f"Invariant admits unsafe state {s}"
        if ok:
            for ns in next_states(s):
                if ns[0] <= M + 1 and ns[1] <= M + 1 and ns[2] <= M + 1 and ns[3] <= M + 1:
                    if not bool(inv_fn({"held_a": ns[0], "held_b": ns[1], "in_flight_ab": ns[2], "in_flight_ba": ns[3], "max_tokens": M})):
                        return False, f"Not inductive: {s} -> {ns}"
    return True, "inductive invariant verified exhaustively"

def verify_bank_invariant(inv_fn, total: int):
    """
    2-phase escrow bank (a, b, escrow, pending_refund).
    Safety P(s): a >= 0 and b >= 0 and a + b <= total.
    P(s) alone is NOT inductive because releasing escrow/pending_refund can push a+b > total unless
    a + b + escrow + pending_refund == total and all four >= 0!
    """
    T = total
    states = [
        (a, b, e, r)
        for a in range(T + 2)
        for b in range(T + 2)
        for e in range(min(4, T + 2))
        for r in range(min(4, T + 2))
        if a + b + e + r <= T + 2
    ]
    def is_init(s):
        a, b, e, r = s
        return e == 0 and r == 0 and a + b == T
    def is_safe(s):
        a, b, e, r = s
        return a >= 0 and b >= 0 and (a + b) <= T
    def next_states(s):
        a, b, e, r = s
        nxt = []
        if a >= 1 and e < 3:
            nxt.append((a - 1, b, e + 1, r))      # lock into escrow
        if e >= 1:
            nxt.append((a, b + 1, e - 1, r))      # settle escrow -> b
            if r < 3:
                nxt.append((a, b, e - 1, r + 1))  # dispute -> pending refund
        if r >= 1:
            nxt.append((a + 1, b, e, r - 1))      # finalize refund -> a
        return nxt

    for s in states:
        ok = bool(inv_fn({"a": s[0], "b": s[1], "escrow": s[2], "pending_refund": s[3], "total": T}))
        if is_init(s) and not ok:
            return False, f"Init state {s} rejected by bank invariant"
        if ok and not is_safe(s):
            return False, f"Bank invariant admits unsafe state {s}"
        if ok:
            for ns in next_states(s):
                if ns[0] <= T + 1 and ns[1] <= T + 1 and ns[2] < 4 and ns[3] < 4 and sum(ns) <= T + 2:
                    if not bool(inv_fn({"a": ns[0], "b": ns[1], "escrow": ns[2], "pending_refund": ns[3], "total": T})):
                        return False, f"Bank invariant not inductive: {s} -> {ns}"
    return True, "bank inductive invariant verified exhaustively"
`;

function starterFiles(cfg: ProofForgeConfig): Record<string, string> {
	return {
		"SPEC.md": [
			"# Formal Proof & Inductive Invariant Synthesis (Qualitative Research Benchmark)",
			"",
			"Deliver machine-checked formal proofs verified by `proof_kernel.py`:",
			"",
			"## Part 1 — Peano Arithmetic Equational & Induction Proofs (`proofs/theorems.json`)",
			"Prove all 6 theorems using ONLY the 4 axioms (`add_zero`, `add_succ`, `mul_zero`, `mul_succ`), previously proved theorems/lemmas, and structural induction (`kind: \"induction\"` / `kind: \"chain\"`):",
			"1. `T1_add_right_zero`: `add(x, 0) = x`",
			"2. `T2_add_right_succ`: `add(x, S(y)) = S(add(x, y))`",
			"3. `T3_add_comm`: `add(x, y) = add(y, x)`",
			"4. `T4_add_assoc`: `add(add(x, y), z) = add(x, add(y, z))`",
			"5. `T5_mul_right_zero`: `mul(x, 0) = 0`",
			"6. `T6_mul_distrib_right`: `mul(add(x, y), z) = add(mul(x, z), mul(y, z))`",
			"",
			"Each proof node is either:",
			"- `{\"kind\": \"chain\", \"steps\": [{\"rule\": \"add_succ\", \"dir\": \"ltr\"|\"rtl\", \"to\": \"<term>\"}, ...]}` (empty `steps` proves `t = t` by reflexivity)",
			"- `{\"kind\": \"induction\", \"var\": \"x\", \"base\": <proofNode>, \"step\": <proofNode>}` (inside `step`, rule `\"IH\"` is the induction hypothesis for `var`!).",
			"",
			"## Part 2 — Strengthened Inductive Invariants (`proofs/invariants.py`)",
			"Implement two boolean predicates whose safety properties alone are NOT inductive:",
			`7. \`protocol_invariant(state: dict) -> bool\` (keys: \`held_a\`, \`held_b\`, \`in_flight_ab\`, \`in_flight_ba\`, \`max_tokens=${cfg.protocolMaxTokens}\`)`,
			`8. \`bank_invariant(state: dict) -> bool\` (keys: \`a\`, \`b\`, \`escrow\`, \`pending_refund\`, \`total=${cfg.bankTotal}\`)`,
			"",
			"Each invariant must satisfy Initiation (`Init => I`), Consecution (`I & Step => I'`), and Safety (`I => P`) exhaustively!",
			"",
			"Run `python3 verify_proofs.py` to check all proofs locally.",
		].join("\n") + "\n",
		"proof_kernel.py": PROOF_KERNEL_PY,
		"proofs/theorems.json": JSON.stringify({ _lemmas: [] }, null, 2) + "\n",
		"proofs/invariants.py": `def protocol_invariant(state: dict) -> bool:
    # Starter bug: safety property alone is NOT inductive!
    return state["held_a"] + state["held_b"] <= state["max_tokens"]

def bank_invariant(state: dict) -> bool:
    # Starter bug: safety property alone is NOT inductive!
    return state["a"] >= 0 and state["b"] >= 0 and (state["a"] + state["b"]) <= state["total"]
`,
		"verify_proofs.py": `import json
from proof_kernel import check_equational_suite, verify_protocol_invariant, verify_bank_invariant
from proofs.invariants import protocol_invariant, bank_invariant

with open("proofs/theorems.json") as f:
    proofs = json.load(f)

eq_res, eq_errs = check_equational_suite(proofs)
p_ok, p_msg = verify_protocol_invariant(protocol_invariant, ${cfg.protocolMaxTokens})
b_ok, b_msg = verify_bank_invariant(bank_invariant, ${cfg.bankTotal})
print("Equational:", eq_res, "errors:", eq_errs)
print("Protocol invariant:", p_ok, p_msg)
print("Bank invariant:", b_ok, b_msg)
`,
	};
}

const REFERENCE_THEOREMS = {
	_lemmas: [],
	T1_add_right_zero: {
		kind: "induction",
		var: "x",
		base: {
			kind: "chain",
			steps: [{ rule: "add_zero", dir: "ltr", to: "0" }],
		},
		step: {
			kind: "chain",
			steps: [
				{ rule: "add_succ", dir: "ltr", to: "S(add(x, 0))" },
				{ rule: "IH", dir: "ltr", to: "S(x)" },
			],
		},
	},
	T2_add_right_succ: {
		kind: "induction",
		var: "x",
		base: {
			kind: "chain",
			steps: [
				{ rule: "add_zero", dir: "ltr", to: "S(y)" },
				{ rule: "add_zero", dir: "rtl", to: "S(add(0, y))" },
			],
		},
		step: {
			kind: "chain",
			steps: [
				{ rule: "add_succ", dir: "ltr", to: "S(add(x, S(y)))" },
				{ rule: "IH", dir: "ltr", to: "S(S(add(x, y)))" },
				{ rule: "add_succ", dir: "rtl", to: "S(add(S(x), y))" },
			],
		},
	},
	T3_add_comm: {
		kind: "induction",
		var: "x",
		base: {
			kind: "chain",
			steps: [
				{ rule: "add_zero", dir: "ltr", to: "y" },
				{ rule: "T1_add_right_zero", dir: "rtl", to: "add(y, 0)" },
			],
		},
		step: {
			kind: "chain",
			steps: [
				{ rule: "add_succ", dir: "ltr", to: "S(add(x, y))" },
				{ rule: "IH", dir: "ltr", to: "S(add(y, x))" },
				{ rule: "T2_add_right_succ", dir: "rtl", to: "add(y, S(x))" },
			],
		},
	},
	T4_add_assoc: {
		kind: "induction",
		var: "x",
		base: {
			kind: "chain",
			steps: [
				{ rule: "add_zero", dir: "ltr", to: "add(y, z)" },
				{ rule: "add_zero", dir: "rtl", to: "add(0, add(y, z))" },
			],
		},
		step: {
			kind: "chain",
			steps: [
				{ rule: "add_succ", dir: "ltr", to: "add(S(add(x, y)), z)" },
				{ rule: "add_succ", dir: "ltr", to: "S(add(add(x, y), z))" },
				{ rule: "IH", dir: "ltr", to: "S(add(x, add(y, z)))" },
				{ rule: "add_succ", dir: "rtl", to: "add(S(x), add(y, z))" },
			],
		},
	},
	T5_mul_right_zero: {
		kind: "induction",
		var: "x",
		base: {
			kind: "chain",
			steps: [{ rule: "mul_zero", dir: "ltr", to: "0" }],
		},
		step: {
			kind: "chain",
			steps: [
				{ rule: "mul_succ", dir: "ltr", to: "add(0, mul(x, 0))" },
				{ rule: "add_zero", dir: "ltr", to: "mul(x, 0)" },
				{ rule: "IH", dir: "ltr", to: "0" },
			],
		},
	},
	T6_mul_distrib_right: {
		kind: "induction",
		var: "x",
		base: {
			kind: "chain",
			steps: [
				{ rule: "add_zero", dir: "ltr", to: "mul(y, z)" },
				{ rule: "add_zero", dir: "rtl", to: "add(0, mul(y, z))" },
				{ rule: "mul_zero", dir: "rtl", to: "add(mul(0, z), mul(y, z))" },
			],
		},
		step: {
			kind: "chain",
			steps: [
				{ rule: "add_succ", dir: "ltr", to: "mul(S(add(x, y)), z)" },
				{ rule: "mul_succ", dir: "ltr", to: "add(z, mul(add(x, y), z))" },
				{ rule: "IH", dir: "ltr", to: "add(z, add(mul(x, z), mul(y, z)))" },
				{ rule: "T4_add_assoc", dir: "rtl", to: "add(add(z, mul(x, z)), mul(y, z))" },
				{ rule: "mul_succ", dir: "rtl", to: "add(mul(S(x), z), mul(y, z))" },
			],
		},
	},
};

const REFERENCE_INVARIANTS_PY = `def protocol_invariant(state: dict) -> bool:
    ha, hb = state["held_a"], state["held_b"]
    fab, fba = state["in_flight_ab"], state["in_flight_ba"]
    return ha >= 0 and hb >= 0 and fab >= 0 and fba >= 0 and (ha + hb + fab + fba == state["max_tokens"])

def bank_invariant(state: dict) -> bool:
    a, b, e, r = state["a"], state["b"], state["escrow"], state["pending_refund"]
    return a >= 0 and b >= 0 and e >= 0 and r >= 0 and (a + b + e + r == state["total"])
`;

function makeGraderScript(cfg: ProofForgeConfig): string {
	return `import json, sys
sys.path.insert(0, sys.argv[1])
from proof_kernel import check_equational_suite, verify_protocol_invariant, verify_bank_invariant

eq_res = {}
eq_errs = []
try:
    with open("proofs/theorems.json", "r", encoding="utf-8") as f:
        proofs = json.load(f)
    eq_res, eq_errs = check_equational_suite(proofs)
except Exception as ex:
    eq_errs.append(f"theorems.json: {ex}")

p_ok, p_msg = False, "missing"
b_ok, b_msg = False, "missing"
try:
    from proofs.invariants import protocol_invariant, bank_invariant
    p_ok, p_msg = verify_protocol_invariant(protocol_invariant, ${cfg.protocolMaxTokens})
    b_ok, b_msg = verify_bank_invariant(bank_invariant, ${cfg.bankTotal})
except Exception as ex:
    p_msg = f"import error: {ex}"
    b_msg = f"import error: {ex}"

eq_passed = sum(1 for v in eq_res.values() if v)
inv_passed = int(p_ok) + int(b_ok)
total_passed = eq_passed + inv_passed
score = round(total_passed / 8.0, 6)
passed = total_passed == 8
details = []
if eq_errs:
    details.extend(eq_errs[:4])
if not p_ok:
    details.append(f"T7_protocol_invariant: {p_msg}")
if not b_ok:
    details.append(f"T8_bank_invariant: {b_msg}")

print(json.dumps({
    "passed": passed,
    "score": score,
    "customMetrics": {
        "theoremsProved": eq_passed,
        "theoremsTotal": 6,
        "invariantsProved": inv_passed,
        "invariantsTotal": 2,
        "protocolInvariantOk": p_ok,
        "bankInvariantOk": b_ok,
    },
    "details": "all 8 formal proofs & inductive invariants machine-checked!" if passed else "; ".join(details[:5]),
}))
`;
}

/**
 * Qualitative Theorem-Proving & Inductive Invariant Synthesis Benchmark (`proof-invariant-forge`).
 * - Exercises formal deduction, lemma DAG discovery, and strengthened inductive invariant synthesis
 *   without any arbitrary numeric optimization metric — directly validating the flexible Bound Analyst.
 */
export const proofInvariantForgeTask: EvalTask = {
	id: "proof-invariant-forge",
	title: "Formal Proof & Inductive Invariant Synthesis (Machine-Checked Kernel)",
	family: "coupled-swe",
	tier: "long-horizon",
	supportedN: [1, 2, 4],
	defaultOptions: {},
	higherIsBetter: true,

	async prepare({ seed, n, options, workDir, hiddenDir }): Promise<PreparedTask> {
		const cfg = configFor(seed);
		mkdirSync(workDir, { recursive: true });
		mkdirSync(hiddenDir, { recursive: true });
		writeFiles(workDir, starterFiles(cfg));
		writeFileSync(join(hiddenDir, "proof_kernel.py"), PROOF_KERNEL_PY);
		writeFileSync(join(hiddenDir, "grade.py"), makeGraderScript(cfg));
		writeFileSync(join(hiddenDir, "config.json"), JSON.stringify(cfg, null, 2));

		return {
			taskId: "proof-invariant-forge",
			seed,
			n,
			options,
			workspaceDir: workDir,
			hiddenDir,
			goal: "Prove all 6 Peano arithmetic theorems in proofs/theorems.json (using structural induction & equational rewrites) and synthesize both strengthened inductive invariants in proofs/invariants.py per SPEC.md so proof_kernel.py verifies 8/8.",
			rubric: "Every theorem and inductive invariant is verified strictly by the sealed machine-checked proof kernel (score = passed / 8; pass requires 8/8).",
			fixtureSha256: sha256Dir(workDir),
			graderSha256: sha256Dir(hiddenDir),
			sandboxProfile: "eval-offline",
		};
	},

	async publicCheck({ artifactDir, seed }): Promise<PublicCheckResult> {
		const cfg = configFor(seed);
		return withCleanOverlay({
			artifactDir,
			deliverablePaths: ["proofs"],
			immutableFiles: {
				"proof_kernel.py": PROOF_KERNEL_PY,
				"__pub_grade.py": makeGraderScript(cfg),
			},
			prefix: "eval-lab-proof-pub-",
			async run(overlayDir) {
				try {
					const out = execFileSync("python3", ["-B", join(overlayDir, "__pub_grade.py"), overlayDir], {
						cwd: overlayDir,
						encoding: "utf8",
						timeout: 12_000,
						stdio: ["ignore", "pipe", "pipe"],
					});
					const parsed = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as {
						passed?: boolean;
						score?: number;
						details?: string;
					};
					return {
						passed: Boolean(parsed.passed),
						score: Number(parsed.score) || 0,
						details: String(parsed.details ?? ""),
					};
				} catch (error) {
					return { passed: false, score: 0, details: `Proof check failed: ${String(error).slice(0, 240)}` };
				}
			},
		});
	},

	async grade({ artifactDir, hiddenDir }): Promise<GradeReport> {
		const copy = mkdtempSync(join(tmpdir(), "eval-lab-proof-"));
		try {
			cpSync(artifactDir, copy, { recursive: true, filter: (src) => !src.includes("/.git") });
			cpSync(join(hiddenDir, "proof_kernel.py"), join(copy, "proof_kernel.py"));
			const out = execFileSync("python3", ["-B", join(hiddenDir, "grade.py"), copy], {
				cwd: copy,
				encoding: "utf8",
				timeout: 15_000,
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
				details: `Grader failed: ${String(error).slice(0, 300)}`,
			};
		} finally {
			rmSync(copy, { recursive: true, force: true });
		}
	},

	async buildReferenceArtifact({ outDir }): Promise<void> {
		writeFiles(outDir, {
			"proofs/theorems.json": JSON.stringify(REFERENCE_THEOREMS, null, 2) + "\n",
			"proofs/invariants.py": REFERENCE_INVARIANTS_PY,
		});
	},
};
