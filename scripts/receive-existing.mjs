import { createHash, randomInt, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const origin = "https://cn-api.sg.testnet.t3n.terminal3.io";
const contractId = 484;
const contractVersion = "0.1.0";
const functionName = "plan-audit";
const deploymentReceipt = new URL("../evidence/deployment.json", import.meta.url);
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

function validBaseUnits(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function hashJson(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function syntheticIntake() {
  const domain = `${randomUUID()}.example`;
  return {
    public_id: `plan32e2-${randomUUID()}`,
    business_domain: domain,
    contact_email: `owner@${domain}`,
    internal_notes: `Synthetic audit note ${randomUUID()}`,
    monthly_budget_cents: randomInt(50_000, 100_000),
    signals: {
      has_organization_schema: false,
      has_local_business_schema: true,
      has_person_authority_schema: false,
      has_faq_schema: false,
      has_llms_txt: false,
      has_indexable_service_pages: true,
      authority_evidence_count: 2,
      location_consistency_pct: 70,
    },
  };
}

function prerequisites(env) {
  const minimum = Number(env.T3N_MIN_AVAILABLE_BASE_UNITS);
  return Object.entries({
    T3N_CONFIGURED_USE_APPROVED: env.T3N_CONFIGURED_USE_APPROVED === "1",
    T3N_TESTNET_ORIGIN: env.T3N_TESTNET_ORIGIN === origin,
    T3N_API_KEY: /^0x[0-9a-fA-F]{64}$/.test(env.T3N_API_KEY ?? ""),
    T3N_EXPECTED_SIGNER_ADDRESS: /^0x[0-9a-fA-F]{40}$/.test(env.T3N_EXPECTED_SIGNER_ADDRESS ?? ""),
    T3N_EXPECTED_TENANT_DID: /^did:t3n:[0-9a-f]+$/.test(env.T3N_EXPECTED_TENANT_DID ?? ""),
    T3N_MIN_AVAILABLE_BASE_UNITS:
      /^[1-9][0-9]*$/.test(env.T3N_MIN_AVAILABLE_BASE_UNITS ?? "") && validBaseUnits(minimum),
  }).filter(([, valid]) => !valid).map(([name]) => name);
}

function errorCode(error, sdk) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "timeout";
  if (sdk && error instanceof sdk.ContractResponseError) return "malformed_response";
  if (sdk && error instanceof sdk.RpcError) return "rpc_error";
  if (error instanceof SyntaxError) return "malformed_response";
  if (error instanceof TypeError && error.cause instanceof Error) return "network_error";
  return "sdk_error";
}

// Both reads use the authenticated caller's sealed balance API.
async function readBalance(client) {
  const row = await client.getBalance();
  if (
    !validBaseUnits(row?.available) || !validBaseUnits(row?.reserved) ||
    typeof row.credit_exhausted !== "boolean"
  ) {
    return null;
  }
  return {
    available_base_units: row.available,
    reserved_base_units: row.reserved,
    credit_exhausted: row.credit_exhausted,
  };
}

export async function receiveExisting(
  { env, invoke = false },
  loadSdk = () => import("@terminal3/t3n-sdk"),
) {
  const report = {
    environment: "testnet",
    contract_id: contractId,
    contract_version: contractVersion,
    function: functionName,
  };
  const required = prerequisites(env);
  if (required.length) return { ...report, status: "prerequisites_required", inputs: required };

  let sdk;
  let stage = "binding";
  const finish = (result) => ({
    ...report,
    ...(report.session_started_at_utc && { session_ended_at_utc: new Date().toISOString() }),
    ...result,
  });
  const fail = (error) => finish({
    status: report.invocation_status === "unknown" || report.invocation_status === "completed"
      ? "reconciliation_required"
      : "refused",
    stage,
    error,
  });
  try {
    // The existing receipt maps the canonical name and version to the numeric
    // registration ID. The SDK dispatches by canonical name, not numeric ID.
    const deployed = JSON.parse(await readFile(deploymentReceipt, "utf8"));
    const expectedDid = env.T3N_EXPECTED_TENANT_DID;
    if (
      deployed.environment !== "testnet" || deployed.contract_id !== contractId ||
      deployed.registered_version !== contractVersion || deployed.tenant_did !== expectedDid ||
      deployed.script_name !== `z:${expectedDid.slice("did:t3n:".length)}:sdd-audit`
    ) return fail("existing_binding_mismatch");

    stage = "sdk";
    sdk = await loadSdk();
    sdk.setEnvironment("testnet");
    if (sdk.getNodeUrl() !== origin) return fail("sdk_origin_mismatch");
    const address = sdk.eth_get_address(env.T3N_API_KEY);
    if (address.toLowerCase() !== env.T3N_EXPECTED_SIGNER_ADDRESS.toLowerCase()) {
      return fail("signer_mismatch");
    }
    if (!invoke) return { ...report, status: "prerequisites_ready" };

    stage = "trust";
    const trustAnchor = await sdk.fetchTrustedManifest("testnet", { baseUrl: origin });
    if (!trustAnchor || sdk.isUnsafeTrustServer(trustAnchor)) return fail("trust_refused");

    stage = "sdk";
    const client = new sdk.T3nClient({
      baseUrl: origin,
      trustAnchor,
      wasmComponent: await sdk.loadWasmComponent({ logger: quiet }),
      logger: quiet,
      handlers: { EthSign: sdk.metamask_sign(address, quiet, env.T3N_API_KEY) },
    });

    report.invocation_status = "not_started";
    report.balance_before = null;
    report.balance_after = null;
    report.session_started_at_utc = new Date().toISOString();
    stage = "handshake";
    await client.handshake();
    stage = "authentication";
    const identity = await client.authenticate(sdk.createEthAuthInput(address));
    report.identity_match = identity?.value === expectedDid;
    if (!report.identity_match) return fail("identity_mismatch");

    stage = "balance_before";
    report.balance_before = await readBalance(client);
    if (!report.balance_before) return fail("malformed_balance");
    if (
      report.balance_before.credit_exhausted ||
      report.balance_before.available_base_units < Number(env.T3N_MIN_AVAILABLE_BASE_UNITS)
    ) return fail("included_coverage_insufficient");

    const input = syntheticIntake();
    report.input_sha256 = hashJson(input);
    stage = "invocation";
    report.invocation_status = "unknown";
    report.invocation_started_at_utc = new Date().toISOString();
    const result = await client.executeAndDecode({
      contract_id: deployed.script_name,
      contract_version: contractVersion,
      function_name: functionName,
      input,
    });
    report.invocation_ended_at_utc = new Date().toISOString();
    report.invocation_status = "completed";
    const expected = { ...deployed.invocation, public_id: input.public_id };
    if (!isDeepStrictEqual(result, expected)) return fail("unexpected_public_plan");
    report.public_output_sha256 = hashJson(expected);

    stage = "balance_after";
    report.balance_after = await readBalance(client);
    if (!report.balance_after) return fail("malformed_balance");
    return finish({ status: "received" });
  } catch (error) {
    return fail(stage === "trust" ? "trust_refused" : errorCode(error, sdk));
  }
}

async function main(args) {
  if (args.length > 1 || (args.length === 1 && !["--check", "--invoke"].includes(args[0]))) {
    return { status: "refused", stage: "configuration", error: "unexpected_argument" };
  }
  return receiveExisting({ env: process.env, invoke: args[0] === "--invoke" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await main(process.argv.slice(2)).catch(() => ({
    status: "refused",
    stage: "configuration",
    error: "receiver_error",
  }));
  console.log(JSON.stringify(result));
  process.exitCode = result.status === "received" || result.status === "prerequisites_ready" ? 0 : 1;
}
