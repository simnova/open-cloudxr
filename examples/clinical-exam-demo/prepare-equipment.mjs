import {fileURLToPath} from "node:url";
// Optional, local OpenClinXR props. Check both source files before replacing either.
import {ASSET_MANIFEST} from "./public/layout.mjs";
import {createHash} from "node:crypto";
import {mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
const src = process.env.OPENCLINXR_EQUIPMENT_DIR ||
  fileURLToPath(new URL("./assets/equipment/",import.meta.url));
const out = new URL("./public/xr-assets/medical-equipment/",import.meta.url);
const assets = ASSET_MANIFEST.map(({file,bytes,sha256})=>{
  const data = readFileSync(join(src,file));
  if(data.length!==bytes || createHash("sha256").update(data).digest("hex")!==sha256)
    throw Error("Unexpected OpenClinXR asset revision for "+file);
  return {file,data};
});
mkdirSync(out,{recursive:true});
for(const {file,data} of assets) writeFileSync(new URL(file,out),data);
console.log("Prepared "+assets.length+" verified equipment models.");
