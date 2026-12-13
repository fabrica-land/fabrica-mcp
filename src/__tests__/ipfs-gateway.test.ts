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
    expect(normalizeIpfsGatewayUrl("https://gateway.example/ipfs/ipfs/")).toBe("https://gateway.example/ipfs");
    expect(ipfsGatewayPrefix("https://ipfs.filebase.io/")).toBe("https://ipfs.filebase.io/ipfs/");
    expect(ipfsGatewayPrefix(normalizeIpfsGatewayUrl("https://gateway.example/ipfs/ipfs/"))).toBe(
      "https://gateway.example/ipfs/ipfs/",
    );
    expect(ipfsGatewayPrefix(normalizeIpfsGatewayUrl("https://gateway.example.com/custom/ipfs/"))).toBe(
      "https://gateway.example.com/custom/ipfs/",
    );
    expect(ipfsGatewayPrefix(normalizeIpfsGatewayUrl(undefined))).toBe("https://ipfs.fabrica.land/ipfs/");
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

  it("keeps ipfs.fabrica.land HTTPS photos unchanged when FABRICA_IPFS_GATEWAY_URL is unset", async () => {
    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "");
    vi.resetModules();
    const { WIDGET_IMAGE_ORIGINS, propertyPhotos, toGatewayUrl } = await import("../tools/media.js");
    expect(WIDGET_IMAGE_ORIGINS).toContain("https://ipfs.fabrica.land");
    expect(toGatewayUrl("ipfs://bafyabc")).toBe("https://ipfs.fabrica.land/ipfs/bafyabc");
    expect(toGatewayUrl("https://ipfs.fabrica.land/ipfs/bafyold")).toBe("https://ipfs.fabrica.land/ipfs/bafyold");
    const photos = propertyPhotos([
      { source: "https://ipfs.fabrica.land/ipfs/bafyold", type: "image", description: null, order: "1" },
    ]);
    expect(photos).toEqual([
      {
        url: "https://ipfs.fabrica.land/ipfs/bafyold",
        thumbnailUrl: "https://ipfs.fabrica.land/ipfs/bafyold?img-width=800&img-format=webp",
        description: null,
      },
    ]);
  });

  it("rewrites default-gateway HTTPS photos onto the configured gateway and keeps CSP single-origin", async () => {
    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "https://ipfs.filebase.io/");
    vi.resetModules();
    const { IPFS_GATEWAY_BASE_URL } = await import("../config.js");
    const { WIDGET_IMAGE_ORIGINS, propertyPhotos, toGatewayUrl } = await import("../tools/media.js");
    expect(IPFS_GATEWAY_BASE_URL).toBe("https://ipfs.filebase.io");
    expect(toGatewayUrl("ipfs://bafyabc")).toBe("https://ipfs.filebase.io/ipfs/bafyabc");
    expect(toGatewayUrl("ipfs://ipfs/bafyabc")).toBe("https://ipfs.filebase.io/ipfs/bafyabc");
    expect(toGatewayUrl("https://ipfs.fabrica.land/ipfs/bafyold")).toBe("https://ipfs.filebase.io/ipfs/bafyold");
    expect(toGatewayUrl("https://ipfs.fabrica.land/ipfs/bafyold/sub/photo.jpg")).toBe(
      "https://ipfs.filebase.io/ipfs/bafyold/sub/photo.jpg",
    );
    expect(WIDGET_IMAGE_ORIGINS).toContain("https://ipfs.filebase.io");
    expect(WIDGET_IMAGE_ORIGINS).not.toContain("https://ipfs.fabrica.land");
    const photos = propertyPhotos([
      { source: "ipfs://bafykept", type: "image", description: null, order: "1" },
      { source: "https://ipfs.fabrica.land/ipfs/bafyold", type: "image", description: "Front", order: "2" },
      { source: "https://ipfs.fabrica.land/ipfs/bafynested/img.png", type: "image", description: null, order: "3" },
    ]);
    expect(photos.map((p) => p.url)).toEqual([
      "https://ipfs.filebase.io/ipfs/bafykept",
      "https://ipfs.filebase.io/ipfs/bafyold",
      "https://ipfs.filebase.io/ipfs/bafynested/img.png",
    ]);
    expect(photos[0]?.thumbnailUrl).toBe("https://ipfs.filebase.io/ipfs/bafykept?img-width=800&img-format=webp");
    expect(photos[1]?.thumbnailUrl).toBe("https://ipfs.filebase.io/ipfs/bafyold?img-width=800&img-format=webp");
  });

  it("still filters non-gateway HTTPS URLs on other hosts when gateway is set", async () => {
    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "https://ipfs.filebase.io/");
    vi.resetModules();
    const { propertyPhotos, toGatewayUrl } = await import("../tools/media.js");
    expect(toGatewayUrl("https://images.example.com/lot.jpg")).toBe("https://images.example.com/lot.jpg");
    expect(toGatewayUrl("https://other.gateway.example/ipfs/bafyother")).toBe(
      "https://other.gateway.example/ipfs/bafyother",
    );
    const photos = propertyPhotos([
      { source: "https://images.example.com/lot.jpg", type: "image", description: null, order: "1" },
      { source: "https://other.gateway.example/ipfs/bafyother", type: "image", description: null, order: "2" },
    ]);
    expect(photos).toEqual([]);
  });

  it("does not rewrite malformed default-gateway /ipfs/ paths without a CID", async () => {
    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "https://ipfs.filebase.io/");
    vi.resetModules();
    const { propertyPhotos, toGatewayUrl } = await import("../tools/media.js");
    for (const malformed of [
      "https://ipfs.fabrica.land/ipfs/",
      "https://ipfs.fabrica.land/ipfs",
      "https://ipfs.fabrica.land/ipfs//bafyold",
      "https://ipfs.fabrica.land/other/path",
    ]) {
      expect(toGatewayUrl(malformed)).toBe(malformed);
    }
    const photos = propertyPhotos([
      { source: "https://ipfs.fabrica.land/ipfs/", type: "image", description: null, order: "1" },
      { source: "https://ipfs.fabrica.land/ipfs//bafyold", type: "image", description: null, order: "2" },
    ]);
    expect(photos).toEqual([]);
  });

  it("normalizes gateway mount paths once, preserving /ipfs/ipfs/ and /custom/ipfs/ bases", async () => {
    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "https://gateway.example/ipfs/ipfs/");
    vi.resetModules();
    const doubleIpfsConfig = await import("../config.js");
    const doubleIpfsMedia = await import("../tools/media.js");
    expect(doubleIpfsConfig.IPFS_GATEWAY_BASE_URL).toBe("https://gateway.example/ipfs");
    expect(doubleIpfsMedia.toGatewayUrl("ipfs://bafyabc")).toBe("https://gateway.example/ipfs/ipfs/bafyabc");
    expect(doubleIpfsMedia.toGatewayUrl("https://ipfs.fabrica.land/ipfs/bafyold")).toBe(
      "https://gateway.example/ipfs/ipfs/bafyold",
    );

    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "https://gateway.example.com/custom/ipfs/");
    vi.resetModules();
    const customConfig = await import("../config.js");
    const customMedia = await import("../tools/media.js");
    expect(customConfig.IPFS_GATEWAY_BASE_URL).toBe("https://gateway.example.com/custom");
    expect(customMedia.toGatewayUrl("ipfs://bafyabc")).toBe("https://gateway.example.com/custom/ipfs/bafyabc");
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
