#!/usr/bin/env node
// Where Doppler's executables (pdftomarkdown, pdftotext, pdfpagecount, ...) are, for scripts and evals. The same lookup as
// scripts/doppler-bin-dir.sh: DOCSLURP_DOPPLER_BIN_DIR, else the per-user install scripts/install-doppler.sh makes, else
// /usr/lib/doppler/bin (worker images, --system). PATH is never searched: a pdftotext there is stock Poppler, which is not
// a substitute. Throws with the install command when no pdftomarkdown is found.
//
//   import { dopplerTool } from "./lib/doppler-bin-dir.mjs";
//   execFileSync(dopplerTool("pdftomarkdown"), [file]);
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SYSTEM_BIN_DIR = "/usr/lib/doppler/bin";
const INSTALL_HINT = "Install the pinned Doppler with: bash scripts/install-doppler.sh (stock pdftotext is not a substitute)";

function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function userDopplerBinDir(env = process.env) {
  const data = env.XDG_DATA_HOME?.trim() || path.join(env.HOME?.trim() || homedir(), ".local", "share");
  return path.join(data, "docslurp", "doppler", "current", "bin");
}

export function resolveDopplerBinDir(env = process.env) {
  const configured = env.DOCSLURP_DOPPLER_BIN_DIR?.trim();
  if (configured) {
    if (executable(path.join(configured, "pdftomarkdown"))) return configured.replace(/\/+$/, "") || "/";
    throw new Error(`DOCSLURP_DOPPLER_BIN_DIR=${configured} has no executable pdftomarkdown. ${INSTALL_HINT}`);
  }
  const candidates = [userDopplerBinDir(env), SYSTEM_BIN_DIR];
  const found = candidates.find((dir) => executable(path.join(dir, "pdftomarkdown")));
  if (found) return found;
  throw new Error(`No Doppler pdftomarkdown in ${candidates.join(" or ")}, and DOCSLURP_DOPPLER_BIN_DIR is not set. ${INSTALL_HINT}`);
}

/** Absolute path of one Doppler tool, for example dopplerTool("pdftomarkdown"). */
export function dopplerTool(name, env = process.env) {
  const tool = path.join(resolveDopplerBinDir(env), name);
  if (!executable(tool)) throw new Error(`${tool} is missing. ${INSTALL_HINT}`);
  return tool;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(resolveDopplerBinDir());
  } catch (error) {
    console.error(`doppler-bin-dir: ${error.message}`);
    process.exit(1);
  }
}
