# Multi-Model Development Harness (T3 Code ADE + TDD)

This document captures the exact development harness, agent roles, TDD workflow, and operational gates used to build **Cadence** cleanly inside **T3 Code**.

---

## 1. Model Roster & Division of Labor

| Role | Provider & Exact Model ID (T3 Code) | Options | Responsibilities |
| :--- | :--- | :--- | :--- |
| **Orchestrator & Systems Lead** | `codex` / `gpt-6.2-sol` *(GPT 6.2 Sol)* | `reasoningEffort: "high"` | Owns architecture, task decomposition, Preprod deployment, local verification, and integration on `main`. |
| **TDD Implementation Subagent** | `claudeAgent` / `claude-opus-5-5` *(Claude Opus 5.5)* | `effort: "high"` | Delegated via `delegate_task` (`role: "implementation"`) to implement Aiken validators, `*.test.ak` property tests, and MeshJS off-chain builders strictly via TDD. |
| **Independent Verifier & Security Reviewer** | A user-authorized Codex or Claude model | Match effort to the change | A separate task checks correctness, invariants, and the diff before merging major milestones. |

### Critical Harness Rules
1. **Require independent review for high-risk diffs:** Review smart contract validators (`on-chain/`), CBOR codecs, and transaction builders (`off-chain/`) in a separate task before closing the milestone.
2. **Quota fallback protocol:** Report quota blocks and use an authorized reviewer. Preserve the independent review gate. Do not use Antigravity.
3. **Parallel isolation:** Whenever two delegates edit files concurrently, use `isolation: "worktree"` so builds and test artifacts never collide. For sequential phase work or read-only audits, use `isolation: "shared"`.
4. **Small fixes stay local:** Fix trivial review findings directly in the orchestrator; only open a fresh `delegate_task` for substantial rewrites or full re-audits.

---

## 2. Strict TDD Loop (Every Feature & Validator)

```
[1. Spec]        Update/verify spec/cadence.md (datum, redeemer, exact math, invariants)
    ↓
[2. Red]         Write unit + property (`aiken/fuzz`) + negative (`fail`) tests FIRST
                 Run `aiken check` / `vitest run` -> confirm tests fail for the right reason
    ↓
[3. Green]       Write minimal, clean, warning-free implementation passing all tests
    ↓
[4. Refactor]    Eliminate duplication, verify CPU/mem ex-units, run `just build && just test`
    ↓
[5. Review]      Delegate independent review (`role: "review"`)
    ↓
[6. Land]        Apply review fixes, re-run full test suite, commit cleanly to `main`
```

### Executable Quality Gates (Zero Hand-Waving)
- **On-chain gate:** `aiken check` passes 100% with 0 warnings; `aiken build` regenerates `blueprint/plutus.json`; every security invariant **S1–S12** in `spec/cadence.md` has at least one explicit `fail` test.
- **Off-chain unit gate:** `vitest run` (NO `--passWithNoTests`!) passes 100%, including byte-exact CBOR codec vectors matching Aiken.
- **Devnet E2E gate:** `CARDANO_INIT_REQUIRE_DEVNET=1 just test` executes real transactions on Yaci DevKit (0 skipped suites) and asserts both confirmed tx hashes and rejected malicious transactions.
- **Frontend gate:** `just frontend` starts cleanly from `.env.example` alone, connects Lace/Eternl on Preprod, verifies open/close state of overlays on desktop + mobile widths, and confirms real Preprod tx hashes.

---

## 3. Reusable Delegation Prompt Templates

### Template A — TDD Implementation Brief (to Claude Opus 5.5)

```text
Role: Senior Aiken / MeshJS TDD Engineer.
Workspace: C:\Users\franc\.t3\projects\cardanohackathon\cadence
Source of Truth: Read `AGENTS.md`, `spec/cadence.md`, and `docs/IMPLEMENTATION_PLAN.md` BEFORE editing any file.

Task: Implement Phase <N> — <exact module/feature>.

Strict TDD requirements:
1. Write failing unit, property (`aiken/fuzz`), and negative (`fail`) tests covering invariants <S_x..S_y> FIRST.
2. Implement the minimal, clean code to make all tests pass with zero warnings.
3. Preserve all `cardano-init` Golden Rules (blueprint contract, `.env` seam, standalone Justfiles).
4. Run exact verification commands (`aiken check`, `just build`, `vitest run`) and report exact pass counts, warnings, and any measured ex-units.
5. Do NOT touch unrelated files or commit to git.
```

### Template B — Independent Security & Code Review Brief

```text
Role: Adversarial Cardano / eUTxO Security Auditor & Code Reviewer (read-only).
Workspace: C:\Users\franc\.t3\projects\cardanohackathon\cadence
Spec: Compare the implementation against `spec/cadence.md` and `AGENTS.md`.

Audit Scope: <list exact files / git diff range>.

Attack checklist ("try to steal funds or deadlock UTxOs"):
1. Double satisfaction across multiple script inputs or outputs.
2. Time-bound manipulation (missing finite lower/upper bounds, cliff bypass, backdated revoke).
3. Partial-claim accounting bugs (`owed_i = max(0, input_qty_i - unvested_i)` across multi-asset bundles).
4. `recovery_time` / `locker` / stake-credential hijacking on frozen continuations.
5. `COLD-02`, `CREA-01`, `CREA-02` bypasses or fee-dodging in `batch_cert`.
6. `is_clean` violations, min-ADA dust traps, or CBOR datum mismatch between Aiken and MeshJS.
7. Silent test skips (`--passWithNoTests`, skipped devnet blocks) or missing negative tests.

Deliverable: Findings grouped by severity (Critical / High / Medium / Low) with exact file:line references and concrete fixes, plus PASS / BLOCK verdict.
```

---

## 4. Operational Runbook (Windows + Docker Desktop + WSL2 + Preprod)

- **PATH in PowerShell sessions** (prepend Git `usr\bin` BEFORE `System32` so `just` uses Git's `sh`/`bash` instead of Windows' WSL stub):
  ```powershell
  $env:Path = "C:\Program Files\Git\usr\bin;C:\Program Files\Git\bin;$env:Path;C:\Program Files\Docker\Docker\resources\bin;$env:USERPROFILE\.aiken\bin;$env:USERPROFILE\.cargo\bin;$env:LOCALAPPDATA\Microsoft\WinGet\Links"
  ```
- **Yaci DevKit on Windows:** The npm CLI `@bloxbean/yaci-devkit` targets Linux x64 and macOS arm64. Run `CARDANO_INIT_REQUIRE_DEVNET=1 just test` inside **WSL2** (with Docker Desktop's WSL2 integration enabled) or via the Docker Yaci DevKit container — this also mirrors the judges' isolated Linux test environment.
- **Git safety:**
  - Always commit inside `C:\Users\franc\.t3\projects\cardanohackathon\cadence` (`origin` = `https://github.com/franclarke/cadence.git`, branch `main`).
  - Never commit `off-chain/.env`, `frontend/.env.local`, or mnemonics.
  - Keep commit messages concise and conventional (`feat:`, `test:`, `fix:`, `docs:`, `chore:`).
