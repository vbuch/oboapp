// @vitest-environment node
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { getGlobalDispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { getCrawlerProxyTransport } from "./crawler-proxy";

const mocks = vi.hoisted(() => ({
  launch: vi.fn(),
}));

vi.mock("playwright", () => ({
  chromium: { launch: mocks.launch },
}));

const proxyUrl = "http://district:a%2Fb%2525@proxy.invalid:8080";
const expectedProxy = { server: "http://proxy.invalid:8080", username: "district", password: "a/b%25" };

function configuredTransport(value = proxyUrl) {
  vi.stubEnv("CRAWLER_PROXY_URL", value);
  const transport = getCrawlerProxyTransport();
  if (!transport) {
    throw new Error("Expected the configured proxy transport");
  }
  return transport;
}

const feed = "<rss><channel><title>Local fixture</title></channel></rss>";

async function feedFixture(statuses: number[], body = feed) {
  const requests: IncomingHttpHeaders[] = [];
  const authorizations: Array<string | undefined> = [];
  const origin = createServer((request, response) => {
    const status = statuses[requests.length] ?? 500;
    requests.push(request.headers);
    response.writeHead(status, { "Content-Type": "application/rss+xml", Connection: "close" });
    response.end(body);
  });
  const proxy = createServer((_request, response) => {
    response.writeHead(405).end();
  });
  const expectedAuth = `Basic ${Buffer.from("district:a/b%25").toString("base64")}`;
  proxy.on("connect", (request, socket, head) => {
    const auth = request.headers["proxy-authorization"];
    authorizations.push(auth);
    if (auth !== expectedAuth) {
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.unshift(head);
    // The synthetic origin serves the tunnel on this same loopback socket.
    origin.emit("connection", socket);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  onTestFinished(async () => {
    proxy.close();
    await once(proxy, "close");
  });
  const address = proxy.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a loopback TCP port");
  }
  return {
    requests,
    authorizations,
    expectedAuth,
    url: `http://localhost:${address.port}/feed`,
    proxy: `http://district:a%2Fb%2525@127.0.0.1:${address.port}`,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("district source proxy transport", () => {
  it.each([undefined, "", "  "])("uses the provider defaults for an unset or blank value %s", (value) => {
    vi.stubEnv("CRAWLER_PROXY_URL", value);
    expect(getCrawlerProxyTransport()).toBeUndefined();
  });

  it.each([
    "invalid proxy address",
    "socks5://proxy.invalid",
    "http://proxy.invalid/private",
    "http://proxy.invalid/?password=private",
    "http://user:%xx@proxy.invalid",
  ])("rejects a malformed or unsupported value without echoing it", (value) => {
    vi.stubEnv("CRAWLER_PROXY_URL", value);
    expect(getCrawlerProxyTransport).toThrowError(
      new Error("CRAWLER_PROXY_URL must be an HTTP or HTTPS proxy URL with optional credentials."),
    );
  });

  it("passes the private endpoint and decoded credentials separately to Chromium", async () => {
    const transport = configuredTransport();
    await transport.launchBrowser();
    expect(mocks.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ proxy: expectedProxy }));
  });

  it("accepts an HTTPS proxy without credentials", async () => {
    vi.stubEnv("CRAWLER_PROXY_URL", "https://proxy.invalid:8443");
    await getCrawlerProxyTransport()?.launchBrowser();
    expect(mocks.launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      proxy: expect.objectContaining({ server: "https://proxy.invalid:8443" }),
    }));
  });

  it("keeps rate limiting between provider requests", async () => {
    vi.useFakeTimers();
    try {
      const finished = vi.fn();
      const wait = configuredTransport().delay().then(finished);
      await vi.advanceTimersByTimeAsync(1999);
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await wait;
      expect(finished).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a transient feed failure through the authenticated proxy", async () => {
    const fixture = await feedFixture([503, 200]);
    const transport = configuredTransport(fixture.proxy);
    const parentDispatcher = getGlobalDispatcher();
    await expect(transport.readFeed(fixture.url)).resolves.toBe(feed);
    expect(getGlobalDispatcher()).toBe(parentDispatcher);
    expect(fixture.authorizations).toEqual([fixture.expectedAuth, fixture.expectedAuth]);
    expect(fixture.requests).toHaveLength(2);
    for (const headers of fixture.requests) {
      expect(headers.accept).toContain("application/rss+xml");
      expect(headers["proxy-authorization"]).toBeUndefined();
    }
  });

  it.each([
    [403, "<html>Denied</html>", "RSS feed returned 403"],
    [200, "<html>Error page</html>", "RSS feed response does not look like RSS"],
  ] as const)("reports a permanent feed or content failure after one request", async (status, body, message) => {
    const fixture = await feedFixture([status], body);
    const transport = configuredTransport(fixture.proxy);
    await expect(transport.readFeed(fixture.url)).rejects.toThrow(message);
    expect(fixture.requests).toHaveLength(1);
  });

  it("redacts the private endpoint and credentials on a proxy connection failure", async () => {
    const fixture = await feedFixture([]);
    const transport = configuredTransport(fixture.proxy.replace("district:", "private-user:"));
    await expect(transport.readFeed(fixture.url)).rejects.toThrowError(
      new Error(`Could not fetch RSS feed through the configured proxy for ${fixture.url}`),
    );
    expect(fixture.requests).toHaveLength(0);
  });

  it("omits private details from browser launch failures", async () => {
    const transport = configuredTransport();
    const diagnostic = new Error(`Connection failed: ${proxyUrl}`);
    mocks.launch.mockRejectedValue(diagnostic);
    await expect(transport.launchBrowser()).rejects.toThrowError(
      new Error("Could not launch Chromium with the configured crawler proxy"),
    );
  });
});
