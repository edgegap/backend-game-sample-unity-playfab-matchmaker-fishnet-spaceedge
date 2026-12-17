#!/usr/bin/env node
// Sets up the Edgegap side of this sample through the Edgegap API, no dashboard needed:
//   registry -> short-lived credentials -> docker push -> app + version (port gameport 7770/UDP)
//
//   export EDGEGAP_API_TOKEN="token <your API token>"      # dashboard: User Settings > Tokens
//   node scripts/edgegap-setup.mjs --image playfab-fishnet:latest
//
// Options:  --image <local docker image>  the image the Edgegap Unity plugin built ("Containerize with Docker").
//                                          Without it the script only prepares the registry and the app.
//           --tag <version tag>           default: UTC YYYYMMDD-HHMM, used as image tag and as the version name
//           --app <name>                  default: playfab-fishnet
// Idempotent: reuses the registry and app; an existing version gets its image tag updated.
// Prints the values the Azure Functions need (EDGEGAP_APP_NAME / EDGEGAP_APP_VERSION). No secret is written to a file.
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";

const utc = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
const { values: o } = parseArgs({
  options: {
    image: { type: "string", default: process.env.IMAGE },
    tag: { type: "string", default: process.env.EDGEGAP_TAG ?? utc },
    app: { type: "string", default: process.env.EDGEGAP_APP ?? "playfab-fishnet" },
  },
});
if (!process.env.EDGEGAP_API_TOKEN) { console.error('Set EDGEGAP_API_TOKEN (the value starts with "token ").'); process.exit(1); }
let auth = process.env.EDGEGAP_API_TOKEN;
if (!/^(token|Bearer) /.test(auth)) auth = `token ${auth}`;

const API = process.env.EDGEGAP_API_URL ?? "https://api.edgegap.com";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, body, okStatuses = []) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: auth, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok && !okStatuses.includes(res.status)) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 400)}`);
  return { status: res.status, json: text ? JSON.parse(text) : {} };
}

function run(cmd, args, input, mustSucceed = true) {
  const r = spawnSync(cmd, args, { input, stdio: [input ? "pipe" : "inherit", "inherit", "inherit"] });
  if (r.status !== 0 && mustSucceed) throw new Error(`${cmd} ${args[0]} failed`); // thrown, so the finally below still deletes the credentials
  return r.status;
}

async function main() {
  const reg = (await call("POST", "/v3/container-registry")).json;
  const host = reg.registry_host ?? "registry.edgegap.com";
  console.log(`Registry: ${host}/${reg.project}`);

  const icon = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  await call("POST", "/v1/app", { name: o.app, is_active: true, image: icon }, [409]);
  console.log(`App: ${o.app}`);

  if (!o.image) return console.log("No --image given: registry and app are ready; run again with --image to push and create the version.");

  const cred = (await call("POST", "/v3/container-registry/short-lived-credentials", { label: "spaceedge-setup" })).json;
  const remote = `${host}/${reg.project}/${o.app}:${o.tag}`;
  try {
    run("docker", ["tag", o.image, remote]);
    for (let attempt = 1; ; attempt++) { // new credentials can take a few seconds to be accepted
      run("docker", ["login", host, "--username", cred.username, "--password-stdin"], cred.secret);
      if (run("docker", ["push", remote], undefined, attempt >= 4) === 0) break;
      await sleep(5000);
    }
  } finally {
    await call("DELETE", `/v3/container-registry/short-lived-credentials/${cred.id}`, undefined, [404]);
    spawnSync("docker", ["logout", host], { stdio: "ignore" });
  }

  const tagOnly = { docker_tag: o.tag, docker_image: `${reg.project}/${o.app}` };
  const upd = await call("PATCH", `/v1/app/${o.app}/version/${o.tag}`, tagOnly, [404]);
  if (upd.status === 404) {
    await call("POST", `/v1/app/${o.app}/version`, {
      name: o.tag, is_active: true, docker_repository: host, registry_profile: "Edgegap", ...tagOnly,
      req_cpu: 512, req_memory: 1024, req_video: 0, max_duration: 60,
      ports: [{ port: 7770, protocol: "UDP", to_check: true, tls_upgrade: false, name: "gameport" }],
    });
  }
  console.log(`Version: ${o.tag}`);
  console.log(`\nAzure Functions app settings:\n  EDGEGAP_APP_NAME=${o.app}\n  EDGEGAP_APP_VERSION=${o.tag}`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
