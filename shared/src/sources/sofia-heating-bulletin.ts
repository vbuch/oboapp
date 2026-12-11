import type { SourceDefinition } from "../source-definition";

const sofiaHeatingBulletin: SourceDefinition = {
  id: "sofia-heating-bulletin",
  implementation: "local",
  url: "https://docs.google.com/document/d/1kfd4GpdjPgacbEr-sg6Bdlqs9FXftGWw/edit",
  name: "Столична община: бюлетин за топлоснабдяването",
  localities: ["bg.sofia"],
};

export default sofiaHeatingBulletin;
