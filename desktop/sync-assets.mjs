import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const staticSrc = path.resolve(here, "..", "static");
const distDir = path.resolve(here, "dist");
const distStatic = path.join(distDir, "static");

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distStatic, { recursive: true });
fs.cpSync(staticSrc, distStatic, { recursive: true });
fs.copyFileSync(path.join(staticSrc, "index.html"), path.join(distDir, "index.html"));
console.log("Synced desktop web assets to", distDir);
