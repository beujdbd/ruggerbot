import { runPositions } from "./positions-command.js";

process.exitCode = runPositions(process.argv.slice(2), process.env, {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
});
