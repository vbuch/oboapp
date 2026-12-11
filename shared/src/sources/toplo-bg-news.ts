import type { SourceDefinition } from "../source-definition";

const toploNews: SourceDefinition = {
  id: "toplo-bg-news",
  implementation: "local",
  url: "https://toplo.bg/news",
  name: "Топлофикация София: новини",
  localities: ["bg.sofia"],
};

export default toploNews;
