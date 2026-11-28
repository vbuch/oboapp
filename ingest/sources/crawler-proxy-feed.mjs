import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import { ProxyAgent, setGlobalDispatcher } from "undici";

// Follow the helper version installed with the selected Pancharevo provider.
const hostRequire = createRequire(import.meta.url);
const sourceRequire = createRequire(hostRequire.resolve("@oboapp/source-rayon-pancharevo-bg"));
const { fetchFeedXml, RssFeedHttpError } = sourceRequire("@oboapp/source-web-utils/rss");

async function readFeed({ url, proxy }) {
  const options = { uri: proxy.server };
  if (proxy.username) {
    const credentials = Buffer.from(`${proxy.username}:${proxy.password ?? ""}`);
    options.token = `Basic ${credentials.toString("base64")}`;
  }
  const agent = new ProxyAgent(options);
  try {
    setGlobalDispatcher(agent);
    return await fetchFeedXml(url);
  } catch (error) {
    // HTTP and content errors describe the public feed. Network causes can include the proxy.
    if (error instanceof RssFeedHttpError || (error instanceof Error && error.name === "RssFeedContentError")) {
      return { error: error.message };
    }
    return { error: `Could not fetch RSS feed through the configured proxy for ${url}` };
  } finally {
    await agent.destroy();
  }
}

parentPort.postMessage(await readFeed(workerData));
