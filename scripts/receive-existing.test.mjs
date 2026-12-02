import assert from "node:assert/strict";
import { createECDH, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as sdk from "@terminal3/t3n-sdk";
import { receiveExisting } from "./receive-existing.mjs";

const receipt = JSON.parse(await readFile(new URL("../evidence/deployment.json", import.meta.url)));
const origin = "https://cn-api.sg.testnet.t3n.terminal3.io";
const signer = createECDH("secp256k1");
signer.generateKeys();
const key = `0x${signer.getPrivateKey("hex").padStart(64, "0")}`;
const env = {
  T3N_CONFIGURED_USE_APPROVED: "1",
  T3N_TESTNET_ORIGIN: origin,
  T3N_API_KEY: key,
  T3N_EXPECTED_SIGNER_ADDRESS: sdk.eth_get_address(key),
  T3N_EXPECTED_TENANT_DID: receipt.tenant_did,
  T3N_MIN_AVAILABLE_BASE_UNITS: "100",
};
const balance = { available: 120, reserved: 5, credit_exhausted: false };
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const signedFixture = {
  cluster: "testnet",
  peer_ids: ["fixture-peer"],
  rtmr1_allowlist: [Buffer.alloc(48, 1).toString("base64")],
  rtmr3_allowlist: [Buffer.alloc(48, 1).toString("base64")],
  signed_at: "2026-12-02T00:00:00Z",
  version: 1,
  signature: "35214f3609f61366ca4e8c27d86d56755e5d24cce5b1838ed97dd961d68d55182a56ddc5e8c54f7eac9027561143b80abcf52726fdc12d116d919db50438218c",
};
const fixtureOperatorKey = "0351b91af92eb00e4b990c2d3944bf658263c170c699f017a460431ff5f73b1710";

function fixtureClient(overrides = {}) {
  const steps = [];
  let request;
  let reads = 0;
  const module = {
    ...sdk,
    async fetchTrustedManifest() {
      steps.push("trust");
      return sdk.manifestToTrustAnchor(signedFixture);
    },
    async loadWasmComponent() { return {}; },
    T3nClient: class {
      constructor() { steps.push("construct"); }
      async handshake() { steps.push("handshake"); }
      async authenticate() {
        steps.push("authenticate");
        return { value: receipt.tenant_did };
      }
      async getBalance() {
        steps.push("balance");
        return { ...balance, available: balance.available - reads++ };
      }
      async executeAndDecode(payload) {
        steps.push("execute");
        request = payload;
        return { ...receipt.invocation, public_id: payload.input.public_id };
      }
    },
    ...overrides,
  };
  return {
    steps,
    module,
    request: () => request,
    run: (options) => receiveExisting({ env, invoke: true, ...options }, async () => module),
  };
}

test("default check is offline and binding failures stop before trust", async () => {
  const fixture = fixtureClient();
  const missing = await fixture.run({ env: {} });
  assert.equal(missing.status, "prerequisites_required");
  assert.equal(missing.inputs.length, 6);
  const unapproved = await fixture.run({ env: { ...env, T3N_CONFIGURED_USE_APPROVED: "" } });
  assert.deepEqual(unapproved.inputs, ["T3N_CONFIGURED_USE_APPROVED"]);
  const wrongOrigin = await fixture.run({ env: { ...env, T3N_TESTNET_ORIGIN: "https://other.example" } });
  assert.deepEqual(wrongOrigin.inputs, ["T3N_TESTNET_ORIGIN"]);
  const wrongDid = await fixture.run({ env: { ...env, T3N_EXPECTED_TENANT_DID: "did:t3n:000" } });
  assert.equal(wrongDid.error, "existing_binding_mismatch");
  const wrongKey = await fixture.run({
    env: { ...env, T3N_EXPECTED_SIGNER_ADDRESS: `0x${"0".repeat(40)}` },
  });
  assert.equal(wrongKey.error, "signer_mismatch");
  assert.equal((await fixture.run({ invoke: false })).status, "prerequisites_ready");
  assert.deepEqual(fixture.steps, []);
});

test("SDK 5.45 verifies a signed fixture and constructs offline after trust recovers", async (t) => {
  let manifest = new Response(null, { status: 404 });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.ok(url === `${origin}/api/trust-manifest`);
    requests++;
    return manifest;
  });
  const defaultTrust = fixtureClient({ fetchTrustedManifest: sdk.fetchTrustedManifest });
  assert.equal((await defaultTrust.run()).error, "trust_refused");
  assert.equal(requests, 1);
  assert.deepEqual(defaultTrust.steps, []);

  let constructed = 0;
  const fixture = fixtureClient({
    fetchTrustedManifest(environment, options) {
      assert.deepEqual(options, { baseUrl: origin });
      return sdk.fetchTrustedManifest(environment, { ...options, operatorPublicKeyHex: fixtureOperatorKey });
    },
    loadWasmComponent: sdk.loadWasmComponent,
  });
  const MockClient = fixture.module.T3nClient;
  fixture.module.T3nClient = class extends MockClient {
    constructor(options) {
      super();
      const real = new sdk.T3nClient(options);
      assert.equal(typeof real.getBalance, "function");
      assert.equal(typeof real.executeAndDecode, "function");
      constructed++;
    }
  };

  assert.equal((await fixture.run()).error, "trust_refused");
  manifest = Response.json({ ...signedFixture, version: 2 });
  assert.equal((await fixture.run()).error, "trust_refused");
  assert.equal(constructed, 0);
  assert.deepEqual(fixture.steps, []);

  manifest = Response.json(signedFixture);
  assert.equal((await fixture.run()).status, "received");
  assert.equal(constructed, 1);
});

