import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  descriptorPath,
  endpointAddress,
  endpointPrefix,
  listenMcpEndpoint,
  readDescriptor,
  removeDescriptor,
} from "../../src/runtime/mcp-endpoint.ts";

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("MCP endpoint prefix isolation (KN-C44WPK)", () => {
  test("endpointPrefix defaults to endpoint and sanitizes custom prefixes", () => {
    expect(endpointPrefix({})).toBe("endpoint");
    expect(endpointPrefix({ KNOWNS_MCP_ENDPOINT_PREFIX: "  " })).toBe("endpoint");
    expect(endpointPrefix({ KNOWNS_MCP_ENDPOINT_PREFIX: "backend" })).toBe("backend");
    expect(endpointPrefix({ KNOWNS_MCP_ENDPOINT_PREFIX: "hub/v1:test" })).toBe("hub_v1_test");
  });

  test("backend prefix produces distinct descriptor filename and pipe/socket address", () => {
    const root = mkdtempSync(join(tmpdir(), "kn-ep-prefix-"));
    temps.push(root);

    const pubDesc = descriptorPath("0.36.2", root, "endpoint");
    const backDesc = descriptorPath("0.36.2", root, "backend");
    expect(pubDesc.endsWith("endpoint-0.36.2.json")).toBe(true);
    expect(backDesc.endsWith("backend-0.36.2.json")).toBe(true);

    const pubAddr = endpointAddress("0.36.2", root, "endpoint");
    const backAddr = endpointAddress("0.36.2", root, "backend");
    expect(pubAddr.address).not.toBe(backAddr.address);
    expect(backAddr.address).toContain("backend");
  });

  test("listenMcpEndpoint with backend prefix coexists with public endpoint", async () => {
    const root = mkdtempSync(join(tmpdir(), "kn-ep-coexist-"));
    temps.push(root);

    const pub = await listenMcpEndpoint(() => {}, {
      version: "0.36.2",
      root,
      prefix: "endpoint",
    });
    const back = await listenMcpEndpoint(() => {}, {
      version: "0.36.2",
      root,
      prefix: "backend",
    });

    try {
      expect(readDescriptor("0.36.2", root, "endpoint")?.address).toBe(pub.descriptor.address);
      expect(readDescriptor("0.36.2", root, "backend")?.address).toBe(back.descriptor.address);
      expect(pub.descriptor.token).not.toBe(back.descriptor.token);
    } finally {
      removeDescriptor(back.descriptor, root, "backend");
      removeDescriptor(pub.descriptor, root, "endpoint");
      await new Promise<void>((r) => back.server.close(() => r()));
      await new Promise<void>((r) => pub.server.close(() => r()));
    }

    expect(existsSync(descriptorPath("0.36.2", root, "backend"))).toBe(false);
    expect(existsSync(descriptorPath("0.36.2", root, "endpoint"))).toBe(false);
  });
});
