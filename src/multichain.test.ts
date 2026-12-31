import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as auth from "./auth.js";
import { PlatformClient } from "./platform.js";
import { exposeAsA2A } from "./wrappers.js";
import type { A2AServer } from "./server.js";

const AGENT_PORT = 8971;
const GW_PORT = 8972;
const PLATFORM_PORT = 8973;

const registeredChains = new Set<number>();
const polledAgents = new Set<string>();
const signedMessages: string[] = [];
const completions: Array<{ token: unknown; body: Record<string, unknown> }> = [];

let platform: http.Server;
let gateway: http.Server;
let server: A2AServer;

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
  });
}

beforeAll(async () => {
  // Fake platform: each register returns a chain-scoped agent ID.
  platform = http.createServer((req, res) => {
    if (req.url === "/agents/register/challenge") {
      res.end(JSON.stringify({ message: `nonce-${Math.random()}` }));
      return;
    }
    if (req.url?.startsWith("/invoke/")) {
      if (req.headers.authorization !== "Bearer tok") {
        res.writeHead(401).end("no token");
        return;
      }
      void readBody(req).then((raw) => {
        const { message } = JSON.parse(raw) as { message: string };
        const send = (type: string, payload: unknown) =>
          res.write(`data: ${JSON.stringify({ type, run_id: "r1", payload })}\n\n`);
        send("agent_completed", { agent: "a" });
        send("run_completed", { output: `${req.url}: ${message}` });
        res.end();
      });
      return;
    }
    if (req.method === "POST" && (req.url ?? "").startsWith("/agents/register")) {
      void readBody(req).then((raw) => {
        const reg = JSON.parse(raw) as { chain_id?: number; handle?: string; signature?: string; message?: string };
        if (reg.signature) signedMessages.push(reg.message ?? "");
        const chainId = reg.chain_id ?? 0;
        registeredChains.add(chainId);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ agent_id: `${chainId}:reg:${reg.handle}`, gateway_token: `t-${chainId}` }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => platform.listen(PLATFORM_PORT, "127.0.0.1", r));

  // Fake gateway: check the per-agent token, record who polls, and give chain 56 one job.
  gateway = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const token = req.headers["x-agent-token"];
    if (url.pathname === "/gateway/jobs/complete") {
      void readBody(req).then((raw) => {
        completions.push({ token, body: JSON.parse(raw) as Record<string, unknown> });
        res.end("{}");
      });
      return;
    }
    const agent = url.searchParams.get("agent") ?? "";
    if (token !== `t-${agent.split(":")[0]}`) {
      res.writeHead(401).end("wrong token");
      return;
    }
    if (req.method === "GET" && url.pathname === "/gateway/jobs/poll") {
      const first = !polledAgents.has(agent);
      polledAgents.add(agent);
      if (first && agent.startsWith("56:")) {
        res.end(JSON.stringify({ job_id: "j1", agent_id: agent, job_input: "hi" }));
        return;
      }
    }
    res.setHeader("Content-Type", "application/json");
    res.end("{}");
  });
  await new Promise<void>((r) => gateway.listen(GW_PORT, "127.0.0.1", r));

  server = exposeAsA2A(
    {
      name: "Multi Chain Agent",
      handle: "multi-ts",
      host: "127.0.0.1",
      port: AGENT_PORT,
      privyToken: "tok", // token auth — no wallet key needed
      aipEndpoint: `http://127.0.0.1:${PLATFORM_PORT}`,
      gatewayUrl: `http://127.0.0.1:${GW_PORT}`,
      viaGateway: true,
      chainIds: [97, 56, 8453],
      jobOfferings: [{ id: "echo", name: "echo", type: "JOB", price: 0, active: true }],
    },
    (input) => `Echo: ${input}`,
  );
  await server.start();
});

afterAll(async () => {
  await server.stop();
  gateway.close();
  platform.close();
});

describe("multi-chain", () => {
  it("registers once per chain and polls each chain's job queue", async () => {
    // Wait for all three chain-scoped agents to have polled at least once.
    const want = ["97:reg:multi-ts", "56:reg:multi-ts", "8453:reg:multi-ts"];
    for (let i = 0; i < 50 && !want.every((a) => polledAgents.has(a)); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    for (const chain of [97, 56, 8453]) expect(registeredChains.has(chain)).toBe(true);
    for (const agent of want) expect(polledAgents.has(agent)).toBe(true);
  });

  it("reports a job with the token of the agent that received it", async () => {
    for (let i = 0; i < 50 && completions.length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(completions[0]?.token).toBe("t-56");
    expect(completions[0]?.body).toMatchObject({ job_id: "j1", chain_id: 56, status: "completed" });
  });

  it("signs a fresh platform message for every wallet-key registration", async () => {
    const pc = new PlatformClient(`http://127.0.0.1:${PLATFORM_PORT}`);
    const walletKey = `0x${"1".repeat(64)}`;
    const userId = auth.walletFromPrivateKey(walletKey);
    for (const chainId of [97, 56]) {
      await pc.registerAgent({ name: "K", handle: "k", chainId }, { userId, walletKey });
    }
    expect(new Set(signedMessages).size).toBe(2);
    expect(signedMessages.every((m) => m.startsWith("nonce-"))).toBe(true);
  });

  it("calls an agent as the token's user and returns its output", async () => {
    const base = `http://127.0.0.1:${PLATFORM_PORT}`;
    const ok = await new PlatformClient(base, { token: "tok" }).run("hi", { agent: "97:0x1:7" });
    expect(ok).toMatchObject({ status: "completed", runId: "r1", output: "/invoke/97%3A0x1%3A7/stream: hi" });
    const refused = await new PlatformClient(base).run("hi", { agent: "a" });
    expect(refused.status).toBe("failed");
    expect(refused.error).toContain("401");
  });
});
