#!/usr/bin/env node
import { buildProgram } from "./program.js";

buildProgram()
  .parseAsync(process.argv)
  .catch((e: unknown) => {
    // a library can reject with nothing at all: say that, not "undefined"
    const message = e instanceof Error && e.message ? e.message : e === undefined || e === null || e === "" ? "the command failed without a message" : String(e);
    process.stderr.write(`threesmith: ${message}\n`);
    process.exitCode = 2;
  });
