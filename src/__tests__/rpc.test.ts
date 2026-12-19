import { afterEach, describe, expect, it, vi } from "vitest";
import { getLogs, type RpcLog } from "../clients/rpc.js";

// All addresses and hashes are obviously fake. No request leaves this fake provider.
const ADDRESS = `0x${"1".repeat(40)}`;
const TOPIC = `0x${"2".repeat(64)}`;
const TOPICS = [TOPIC, null];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function fakeProvider(span: number, failAt?: number) {
  vi.stubEnv("FABRICA_RPC_URL", "http://127.0.0.1:1/fake");
  const from = 100;
  const head = from + span - 1;
  const calls: Array<[number, number]> = [];
  let headReads = 0;
  const truth: Array<{ block: number; log: RpcLog }> = [...new Set([from, from + 9_999, from + 10_000, head])]
    .filter((block) => block <= head)
    .sort((a, b) => a - b)
    .map((block) => ({ block, log: { address: ADDRESS, topics: [TOPIC], data: "0x", transactionHash: `0x${block.toString(16).padStart(64, "0")}` } }));
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const request: { method: string; params?: Array<{ address: string; topics: Array<string | null>; fromBlock: string; toBlock: string }> } = JSON.parse(String(init.body));
    if (request.method === "eth_blockNumber") {
      headReads += 1;
      return Response.json({ result: `0x${head.toString(16)}` });
    }
    expect(request.method).toBe("eth_getLogs");
    const filter = request.params?.[0];
    if (!filter) throw new Error("missing fake log filter");
    expect(filter.address).toBe(ADDRESS);
    expect(filter.topics).toEqual(TOPICS);
    const start = Number.parseInt(filter.fromBlock, 16);
    const end = filter.toBlock === "latest" ? head : Number.parseInt(filter.toBlock, 16);
    calls.push([start, end]);
    if (end - start + 1 > 10_000) return Response.json({ error: { message: "Log response size exceeded / block range too large" } });
    expect(filter.toBlock).not.toBe("latest");
    if (start === failAt) return Response.json({ error: { message: "fake middle page failure" } });
    return Response.json({ result: truth.filter(({ block }) => block >= start && block <= end).map(({ log }) => log) });
  }));
  return { from, head, calls, truth: truth.map(({ log }) => log), headReads: () => headReads };
}

describe("getLogs paging", () => {
  for (const span of [1, 10_000, 10_001, 30_000]) {
    it(`reads ${span} inclusive blocks with one frozen head`, async () => {
      const provider = fakeProvider(span);
      expect(await getLogs(ADDRESS, TOPICS, provider.from)).toEqual(provider.truth);
      expect(provider.headReads()).toBe(1);
      expect(provider.calls).toEqual(Array.from({ length: Math.ceil(span / 10_000) }, (_, index) => [
        provider.from + index * 10_000,
        Math.min(provider.from + (index + 1) * 10_000 - 1, provider.head),
      ]));
    });
  }
  it("discards partial results when a middle page fails", async () => {
    const provider = fakeProvider(30_000, 10_100);
    await expect(getLogs(ADDRESS, TOPICS, provider.from)).rejects.toThrow("fake middle page failure");
    expect(provider.calls).toEqual([[100, 10_099], [10_100, 20_099]]);
  });
  it("makes no log request when the starting block is ahead of the head", async () => {
    const provider = fakeProvider(0);
    expect(await getLogs(ADDRESS, TOPICS, provider.from)).toEqual([]);
    expect(provider.headReads()).toBe(1);
    expect(provider.calls).toEqual([]);
  });
});
