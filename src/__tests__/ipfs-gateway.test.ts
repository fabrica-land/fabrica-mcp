import { afterEach, describe, expect, it, vi } from "vitest";
import type { OrderBookOrder } from "../types/index.js";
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
    vi.doUnmock("../clients/graphql.js");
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

  it("injects the default gateway meta tag into the registered property card resource HTML when FABRICA_IPFS_GATEWAY_URL is unset", async () => {
    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "");
    vi.resetModules();
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { PROPERTY_CARD_URI, registerPropertyCard } = await import("../ui/property-card.js");
    const server = new McpServer({ name: "test", version: "0.0.0" });
    registerPropertyCard(server);
    const client = new Client({ name: "ipfs-gateway-default-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.readResource({ uri: PROPERTY_CARD_URI });
    const content = result.contents[0];
    const html = content && "text" in content ? content.text : "";
    expect(html).toContain('<meta name="fabrica-ipfs-gateway" content="https://ipfs.fabrica.land">');
    expect(html).not.toContain("<!-- IPFS_GATEWAY_META -->");
    await client.close();
  });

  it("routes get_land_property media.imageLight and media.imageDark through the configured gateway and leaves them unchanged when unset", async () => {
    const { tokenDetail } = await import("./fixtures.js");
    const mockToken = tokenDetail({
      imageUrlLight: "https://ipfs.fabrica.land/ipfs/bafylight",
      imageUrlDark: "ipfs://bafydark",
      operatingAgreementUrl: "https://ipfs.fabrica.land/ipfs/QmAgree",
    });

    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "https://ipfs.filebase.io");
    vi.resetModules();
    vi.doMock("../clients/graphql.js", () => ({
      getToken: vi.fn().mockResolvedValue(mockToken),
      getTokens: vi.fn().mockResolvedValue([]),
      getCountyBounds: vi.fn(),
      getPremintSuccessor: vi.fn(),
      getScoreRecord: vi.fn().mockResolvedValue(null),
      isTokenNotFound: () => false,
      DEFAULT_MIN_SCORE: 72032,
      filterSpamTokens: (tokens: unknown[]) => tokens,
      propertyLookupError: (e: unknown) => String(e),
    }));
    const { getProperty: getPropertyOverride } = await import("../tools/properties.js");
    const overridden = await getPropertyOverride({ tokenId: "12345" }) as { media: { imageLight: string | null; imageDark: string | null } };
    expect(overridden.media.imageLight).toBe("https://ipfs.filebase.io/ipfs/bafylight");
    expect(overridden.media.imageDark).toBe("https://ipfs.filebase.io/ipfs/bafydark");

    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "");
    vi.resetModules();
    vi.doMock("../clients/graphql.js", () => ({
      getToken: vi.fn().mockResolvedValue(tokenDetail({
        imageUrlLight: "https://ipfs.fabrica.land/ipfs/bafylight",
        imageUrlDark: "https://ipfs.fabrica.land/ipfs/bafydark",
      })),
      getTokens: vi.fn().mockResolvedValue([]),
      getCountyBounds: vi.fn(),
      getPremintSuccessor: vi.fn(),
      getScoreRecord: vi.fn().mockResolvedValue(null),
      isTokenNotFound: () => false,
      DEFAULT_MIN_SCORE: 72032,
      filterSpamTokens: (tokens: unknown[]) => tokens,
      propertyLookupError: (e: unknown) => String(e),
    }));
    const { getProperty: getPropertyUnset } = await import("../tools/properties.js");
    const unset = await getPropertyUnset({ tokenId: "12345" }) as { media: { imageLight: string | null; imageDark: string | null } };
    expect(unset.media.imageLight).toBe("https://ipfs.fabrica.land/ipfs/bafylight");
    expect(unset.media.imageDark).toBe("https://ipfs.fabrica.land/ipfs/bafydark");
  });

  it("rewrites default-gateway HTTPS proofOfTitle.document in get_land_property while preserving raw ipfs:// URIs", async () => {
    const { tokenDetail } = await import("./fixtures.js");
    const baseConfig = {
      holdingEntityDate: null,
      propertyNickName: null,
      userDescription: null,
      media: null,
    };

    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "https://ipfs.filebase.io");
    vi.resetModules();
    const getTokenMock = vi.fn()
      .mockResolvedValueOnce(tokenDetail({
        configuration: {
          ...baseConfig,
          proofOfTitle: { document: "https://ipfs.fabrica.land/ipfs/bafydeed", documentName: "Deed", source: "County" },
        },
      }))
      .mockResolvedValueOnce(tokenDetail({
        configuration: {
          ...baseConfig,
          proofOfTitle: { document: "ipfs://bafyrawdeed", documentName: "Deed", source: "County" },
        },
      }));
    vi.doMock("../clients/graphql.js", () => ({
      getToken: getTokenMock,
      getTokens: vi.fn().mockResolvedValue([]),
      getCountyBounds: vi.fn(),
      getPremintSuccessor: vi.fn(),
      getScoreRecord: vi.fn().mockResolvedValue(null),
      isTokenNotFound: () => false,
      DEFAULT_MIN_SCORE: 72032,
      filterSpamTokens: (tokens: unknown[]) => tokens,
      propertyLookupError: (e: unknown) => String(e),
    }));
    const { getProperty } = await import("../tools/properties.js");
    const httpsDeed = await getProperty({ tokenId: "12345" }) as { legal: { proofOfTitle: { document: string | null } | null } };
    expect(httpsDeed.legal.proofOfTitle?.document).toBe("https://ipfs.filebase.io/ipfs/bafydeed");
    const rawDeed = await getProperty({ tokenId: "12345" }) as { legal: { proofOfTitle: { document: string | null } | null } };
    expect(rawDeed.legal.proofOfTitle?.document).toBe("ipfs://bafyrawdeed");
  });

  it("keeps raw ipfs:// and default-gateway HTTPS proofOfTitle.document unchanged in get_land_property when FABRICA_IPFS_GATEWAY_URL is unset or invalid", async () => {
    const { tokenDetail } = await import("./fixtures.js");
    const baseConfig = {
      holdingEntityDate: null,
      propertyNickName: null,
      userDescription: null,
      media: null,
    };
    for (const envValue of [undefined, "", "http://ipfs.filebase.io", DEFAULT_IPFS_GATEWAY_URL]) {
      vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", envValue);
      vi.resetModules();
      const getTokenMock = vi.fn()
        .mockResolvedValueOnce(tokenDetail({
          configuration: {
            ...baseConfig,
            proofOfTitle: { document: "ipfs://bafyrawdeed", documentName: "Deed", source: "County" },
          },
        }))
        .mockResolvedValueOnce(tokenDetail({
          configuration: {
            ...baseConfig,
            proofOfTitle: { document: "https://ipfs.fabrica.land/ipfs/bafydeed", documentName: "Deed", source: "County" },
          },
        }));
      vi.doMock("../clients/graphql.js", () => ({
        getToken: getTokenMock,
        getTokens: vi.fn().mockResolvedValue([]),
        getCountyBounds: vi.fn(),
        getPremintSuccessor: vi.fn(),
        getScoreRecord: vi.fn().mockResolvedValue(null),
        isTokenNotFound: () => false,
        DEFAULT_MIN_SCORE: 72032,
        filterSpamTokens: (tokens: unknown[]) => tokens,
        propertyLookupError: (e: unknown) => String(e),
      }));
      const { getProperty } = await import("../tools/properties.js");
      const rawDeed = await getProperty({ tokenId: "12345" });
      const httpsDeed = await getProperty({ tokenId: "12345" });
      if (!("legal" in rawDeed) || !("legal" in httpsDeed)) throw new Error("expected property result");
      expect(rawDeed.legal.proofOfTitle?.document).toBe("ipfs://bafyrawdeed");
      expect(httpsDeed.legal.proofOfTitle?.document).toBe("https://ipfs.fabrica.land/ipfs/bafydeed");
    }
  });

  it("builds default-gateway URLs for ipfs:// legal.operatingAgreement and keeps default-gateway HTTPS unchanged when FABRICA_IPFS_GATEWAY_URL is unset or invalid", async () => {
    const { tokenDetail } = await import("./fixtures.js");
    for (const envValue of [undefined, "", "http://ipfs.filebase.io", DEFAULT_IPFS_GATEWAY_URL]) {
      vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", envValue);
      vi.resetModules();
      const getTokenMock = vi.fn()
        .mockResolvedValueOnce(tokenDetail({ operatingAgreementUrl: "ipfs://QmAgreeRaw" }))
        .mockResolvedValueOnce(tokenDetail({ operatingAgreementUrl: "https://ipfs.fabrica.land/ipfs/QmAgreeHttps" }));
      vi.doMock("../clients/graphql.js", () => ({
        getToken: getTokenMock,
        getTokens: vi.fn().mockResolvedValue([]),
        getCountyBounds: vi.fn(),
        getPremintSuccessor: vi.fn(),
        getScoreRecord: vi.fn().mockResolvedValue(null),
        isTokenNotFound: () => false,
        DEFAULT_MIN_SCORE: 72032,
        filterSpamTokens: (tokens: unknown[]) => tokens,
        propertyLookupError: (e: unknown) => String(e),
      }));
      const { getProperty } = await import("../tools/properties.js");
      const rawRes = await getProperty({ tokenId: "12345" });
      const httpsRes = await getProperty({ tokenId: "12345" });
      if (!("legal" in rawRes) || !("legal" in httpsRes)) throw new Error("expected property result");
      expect(rawRes.legal.operatingAgreement).toBe("https://ipfs.fabrica.land/ipfs/QmAgreeRaw");
      expect(httpsRes.legal.operatingAgreement).toBe("https://ipfs.fabrica.land/ipfs/QmAgreeHttps");
    }
  });

  it("routes get_land_trust_documents metadataUrl through the configured gateway when it is an IPFS link", async () => {
    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "https://ipfs.filebase.io");
    vi.resetModules();
    const baseDocToken = {
      tokenId: "12345",
      network: "sepolia",
      contractAddress: "0x5cbeb7a0df7ed85d82a472fd56d81ed550f3ea95",
      name: "Test",
      vanityName: null,
      propertyLink: "https://testnets.fabrica.land/property/sepolia/12345",
      isPremint: false,
      district: "Travis County",
      regionCode: "TX",
      validator: null,
      operatingAgreementName: "Fabrica US Trust v4.4",
      operatingAgreementUrl: "ipfs://bafyagree",
      definition: null,
      configuration: null,
    };
    const fetchTrustDocsMock = vi.fn()
      .mockResolvedValueOnce({ ...baseDocToken, metadataUri: "https://ipfs.fabrica.land/ipfs/bafymeta" })
      .mockResolvedValueOnce({ ...baseDocToken, metadataUri: "ipfs://bafymeta2" })
      .mockResolvedValueOnce({ ...baseDocToken, metadataUri: "https://metadata.fabrica.land/sepolia/0x1/12345" });
    vi.doMock("../clients/graphql.js", () => ({
      getTrustDocuments: fetchTrustDocsMock,
      propertyLookupError: (e: unknown) => String(e),
    }));
    const { getTrustDocuments } = await import("../tools/documents.js");
    const r1 = await getTrustDocuments({ tokenId: "12345" }) as { metadataUrl: string | null };
    const r2 = await getTrustDocuments({ tokenId: "12345" }) as { metadataUrl: string | null };
    const r3 = await getTrustDocuments({ tokenId: "12345" }) as { metadataUrl: string | null };
    expect(r1.metadataUrl).toBe("https://ipfs.filebase.io/ipfs/bafymeta");
    expect(r2.metadataUrl).toBe("https://ipfs.filebase.io/ipfs/bafymeta2");
    expect(r3.metadataUrl).toBe("https://metadata.fabrica.land/sepolia/0x1/12345");
  });

  it("routes marketplace disclosurePackage URLs through the configured gateway when they are IPFS links", async () => {
    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "https://ipfs.filebase.io");
    vi.resetModules();
    const { formatOrder } = await import("../tools/marketplace.js");
    const formatted = formatOrder(
      {
        marketplaceId: "0xorder",
        side: "sell",
        status: "active",
        price: "10000000000",
        usdPrice: "10000.00",
        symbol: "USDC",
        decimals: 6,
        feeBps: "100",
        supply: "1",
        startTime: "2026-10-01T00:00:00Z",
        endTime: "2026-11-16T00:00:00Z",
        makerAddress: "0x1908d26657e238a9f464a98b1f017f4cbd2066c7",
        maker: { user: { displayName: "" } },
        restrictedToAddresses: null,
        disclosurePackage: [
          { name: "Deed.pdf", url: "https://ipfs.fabrica.land/ipfs/bafydisc1" },
          { name: "Survey.pdf", url: "ipfs://bafydisc2" },
          { name: "External.pdf", url: "https://example.com/survey.pdf" },
        ],
        encumbrance: null,
        signature: null,
      },
      "active",
      Date.parse("2026-10-17T00:00:00Z"),
    );
    expect(formatted.disclosures).toEqual([
      { name: "Deed.pdf", url: "https://ipfs.filebase.io/ipfs/bafydisc1" },
      { name: "Survey.pdf", url: "https://ipfs.filebase.io/ipfs/bafydisc2" },
      { name: "External.pdf", url: "https://example.com/survey.pdf" },
    ]);
  });

  it("rewrites default-gateway HTTPS operatingAgreementUrl in the trust-agreement resource while preserving raw ipfs://", async () => {
    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "https://ipfs.filebase.io");
    vi.resetModules();
    const getOperatingAgreementMock = vi.fn(async (tokenId: string) => {
      if (tokenId === "101") {
        return {
          tokenId,
          operatingAgreementName: "Fabrica US Trust v4.4",
          operatingAgreementUrl: "https://ipfs.fabrica.land/ipfs/QmAgreeHttps",
          operatingAgreement: "# Agreement body",
        };
      }
      if (tokenId === "102") {
        return {
          tokenId,
          operatingAgreementName: "Fabrica US Trust v4.4",
          operatingAgreementUrl: "https://ipfs.fabrica.land/ipfs/QmAgreeMissing",
          operatingAgreement: null,
        };
      }
      return {
        tokenId,
        operatingAgreementName: "Fabrica US Trust v4.4",
        operatingAgreementUrl: "ipfs://QmAgreeRaw",
        operatingAgreement: "# Raw agreement",
      };
    });
    vi.doMock("../clients/graphql.js", () => ({
      getOperatingAgreement: getOperatingAgreementMock,
    }));
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { registerKnowledgeResources } = await import("../resources/knowledge.js");
    const server = new McpServer({ name: "test", version: "0.0.0" });
    registerKnowledgeResources(server);
    const client = new Client({ name: "ipfs-gateway-resource-test", version: "0.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const resHttps = await client.readResource({ uri: "fabrica://property/101/trust-agreement" });
    const textHttps = resHttps.contents[0] && "text" in resHttps.contents[0] ? resHttps.contents[0].text : "";
    expect(textHttps).toContain("Source: https://ipfs.filebase.io/ipfs/QmAgreeHttps");

    await expect(client.readResource({ uri: "fabrica://property/102/trust-agreement" })).rejects.toThrow(
      /https:\/\/ipfs\.filebase\.io\/ipfs\/QmAgreeMissing/,
    );

    const resRaw = await client.readResource({ uri: "fabrica://property/103/trust-agreement" });
    const textRaw = resRaw.contents[0] && "text" in resRaw.contents[0] ? resRaw.contents[0].text : "";
    expect(textRaw).toContain("Source: ipfs://QmAgreeRaw");

    await client.close();
  });

  it("keeps raw ipfs:// media.imageLight and media.imageDark unchanged when FABRICA_IPFS_GATEWAY_URL is unset or invalid and rewrites both when set", async () => {
    const { tokenDetail } = await import("./fixtures.js");
    const mockRawToken = () => tokenDetail({
      imageUrlLight: "ipfs://bafyrawlight",
      imageUrlDark: "ipfs://bafyrawdark",
    });
    const mockGraphql = () => ({
      getToken: vi.fn().mockResolvedValue(mockRawToken()),
      getTokens: vi.fn().mockResolvedValue([]),
      getCountyBounds: vi.fn(),
      getPremintSuccessor: vi.fn(),
      getScoreRecord: vi.fn().mockResolvedValue(null),
      isTokenNotFound: () => false,
      DEFAULT_MIN_SCORE: 72032,
      filterSpamTokens: (tokens: unknown[]) => tokens,
      propertyLookupError: (e: unknown) => String(e),
    });
    for (const envValue of [undefined, "", "http://ipfs.filebase.io", DEFAULT_IPFS_GATEWAY_URL]) {
      vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", envValue);
      vi.resetModules();
      vi.doMock("../clients/graphql.js", mockGraphql);
      const { getProperty } = await import("../tools/properties.js");
      const res = await getProperty({ tokenId: "12345" });
      if (!("media" in res)) throw new Error("expected property result");
      expect(res.media.imageLight).toBe("ipfs://bafyrawlight");
      expect(res.media.imageDark).toBe("ipfs://bafyrawdark");
    }
    vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", "https://ipfs.filebase.io");
    vi.resetModules();
    vi.doMock("../clients/graphql.js", mockGraphql);
    const { getProperty: getPropertySet } = await import("../tools/properties.js");
    const setRes = await getPropertySet({ tokenId: "12345" });
    if (!("media" in setRes)) throw new Error("expected property result");
    expect(setRes.media.imageLight).toBe("https://ipfs.filebase.io/ipfs/bafyrawlight");
    expect(setRes.media.imageDark).toBe("https://ipfs.filebase.io/ipfs/bafyrawdark");
  });

  it("keeps raw ipfs:// metadataUrl unchanged in get_land_trust_documents when FABRICA_IPFS_GATEWAY_URL is unset or invalid", async () => {
    const baseDocToken = {
      tokenId: "12345",
      network: "sepolia",
      contractAddress: "0x5cbeb7a0df7ed85d82a472fd56d81ed550f3ea95",
      name: "Test",
      vanityName: null,
      propertyLink: "https://testnets.fabrica.land/property/sepolia/12345",
      isPremint: false,
      district: "Travis County",
      regionCode: "TX",
      validator: null,
      operatingAgreementName: "Fabrica US Trust v4.4",
      operatingAgreementUrl: "ipfs://bafyagree",
      definition: null,
      configuration: null,
    };
    for (const envValue of [undefined, "", "http://ipfs.filebase.io", DEFAULT_IPFS_GATEWAY_URL]) {
      vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", envValue);
      vi.resetModules();
      const fetchTrustDocsMock = vi.fn()
        .mockResolvedValueOnce({ ...baseDocToken, metadataUri: "ipfs://bafyrawmeta" })
        .mockResolvedValueOnce({ ...baseDocToken, metadataUri: "https://ipfs.fabrica.land/ipfs/bafymeta" });
      vi.doMock("../clients/graphql.js", () => ({
        getTrustDocuments: fetchTrustDocsMock,
        propertyLookupError: (e: unknown) => String(e),
      }));
      const { getTrustDocuments } = await import("../tools/documents.js");
      const rawRes = await getTrustDocuments({ tokenId: "12345" });
      const httpsRes = await getTrustDocuments({ tokenId: "12345" });
      if (!("metadataUrl" in rawRes) || !("metadataUrl" in httpsRes)) throw new Error("expected trust documents result");
      expect(rawRes.metadataUrl).toBe("ipfs://bafyrawmeta");
      expect(httpsRes.metadataUrl).toBe("https://ipfs.fabrica.land/ipfs/bafymeta");
    }
  });

  it("keeps raw ipfs:// disclosurePackage URLs unchanged when FABRICA_IPFS_GATEWAY_URL is unset or invalid", async () => {
    const sampleOrder: OrderBookOrder = {
      marketplaceId: "0xorder",
      side: "sell",
      status: "active",
      price: "10000000000",
      usdPrice: "10000.00",
      symbol: "USDC",
      decimals: 6,
      feeBps: "100",
      supply: "1",
      startTime: "2026-10-01T00:00:00Z",
      endTime: "2026-11-16T00:00:00Z",
      makerAddress: "0x1908d26657e238a9f464a98b1f017f4cbd2066c7",
      maker: { user: { displayName: "" } },
      restrictedToAddresses: null,
      disclosurePackage: [
        { name: "Deed.pdf", url: "https://ipfs.fabrica.land/ipfs/bafydisc1" },
        { name: "Survey.pdf", url: "ipfs://bafyrawdisc" },
        { name: "External.pdf", url: "https://example.com/survey.pdf" },
      ],
      encumbrance: null,
      signature: null,
    };
    for (const envValue of [undefined, "", "http://ipfs.filebase.io", DEFAULT_IPFS_GATEWAY_URL]) {
      vi.stubEnv("FABRICA_IPFS_GATEWAY_URL", envValue);
      vi.resetModules();
      const { formatOrder } = await import("../tools/marketplace.js");
      const formatted = formatOrder(sampleOrder, "active", Date.parse("2026-10-17T00:00:00Z"));
      expect(formatted.disclosures).toEqual([
        { name: "Deed.pdf", url: "https://ipfs.fabrica.land/ipfs/bafydisc1" },
        { name: "Survey.pdf", url: "ipfs://bafyrawdisc" },
        { name: "External.pdf", url: "https://example.com/survey.pdf" },
      ]);
    }
  });
});