test("an unsafe anchor and an unexpected authenticated identity refuse", async () => {
  const unsafe = fixtureClient({ fetchTrustedManifest: async () => ({ unsafe_trust_server: true }) });
  assert.equal((await unsafe.run()).error, "trust_refused");
  assert.deepEqual(unsafe.steps, []);

  const mismatch = fixtureClient();
  mismatch.module.T3nClient.prototype.authenticate = async () => ({ value: "did:t3n:000" });
  const result = await mismatch.run();
  assert.equal(result.error, "identity_mismatch");
  assert.equal(result.identity_match, false);
  assert.deepEqual(mismatch.steps, ["trust", "construct", "handshake"]);
});

test("one fixed-version invocation yields only bounded receipt metadata", async () => {
  const fixture = fixtureClient();
  const result = await fixture.run();
  const request = fixture.request();
  const expected = { ...receipt.invocation, public_id: request.input.public_id };
  assert.ok(request.contract_id === receipt.script_name);
  assert.equal(request.contract_version, "0.1.0");
  assert.equal(request.function_name, "plan-audit");
  assert.deepEqual(fixture.steps, ["trust", "construct", "handshake", "authenticate", "balance", "execute", "balance"]);
  assert.equal(result.status, "received");
  assert.equal(result.identity_match, true);
  assert.equal(result.contract_id, 484);
  assert.equal(result.input_sha256, hash(request.input));
  assert.equal(result.public_output_sha256, hash(expected));
  assert.equal(result.balance_before.available_base_units, 120);
  assert.equal(result.balance_after.available_base_units, 119);
  assert.equal(result.balance_after.reserved_base_units, 5);
  const report = JSON.stringify(result);
  for (const value of [
    key, receipt.tenant_did, receipt.script_name, request.input.business_domain,
    request.input.contact_email, request.input.internal_notes, "monthly_budget_cents",
  ]) {
    assert.ok(!report.includes(value), "private material appeared in receipt");
  }
});

test("unknown or insufficient pre-invocation balance blocks the call", async () => {
  for (const [value, error] of [
    [{ ...balance, available: Number.MAX_SAFE_INTEGER + 1 }, "malformed_balance"],
    [{ ...balance, available: 99 }, "included_coverage_insufficient"],
    [{ ...balance, credit_exhausted: true }, "included_coverage_insufficient"],
  ]) {
    const fixture = fixtureClient();
    fixture.module.T3nClient.prototype.getBalance = async () => value;
    assert.equal((await fixture.run()).error, error);
    assert.ok(!fixture.steps.includes("execute"));
  }
});

test("SDK, network, timeout and malformed responses use fixed codes without retry", async () => {
  for (const [failure, code] of [
    [new Error(key), "sdk_error"],
    [new TypeError(key, { cause: new Error(receipt.tenant_did) }), "network_error"],
    [new DOMException(key, "AbortError"), "timeout"],
    [new sdk.RpcError(key, "execute", 400, receipt.tenant_did), "rpc_error"],
    [new sdk.ContractResponseError(key, receipt.tenant_did), "malformed_response"],
  ]) {
    const fixture = fixtureClient();
    let calls = 0;
    fixture.module.T3nClient.prototype.executeAndDecode = async () => {
      calls++;
      throw failure;
    };
    const result = await fixture.run();
    assert.equal(result.status, "reconciliation_required");
    assert.equal(result.invocation_status, "unknown");
    assert.equal(result.error, code);
    assert.equal(calls, 1);
    assert.ok(!JSON.stringify(result).includes(key), "SDK error payload appeared in receipt");
    assert.ok(!JSON.stringify(result).includes(receipt.tenant_did), "SDK error detail appeared in receipt");
  }
});

test("unexpected payload and failed post-balance retain completion and request reconciliation", async () => {
  const malformed = fixtureClient();
  const execute = malformed.module.T3nClient.prototype.executeAndDecode;
  malformed.module.T3nClient.prototype.executeAndDecode = async function (request) {
    return { ...(await execute.call(this, request)), internal_notes: request.input.internal_notes };
  };
  const rejected = await malformed.run();
  assert.equal(rejected.error, "unexpected_public_plan");
  assert.equal(rejected.invocation_status, "completed");
  assert.equal(rejected.public_output_sha256, undefined);
  assert.ok(!JSON.stringify(rejected).includes(malformed.request().input.internal_notes));

  const unread = fixtureClient();
  let count = 0;
  unread.module.T3nClient.prototype.getBalance = async () => {
    if (count++ === 0) return balance;
    throw new Error(key);
  };
  const incomplete = await unread.run();
  assert.equal(incomplete.status, "reconciliation_required");
  assert.equal(incomplete.stage, "balance_after");
  assert.equal(incomplete.invocation_status, "completed");
  assert.equal(incomplete.balance_after, null);
  assert.match(incomplete.public_output_sha256, /^[0-9a-f]{64}$/);
});
