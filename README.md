# SameDayDesk Audit Gate on Terminal 3

[Public completion report](https://docs.google.com/document/d/1f2UsCysjQtF40r3PhdtSCP_OLTqS_bXZHVtjCjTsdCI/edit?usp=sharing)
| [Live deployment receipt](evidence/deployment.json)
| [Walkthrough findings](evidence/BUGS.md)
| [Superteam submission receipt](evidence/superteam-submission-received.png)

A small Rust WASM contract for the Terminal 3 T3N sandbox. It turns a private
AI search audit intake into a deterministic, public-safe action plan.

This is a real SameDayDesk use case, not a renamed sample. A sales or delivery
agent may know a prospect's private domain, contact email, budget, and internal
notes. The contract scores the technical signals inside the TEE and returns
only an opaque lead id, readiness score, readiness tier, and prioritized fixes.

## Privacy boundary

The `plan-audit` function accepts JSON with four private fields:

- `business_domain`
- `contact_email`
- `internal_notes`
- `monthly_budget_cents`

The response never contains any of them. The contract WIT declares no Terminal
3 HTTP, socket, storage, logging, or other custom host capability, so the
business logic has no network or durable-storage egress path. The compiled
component retains the Rust toolchain's standard WASI CLI adapter imports, which
`wasm-tools component wit` makes visible; the contract code does not call them.
The response includes `private_fields_withheld: 4` as an explicit policy result.

```mermaid
flowchart LR
    A[Private prospect intake] --> B[Terminal 3 TEE]
    B --> C[Strict input validation]
    C --> D[Deterministic readiness policy]
    D --> E[Opaque id, score, tier, actions]
```

## Contract interface

```wit
plan-audit: func(req: generic-input) -> result<list<u8>, string>;
```

Example input:

```json
{
  "public_id": "lead-001",
  "business_domain": "private-prospect.example",
  "contact_email": "owner@private-prospect.example",
  "internal_notes": "Confidential expansion goal",
  "monthly_budget_cents": 75000,
  "signals": {
    "has_organization_schema": false,
    "has_local_business_schema": true,
    "has_person_authority_schema": false,
    "has_faq_schema": false,
    "has_llms_txt": false,
    "has_indexable_service_pages": true,
    "authority_evidence_count": 2,
    "location_consistency_pct": 70
  }
}
```

Example output:

```json
{
  "public_id": "lead-001",
  "readiness_score": 48,
  "readiness_tier": "weak",
  "priority_actions": [
    "Publish Organization JSON-LD with a stable legal and brand identity",
    "Connect named experts, credentials, and reviewed services in structured data"
  ],
  "private_fields_withheld": 4,
  "policy_version": "0.1.0"
}
```

The exact action list depends on every missing signal; the shortened example
above shows the response shape.

## Build and test

```bash
cargo fmt --check
rustup target add wasm32-wasip2
cargo build --locked --target wasm32-wasip2 --release
cargo test --locked --lib --target "$(rustc -vV | sed -n 's/^host: //p')"
cargo clippy --locked --all-targets --target "$(rustc -vV | sed -n 's/^host: //p')" -- -D warnings
npm ci
npm test
```

The component is written to:

```text
target/wasm32-wasip2/release/samedaydesk_audit_gate.wasm
```

Verify the exported interface with:

```bash
wasm-tools component wit target/wasm32-wasip2/release/samedaydesk_audit_gate.wasm
scripts/check-component-imports.sh
```

`scripts/check-component-imports.sh` accepts only WASI adapter imports plus
the `plan-audit` export. It rejects `ap2/mandate` and every `host:*` package.

## Receive the existing testnet contract

Use Node 22 and `npm ci` for the pinned SDK 5.45.0. The receiver runs one
synthetic `plan-audit` against the canonical name and explicit version from
the original registration receipt for contract 484 at 0.1.0.
`scripts/deploy.mjs` is the historical registration script. See the
[September ABI review](evidence/COMPATIBILITY-20260922.md) for the guest
interface independently of the SDK version.

Root verifies the existing signer and tenant binding, the signed trust
manifest at the exact testnet origin, and included test-credit coverage for
handshake, authentication, both balance reads, and the invocation. Load the
existing account inputs into the process environment through the approved
private route.

| Input | Value |
| --- | --- |
| `T3N_API_KEY` | Original Ethereum signing key used in the SDK's private signer flow |
| `T3N_EXPECTED_SIGNER_ADDRESS` | Independently verified address bound to the existing account |
| `T3N_EXPECTED_TENANT_DID` | Independently verified existing tenant DID |
| `T3N_TESTNET_ORIGIN` | `https://cn-api.sg.testnet.t3n.terminal3.io` |
| `T3N_MIN_AVAILABLE_BASE_UNITS` | Positive integer reserve for the invocation and final balance read, based on Root's coverage receipt |
| `T3N_CONFIGURED_USE_APPROVED` | `1` after Root admits the account, trust, and coverage |

```bash
node scripts/receive-existing.mjs --check
node scripts/receive-existing.mjs --invoke
```

The default mode is the offline check. It verifies the configuration
and local signer binding. The invocation mode verifies the operator-signed
manifest and privately compares the DID returned by the authenticated
session. If trust is refused, resolve manifest availability or validity
with Terminal 3 at that same origin. The verified manifest fetch and
Ethereum signer flow follow the SDK's documented interfaces.
[SDK quickstart](https://docs.terminal3.io/developers/adk/get-started/quickstart) ·
[Trust anchor guide](https://docs.terminal3.io/developers/adk/tips/verify-trust-anchor)

The receipt contains timestamps, identity match, normalized JSON SHA-256
hashes, and pre/post own balances in base units. Output validation compares
the complete public plan to the recorded fixture result with the new opaque
ID. A missing, failed, or imprecise balance is unknown. An unknown pre-read
blocks invocation. Use the controller's account evidence before opening the
session and after settlement to account for the whole window, including the
session and both reads. Reconcile `reconciliation_required` before any retry.
Errors carry fixed stage and error codes.

`npm test` verifies source behavior with offline SDK and response fixtures.
Record a separately admitted live run with its date and purpose as owner QA.

## Reproducible evidence

The repository carries the following proof:

- a pinned public commit
- native test and Clippy output
- a successful `wasm32-wasip2` build
- the component's exported WIT
- the Terminal 3 DID and contract registration id
- one real `plan-audit` invocation with synthetic private fields
- a leak check showing those private fields do not appear in the response
- documented bugs or documentation gaps found during the walkthrough
- two secret-safe screenshots covering the credit claim and live receipt

## Origin

This repository is a fork of Terminal 3's official
[`z-tenant-flight`](https://github.com/Terminal-3/z-tenant-flight) reference,
as directed by their contract walkthrough. The implementation and use case in
this branch are original SameDayDesk work. Upstream remains configured for
comparison and attribution.
