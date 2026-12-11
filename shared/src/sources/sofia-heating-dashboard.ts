import type { SourceDefinition } from "../source-definition";

const sofiaHeatingDashboard: SourceDefinition = {
  id: "sofia-heating-dashboard",
  implementation: "local",
  url: "https://toplo.sofia.bg/",
  name: "Столична община: данни за топлоснабдяването",
  localities: ["bg.sofia"],
};

export default sofiaHeatingDashboard;
