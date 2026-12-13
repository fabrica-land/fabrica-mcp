import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_IPFS_GATEWAY_URL,
  ipfsGatewayHostname,
  ipfsGatewayOrigin,
  ipfsGatewayPrefix,
  normalizeIpfsGatewayUrl,
} from "../ipfs-gateway.js";

describe("normalizeIpfsGatewayUrl", () => {
  it("defaults to https://ipfs.fabrica.land when unset or blank", () => {
    expect(normalizeIpfsGatewayUrl(undefined)).toBe(DEFAULT_IPFS_GATEWAY_URL);
    expect(normalizeIpfsGatewayUrl(null)).toBe(DEFAULT_IPFS_GATEWAY_URL);
    expect(normalizeIpfsGatewayUrl("")).toBe(DEFAULT_IPFS_GATEWAY_URL);
    expect(normalizeIpfsGatewayUrl("   ")).toBe(DEFAULT_IPFS_GATEWAY_URL);
  });

  it("normalizes trailing slashes and trailing /ipfs on https URLs", () => {
    expect(normalizeIpfsGatewayUrl("https://ipfs.filebase.io")).toBe("https://ipfs.filebase.io");
    expect(normalizeIpfsGatewayUrl("https://ipfs.filebase.io///")).toBe("https://ipfs.filebase.io");
    expect(normalizeIpfsGatewayUrl("  https://gateway.pinata.cloud/ipfs/  ")).toBe("https://gateway.pinata.cloud");
    expect(normalizeIpfsGatewayUrl("https://gateway.example.com/custom/ipfs/")).toBe("https://gateway.example.com/custom");
    expect(ipfsGatewayPrefix("https://ipfs.filebase.io/")).toBe("https://ipfs.filebase.io/ipfs/");
    expect(ipfsGatewayOrigin("https://ipfs.filebase.io/custom")).toBe("https://ipfs.filebase.io");
    expect(ipfsGatewayHostname("https://ipfs.filebase.io/custom")).toBe("ipfs.filebase.io");
  });

  it("falls back to default for non-https, invalid, or decorated URLs", () => {
    for (const bad of [
      "http://ipfs.filebase.io",
      "http://localhost:8080",
      "javascript:alert(1)",
      "not a url",
      "https://user:pass@ipfs.filebase.io",
      "https://ipfs.filebase.io?foo=bar",
      "https://ipfs.filebase.io#frag",
      "https://evil.com;script-src",
      'https://x.com";a=',
      "https://[::1]/",
      "https://bad_host.example",
    ]) {
      expect(normalizeIpfsGatewayUrl(bad)).toBe(DEFAULT_IPFS_GATEWAY_URL);
    }
  });
});

describe("FABRICA_IPFS_GATEWAY_URL override", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("updates toGatewayUrl, propertyPhotos, and WIDGET_IMAGE_ORIGINS", async () => {
    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "https://ipfs.filebase.io/");
    vi.resetModules();
    const { IPFS_GATEWAY_BASE_URL } = await import("../config.js");
    const { WIDGET_IMAGE_ORIGINS, propertyPhotos, toGatewayUrl } = await import("../tools/media.js");
    expect(IPFS_GATEWAY_BASE_URL).toBe("https://ipfs.filebase.io");
    expect(toGatewayUrl("ipfs://bafyabc")).toBe("https://ipfs.filebase.io/ipfs/bafyabc");
    expect(toGatewayUrl("ipfs://ipfs/bafyabc")).toBe("https://ipfs.filebase.io/ipfs/bafyabc");
    expect(WIDGET_IMAGE_ORIGINS).toContain("https://ipfs.filebase.io");
    expect(WIDGET_IMAGE_ORIGINS).not.toContain("https://ipfs.fabrica.land");
    const photos = propertyPhotos([
      { source: "ipfs://bafykept", type: "image", description: null, order: "1" },
      { source: "https://ipfs.fabrica.land/ipfs/bafyold", type: "image", description: null, order: "2" },
    ]);
    expect(photos.map((p) => p.url)).toEqual(["https://ipfs.filebase.io/ipfs/bafykept"]);
    expect(photos[0]?.thumbnailUrl).toBe("https://ipfs.filebase.io/ipfs/bafykept?img-width=800&img-format=webp");
  });

  it("falls back to the default gateway when FABRICA_IPFS_GATEWAY_URL is non-https", async () => {
    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "http://ipfs.filebase.io");
    vi.resetModules();
    const { WIDGET_IMAGE_ORIGINS, toGatewayUrl } = await import("../tools/media.js");
    expect(toGatewayUrl("ipfs://bafyabc")).toBe("https://ipfs.fabrica.land/ipfs/bafyabc");
    expect(WIDGET_IMAGE_ORIGINS).toContain("https://ipfs.fabrica.land");
  });

  it("injects the overridden gateway meta tag into the registered property card resource HTML", async () => {
    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "https://ipfs.filebase.io/ipfs/");
    vi.resetModules();
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { PROPERTY_CARD_URI, registerPropertyCard } = await import("../ui/property-card.js");
    const server = new McpServer({ name: "test", version: "0.0.0" });
    registerPropertyCard(server);
    const client = new Client({ name: "ipfs-gateway-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.readResource({ uri: PROPERTY_CARD_URI });
    const content = result.contents[0];
    const html = content && "text" in content ? content.text : "";
    expect(html).toContain('<meta name="fabrica-ipfs-gateway" content="https://ipfs.filebase.io">');
    expect(html).not.toContain("<!-- IPFS_GATEWAY_META -->");
    await client.close();
  });
});
